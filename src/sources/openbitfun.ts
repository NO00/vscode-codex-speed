import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MonitorOptions, Phase, Sample, Session } from '../types';
import { asObject, nonNegInt, parseTimeMs, SourcePollResult, SourceProvider } from './types';

const DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.json$/;
const TURN_FILE_RE = /^turn-(\d{4,})\.json$/;
const MAX_DOC_BYTES = 16 * 1024 * 1024;
const WAITING_WINDOW_MS = 15 * 60_000;

interface LedgerRecord {
  key: string;
  sid: string;
  hasContext: boolean;
  turnId?: string;
  roundId?: string;
  attemptIndex?: number;
  outcome?: string;
  start: number;
  rawInput?: number;
  rawOutput?: number;
  empty: boolean;
  model: string;
  input: number;
  cachedInput: number;
  cacheWriteInput: number;
  output: number;
}

interface SessionFolderInfo {
  folder: string;
  sid: string;
  cwd: string;
  meta: Record<string, unknown> | undefined;
  turns: Map<string, Record<string, unknown>>;
}

function finiteInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

function nonBlank(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 解析 OpenBitFun 用户数据目录（账本根目录）与主目录（会话目录）。绝不读取 config/app.json。 */
export function resolveOpenBitFunRoots(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform
): { ledgerRoot: string; homeRoot: string } {
  const userOverride = nonBlank(env.OPENBITFUN_USER_ROOT);
  let userRoot: string;
  if (userOverride) {
    userRoot = userOverride;
  } else if (platform === 'win32') {
    const appData = nonBlank(env.APPDATA) ?? path.join(home, 'AppData', 'Roaming');
    userRoot = path.join(appData, 'openbitfun');
  } else if (platform === 'darwin') {
    userRoot = path.join(home, 'Library', 'Application Support', 'openbitfun');
  } else {
    const xdg = nonBlank(env.XDG_CONFIG_HOME);
    const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.config');
    userRoot = path.join(base, 'openbitfun');
  }
  const homeRoot = nonBlank(env.OPENBITFUN_HOME) ?? path.join(home, '.openbitfun');
  return {
    ledgerRoot: path.join(userRoot, 'data', 'token_usage', 'records'),
    homeRoot
  };
}

/** 按上游 METRICS 4.21 解析单条账本记录。 */
export function parseOpenBitFunRecord(element: unknown): LedgerRecord | undefined {
  const obj = asObject(element);
  if (!obj) return undefined;
  const sid = nonBlank(obj.session_id);
  if (!sid) return undefined;
  const details = asObject(obj.token_details);
  const rawCtx = asObject(details?.openbitfunModelRequest);
  const ctx = rawCtx && nonBlank(rawCtx.attemptId) && rawCtx.version === 1 ? rawCtx : undefined;
  const stamp = typeof obj.timestamp === 'string' ? obj.timestamp : undefined;
  if (!ctx && !stamp) return undefined;
  const start = (ctx ? parseTimeMs(ctx.startedAt) : undefined) ?? parseTimeMs(stamp);
  if (start === undefined) return undefined;

  const input = nonNegInt(obj.input_tokens) ?? 0;
  const cachedInput = Math.min(nonNegInt(obj.cached_tokens) ?? 0, input);
  const cacheWriteInput = Math.min(nonNegInt(obj.cache_write_tokens) ?? 0, input - cachedInput);
  const output = nonNegInt(obj.output_tokens) ?? 0;
  const attempt = finiteInt(ctx?.attemptIndex);
  const model = nonBlank(ctx?.responseModel) ?? nonBlank(ctx?.requestedModel) ?? nonBlank(obj.effective_model_name) ?? '未知模型';

  return {
    key: `openbitfun:${ctx ? nonBlank(ctx.attemptId)! : `${sid}@${stamp}`}`,
    sid,
    hasContext: !!ctx,
    turnId: nonBlank(obj.turn_id),
    roundId: nonBlank(ctx?.roundId),
    attemptIndex: attempt !== undefined && attempt >= 1 ? attempt : undefined,
    outcome: nonBlank(ctx?.outcome),
    start,
    rawInput: finiteInt(obj.input_tokens),
    rawOutput: finiteInt(obj.output_tokens),
    empty: ctx?.usageKnown === false || (input === 0 && output === 0),
    model,
    input,
    cachedInput,
    cacheWriteInput,
    output
  };
}

/** 按上游 METRICS 4.21 Timing 规则计算精确耗时 / currentContextUsage 兜底 / 等待中 / 无计时。 */
export function computeOpenBitFunTiming(
  record: LedgerRecord,
  session: SessionFolderInfo | undefined,
  now: number
): { kind: 'exact' | 'usage' | 'waiting' | 'untimed'; start?: number; end: number; firstContent?: number } {
  const start = record.start;
  if (!record.hasContext) return { kind: 'untimed', start: undefined, end: start };

  const turn = record.turnId && session ? session.turns.get(record.turnId) : undefined;
  const rounds = Array.isArray(turn?.modelRounds) ? turn.modelRounds : undefined;
  const found = rounds && record.roundId
    ? rounds.map(asObject).find(r => r && r.id === record.roundId)
    : undefined;
  if (found && record.attemptIndex !== undefined && finiteInt(found.attemptCount) === record.attemptIndex) {
    const ttft = finiteInt(found.ttftMs);
    const visible = finiteInt(found.firstVisibleOutputMs);
    const stream = finiteInt(found.streamDurationMs);
    if (ttft !== undefined && visible !== undefined && stream !== undefined && visible >= 0 && visible <= ttft && stream >= visible) {
      return { kind: 'exact', start, end: start + ttft - visible + stream, firstContent: start + ttft };
    }
  }

  const completed = record.outcome === 'completed';
  const usage = asObject(session?.meta?.currentContextUsage);
  if (
    completed && usage && usage.source === 'model_request'
    && record.turnId && usage.turnId === record.turnId
    && finiteInt(usage.inputTokens) === record.rawInput
    && finiteInt(usage.outputTokens) === record.rawOutput
  ) {
    const at = finiteInt(usage.timestamp);
    if (at !== undefined && at >= start) return { kind: 'usage', start, end: at };
  }

  const lastTurn = asObject(session?.meta?.lastTurn);
  if (
    completed && lastTurn && record.turnId && lastTurn.turnId === record.turnId
    && lastTurn.status === 'inprogress' && start >= now - WAITING_WINDOW_MS
  ) {
    return { kind: 'waiting', start: undefined, end: start };
  }

  return { kind: 'untimed', start: undefined, end: start };
}

function readSessionPhase(session: SessionFolderInfo): { phase: Phase; since?: number } {
  const last = asObject(session.meta?.lastTurn);
  if (last?.status === 'inprogress') {
    const turnId = nonBlank(last.turnId);
    const turn = turnId ? session.turns.get(turnId) : undefined;
    const rounds = Array.isArray(turn?.modelRounds) ? turn.modelRounds.map(asObject).filter((r): r is Record<string, unknown> => !!r) : [];
    const tail = rounds.at(-1);
    if (tail && (tail.status === 'streaming' || tail.status === 'pending')) {
      return { phase: 'generating', since: finiteInt(tail.startTime) ?? finiteInt(session.meta?.lastActiveAt) };
    }
    if (tail) {
      return { phase: 'tools', since: finiteInt(tail.endTime) ?? finiteInt(session.meta?.lastActiveAt) };
    }
    const usage = asObject(session.meta?.currentContextUsage);
    const times = [
      finiteInt(turn?.startTime),
      usage && usage.turnId === turnId ? finiteInt(usage.timestamp) : undefined
    ].filter((t): t is number => t !== undefined);
    return { phase: 'generating', since: times.length ? Math.max(...times) : finiteInt(session.meta?.lastActiveAt) };
  }
  return { phase: 'idle', since: finiteInt(last?.endTime) ?? finiteInt(session.meta?.lastFinishedAt) ?? finiteInt(session.meta?.lastActiveAt) };
}

async function readJsonDoc(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const st = await fs.lstat(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_DOC_BYTES) return undefined;
    const raw = await fs.readFile(file, 'utf8');
    return asObject(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** 只读 OpenBitFun 来源：联合账本 JSON 与会话目录计算实测速度、TTFT 与用量。 */
export class OpenBitFunSource implements SourceProvider {
  readonly kind = 'openbitfun' as const;
  private ledgerCache = new Map<string, { sig: string; records: LedgerRecord[] }>();
  private sessionCache = new Map<string, { sig: string; info: SessionFolderInfo }>();
  private lastPollAt = 0;
  private cachedResult: SourcePollResult = { sessions: [], readErrors: 0, limited: false };
  private disposed = false;

  constructor(private readonly roots = resolveOpenBitFunRoots()) {}

  async poll(options: MonitorOptions, force: boolean, now: number): Promise<SourcePollResult> {
    if (this.disposed) return { sessions: [], readErrors: 0, limited: false };
    if (!force && now - this.lastPollAt < 1000) return this.cachedResult;
    this.lastPollAt = now;

    const cutoffDate = new Date(now - options.scanDays * 86400000).toISOString().slice(0, 10);
    const ledgerFiles = await this.discoverLedgers(cutoffDate);
    const sessionFolders = await this.discoverSessions();
    if (!ledgerFiles.length && !sessionFolders.size) {
      this.cachedResult = { sessions: [], readErrors: 0, limited: false };
      return this.cachedResult;
    }

    const recordsBySid = new Map<string, LedgerRecord[]>();
    const seenKeys = new Set<string>();
    for (const file of ledgerFiles) {
      if (this.disposed) break;
      const list = await this.loadLedger(file);
      for (const rec of list) {
        if (seenKeys.has(rec.key)) continue;
        seenKeys.add(rec.key);
        if (rec.empty) continue;
        const arr = recordsBySid.get(rec.sid) ?? [];
        arr.push(rec);
        recordsBySid.set(rec.sid, arr);
      }
    }

    const allSids = new Set<string>([...recordsBySid.keys(), ...sessionFolders.keys()]);
    const sessions: Session[] = [];
    for (const sid of allSids) {
      const folder = sessionFolders.get(sid);
      const recs = recordsBySid.get(sid) ?? [];
      const samples: Sample[] = [];
      let latestModel = '未知模型';
      let lastEvent = 0;

      for (const rec of recs) {
        const timed = computeOpenBitFunTiming(rec, folder, now);
        if (timed.kind === 'waiting') continue;
        if (rec.model !== '未知模型') latestModel = rec.model;
        lastEvent = Math.max(lastEvent, timed.end);
        if (timed.end >= now - 30 * 86400000 && timed.end <= now) {
          samples.push({
            key: rec.key,
            start: timed.start,
            firstContent: timed.firstContent,
            end: timed.end,
            output: rec.output,
            input: rec.input,
            inputKnown: true,
            cachedInput: rec.cachedInput,
            cacheWriteInput: rec.cacheWriteInput,
            model: rec.model
          });
        }
      }

      const phaseInfo = folder ? readSessionPhase(folder) : { phase: 'idle' as Phase, since: undefined };
      const metaActive = finiteInt(folder?.meta?.lastActiveAt) ?? 0;
      lastEvent = Math.max(lastEvent, phaseInfo.since ?? 0, metaActive);
      if (!samples.length && lastEvent < now - options.scanDays * 86400000) continue;

      sessions.push({
        source: 'openbitfun',
        file: folder?.folder ?? path.join(this.roots.ledgerRoot, sid),
        id: `openbitfun:${sid}`,
        cwd: folder?.cwd ?? '',
        model: latestModel,
        phase: phaseInfo.phase,
        pendingStart: phaseInfo.phase === 'generating' ? phaseInfo.since : undefined,
        lastEvent,
        samples
      });
    }

    this.cachedResult = { sessions, readErrors: 0, limited: false };
    return this.cachedResult;
  }

  dispose(): void {
    this.disposed = true;
    this.ledgerCache.clear();
    this.sessionCache.clear();
  }

  private async discoverLedgers(cutoffDate: string): Promise<string[]> {
    const found: { date: string; rank: number; file: string }[] = [];
    const dirs = [
      { rank: 0, dir: path.join(this.roots.ledgerRoot, 'model-attempts') },
      { rank: 1, dir: this.roots.ledgerRoot }
    ];
    for (const { rank, dir } of dirs) {
      let entries;
      try {
        const st = await fs.lstat(dir);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch { continue; }
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        const m = DATE_FILE_RE.exec(entry.name);
        if (!m || m[1]! < cutoffDate) continue;
        found.push({ date: m[1]!, rank, file: path.join(dir, entry.name) });
      }
    }
    found.sort((a, b) => a.date.localeCompare(b.date) || a.rank - b.rank);
    return found.map(item => item.file);
  }

  private async loadLedger(file: string): Promise<LedgerRecord[]> {
    try {
      const st = await fs.lstat(file);
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_DOC_BYTES) return [];
      const sig = `${st.size}:${st.mtimeMs}`;
      const cached = this.ledgerCache.get(file);
      if (cached && cached.sig === sig) return cached.records;
      const doc = await readJsonDoc(file);
      const raw = Array.isArray(doc?.records) ? doc.records : [];
      const records = raw.map(parseOpenBitFunRecord).filter((r): r is LedgerRecord => !!r);
      this.ledgerCache.set(file, { sig, records });
      return records;
    } catch {
      return [];
    }
  }

  private async discoverSessions(): Promise<Map<string, SessionFolderInfo>> {
    const result = new Map<string, SessionFolderInfo>();
    const projectsDir = path.join(this.roots.homeRoot, 'projects');
    let keys;
    try {
      const st = await fs.lstat(projectsDir);
      if (!st.isDirectory() || st.isSymbolicLink()) return result;
      keys = await fs.readdir(projectsDir, { withFileTypes: true });
    } catch { return result; }

    for (const key of keys) {
      if (!key.isDirectory() || key.isSymbolicLink()) continue;
      const sessionsDir = path.join(projectsDir, key.name, 'sessions');
      let sids;
      try { sids = await fs.readdir(sessionsDir, { withFileTypes: true }); } catch { continue; }
      for (const sidEntry of sids) {
        if (!sidEntry.isDirectory() || sidEntry.isSymbolicLink() || result.has(sidEntry.name)) continue;
        const folder = path.join(sessionsDir, sidEntry.name);
        const info = await this.loadSessionFolder(folder, sidEntry.name);
        if (info) result.set(sidEntry.name, info);
      }
    }
    return result;
  }

  private async loadSessionFolder(folder: string, sid: string): Promise<SessionFolderInfo | undefined> {
    const metaPath = path.join(folder, 'metadata.json');
    let metaStat;
    try {
      metaStat = await fs.lstat(metaPath);
      if (!metaStat.isFile() || metaStat.isSymbolicLink()) return undefined;
    } catch { return undefined; }

    const turnsDir = path.join(folder, 'turns');
    const turnFiles: { index: number; file: string; sig: string }[] = [];
    try {
      const st = await fs.lstat(turnsDir);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        for (const entry of await fs.readdir(turnsDir, { withFileTypes: true })) {
          if (!entry.isFile() || entry.isSymbolicLink()) continue;
          const m = TURN_FILE_RE.exec(entry.name);
          if (!m) continue;
          const full = path.join(turnsDir, entry.name);
          const fst = await fs.lstat(full).catch(() => undefined);
          if (fst && fst.isFile() && !fst.isSymbolicLink()) {
            turnFiles.push({ index: Number(m[1]), file: full, sig: `${entry.name}:${fst.size}:${fst.mtimeMs}` });
          }
        }
      }
    } catch { /* ignore */ }

    // 仅保留最新 8 个 turn 文件，避免超大历史目录消耗内存。
    turnFiles.sort((a, b) => b.index - a.index);
    const recentTurns = turnFiles.slice(0, 8);
    const sig = `${metaStat.size}:${metaStat.mtimeMs}|${recentTurns.map(t => t.sig).join(',')}`;
    const cached = this.sessionCache.get(folder);
    if (cached && cached.sig === sig) return cached.info;

    const meta = await readJsonDoc(metaPath);
    if (meta && meta.sessionId !== undefined && meta.sessionId !== sid) return undefined;
    const turns = new Map<string, Record<string, unknown>>();
    for (const tf of recentTurns) {
      const doc = await readJsonDoc(tf.file);
      const tid = nonBlank(doc?.turnId);
      if (doc && tid) turns.set(tid, doc);
    }
    const info: SessionFolderInfo = {
      folder,
      sid,
      cwd: nonBlank(meta?.workspacePath) ?? '',
      meta,
      turns
    };
    this.sessionCache.set(folder, { sig, info });
    return info;
  }
}
