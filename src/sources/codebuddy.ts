import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MonitorOptions, Phase, Sample } from '../types';
import { asObject, JsonlTailer, LineSessionParser, nonNegInt, parseTimeMs, SourcePollResult, SourceProvider } from './types';

const TRACK_LIMIT = 64;
const DISCOVERY_LIMIT = 10000;

/** 剥除 custom:/custom-local: 前缀，优先采用流内实际返回的模型名。 */
export function resolveCodeBuddyModel(streamModel: unknown, requestModelId: unknown): string | undefined {
  const raw = typeof streamModel === 'string' && streamModel.trim()
    ? streamModel.trim()
    : typeof requestModelId === 'string' && requestModelId.trim()
      ? requestModelId.trim()
      : undefined;
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  for (const prefix of ['custom:', 'custom-local:']) {
    if (lower.startsWith(prefix)) {
      const rest = raw.slice(prefix.length).trim();
      return rest || undefined;
    }
  }
  return raw;
}

/** 读取 CodeBuddy Code 2.184+ rawUsage.model_calls 末次成功尝试的耗时与首 token 延迟。 */
function readLastAttempt(rawUsage: Record<string, unknown> | undefined): { durationMs: number; firstTokenMs?: number } | undefined {
  if (!rawUsage || !Array.isArray(rawUsage.model_calls) || !rawUsage.model_calls.length) return undefined;
  const last = asObject(rawUsage.model_calls[rawUsage.model_calls.length - 1]);
  if (!last || typeof last.duration_ms !== 'number' || !Number.isFinite(last.duration_ms)) return undefined;
  const durationMs = Math.trunc(last.duration_ms);
  if (durationMs <= 0) return undefined;
  let firstTokenMs: number | undefined;
  if (typeof last.time_to_first_token_ms === 'number' && Number.isFinite(last.time_to_first_token_ms)) {
    const ttft = Math.trunc(last.time_to_first_token_ms);
    if (ttft > 0 && ttft <= durationMs) firstTokenMs = ttft;
  }
  return { durationMs, firstTokenMs };
}

function sumDetailField(value: unknown, field: string): number {
  const direct = asObject(value);
  if (direct) return nonNegInt(direct[field]) ?? 0;
  if (!Array.isArray(value)) return 0;
  let sum = 0;
  for (const item of value) {
    const obj = asObject(item);
    if (obj) sum += nonNegInt(obj[field]) ?? 0;
  }
  return sum;
}

function readPositive(value: unknown): number | undefined {
  const n = nonNegInt(value);
  return n !== undefined && n > 0 ? n : undefined;
}

/** 按上游 METRICS 4.20 / 4.9 规范解析 CodeBuddy Code 会话 JSONL。 */
export class CodeBuddyParser implements LineSessionParser {
  readonly source = 'codebuddy' as const;
  readonly file: string;
  id: string;
  cwd = '';
  model = '未知模型';
  phase: Phase = 'idle';
  pendingStart: number | undefined;
  firstContent: number | undefined;
  lastEvent = 0;
  samples: Sample[] = [];

  private openCalls = new Map<string, string>();
  private byKey = new Map<string, Sample>();
  private measuredKeys = new Set<string>();

  constructor(file: string) {
    this.file = file;
    this.id = `codebuddy:${file}`;
  }

  consume(line: string): void {
    if (!line.trim()) return;
    let row: Record<string, unknown> | undefined;
    try { row = asObject(JSON.parse(line)); } catch { return; }
    if (!row) return;
    const ts = parseTimeMs(row.timestamp);
    if (ts === undefined) return;
    this.lastEvent = Math.max(this.lastEvent, ts);
    if (typeof row.sessionId === 'string' && row.sessionId.trim()) this.id = `codebuddy:${row.sessionId.trim()}`;
    if (typeof row.cwd === 'string' && row.cwd.trim()) this.cwd = row.cwd.trim();

    const type = typeof row.type === 'string' ? row.type : '';
    const role = typeof row.role === 'string' ? row.role : '';
    const data = asObject(row.providerData);
    const skipRun = data?.skipRun === true;
    const partialAborted = data?.isPartialAborted === true;
    const hasError = asObject(data?.error) !== undefined;
    const incomplete = row.status === 'incomplete';
    const compaction = data?.agent === 'compact';

    if (type === 'message' && role === 'user') {
      if (skipRun) return;
      this.openCalls.clear();
      this.pendingStart = ts;
      this.firstContent = undefined;
      this.phase = 'generating';
      return;
    }

    if (type === 'function_call_result') {
      if (typeof row.callId === 'string') this.openCalls.delete(row.callId);
      if (skipRun) {
        if (this.openCalls.size === 0) this.goIdle();
        return;
      }
      this.pendingStart = ts;
      this.firstContent = undefined;
      if (this.openCalls.size === 0) this.phase = 'generating';
      return;
    }

    if (type === 'message' && role === 'assistant' && skipRun) {
      if (incomplete || hasError) this.goIdle();
      return;
    }

    const isOutput = (type === 'message' && role === 'assistant')
      || type === 'function_call' || type === 'reasoning' || type === 'model-usage';
    if (!isOutput || partialAborted) return;

    const messageId = typeof data?.messageId === 'string' && data.messageId.trim() ? data.messageId.trim() : undefined;
    const rowId = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : undefined;
    const key = messageId ? `codebuddy:${messageId}` : rowId ? `codebuddy:id:${rowId}` : undefined;
    if (!key) return;

    const model = resolveCodeBuddyModel(data?.model, data?.requestModelId);
    if (model) this.model = model;

    const usage = asObject(data?.usage);
    const raw = asObject(data?.rawUsage);
    if (usage || raw) {
      const inputTokens = nonNegInt(usage?.inputTokens) ?? 0;
      const outputTokens = nonNegInt(usage?.outputTokens) ?? 0;
      const detailCached = sumDetailField(usage?.inputTokensDetails, 'cached_tokens');
      const promptTokens = nonNegInt(raw?.prompt_tokens) ?? 0;
      const completionTokens = nonNegInt(raw?.completion_tokens) ?? 0;
      const promptDetails = asObject(raw?.prompt_tokens_details);
      const cached = Math.max(
        detailCached,
        readPositive(raw?.cache_read_input_tokens) ?? readPositive(promptDetails?.cached_tokens) ?? readPositive(raw?.prompt_cache_hit_tokens) ?? 0
      );
      const writes = readPositive(raw?.cache_creation_input_tokens) ?? readPositive(raw?.prompt_cache_write_tokens) ?? 0;
      const input = Math.max(inputTokens, promptTokens, cached + writes);
      const output = Math.max(outputTokens, completionTokens);
      if (input > 0 || output > 0) {
        const attempt = readLastAttempt(raw);
        this.upsert(key, ts, input, cached, writes, output, model ?? this.model, attempt);
      }
    }

    if (type === 'model-usage') {
      this.goIdle();
      return;
    }

    for (const [callId, ownerKey] of this.openCalls) {
      if (ownerKey !== key) this.openCalls.delete(callId);
    }
    if (type === 'function_call') {
      if (typeof row.callId === 'string') this.openCalls.set(row.callId, key);
      this.phase = 'tools';
      this.firstContent = undefined;
    } else if (type === 'message' && role === 'assistant' && this.openCalls.size === 0) {
      if (compaction) {
        this.pendingStart = ts;
        this.firstContent = undefined;
        this.phase = 'generating';
      } else {
        this.phase = 'idle';
        this.pendingStart = undefined;
        this.firstContent = undefined;
      }
    }
  }

  private upsert(
    key: string,
    ts: number,
    input: number,
    cachedInput: number,
    cacheWriteInput: number,
    output: number,
    model: string,
    attempt?: { durationMs: number; firstTokenMs?: number }
  ): void {
    const existing = this.byKey.get(key);
    let sample: Sample;
    if (existing) {
      sample = existing;
      sample.end = Math.max(sample.end, ts);
      sample.input = Math.max(sample.input, input);
      sample.inputKnown = true;
      sample.cachedInput = Math.max(sample.cachedInput ?? 0, cachedInput);
      sample.cacheWriteInput = Math.max(sample.cacheWriteInput ?? 0, cacheWriteInput);
      sample.output = Math.max(sample.output, output);
      if (model && model !== '未知模型') sample.model = model;
    } else {
      sample = {
        key,
        start: this.pendingStart,
        firstContent: this.firstContent,
        end: ts,
        output,
        input,
        inputKnown: true,
        cachedInput,
        cacheWriteInput,
        model
      };
      this.pendingStart = undefined;
      this.byKey.set(key, sample);
      this.samples.push(sample);
    }
    if (attempt && !this.measuredKeys.has(key)) {
      this.measuredKeys.add(key);
      const start = ts - attempt.durationMs;
      sample.start = start;
      sample.firstContent = attempt.firstTokenMs !== undefined ? start + attempt.firstTokenMs : undefined;
    }
    const retentionMs = 30 * 86400000;
    while (this.samples.length > 10000 || (this.samples[0] && this.samples[0].end < ts - retentionMs)) {
      const old = this.samples.shift();
      if (old) {
        this.byKey.delete(old.key);
        this.measuredKeys.delete(old.key);
      }
    }
  }

  private goIdle(): void {
    this.openCalls.clear();
    this.pendingStart = undefined;
    this.firstContent = undefined;
    this.phase = 'idle';
  }
}

/** 解析 CodeBuddy Code 配置目录：$CODEBUDDY_CONFIG_DIR，否则 ~/.codebuddy。 */
export function resolveCodeBuddyRoot(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const configured = env.CODEBUDDY_CONFIG_DIR?.trim();
  return configured ? path.normalize(configured) : path.join(home, '.codebuddy');
}

/** 只读 CodeBuddy Code 来源：仅扫描 projects/<slug>/*.jsonl 及子 agent 目录，不读取凭证或配置。 */
export class CodeBuddySource implements SourceProvider {
  readonly kind = 'codebuddy' as const;
  private tailers = new Map<string, JsonlTailer<CodeBuddyParser>>();
  private nextDiscovery = 0;
  private limited = false;
  private disposed = false;

  constructor(private readonly root: string = resolveCodeBuddyRoot()) {}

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
    const projectsDir = path.join(this.root, 'projects');
    this.limited = false;
    let slugs;
    try {
      const stat = await fs.lstat(projectsDir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) { this.tailers.clear(); return; }
      slugs = await fs.readdir(projectsDir, { withFileTypes: true });
    } catch {
      this.tailers.clear();
      return;
    }
    const candidates: { file: string; mtime: number }[] = [];
    let visited = 0;
    const cutoff = now - options.scanDays * 86400000;

    const consider = async (file: string): Promise<void> => {
      try {
        const st = await fs.lstat(file);
        if (!st.isFile() || st.isSymbolicLink()) return;
        if (st.mtimeMs >= cutoff || this.tailers.has(file)) candidates.push({ file, mtime: st.mtimeMs });
      } catch { /* ignore */ }
    };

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
    candidates.sort((a, b) => b.mtime - a.mtime);
    if (candidates.length > TRACK_LIMIT) this.limited = true;
    const selected = new Set(candidates.slice(0, TRACK_LIMIT).map(c => c.file));
    for (const file of this.tailers.keys()) if (!selected.has(file)) this.tailers.delete(file);
    for (const file of selected) if (!this.tailers.has(file)) this.tailers.set(file, new JsonlTailer(file, f => new CodeBuddyParser(f)));
  }
}
