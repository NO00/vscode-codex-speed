import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MonitorOptions, Phase, Sample } from '../types';
import type { QuotaSnapshot, QuotaWindow } from '../metrics/types';
import { asObject, JsonlTailer, LineSessionParser, nonNegInt, parseTimeMs, SourcePollResult, SourceProvider } from './types';

const INTERRUPT_PREFIX = '[Request interrupted by user';
const TRACK_LIMIT = 64;
const DISCOVERY_LIMIT = 10000;
const MERGE_CACHE_CAP = 1000;
const EARLIEST_MS = 946_684_800_000; // 2000-01-01
const AFTER_LATEST_MS = 4_133_980_800_000; // 2100-01-01
const MAX_CONFIG_BYTES = 16 * 1024 * 1024;

interface TrackedClaudeSample {
  sample: Sample;
  final: boolean;
}

/** 从 Claude Code 响应的 message.content 检查用户中断或 tool_use 块。 */
function inspectContent(content: unknown): { interrupt: boolean; hasToolUse: boolean } {
  if (typeof content === 'string') {
    return { interrupt: content.startsWith(INTERRUPT_PREFIX), hasToolUse: false };
  }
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

/** 解析 Claude Code / Claude Desktop 会话 JSONL；包含上游 #61/#67（错误与重试）、#79/#101（旧快照不重开已结束或中断请求）。 */
export class ClaudeParser implements LineSessionParser {
  readonly source = 'claude' as const;
  readonly file: string;
  id: string;
  cwd = '';
  model = '未知模型';
  phase: Phase = 'idle';
  pendingStart: number | undefined;
  firstContent: number | undefined;
  lastEvent = 0;
  samples: Sample[] = [];

  private preciseStart = false;
  private turnEndMs: number | undefined;
  private recent = new Map<string, TrackedClaudeSample>();
  private recentOrder: string[] = [];

  constructor(file: string) {
    this.file = file;
    this.id = `claude:${file}`;
  }

  /** 中断、结束轮次的工具结果或合成 API 错误行结束当前轮次并记录结束时刻（#101）。 */
  private endTurn(ts: number): void {
    this.pendingStart = undefined;
    this.preciseStart = false;
    this.firstContent = undefined;
    this.turnEndMs = ts;
    this.phase = 'idle';
  }

  consume(line: string): void {
    if (!line.trim()) return;
    let row: Record<string, unknown> | undefined;
    try { row = asObject(JSON.parse(line)); } catch { return; }
    if (!row) return;
    const ts = parseTimeMs(row.timestamp);
    if (ts === undefined) return;
    this.lastEvent = Math.max(this.lastEvent, ts);

    if (typeof row.sessionId === 'string' && row.sessionId.trim()) this.id = `claude:${row.sessionId.trim()}`;
    if (typeof row.cwd === 'string' && row.cwd.trim()) this.cwd = row.cwd.trim();

    const type = typeof row.type === 'string' ? row.type : '';
    const message = asObject(row.message);
    const contentInfo = inspectContent(message?.content);

    if (type === 'api-request') {
      this.pendingStart = ts;
      this.preciseStart = true;
      this.firstContent = undefined;
      this.phase = 'generating';
      return;
    }

    if (type === 'user') {
      if (contentInfo.interrupt || row.toolEndsTurn === true) {
        this.endTurn(ts);
      } else {
        if (!this.preciseStart) this.pendingStart = ts;
        this.firstContent = undefined;
        this.phase = 'generating';
      }
      return;
    }

    if (type === 'system') {
      // 上游 #61/#67：API 重试等待期间暂停在途估算，避免虚报输出速度。
      if (row.subtype === 'api_error' && this.phase === 'generating') {
        this.pendingStart = undefined;
        this.preciseStart = false;
      }
      return;
    }

    if (type !== 'assistant') return;

    const modelName = typeof message?.model === 'string' && message.model.trim() ? message.model.trim() : undefined;
    if (modelName === '<synthetic>') {
      // 上游 #61/#67/#101：合成 API 错误行表示请求已放弃，立即结束本轮并记录结束时刻。
      if (row.isApiErrorMessage === true) this.endTurn(ts);
      return;
    }

    const rawKey = (typeof message?.id === 'string' && message.id.trim())
      || (typeof row.requestId === 'string' && row.requestId.trim())
      || (typeof row.uuid === 'string' && row.uuid.trim())
      || '';
    if (!rawKey) return;
    const key = `claude:${rawKey}`;

    const stopRaw = message?.stop_reason;
    const hasStop = typeof stopRaw === 'string' && stopRaw.length > 0;
    const stopKind = !hasStop ? 'missing' : stopRaw === 'tool_use' ? 'tool_use' : stopRaw === 'pause_turn' ? 'pause_turn' : 'other';

    const usageObj = asObject(message?.usage);
    const inputPlain = nonNegInt(usageObj?.input_tokens) ?? 0;
    const cacheWrite = nonNegInt(usageObj?.cache_creation_input_tokens) ?? 0;
    const cacheRead = nonNegInt(usageObj?.cache_read_input_tokens) ?? 0;
    const output = nonNegInt(usageObj?.output_tokens) ?? 0;
    const totalInput = inputPlain + cacheWrite + cacheRead;
    const speedMode = typeof usageObj?.speed === 'string' ? usageObj.speed : '';
    const effectiveModel = modelName
      ? (speedMode === 'fast' && !modelName.endsWith('-fast') ? `${modelName}-fast` : modelName)
      : this.model;

    let tracked = this.recent.get(key);
    let replay = false;
    if (tracked) {
      // 上游 #79/#101：已终态或已被本轮结束截断的请求收到时间戳更早或相等的重放快照时，合并用量但不重开生成阶段。
      replay = ts <= tracked.sample.end && (tracked.final || (this.turnEndMs !== undefined && tracked.sample.end <= this.turnEndMs));
      tracked.sample.end = Math.max(tracked.sample.end, ts);
      tracked.sample.firstContent = tracked.sample.firstContent !== undefined ? Math.min(tracked.sample.firstContent, ts) : ts;
      tracked.sample.input = Math.max(tracked.sample.input, totalInput);
      tracked.sample.inputKnown = true;
      tracked.sample.cachedInput = Math.max(tracked.sample.cachedInput ?? 0, cacheRead);
      tracked.sample.cacheWriteInput = Math.max(tracked.sample.cacheWriteInput ?? 0, cacheWrite);
      tracked.sample.output = Math.max(tracked.sample.output, output);
      if (modelName) tracked.sample.model = effectiveModel;
      tracked.final = tracked.final || hasStop;
      tracked.sample.final = tracked.final;
    } else {
      const sample: Sample = {
        key,
        start: this.pendingStart,
        firstContent: ts,
        end: ts,
        output,
        input: totalInput,
        inputKnown: !!usageObj,
        cachedInput: usageObj ? cacheRead : undefined,
        cacheWriteInput: usageObj ? cacheWrite : undefined,
        model: effectiveModel,
        final: hasStop
      };
      this.pendingStart = undefined;
      this.preciseStart = false;
      tracked = { sample, final: hasStop };
      this.remember(key, tracked);
      this.samples.push(sample);
    }

    if (modelName) this.model = effectiveModel;
    this.trimSamples(ts);

    // 上游 #79：旧快照重放直接返回，保持当前阶段不变。
    if (replay) return;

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
        this.pendingStart = tracked.sample.start ?? ts;
        this.firstContent = tracked.sample.firstContent;
      }
    } else if (stopKind === 'pause_turn') {
      this.phase = 'generating';
      this.pendingStart = tracked.sample.start ?? ts;
      this.firstContent = tracked.sample.firstContent;
    } else {
      this.phase = 'idle';
      this.pendingStart = undefined;
      this.firstContent = undefined;
    }
  }

  private remember(key: string, entry: TrackedClaudeSample): void {
    if (!this.recent.has(key)) {
      if (this.recentOrder.length >= MERGE_CACHE_CAP) {
        const oldest = this.recentOrder.shift();
        if (oldest) this.recent.delete(oldest);
      }
      this.recentOrder.push(key);
    }
    this.recent.set(key, entry);
  }

  private trimSamples(now: number): void {
    const retentionMs = 30 * 86400000;
    while (this.samples.length > 10000 || (this.samples[0] && this.samples[0].end < now - retentionMs)) {
      this.samples.shift();
    }
  }
}

/** 解析 Claude Code 本地用量缓存（.claude.json 的 cachedUsageUtilization），支持单模型周额度（如 Fable 7d）。绝不保留凭证。 */
export function parseClaudeUsageCache(rawText: string): { parsed: boolean; quota?: QuotaSnapshot } {
  if (Buffer.byteLength(rawText, 'utf8') > MAX_CONFIG_BYTES) return { parsed: true };
  let root: Record<string, unknown> | undefined;
  try { root = asObject(JSON.parse(rawText)); } catch { return { parsed: false }; }
  if (!root) return { parsed: true };

  const cache = asObject(root.cachedUsageUtilization);
  if (!cache) return { parsed: true };
  const fetched = cache.fetchedAtMs;
  const body = asObject(cache.utilization);
  if (typeof fetched !== 'number' || !Number.isFinite(fetched) || fetched < EARLIEST_MS || fetched >= AFTER_LATEST_MS || !body) {
    return { parsed: true };
  }

  // 若两者均有账号 UUID 且不相等，说明缓存属于其他账号，拒绝采用。
  const account = asObject(root.oauthAccount);
  const signedInUuid = typeof account?.accountUuid === 'string' && account.accountUuid.trim() ? account.accountUuid.trim() : undefined;
  const cachedUuid = typeof cache.accountUuid === 'string' && cache.accountUuid.trim() ? cache.accountUuid.trim() : undefined;
  if (signedInUuid && cachedUuid && signedInUuid !== cachedUuid) return { parsed: true };

  const windows: QuotaWindow[] = [];
  const addPlain = (field: string, kind: 'fiveHour' | 'sevenDay', minutes: number): void => {
    const win = asObject(body[field]);
    if (!win || typeof win.utilization !== 'number' || !Number.isFinite(win.utilization)) return;
    windows.push({ kind, minutes, usedPercent: win.utilization, resetsAt: parseTimeMs(win.resets_at) });
  };
  addPlain('five_hour', 'fiveHour', 300);
  addPlain('seven_day', 'sevenDay', 10080);

  const seenModels = new Set<string>();
  if (Array.isArray(body.limits)) {
    for (const rawItem of body.limits) {
      const item = asObject(rawItem);
      if (!item || item.kind !== 'weekly_scoped' || typeof item.percent !== 'number' || !Number.isFinite(item.percent)) continue;
      const scope = asObject(item.scope);
      const model = asObject(scope?.model);
      const displayName = typeof model?.display_name === 'string' ? model.display_name.trim() : '';
      if (!displayName) continue;
      const folded = displayName.toLowerCase();
      if (seenModels.has(folded)) continue;
      seenModels.add(folded);
      windows.push({ kind: 'other', label: `${displayName} 7d`, minutes: 10080, usedPercent: item.percent, resetsAt: parseTimeMs(item.resets_at) });
    }
  }

  for (const [field, name] of [['seven_day_opus', 'Opus'], ['seven_day_sonnet', 'Sonnet']] as const) {
    const win = asObject(body[field]);
    if (!win || typeof win.utilization !== 'number' || !Number.isFinite(win.utilization)) continue;
    if (seenModels.has(name.toLowerCase())) continue;
    seenModels.add(name.toLowerCase());
    windows.push({ kind: 'other', label: `${name} 7d`, minutes: 10080, usedPercent: win.utilization, resetsAt: parseTimeMs(win.resets_at) });
  }

  if (!windows.length) return { parsed: true };
  return { parsed: true, quota: { observed: Math.trunc(fetched), plan: 'Claude', windows } };
}

/** 解析 Claude Code 目录与本地配置文件路径。 */
export function resolveClaudePaths(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): { projectsDir: string; configFile: string } {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  const base = configured ? path.normalize(configured) : path.join(home, '.claude');
  const configFile = configured ? path.join(base, '.claude.json') : path.join(home, '.claude.json');
  return { projectsDir: path.join(base, 'projects'), configFile };
}

/** 只读 Claude Code 来源：扫描 projects/<slug>/*.jsonl、子 agent 及 .claude.json 用量缓存。 */
export class ClaudeCodeSource implements SourceProvider {
  readonly kind = 'claude' as const;
  private tailers = new Map<string, JsonlTailer<ClaudeParser>>();
  private nextDiscovery = 0;
  private limited = false;
  private disposed = false;
  private quotaStamp = '';
  private lastQuotaCheck = 0;
  private cachedQuota: QuotaSnapshot | undefined;

  constructor(private readonly paths = resolveClaudePaths()) {}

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
    await this.refreshQuotaCache(force, now);
    return { sessions: [...this.tailers.values()].map(t => t.parser), quota: this.cachedQuota, readErrors, limited: this.limited };
  }

  dispose(): void { this.disposed = true; this.tailers.clear(); }

  private async refreshQuotaCache(force: boolean, now: number): Promise<void> {
    if (!force && now - this.lastQuotaCheck < 5000) return;
    this.lastQuotaCheck = now;
    try {
      const st = await fs.lstat(this.paths.configFile);
      if (!st.isFile() || st.isSymbolicLink()) { this.cachedQuota = undefined; this.quotaStamp = ''; return; }
      const stamp = `${st.size}:${st.mtimeMs}`;
      if (!force && stamp === this.quotaStamp) return;
      const raw = await fs.readFile(this.paths.configFile, 'utf8');
      const result = parseClaudeUsageCache(raw);
      // 并发重写导致暂时不可解析时保留旧值，下轮重试（与上游 cli_cache.cpp 一致）。
      if (!result.parsed) { this.quotaStamp = ''; return; }
      this.quotaStamp = stamp;
      this.cachedQuota = result.quota;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === 'ENOENT') { this.cachedQuota = undefined; this.quotaStamp = ''; }
      else { this.quotaStamp = ''; }
    }
  }

  private async discover(options: MonitorOptions, now: number): Promise<void> {
    this.limited = false;
    let slugs;
    try {
      const st = await fs.lstat(this.paths.projectsDir);
      if (!st.isDirectory() || st.isSymbolicLink()) { this.tailers.clear(); return; }
      slugs = await fs.readdir(this.paths.projectsDir, { withFileTypes: true });
    } catch {
      this.tailers.clear();
      return;
    }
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

    for (const slug of slugs) {
      if (++visited > DISCOVERY_LIMIT) { this.limited = true; break; }
      if (!slug.isDirectory() || slug.isSymbolicLink()) continue;
      const slugDir = path.join(this.paths.projectsDir, slug.name);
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
            if (sub.isFile() && !sub.isSymbolicLink() && sub.name.endsWith('.jsonl')) {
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
    for (const file of selected) if (!this.tailers.has(file)) this.tailers.set(file, new JsonlTailer(file, f => new ClaudeParser(f)));
  }
}
