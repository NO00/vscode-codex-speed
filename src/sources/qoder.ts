import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MonitorOptions, Phase, Sample } from '../types';
import { asObject, JsonlTailer, LineSessionParser, nonNegInt, parseTimeMs, SourcePollResult, SourceProvider } from './types';

const INTERRUPT_PREFIX = '[Request interrupted by user';
const TRACK_LIMIT = 64;
const DISCOVERY_LIMIT = 10000;
const MERGE_CACHE_CAP = 1000;

interface TrackedQoderSample {
  sample: Sample;
  final: boolean;
}

function inspectContent(content: unknown): { interrupt: boolean; hasToolUse: boolean } {
  if (typeof content === 'string') return { interrupt: content.startsWith(INTERRUPT_PREFIX), hasToolUse: false };
  if (!Array.isArray(content)) return { interrupt: false, hasToolUse: false };
  let interrupt = false;
  let hasToolUse = false;
  for (const raw of content) {
    const block = asObject(raw);
    if (!block) continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.startsWith(INTERRUPT_PREFIX)) interrupt = true;
    if (block.type === 'tool_use') hasToolUse = true;
  }
  return { interrupt, hasToolUse };
}

/**
 * 按上游 METRICS 4.19 与 #73 修复解析 Qoder CLI（含国内版及 Qoder 桌面 App 0.5.13+）会话 JSONL。
 * 关键修复 #73：一次调用被拆成多行且首行无 usage 时，通过 silentStart 保留首行消费掉的请求起点，
 * 待同 key 后续带 usage 的行到达时恢复该起点，避免测速始终为 0。
 */
export class QoderCliParser implements LineSessionParser {
  readonly source = 'qoder' as const;
  readonly file: string;
  id: string;
  cwd = '';
  model = '未知模型';
  phase: Phase = 'idle';
  pendingStart: number | undefined;
  firstContent: number | undefined;
  lastEvent = 0;
  samples: Sample[] = [];

  private recent = new Map<string, TrackedQoderSample>();
  private silentStart = new Map<string, number | undefined>();
  private recentOrder: string[] = [];

  constructor(file: string) {
    this.file = file;
    this.id = `qoder:${file}`;
  }

  consume(line: string): void {
    if (!line.trim()) return;
    let row: Record<string, unknown> | undefined;
    try { row = asObject(JSON.parse(line)); } catch { return; }
    if (!row) return;
    const ts = parseTimeMs(row.timestamp);
    if (ts === undefined) return;
    this.lastEvent = Math.max(this.lastEvent, ts);

    if (typeof row.sessionId === 'string' && row.sessionId.trim()) this.id = `qoder:${row.sessionId.trim()}`;
    if (typeof row.cwd === 'string' && row.cwd.trim()) this.cwd = row.cwd.trim();

    const type = typeof row.type === 'string' ? row.type : '';
    const message = asObject(row.message);
    const contentInfo = inspectContent(message?.content);

    if (type === 'user') {
      if (contentInfo.interrupt || row.toolEndsTurn === true) {
        this.pendingStart = undefined;
        this.firstContent = undefined;
        this.phase = 'idle';
      } else {
        this.pendingStart = ts;
        this.firstContent = undefined;
        this.phase = 'generating';
      }
      return;
    }

    if (type === 'system') {
      if (row.subtype === 'api_error' && this.phase === 'generating') {
        this.pendingStart = undefined;
      }
      return;
    }

    if (type !== 'assistant') return;

    const modelName = typeof message?.model === 'string' && message.model.trim() ? message.model.trim() : undefined;
    if (modelName === '<synthetic>') {
      if (row.isApiErrorMessage === true) {
        this.pendingStart = undefined;
        this.firstContent = undefined;
        this.phase = 'idle';
      }
      return;
    }

    // Qoder CLI 以 message.id 优先，其次 uuid（不回退 requestId）。
    const rawKey = (typeof message?.id === 'string' && message.id.trim())
      || (typeof row.uuid === 'string' && row.uuid.trim())
      || '';
    if (!rawKey) return;
    const key = `qodercli:${rawKey}`;

    const stopRaw = message?.stop_reason;
    const hasStop = typeof stopRaw === 'string' && stopRaw.length > 0;
    const stopKind = !hasStop ? 'missing' : stopRaw === 'tool_use' ? 'tool_use' : stopRaw === 'pause_turn' ? 'pause_turn' : 'other';

    const usageObj = asObject(message?.usage);
    const rawInput = nonNegInt(usageObj?.input_tokens) ?? 0;
    const cacheRead = nonNegInt(usageObj?.cache_read_input_tokens) ?? 0;
    const cacheWrite = nonNegInt(usageObj?.cache_creation_input_tokens) ?? 0;
    const output = nonNegInt(usageObj?.output_tokens) ?? 0;
    // Qoder CLI 的 input_tokens 在覆盖缓存时已包含缓存，不再重复相加。
    const totalInput = rawInput >= cacheRead + cacheWrite ? rawInput : rawInput + cacheRead + cacheWrite;

    const startBefore = this.pendingStart;
    let tracked = this.recent.get(key);
    const hadSilent = this.silentStart.has(key);

    if (usageObj && (totalInput > 0 || output > 0)) {
      if (tracked) {
        tracked.sample.end = Math.max(tracked.sample.end, ts);
        tracked.sample.input = Math.max(tracked.sample.input, totalInput);
        tracked.sample.inputKnown = true;
        tracked.sample.cachedInput = Math.max(tracked.sample.cachedInput ?? 0, cacheRead);
        tracked.sample.cacheWriteInput = Math.max(tracked.sample.cacheWriteInput ?? 0, cacheWrite);
        tracked.sample.output = Math.max(tracked.sample.output, output);
        if (modelName) tracked.sample.model = modelName;
        tracked.final = tracked.final || hasStop;
        tracked.sample.final = tracked.final;
      } else {
        // #73：若同 key 先前有无 usage 行，优先恢复当时保存的起点。
        const resolvedStart = hadSilent ? this.silentStart.get(key) : this.pendingStart;
        const sample: Sample = {
          key,
          start: resolvedStart,
          firstContent: hadSilent ? this.firstContent : ts,
          end: ts,
          output,
          input: totalInput,
          inputKnown: true,
          cachedInput: cacheRead,
          cacheWriteInput: cacheWrite,
          model: modelName ?? this.model,
          final: hasStop
        };
        this.pendingStart = undefined;
        tracked = { sample, final: hasStop };
        this.remember(key, tracked);
        this.samples.push(sample);
      }
      if (modelName) this.model = modelName;
      this.trimSamples(ts);
    } else {
      // 无 usage 行仍消费本次请求起点，并按 #73 存入 silentStart 供同 key 后续带 usage 行复用。
      if (tracked && hasStop && !tracked.final) { tracked.final = true; tracked.sample.final = true; }
      this.pendingStart = undefined;
      if (modelName) this.model = modelName;
      if (!tracked && !hadSilent) {
        this.rememberSilent(key, startBefore);
        if (this.firstContent === undefined) this.firstContent = ts;
      }
    }

    const begin = tracked ? tracked.sample.start : (this.silentStart.has(key) ? this.silentStart.get(key) : startBefore);
    if (stopKind === 'tool_use') {
      this.phase = 'tools';
      this.pendingStart = undefined;
      this.firstContent = undefined;
    } else if (stopKind === 'missing') {
      if (contentInfo.hasToolUse) {
        this.phase = 'tools';
        this.pendingStart = undefined;
        this.firstContent = undefined;
      } else {
        this.phase = 'generating';
        this.pendingStart = begin ?? ts;
      }
    } else if (stopKind === 'pause_turn') {
      this.phase = 'generating';
      this.pendingStart = begin ?? ts;
    } else {
      this.phase = 'idle';
      this.pendingStart = undefined;
      this.firstContent = undefined;
    }
  }

  private makeRoom(): void {
    if (this.recentOrder.length < MERGE_CACHE_CAP) return;
    const oldest = this.recentOrder.shift();
    if (oldest) {
      this.recent.delete(oldest);
      this.silentStart.delete(oldest);
    }
  }

  private remember(key: string, entry: TrackedQoderSample): void {
    const hadSilent = this.silentStart.delete(key);
    if (!this.recent.has(key) && !hadSilent) {
      this.makeRoom();
      this.recentOrder.push(key);
    }
    this.recent.set(key, entry);
  }

  private rememberSilent(key: string, start: number | undefined): void {
    if (this.recent.has(key) || this.silentStart.has(key)) return;
    this.makeRoom();
    this.recentOrder.push(key);
    this.silentStart.set(key, start);
  }

  private trimSamples(now: number): void {
    const retentionMs = 30 * 86400000;
    while (this.samples.length > 10000 || (this.samples[0] && this.samples[0].end < now - retentionMs)) {
      this.samples.shift();
    }
  }
}

/** 解析 Qoder CLI 国际版与国内版配置根目录列表。 */
export function resolveQoderRoots(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  const roots: string[] = [];
  const intl = env.QODER_CONFIG_DIR?.trim()
    || path.join(home, env.QODER_CONFIG_DIR_NAME?.trim() || '.qoder');
  const cn = env.QODERCN_CONFIG_DIR?.trim()
    || path.join(home, env.QODERCN_CONFIG_DIR_NAME?.trim() || '.qoder-cn');
  for (const candidate of [intl, cn]) {
    const norm = path.normalize(candidate);
    if (!roots.includes(norm)) roots.push(norm);
  }
  return roots;
}

/** 只读 Qoder CLI 来源：支持国际版与国内版，缺失目录时静默跳过。 */
export class QoderCliSource implements SourceProvider {
  readonly kind = 'qoder' as const;
  private tailers = new Map<string, JsonlTailer<QoderCliParser>>();
  private nextDiscovery = 0;
  private limited = false;
  private disposed = false;

  constructor(private readonly roots: string[] = resolveQoderRoots()) {}

  async poll(options: MonitorOptions, force: boolean, now: number): Promise<SourcePollResult> {
    if (this.disposed) return { sessions: [], readErrors: 0, limited: false };
    if (force || now >= this.nextDiscovery) {
      this.nextDiscovery = now + 5000;
      await this.discover(options, now);
    }
    let readErrors = 0;
    for (const [file, tailer] of this.tailers) {
      if (this.disposed) break;
      try { await tailer.poll(); } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        if (code === 'ENOENT') this.tailers.delete(file);
        else readErrors++;
      }
    }
    return { sessions: [...this.tailers.values()].map(t => t.parser), readErrors, limited: this.limited };
  }

  dispose(): void { this.disposed = true; this.tailers.clear(); }

  private async discover(options: MonitorOptions, now: number): Promise<void> {
    this.limited = false;
    const candidates: { file: string; mtime: number }[] = [];
    const cutoff = now - options.scanDays * 86400000;
    let visited = 0;

    const consider = async (file: string): Promise<void> => {
      try {
        const st = await fs.lstat(file);
        if (!st.isFile() || st.isSymbolicLink()) return;
        if (st.mtimeMs >= cutoff || this.tailers.has(file)) candidates.push({ file, mtime: st.mtimeMs });
      } catch { /* ignore */ }
    };

    for (const root of this.roots) {
      const projectsDir = path.join(root, 'projects');
      let slugs;
      try {
        const st = await fs.lstat(projectsDir);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        slugs = await fs.readdir(projectsDir, { withFileTypes: true });
      } catch { continue; }
      for (const slug of slugs) {
        if (++visited > DISCOVERY_LIMIT) { this.limited = true; break; }
        if (!slug.isDirectory() || slug.isSymbolicLink()) continue;
        const slugDir = path.join(projectsDir, slug.name);
        let entries;
        try { entries = await fs.readdir(slugDir, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          if (++visited > DISCOVERY_LIMIT) { this.limited = true; break; }
          const full = path.join(slugDir, entry.name);
          if (entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('.jsonl')) {
            await consider(full);
          } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
            const subDir = path.join(full, 'subagents');
            let subs;
            try { subs = await fs.readdir(subDir, { withFileTypes: true }); } catch { continue; }
            for (const sub of subs) {
              if (++visited > DISCOVERY_LIMIT) { this.limited = true; break; }
              if (sub.isFile() && !sub.isSymbolicLink() && sub.name.startsWith('agent-') && sub.name.endsWith('.jsonl')) {
                await consider(path.join(subDir, sub.name));
              }
            }
          }
        }
      }
    }
    candidates.sort((a, b) => b.mtime - a.mtime);
    if (candidates.length > TRACK_LIMIT) this.limited = true;
    const selected = new Set(candidates.slice(0, TRACK_LIMIT).map(c => c.file));
    for (const file of this.tailers.keys()) if (!selected.has(file)) this.tailers.delete(file);
    for (const file of selected) if (!this.tailers.has(file)) this.tailers.set(file, new JsonlTailer(file, f => new QoderCliParser(f)));
  }
}
