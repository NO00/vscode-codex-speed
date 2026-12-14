import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MonitorOptions, Phase, Sample, Session } from '../types';
import { asObject, JsonlTailer, LineSessionParser, nonNegInt, parseTimeMs, SourcePollResult, SourceProvider } from './types';

const COPIED_HISTORY_MS = 2000;
const RETENTION_MS = 30 * 86400000;
const MAX_TRACKED_FILES = 64;

/** 解析 Command Code 默认项目日志目录（#102）：优先非空 $HOME，否则回退 os.homedir()。 */
export function resolveCommandCodeRoot(env = process.env, home = os.homedir()): string {
  const envHome = env.HOME?.trim();
  return path.join(envHome || home, '.commandcode', 'projects');
}

/** 仅匹配主会话文件 `<id>.jsonl`（文件名仅含一个点），跳过 checkpoints/prompts/tmp 等伴生文件。 */
export function isCommandCodeSessionFile(name: string): boolean {
  return /^[^.]+\.jsonl$/i.test(name);
}

function hasContentBlock(content: unknown, blockType: string): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(item => {
    const obj = asObject(item);
    return obj?.type === blockType;
  });
}

function messageCreatedMs(message: Record<string, unknown> | undefined): number | undefined {
  const meta = asObject(message?.meta);
  const created = meta?.createdAt;
  if (typeof created === 'number' && Number.isFinite(created) && created > 0) return Math.trunc(created);
  return undefined;
}

/** Command Code format v3 JSONL 会话解析器（严格对齐上游 METRICS 4.22）。 */
export class CommandCodeParser implements LineSessionParser {
  readonly source = 'commandcode' as const;
  readonly file: string;
  id: string;
  cwd = '';
  model = '未知模型';
  phase: Phase = 'idle';
  pendingStart: number | undefined;
  firstContent: number | undefined;
  lastEvent = 0;
  samples: Sample[] = [];

  private headerSeen = false;
  private readsEntries = false;
  private headerMs: number | undefined;
  private sampleByKey = new Map<string, Sample>();

  constructor(file: string) {
    this.file = file;
    this.id = `commandcode:${file}`;
  }

  /** 大文件尾读时仅用文件头恢复 v3 协议确认、创建时间与工作目录。 */
  seedMetadata(line: string): void {
    if (this.headerSeen || !line.trim()) return;
    let row: Record<string, unknown> | undefined;
    try { row = asObject(JSON.parse(line)); } catch { return; }
    if (!row || row.type !== 'session') return;
    this.applySessionHeader(row);
  }

  private applySessionHeader(row: Record<string, unknown>): void {
    this.headerSeen = true;
    this.readsEntries = row.version === 3;
    if (!this.readsEntries) return;
    const ts = parseTimeMs(row.timestamp);
    this.headerMs = ts;
    if (typeof row.cwd === 'string' && row.cwd.trim()) this.cwd = row.cwd.trim();
    if (typeof row.id === 'string' && row.id.trim()) this.id = `commandcode:${row.id.trim()}`;
    if (ts !== undefined) this.lastEvent = Math.max(this.lastEvent, ts);
  }

  consume(line: string): void {
    if (!line.trim()) return;
    let row: Record<string, unknown> | undefined;
    try { row = asObject(JSON.parse(line)); } catch { return; }
    if (!row) return;

    const type = typeof row.type === 'string' ? row.type : '';
    if (type === 'session') {
      if (!this.headerSeen) this.applySessionHeader(row);
      return;
    }

    const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : undefined;
    const ts = parseTimeMs(row.timestamp);
    if (!this.readsEntries || !id || ts === undefined) return;
    // Fork / clone 复制的父会话历史时间戳早于文件头，跳过不重复计费与测速。
    if (this.headerMs !== undefined && ts < this.headerMs - COPIED_HISTORY_MS) return;

    this.lastEvent = Math.max(this.lastEvent, ts);
    if (type !== 'message') return;

    const message = asObject(row.message);
    if (!message) return;
    const role = typeof message.role === 'string' ? message.role : '';

    if (role === 'user') {
      if (hasContentBlock(message.content, 'tool_result')) {
        this.pendingStart = ts;
        this.firstContent = undefined;
        this.phase = 'generating';
      } else {
        const created = messageCreatedMs(message);
        this.pendingStart = created;
        this.firstContent = undefined;
        // 缺少 createdAt 的用户消息为失败运行通知，直接归为空闲。
        if (created === undefined) this.phase = 'idle';
      }
      return;
    }

    if (role !== 'assistant') return;

    const start = this.pendingStart;
    this.pendingStart = undefined;
    this.firstContent = undefined;
    const usesTools = hasContentBlock(message.content, 'tool_use');
    const usage = asObject(row.usage);

    if (usage) {
      const inputRaw = nonNegInt(usage.inputTokens) ?? 0;
      const output = nonNegInt(usage.outputTokens) ?? 0;
      const cacheRead = nonNegInt(usage.cacheReadTokens) ?? 0;
      const cacheWrite = nonNegInt(usage.cacheWriteTokens) ?? 0;
      if (inputRaw > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0) {
        const totalInput = Math.max(inputRaw, cacheRead + cacheWrite);
        const end = messageCreatedMs(message) ?? ts;
        const modelName = typeof row.model === 'string' && row.model.trim() ? row.model.trim() : undefined;
        const key = `commandcode:${id}:${ts}`;
        const sample: Sample = {
          key,
          start,
          firstContent: start !== undefined ? ts : undefined,
          end,
          output,
          input: totalInput,
          inputKnown: true,
          cachedInput: cacheRead,
          cacheWriteInput: cacheWrite,
          model: modelName ?? this.model
        };
        const existing = this.sampleByKey.get(key);
        if (existing) {
          Object.assign(existing, sample);
        } else {
          this.sampleByKey.set(key, sample);
          this.samples.push(sample);
        }
        if (modelName) this.model = modelName;
        this.trimSamples(end);
      }
    }

    this.phase = usesTools ? 'tools' : 'idle';
  }

  private trimSamples(now: number): void {
    const cutoff = now - RETENTION_MS;
    if (this.samples.length <= 2000 && (this.samples.length === 0 || this.samples[0]!.end >= cutoff)) return;
    this.samples = this.samples.filter(s => s.end >= cutoff);
    this.sampleByKey.clear();
    for (const s of this.samples) this.sampleByKey.set(s.key, s);
  }
}

/** 只读 Command Code 来源（#102）：自动扫描 ~/.commandcode/projects/<folder>/<id>.jsonl，缺失时静默跳过。 */
export class CommandCodeSource implements SourceProvider {
  readonly kind = 'commandcode' as const;
  private tailers = new Map<string, JsonlTailer<CommandCodeParser>>();
  private nextDiscovery = 0;
  private disposed = false;

  constructor(private readonly root: string = resolveCommandCodeRoot()) {}

  async poll(options: MonitorOptions, force: boolean, now: number): Promise<SourcePollResult> {
    if (this.disposed) return { sessions: [], readErrors: 0, limited: false };
    if (force || now >= this.nextDiscovery) {
      this.nextDiscovery = now + 5000;
      await this.discover(options.scanDays, now);
    }
    let readErrors = 0;
    for (const [file, tailer] of this.tailers) {
      if (this.disposed) break;
      try {
        await tailer.poll();
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
        if (code === 'ENOENT') this.tailers.delete(file);
        else readErrors++;
      }
    }
    const sessions: Session[] = [...this.tailers.values()].map(t => t.parser);
    return { sessions, readErrors, limited: false };
  }

  dispose(): void {
    this.disposed = true;
    this.tailers.clear();
  }

  private async discover(scanDays: number, now: number): Promise<void> {
    let folders;
    try {
      const st = await fs.lstat(this.root);
      if (!st.isDirectory() || st.isSymbolicLink()) return;
      folders = await fs.readdir(this.root, { withFileTypes: true });
    } catch { return; }

    const cutoff = now - scanDays * 86400000;
    const candidates: { file: string; mtime: number }[] = [];

    for (const folder of folders) {
      if (!folder.isDirectory() || folder.isSymbolicLink() || folder.name.startsWith('.')) continue;
      const dir = path.join(this.root, folder.name);
      let entries;
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink() || !isCommandCodeSessionFile(entry.name)) continue;
        const full = path.join(dir, entry.name);
        try {
          const st = await fs.lstat(full);
          if (st.mtimeMs >= cutoff || this.tailers.has(full)) candidates.push({ file: full, mtime: st.mtimeMs });
        } catch { /* ignore */ }
      }
    }

    candidates.sort((a, b) => b.mtime - a.mtime);
    const active = candidates.slice(0, MAX_TRACKED_FILES);
    const keep = new Set(active.map(c => c.file));
    for (const file of this.tailers.keys()) if (!keep.has(file)) this.tailers.delete(file);
    for (const item of active) {
      if (!this.tailers.has(item.file)) {
        this.tailers.set(item.file, new JsonlTailer(item.file, f => new CommandCodeParser(f)));
      }
    }
  }
}
