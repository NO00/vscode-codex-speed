import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MonitorOptions, Phase, Sample, Session } from '../types';
import type { QuotaSnapshot, QuotaWindow } from '../metrics/types';
import { asObject, parseTimeMs, SourcePollResult, SourceProvider } from './types';

const UUID_DB_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db$/i;
const STEP_USER_INPUT = 14;
const STEP_PLANNER_RESPONSE = 15;
const STATUS_DONE = 3;
const OPEN_STATUSES = new Set([1, 2, 8, 9, 11]);
const FAILED_STATUSES = new Set([6, 7, 12]);
const MAX_TOKENS = 10_000_000;
const MAX_FULL_GEN_BYTES = 1024 * 1024; // 1 MiB
const MAX_SKIM_READS = 512;
const MAX_SKIM_STEPS = 65536;
const MAX_SKIM_NAME = 256;
const COPIED_HISTORY_MS = 2000;
const MAX_TRACKED_DBS = 512;
const IDLE_WAL_POLL_MS = 5000;
const AGY_MIN_VERSION: readonly [number, number, number] = [1, 1, 11];
const AGY_POLL_INTERVAL_MS = 300_000;

interface ProtoField {
  number: number;
  wire: number;
  varint: bigint;
  start: number;
  length: number;
}

/** 轻量级无依赖 Protobuf Wire 解析器，对齐上游 linux/core/src/antigravity.cpp。 */
class ProtoView {
  readonly fields: ProtoField[] = [];

  constructor(readonly data: Uint8Array) {
    let pos = 0;
    while (pos < data.length) {
      const [key, nextPos] = readVarint(data, pos);
      pos = nextPos;
      const number = Number(key >> 3n);
      const wire = Number(key & 7n);
      if (number === 0) throw new Error('field number 0');
      if (wire === 0) {
        const [val, after] = readVarint(data, pos);
        this.fields.push({ number, wire, varint: val, start: pos, length: after - pos });
        pos = after;
      } else if (wire === 1 || wire === 5) {
        const size = wire === 1 ? 8 : 4;
        if (pos + size > data.length) throw new Error('truncated fixed field');
        this.fields.push({ number, wire, varint: 0n, start: pos, length: size });
        pos += size;
      } else if (wire === 2) {
        const [lenBig, afterLen] = readVarint(data, pos);
        const len = Number(lenBig);
        if (!Number.isSafeInteger(len) || len < 0 || afterLen + len > data.length) throw new Error('truncated length field');
        this.fields.push({ number, wire, varint: lenBig, start: afterLen, length: len });
        pos = afterLen + len;
      } else {
        throw new Error('unsupported wire type');
      }
    }
  }

  private last(num: number, wire: number): ProtoField | undefined {
    for (let i = this.fields.length - 1; i >= 0; i--) {
      const f = this.fields[i]!;
      if (f.number === num && f.wire === wire) return f;
    }
    return undefined;
  }

  private first(num: number, wire: number): ProtoField | undefined {
    return this.fields.find(f => f.number === num && f.wire === wire);
  }

  uint(num: number): number {
    const f = this.last(num, 0);
    return f ? Number(f.varint) : 0;
  }

  str(num: number, firstOnly = false): string {
    const f = firstOnly ? this.first(num, 2) : this.last(num, 2);
    if (!f || f.length === 0) return '';
    return Buffer.from(this.data.subarray(f.start, f.start + f.length)).toString('utf8');
  }

  strings(num: number): string[] {
    const out: string[] = [];
    for (const f of this.fields) {
      if (f.number === num && f.wire === 2 && f.length > 0) {
        out.push(Buffer.from(this.data.subarray(f.start, f.start + f.length)).toString('utf8'));
      }
    }
    return out;
  }

  message(num: number, firstOnly = false): ProtoView | undefined {
    const f = firstOnly ? this.first(num, 2) : this.last(num, 2);
    if (!f) return undefined;
    return new ProtoView(this.data.subarray(f.start, f.start + f.length));
  }

  timestamp(num: number): number | undefined {
    const t = this.message(num);
    if (!t) return undefined;
    const sec = t.uint(1);
    const nanos = t.uint(2);
    if (!Number.isSafeInteger(sec) || sec <= 0) return undefined;
    const frac = nanos >= 0 && nanos <= 999_999_999 ? Math.trunc(nanos / 1_000_000) : 0;
    return sec * 1000 + frac;
  }

  repeatedUint(num: number): number[] {
    const out: number[] = [];
    for (const f of this.fields) {
      if (f.number !== num) continue;
      if (f.wire === 0) {
        out.push(Number(f.varint));
      } else if (f.wire === 2) {
        const sub = this.data.subarray(f.start, f.start + f.length);
        let p = 0;
        while (p < sub.length) {
          const [v, next] = readVarint(sub, p);
          out.push(Number(v));
          p = next;
        }
      }
    }
    return out;
  }
}

function readVarint(bytes: Uint8Array, start: number): [bigint, number] {
  let value = 0n;
  let pos = start;
  for (let shift = 0n; shift < 70n; shift += 7n) {
    if (pos >= bytes.length) throw new Error('truncated varint');
    const b = bytes[pos++]!;
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [value, pos];
  }
  throw new Error('varint too long');
}

export interface DecodedStep {
  createdMs?: number;
  viewableMs?: number;
  finishedGeneratingMs?: number;
  completedMs?: number;
  lastChunkMs?: number;
  startedMs?: number;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    thinking: number;
    response: number;
    key?: string;
  };
}

export interface DecodedGeneration {
  idx: number;
  responseModel?: string;
  label?: string;
  model?: string;
  effort?: string;
  stepIndices: Set<number>;
}

/** 上游 #78：识别 Gemini 4 Neon / Hydrogen 等模型的 Extra / xhigh 及标准思考强度。 */
export function parseAntigravityEffort(modelOrLabel: string | undefined): string | undefined {
  if (!modelOrLabel) return undefined;
  const trimmed = modelOrLabel.trim();
  const lower = trimmed.toLowerCase();
  for (const [suffix, effort] of [
    ['-extra-low', 'low'],
    ['-xhigh', 'xhigh'],
    ['-extra', 'xhigh'],
    ['-low', 'low'],
    ['-medium', 'medium'],
    ['-high', 'high'],
    ['-max', 'max']
  ] as const) {
    if (lower.endsWith(suffix)) return effort;
  }
  for (const [word, effort] of [
    ['(xhigh)', 'xhigh'],
    ['(extra)', 'xhigh'],
    ['(low)', 'low'],
    ['(medium)', 'medium'],
    ['(high)', 'high'],
    ['(max)', 'max']
  ] as const) {
    if (lower.includes(word)) return effort;
  }
  return undefined;
}

const ANTIGRAVITY_BASE_MODELS: readonly { id: string; labelPrefixes: readonly string[] }[] = [
  { id: 'gemini-4-neon', labelPrefixes: ['gemini 4 neon', 'orchestrator (neon)'] },
  { id: 'gemini-helium', labelPrefixes: ['gemini helium'] },
  { id: 'gemini-4-hydrogen', labelPrefixes: ['gemini 4 hydrogen'] },
  { id: 'gemini-4-carbon', labelPrefixes: ['gemini 4 carbon'] },
  { id: 'gemini-4-argon', labelPrefixes: ['gemini 4 argon'] },
  { id: 'gemini-3.8-flash', labelPrefixes: ['gemini 3.8 flash'] },
  { id: 'claude-sonnet-5-5', labelPrefixes: ['claude sonnet 5.5'] },
  { id: 'claude-opus-5-5', labelPrefixes: ['claude opus 5.5'] },
  { id: 'claude-fable-5-2', labelPrefixes: ['claude fable 5.2'] },
  { id: 'claude-mythos-5-2', labelPrefixes: ['claude mythos 5.2'] },
  { id: 'claude-haiku-5-5', labelPrefixes: ['claude haiku 5.5'] }
];

const ANTIGRAVITY_MODEL_SUFFIXES: readonly string[] = [
  '-extra-low', '-xhigh', '-extra', '-low', '-medium', '-high', '-max', '-tiered', '-control'
];

/** 判断后缀串是否完全由已知思考强度 / -tiered / -control 修饰后缀组成（支持 -tiered-xhigh 等组合）。 */
function isKnownAntigravitySuffixes(rest: string): boolean {
  let remaining = rest;
  while (remaining.length > 0) {
    const matched = ANTIGRAVITY_MODEL_SUFFIXES.find(suffix => remaining.endsWith(suffix));
    if (!matched) return false;
    remaining = remaining.slice(0, remaining.length - matched.length);
  }
  return true;
}

/** 从 Antigravity 展示标签（如 "Gemini 4 Neon (High)" / "Claude Sonnet 5.5 (High)"）反推出标准模型 ID。 */
function baseModelFromLabel(label?: string): string | undefined {
  if (!label) return undefined;
  const lower = label.trim().toLowerCase();
  if (!lower) return undefined;
  for (const entry of ANTIGRAVITY_BASE_MODELS) {
    for (const prefix of entry.labelPrefixes) {
      if (lower === prefix || lower.startsWith(`${prefix} (`)) return entry.id;
    }
  }
  return undefined;
}

/** 规范化 Antigravity 响应模型名，供价格表与展示使用（兼容 Extra / xhigh / -tiered / -control / Claude 强度后缀及展示标签）。 */
export function normalizeAntigravityModel(responseModel?: string, label?: string): string | undefined {
  const raw = (responseModel && responseModel.trim()) || undefined;
  const labelBase = baseModelFromLabel(label);
  if (!raw) return labelBase ?? ((label && label.trim()) || undefined);

  const lower = raw.toLowerCase();
  for (const entry of ANTIGRAVITY_BASE_MODELS) {
    if (lower === entry.id) return entry.id;
    if (lower.startsWith(`${entry.id}-`)) {
      const rest = lower.slice(entry.id.length);
      // 仅对已知思考强度 / -tiered / -control 组合后缀，或展示标签明确确认同一基础模型时归一（避免误改 -fast 等独立计费档位）。
      if (isKnownAntigravitySuffixes(rest) || (labelBase === entry.id && rest !== '-fast' && rest !== '-ultrafast')) {
        return entry.id;
      }
    }
  }
  return raw;
}

/** 解码 steps.metadata protobuf。 */
export function decodeAntigravityStep(blob: Uint8Array): DecodedStep {
  const m = new ProtoView(blob);
  const step: DecodedStep = {
    createdMs: m.timestamp(1),
    viewableMs: m.timestamp(6),
    finishedGeneratingMs: m.timestamp(7),
    completedMs: m.timestamp(8),
    lastChunkMs: m.timestamp(22),
    startedMs: m.timestamp(32)
  };
  const stats = m.message(9);
  if (stats) {
    const input = stats.uint(2);
    const output = stats.uint(3);
    const cacheRead = stats.uint(5);
    const thinking = stats.uint(9);
    const response = stats.uint(10);
    if ([input, output, cacheRead, thinking, response].some(v => v < 0 || v > MAX_TOKENS)) {
      throw new Error('implausible token count');
    }
    const key = stats.str(11) || stats.str(7) || undefined;
    step.usage = { input, output, cacheRead, thinking, response, key };
  }
  return step;
}

/** 解码 ≤ 1 MiB 的 gen_metadata.data protobuf。 */
export function decodeAntigravityGeneration(idx: number, blob: Uint8Array): DecodedGeneration {
  const m = new ProtoView(blob);
  const chat = m.message(1);
  const responseModel = chat?.str(19) || undefined;
  const label = chat?.str(21) || undefined;
  const stepIndices = new Set<number>(m.repeatedUint(2));
  return {
    idx,
    responseModel,
    label,
    model: normalizeAntigravityModel(responseModel, label),
    effort: parseAntigravityEffort(responseModel) ?? parseAntigravityEffort(label),
    stepIndices
  };
}

/**
 * 上游 #77 修复：对超过 1 MiB 的 gen_metadata.data 行进行增量切片略读（不将整个大 blob 载入内存），
 * 仅跳过巨型 prompt 字段并提取 stepIndices（字段 2）与 responseModel/label（字段 1.19 / 1.21）。
 */
export function skimAntigravityGeneration(
  idx: number,
  length: number,
  readSlice: (offset: number, count: number) => Uint8Array
): DecodedGeneration {
  let reads = 0;
  const take = (offset: number, count: number): Uint8Array => {
    if (++reads > MAX_SKIM_READS) throw new Error('too many fields to skim');
    const bytes = readSlice(offset, count);
    if (bytes.length !== count) throw new Error('short read');
    return bytes;
  };
  const nextField = (position: number, end: number): { number: number; wire: number; varint: bigint; start: number; end: number } => {
    const head = take(position, Math.min(20, end - position));
    const [key, i1] = readVarint(head, 0);
    const number = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (number === 0) throw new Error('field number 0');
    if (wire === 0) {
      const [val, i2] = readVarint(head, i1);
      return { number, wire, varint: val, start: position + i2, end: position + i2 };
    }
    if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      const start = position + i1;
      if (size > end - start) throw new Error('truncated fixed field');
      return { number, wire, varint: 0n, start, end: start + size };
    }
    if (wire === 2) {
      const [sizeBig, i2] = readVarint(head, i1);
      const size = Number(sizeBig);
      const start = position + i2;
      if (!Number.isSafeInteger(size) || size < 0 || size > end - start) throw new Error('truncated length field');
      return { number, wire, varint: sizeBig, start, end: start + size };
    }
    throw new Error('unsupported wire type');
  };

  const stepIndices = new Set<number>();
  let responseModel: string | undefined;
  let label: string | undefined;

  for (let at = 0; at < length;) {
    const f = nextField(at, length);
    at = f.end;
    if (f.number === 2 && f.wire === 0) {
      stepIndices.add(Number(f.varint));
    } else if (f.number === 2 && f.wire === 2) {
      const span = f.end - f.start;
      if (span > MAX_SKIM_STEPS) throw new Error('step indices too long');
      if (span > 0) {
        const packed = take(f.start, span);
        for (let p = 0; p < packed.length;) {
          const [v, np] = readVarint(packed, p);
          stepIndices.add(Number(v));
          p = np;
        }
      }
    } else if (f.number === 1 && f.wire === 2) {
      responseModel = undefined;
      label = undefined;
      for (let sub = f.start; sub < f.end;) {
        const inner = nextField(sub, f.end);
        sub = inner.end;
        if (inner.wire !== 2 || (inner.number !== 19 && inner.number !== 21)) continue;
        const size = inner.end - inner.start;
        if (size > 0 && size <= MAX_SKIM_NAME) {
          const text = Buffer.from(take(inner.start, size)).toString('utf8');
          if (inner.number === 19) responseModel = text || undefined;
          else label = text || undefined;
        }
      }
    }
  }

  return {
    idx,
    responseModel,
    label,
    model: normalizeAntigravityModel(responseModel, label),
    effort: parseAntigravityEffort(responseModel) ?? parseAntigravityEffort(label),
    stepIndices
  };
}

interface DecodedExecutor {
  idx: number;
  model?: string;
  terminationReason: number;
  lastStepIdx: number;
}

function decodeExecutor(idx: number, blob: Uint8Array): DecodedExecutor {
  try {
    const m = new ProtoView(blob);
    const model = m.message(10)?.message(1)?.str(28) || undefined;
    return {
      idx,
      model: normalizeAntigravityModel(model, undefined),
      terminationReason: m.uint(1),
      lastStepIdx: m.uint(3)
    };
  } catch {
    return { idx, terminationReason: 0, lastStepIdx: 0 };
  }
}

function executorCovering(executors: DecodedExecutor[], stepIdx: number): DecodedExecutor | undefined {
  let best: DecodedExecutor | undefined;
  for (const ex of executors) {
    if (ex.lastStepIdx >= stepIdx && (!best || ex.lastStepIdx < best.lastStepIdx || (ex.lastStepIdx === best.lastStepIdx && ex.idx < best.idx))) {
      best = ex;
    }
  }
  return best;
}

function decodeTrajectoryMeta(blob: Uint8Array): { cwd: string; createdMs?: number } {
  try {
    const m = new ProtoView(blob);
    const uris = m.strings(7);
    const rawUri = uris[0] || m.message(1, true)?.str(1) || '';
    const cwd = uriToPath(rawUri);
    return { cwd, createdMs: m.timestamp(2) };
  } catch {
    return { cwd: '' };
  }
}

function uriToPath(uri: string): string {
  if (!uri) return '';
  if (uri.startsWith('file:///')) {
    try {
      const decoded = decodeURIComponent(uri.slice(7));
      return /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded;
    } catch { return uri; }
  }
  return uri;
}

/** 兼容 Antigravity 2.32.1 语言服务器改名（language_server_* 与 language_server）以及 #90 T3 Code 的 antigravity acp 进程。 */
export function isAntigravityLanguageServer(executable: string, args: string[], windows = process.platform === 'win32'): boolean {
  const normalized = executable.replace(/\\/g, '/');
  let name = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (windows) {
    name = name.toLowerCase();
    if (name.endsWith('.exe')) name = name.slice(0, -4);
  }
  if (name === 'antigravity') return args[0] === 'acp';
  if (!name.startsWith('language_server_') && name !== 'language_server') return false;
  if (['/Antigravity.app/', '/Antigravity IDE.app/', '/Gemini.app/'].some(app => normalized.includes(app))) return true;
  const hasAppDataDir = args.some(a => a === '--app_data_dir' || a.startsWith('--app_data_dir='));
  return hasAppDataDir && args.some(a => a.toLowerCase().includes('antigravity'));
}

/** 解析 agy --version 输出，检查是否满足 >= 1.1.11。 */
export function parseAgyVersion(text: string): [number, number, number] | undefined {
  const m = /^\s*(\d+)\.(\d+)\.(\d+)\s*$/.exec(text);
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isAgyVersionSupported(text: string): boolean {
  const v = parseAgyVersion(text);
  if (!v) return false;
  for (let i = 0; i < 3; i++) {
    if (v[i]! > AGY_MIN_VERSION[i]!) return true;
    if (v[i]! < AGY_MIN_VERSION[i]!) return false;
  }
  return true;
}

function bucketKind(bucket: Record<string, unknown>, snake: boolean): 'fiveHour' | 'sevenDay' | undefined {
  const win = typeof bucket.window === 'string' ? bucket.window : '';
  const id = typeof (bucket.bucketId ?? (snake ? bucket.id : undefined)) === 'string' ? String(bucket.bucketId ?? bucket.id) : '';
  const name = typeof (bucket.displayName ?? (snake ? bucket.name : undefined)) === 'string' ? String(bucket.displayName ?? bucket.name) : '';
  const joined = `${win} ${id} ${name}`.toLowerCase().replace(/_/g, '-');
  if (['weekly', 'week', '7d'].some(w => joined.includes(w))) return 'sevenDay';
  if (['5h', '5-hour', 'five-hour', 'five hour', 'session'].some(w => joined.includes(w))) return 'fiveHour';
  return undefined;
}

function remainingFraction(bucket: Record<string, unknown>, snake: boolean): number | undefined {
  const direct = bucket.remainingFraction ?? (snake ? bucket.remaining_fraction : undefined);
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
  const directObj = asObject(direct);
  if (directObj?.case === 'remainingFraction' && typeof directObj.value === 'number' && Number.isFinite(directObj.value)) {
    return directObj.value;
  }
  const nested = asObject(bucket.remaining);
  if (nested && typeof nested.remainingFraction === 'number' && Number.isFinite(nested.remainingFraction)) {
    return nested.remainingFraction;
  }
  return undefined;
}

function groupDisplayName(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  const folded = trimmed.toLowerCase();
  if (folded.includes('gemini') && folded.includes('argon')) return 'Gemini Argon';
  if (folded.includes('gemini')) return 'Gemini';
  if (['claude', 'gpt', 'third'].some(w => folded.includes(w))) return 'Claude/GPT';
  return trimmed;
}

/** 上游 QUOTAS 9.4 (#86)：从 bucketId/id 推断空名称分组的展示名。 */
function bucketIdName(bucket: Record<string, unknown>, snake: boolean): string | undefined {
  const raw = bucket.bucketId ?? (snake ? bucket.id : undefined);
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const folded = raw.trim().toLowerCase();
  if (folded.startsWith('gemini')) return 'Gemini';
  if (folded.startsWith('3p')) return 'Claude/GPT';
  return undefined;
}

function buildBucketWindow(bucket: Record<string, unknown>, useSnake: boolean, groupName?: string): QuotaWindow | undefined {
  if (bucket.disabled === true) return undefined;
  const kind = bucketKind(bucket, useSnake);
  const rem = remainingFraction(bucket, useSnake);
  if (!kind || rem === undefined) return undefined;
  const resetsAt = parseTimeMs(bucket.resetTime ?? (useSnake ? bucket.reset_time : undefined));
  const baseLabel = kind === 'fiveHour' ? '5h' : '7d';
  return {
    kind,
    label: groupName ? `${groupName} ${baseLabel}` : undefined,
    minutes: kind === 'fiveHour' ? 300 : 10080,
    usedPercent: (1 - rem) * 100,
    resetsAt
  };
}

/** 解析 Antigravity 语言服务器汇总或 agy 用量报告的额度窗口（支持 camelCase、snake_case、空名称分组与顶层 buckets，#86）。 */
export function parseAntigravitySummaryWindows(body: Record<string, unknown>, snake = false): QuotaWindow[] {
  const nested = asObject(body.response);
  const root = nested ?? body;
  const useSnake = snake && !nested;
  const groups = Array.isArray(root.groups) ? root.groups : [];
  const out: QuotaWindow[] = [];
  for (const rawGroup of groups) {
    const group = asObject(rawGroup);
    if (!group) continue;
    const rawName = group.displayName ?? (useSnake ? group.name : undefined);
    const blankName = typeof rawName !== 'string' || !rawName.trim();
    const gName = blankName ? undefined : groupDisplayName(rawName);
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const rawBucket of buckets) {
      const bucket = asObject(rawBucket);
      if (!bucket) continue;
      const win = buildBucketWindow(bucket, useSnake, blankName ? bucketIdName(bucket, useSnake) : gName);
      if (win) out.push(win);
    }
  }
  // #86：兼容顶层 buckets，按 bucketId 推断分组名，不覆盖 groups 中已给出的同类窗口。
  const rootBuckets = Array.isArray(root.buckets) ? root.buckets : [];
  for (const rawBucket of rootBuckets) {
    const bucket = asObject(rawBucket);
    if (!bucket) continue;
    const inferred = bucketIdName(bucket, useSnake);
    if (!inferred) continue;
    const win = buildBucketWindow(bucket, useSnake, inferred);
    if (!win) continue;
    const exists = out.some(item => item.kind === win.kind && item.label === win.label);
    if (!exists) out.push(win);
  }
  return out;
}

const QUOTA_RETAIN_MS = 24 * 3600 * 1000;

/** 上游 #86：后续成功响应漏掉某个额度窗口时，保留旧值直到重置时间或 24 小时后过期。 */
export function mergeAntigravityQuotaWindows(
  previous: { window: QuotaWindow; seenAt: number }[],
  next: QuotaWindow[],
  now: number
): { window: QuotaWindow; seenAt: number }[] {
  const keyOf = (w: QuotaWindow): string => `${w.label ?? ''}|${w.kind}`;
  const nextByKey = new Map<string, QuotaWindow>();
  for (const w of next) nextByKey.set(keyOf(w), w);
  const result: { window: QuotaWindow; seenAt: number }[] = [];
  const placed = new Set<string>();
  for (const prev of previous) {
    const key = keyOf(prev.window);
    const updated = nextByKey.get(key);
    if (updated) {
      result.push({ window: updated, seenAt: now });
      placed.add(key);
      continue;
    }
    const resetPassed = prev.window.resetsAt !== undefined && now >= prev.window.resetsAt;
    const expired = now - prev.seenAt >= QUOTA_RETAIN_MS;
    if (!resetPassed && !expired) {
      result.push(prev);
      placed.add(key);
    }
  }
  for (const w of next) {
    const key = keyOf(w);
    if (!placed.has(key)) {
      result.push({ window: w, seenAt: now });
      placed.add(key);
    }
  }
  return result;
}

/** 解析 `agy -p /usage --output-format json` 报告输出，不读取任何登录凭证。 */
export function parseAgyUsageReport(output: string, now = Date.now()): QuotaSnapshot | undefined {
  let root: Record<string, unknown> | undefined;
  try { root = asObject(JSON.parse(output)); } catch { return undefined; }
  if (!root || root.status !== 'SUCCESS') return undefined;
  const command = asObject(root.command);
  const data = asObject(command?.data);
  if (!command || command.name !== 'usage' || !data) return undefined;
  const windows = parseAntigravitySummaryWindows(data, true);
  if (!windows.length) return undefined;
  return { observed: now, plan: 'Antigravity', windows };
}

function expandHomePath(raw: string, home: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return home;
  if (/^~[\\/]/.test(trimmed)) return path.resolve(home, trimmed.slice(2));
  return trimmed;
}

/** 解析 T3 Code 根目录（#90）：读取 T3CODE_HOME（展开 ~ 且仅接受绝对路径），缺省为 ~/.t3。 */
export function resolveT3CodeHome(env = process.env, home = os.homedir()): string | undefined {
  const raw = env.T3CODE_HOME?.trim();
  if (!raw) return path.join(home, '.t3');
  const expanded = expandHomePath(raw, home);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : undefined;
}

/** 解析 Orca 数据根目录（#105/#108）：Windows 取 APPDATA，macOS 取 Library/Application Support，Linux 取 XDG_CONFIG_HOME 或 ~/.config。 */
export function resolveOrcaDataDir(env = process.env, home = os.homedir(), platform = process.platform): string {
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim();
    return appData ? path.normalize(appData) : path.join(home, 'AppData', 'Roaming');
  }
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support');
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg && path.isAbsolute(xdg) ? path.normalize(xdg) : path.join(home, '.config');
}

/** 解析 Antigravity 三个官方存储目录（显式排除 *-backup 备份目录）。 */
export function resolveAntigravityStores(home = os.homedir()): string[] {
  const base = path.join(home, '.gemini');
  return [
    path.join(base, 'antigravity-cli'),
    path.join(base, 'antigravity'),
    path.join(base, 'antigravity-ide')
  ];
}

async function listPlainSubfolders(root: string): Promise<string[]> {
  let entries;
  try {
    const st = await fs.lstat(root);
    if (!st.isDirectory() || st.isSymbolicLink()) return [];
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch { return []; }
  return entries
    .filter(e => e.isDirectory() && !e.isSymbolicLink())
    .map(e => e.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function hasConversationsDir(store: string): Promise<boolean> {
  if (path.basename(store).toLowerCase().endsWith('-backup')) return false;
  try {
    const st = await fs.lstat(path.join(store, 'conversations'));
    return st.isDirectory() && !st.isSymbolicLink();
  } catch { return false; }
}

/** 自动发现原生 Antigravity、T3 Code（#90）与 Orca（#105/#108）的全部存储目录。 */
export async function discoverAntigravityStores(
  home = os.homedir(),
  env = process.env,
  platform = process.platform
): Promise<string[]> {
  const stores = [...resolveAntigravityStores(home)];
  const seen = new Set(stores.map(s => path.normalize(s).toLowerCase()));
  const pushIfValid = async (candidate: string): Promise<void> => {
    const norm = path.normalize(candidate).toLowerCase();
    if (seen.has(norm)) return;
    if (await hasConversationsDir(candidate)) {
      seen.add(norm);
      stores.push(candidate);
    }
  };
  const t3 = resolveT3CodeHome(env, home);
  if (t3) {
    const providers = path.join(t3, 'userdata', 'providers', 'antigravity');
    for (const instance of await listPlainSubfolders(providers)) {
      await pushIfValid(path.join(providers, instance, 'antigravity-acp'));
    }
  }
  const orcaSessions = path.join(resolveOrcaDataDir(env, home, platform), 'orca', 'agy-sessions');
  const geminiSessions = path.join(home, '.gemini', 'sessions');
  for (const root of [orcaSessions, geminiSessions]) {
    for (const slot of await listPlainSubfolders(root)) {
      await pushIfValid(path.join(root, slot));
    }
  }
  return stores;
}

interface SqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
}
interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}
type DatabaseCtor = new (location: string, options?: { readOnly?: boolean; open?: boolean }) => SqliteDatabase;

let cachedSqliteCtor: DatabaseCtor | null | undefined;
function loadNodeSqlite(): DatabaseCtor | null {
  if (cachedSqliteCtor !== undefined) return cachedSqliteCtor;
  try {
    // 动态加载 Node 22.5+ 内置 node:sqlite，旧版宿主安全降级不报错。
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('node:sqlite') as { DatabaseSync?: DatabaseCtor };
    cachedSqliteCtor = mod.DatabaseSync ?? null;
  } catch {
    cachedSqliteCtor = null;
  }
  return cachedSqliteCtor;
}

/** 单个 Antigravity 数据库的增量游标状态，避免重读几十 MB 历史且免疫 Windows NTFS open-WAL lstat 缓存延迟。 */
interface TrackedAntigravityDb {
  file: string;
  convId: string;
  sig: string;
  dbSize: number;
  cwd: string;
  createdMs?: number;
  trajectoryFound: boolean;
  stepCursor: number;
  genCursor: number;
  execCursor: number;
  openSteps: Set<number>;
  stepModels: Map<number, string>;
  executors: DecodedExecutor[];
  fallbackModel: string;
  latestModel: string;
  lastEvent: number;
  lastPollAt: number;
  latestStep?: { idx: number; stepType: number; status: number; step: DecodedStep };
  samplesByKey: Map<string, { idx: number; sample: Sample }>;
}

function createTrackedDb(dbPath: string): TrackedAntigravityDb {
  return {
    file: dbPath,
    convId: path.basename(dbPath).replace(/\.db$/i, ''),
    sig: '',
    dbSize: 0,
    cwd: '',
    trajectoryFound: false,
    stepCursor: -1,
    genCursor: -1,
    execCursor: -1,
    openSteps: new Set<number>(),
    stepModels: new Map<number, string>(),
    executors: [],
    fallbackModel: '未知模型',
    latestModel: '未知模型',
    lastEvent: 0,
    lastPollAt: 0,
    samplesByKey: new Map()
  };
}

/** 增量读取单个 Antigravity SQLite 数据库（仅拉取新增游标行与仍处于 open 状态的步骤），读完立即关闭句柄。 */
function pollAntigravityDbIncremental(state: TrackedAntigravityDb, now: number): Session | undefined {
  const DatabaseSync = loadNodeSqlite();
  if (!DatabaseSync) return undefined;
  let db: SqliteDatabase | undefined;
  try {
    db = new DatabaseSync(state.file, { readOnly: true });

    if (!state.trajectoryFound) {
      try {
        const metaRow = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
        if (metaRow?.data instanceof Uint8Array) {
          const meta = decodeTrajectoryMeta(metaRow.data);
          state.cwd = meta.cwd;
          state.createdMs = meta.createdMs;
          if (meta.createdMs !== undefined) state.lastEvent = Math.max(state.lastEvent, meta.createdMs);
          state.trajectoryFound = true;
        }
      } catch { /* table may not exist */ }
    }

    let modelsUpdated = false;
    try {
      const genRows = db.prepare(
        'SELECT idx, length(data) AS len, size, CASE WHEN COALESCE(size, length(data)) <= ? THEN data ELSE NULL END AS data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC'
      ).all(MAX_FULL_GEN_BYTES, state.genCursor);
      if (genRows.length) {
        const sliceStmt = db.prepare('SELECT substr(data, ?, ?) AS chunk FROM gen_metadata WHERE idx = ?');
        for (const row of genRows) {
          const idx = Number(row.idx);
          if (!Number.isFinite(idx)) continue;
          state.genCursor = Math.max(state.genCursor, idx);
          const len = Number(row.len ?? 0);
          if (len <= 0) continue;
          try {
            let gen: DecodedGeneration;
            if (row.data instanceof Uint8Array) {
              gen = decodeAntigravityGeneration(idx, row.data);
            } else {
              // #77：超过 1 MiB 的大行按偏移增量略读，不将完整 prompt 载入内存。
              gen = skimAntigravityGeneration(idx, len, (offset, count) => {
                const res = sliceStmt.get(offset + 1, count, idx);
                return res?.chunk instanceof Uint8Array ? res.chunk : new Uint8Array(0);
              });
            }
            if (gen.model) {
              for (const stepIdx of gen.stepIndices) state.stepModels.set(stepIdx, gen.model);
              modelsUpdated = true;
            }
          } catch { /* ignore corrupted gen_metadata row */ }
        }
      }
    } catch { /* table may not exist */ }

    try {
      const execRows = db.prepare('SELECT idx, data FROM executor_metadata WHERE idx > ? ORDER BY idx ASC').all(state.execCursor);
      for (const row of execRows) {
        const idx = Number(row.idx);
        if (!Number.isFinite(idx)) continue;
        state.execCursor = Math.max(state.execCursor, idx);
        if (row.data instanceof Uint8Array) {
          const ex = decodeExecutor(idx, row.data);
          state.executors.push(ex);
          if (ex.model) { state.fallbackModel = ex.model; modelsUpdated = true; }
        }
      }
    } catch { /* table may not exist */ }

    // 增量读取新增步骤，并重新读取之前仍处于 open 状态的步骤（最多 64 个）。
    const stepRows = db.prepare('SELECT idx, step_type, status, metadata FROM steps WHERE idx > ? ORDER BY idx ASC').all(state.stepCursor);
    if (state.openSteps.size) {
      const openList = [...state.openSteps].slice(-64);
      const getStep = db.prepare('SELECT idx, step_type, status, metadata FROM steps WHERE idx = ?');
      for (const openIdx of openList) {
        const row = getStep.get(openIdx);
        if (row) stepRows.push(row);
      }
    }
    stepRows.sort((a, b) => Number(a.idx) - Number(b.idx));

    for (const row of stepRows) {
      const idx = Number(row.idx);
      const stepType = Number(row.step_type);
      const status = Number(row.status);
      if (!Number.isFinite(idx)) continue;
      state.stepCursor = Math.max(state.stepCursor, idx);
      if (OPEN_STATUSES.has(status)) {
        state.openSteps.add(idx);
        if (state.openSteps.size > 64) {
          const oldest = state.openSteps.values().next().value;
          if (oldest !== undefined) state.openSteps.delete(oldest);
        }
      } else {
        state.openSteps.delete(idx);
      }
      if (!(row.metadata instanceof Uint8Array)) continue;
      let step: DecodedStep;
      try { step = decodeAntigravityStep(row.metadata); } catch { continue; }
      const times = [step.createdMs, step.viewableMs, step.finishedGeneratingMs, step.completedMs, step.lastChunkMs, step.startedMs].filter((t): t is number => t !== undefined);
      const stepLatest = times.length ? Math.max(...times) : undefined;
      if (state.createdMs !== undefined && step.createdMs !== undefined && step.createdMs < state.createdMs - COPIED_HISTORY_MS) continue;
      if (stepLatest !== undefined) state.lastEvent = Math.max(state.lastEvent, stepLatest);
      if (!state.latestStep || idx >= state.latestStep.idx) state.latestStep = { idx, stepType, status, step };

      if (stepType !== STEP_PLANNER_RESPONSE || OPEN_STATUSES.has(status)) continue;

      const model = state.stepModels.get(idx) ?? executorCovering(state.executors, idx)?.model ?? state.fallbackModel;
      if (model !== '未知模型') state.latestModel = model;

      const u = step.usage;
      if (!u) continue;
      const totalOutput = u.output > 0 ? u.output : u.thinking + u.response;
      const totalInput = u.input + u.cacheRead;
      if (totalInput === 0 && totalOutput === 0) continue;

      const primaryEnd = step.finishedGeneratingMs ?? step.lastChunkMs ?? step.completedMs;
      const end = primaryEnd ?? stepLatest;
      if (end === undefined) continue;
      const failed = FAILED_STATUSES.has(status);
      const start = !failed && primaryEnd !== undefined ? (step.createdMs ?? step.startedMs) : undefined;
      const key = `antigravity:${u.key ?? `${state.convId}:${idx}`}`;
      state.samplesByKey.set(key, {
        idx,
        sample: {
          key,
          start,
          firstContent: start !== undefined ? step.viewableMs : undefined,
          end,
          output: totalOutput,
          input: totalInput,
          inputKnown: true,
          cachedInput: u.cacheRead,
          cacheWriteInput: 0,
          model
        }
      });
    }

    if (modelsUpdated) {
      for (const entry of state.samplesByKey.values()) {
        const resolved = state.stepModels.get(entry.idx) ?? executorCovering(state.executors, entry.idx)?.model ?? state.fallbackModel;
        if (resolved !== '未知模型') {
          entry.sample.model = resolved;
          state.latestModel = resolved;
        }
      }
    }

    return buildAntigravitySession(state, now);
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function buildAntigravitySession(state: TrackedAntigravityDb, now: number): Session {
  // 严格对齐上游 antigravity.cpp Parser::updatePhase：只有覆盖到最新步骤的终止记录才算会话结束。
  let phase: Phase = 'idle';
  let pendingStart: number | undefined;
  let firstContent: number | undefined;
  const ended = !!state.latestStep && state.executors.some(ex => ex.terminationReason !== 0 && ex.lastStepIdx >= state.latestStep!.idx);
  if (state.latestStep && !ended) {
    const { stepType, status, step } = state.latestStep;
    const open = OPEN_STATUSES.has(status);
    if (stepType === STEP_PLANNER_RESPONSE) {
      if (open) {
        phase = 'generating';
        pendingStart = step.createdMs ?? step.startedMs;
        firstContent = step.viewableMs;
      }
    } else if (stepType === STEP_USER_INPUT) {
      if (!FAILED_STATUSES.has(status)) {
        phase = 'generating';
        pendingStart = step.createdMs ?? step.startedMs;
      }
    } else {
      if (open) {
        phase = 'tools';
      } else if (status === STATUS_DONE) {
        phase = 'generating';
        pendingStart = step.completedMs ?? step.createdMs ?? step.startedMs;
      }
    }
  }

  const samples: Sample[] = [];
  const retentionMs = 30 * 86400000;
  for (const [key, entry] of state.samplesByKey) {
    if (entry.sample.end < now - retentionMs) {
      state.samplesByKey.delete(key);
    } else if (entry.sample.end <= now) {
      samples.push(entry.sample);
    }
  }

  return {
    source: 'antigravity',
    file: state.file,
    id: `antigravity:${state.convId}`,
    cwd: state.cwd,
    model: state.latestModel,
    phase,
    pendingStart,
    firstContent,
    lastEvent: state.lastEvent,
    samples
  };
}

/** 从单个 Antigravity SQLite 对话数据库只读解析会话与响应（含 #77 大行略读与 #78 Extra/xhigh 识别）。 */
export function readAntigravityDb(dbPath: string, now: number): Session | undefined {
  return pollAntigravityDbIncremental(createTrackedDb(dbPath), now);
}

function runCommandAsync(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 512 * 1024, windowsHide: true }, (err, stdout) => {
      if (err && !stdout) { resolve(undefined); return; }
      resolve(typeof stdout === 'string' ? stdout : undefined);
    });
  });
}

/** 只读 Antigravity 来源：读取 SQLite 对话数据库（含 #77/#78/#90/#105）并支持 agy 用量报告额度兜底（含 #86 窗口保留）。 */
export class AntigravitySource implements SourceProvider {
  readonly kind = 'antigravity' as const;
  private tracked = new Map<string, TrackedAntigravityDb>();
  private lastScanAt = 0;
  private lastStoreDiscoveryAt = 0;
  private activeStores: string[] = [];
  private cachedSessions: Session[] = [];
  private cachedQuota: QuotaSnapshot | undefined;
  private retainedQuotaWindows: { window: QuotaWindow; seenAt: number }[] = [];
  private lastAgyCheck = 0;
  private agyRunning = false;
  private agySupported: boolean | undefined;
  private disposed = false;

  constructor(
    private readonly customStores?: string[],
    private readonly enableAgyFallback = true
  ) {}

  async poll(options: MonitorOptions, force: boolean, now: number): Promise<SourcePollResult> {
    if (this.disposed) return { sessions: [], readErrors: 0, limited: false };
    if (force || now - this.lastScanAt >= 500) {
      this.lastScanAt = now;
      if (this.customStores) {
        this.activeStores = this.customStores;
      } else if (force || now - this.lastStoreDiscoveryAt >= 5000 || this.activeStores.length === 0) {
        this.lastStoreDiscoveryAt = now;
        this.activeStores = await discoverAntigravityStores();
      }
      await this.scanStores(options, now, force);
    }
    if (this.enableAgyFallback && !this.agyRunning && (force || now - this.lastAgyCheck >= AGY_POLL_INTERVAL_MS)) {
      this.lastAgyCheck = now;
      void this.probeAgyUsage(now);
    }
    return { sessions: this.cachedSessions, quota: this.cachedQuota, readErrors: 0, limited: false };
  }

  dispose(): void {
    this.disposed = true;
    this.tracked.clear();
  }

  private async scanStores(options: MonitorOptions, now: number, force = false): Promise<void> {
    const cutoff = now - Math.max(options.scanDays, 30) * 86400000;
    const candidates: { file: string; mtime: number; activity: number; sig: string; dbSize: number; hasWal: boolean }[] = [];

    for (const store of this.activeStores) {
      // 绝不读取 *-backup 备份目录。
      if (path.basename(store).toLowerCase().endsWith('-backup')) continue;
      const convDir = path.join(store, 'conversations');
      let entries;
      try {
        const st = await fs.lstat(convDir);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        entries = await fs.readdir(convDir, { withFileTypes: true });
      } catch { continue; }
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink() || !UUID_DB_RE.test(entry.name)) continue;
        const full = path.join(convDir, entry.name);
        try {
          const st = await fs.lstat(full);
          const walSt = await fs.lstat(`${full}-wal`).catch(() => undefined);
          const shmSt = await fs.lstat(`${full}-shm`).catch(() => undefined);
          const hasWal = walSt !== undefined;
          const mtime = Math.max(st.mtimeMs, walSt?.mtimeMs ?? 0, shmSt?.mtimeMs ?? 0);
          const prev = this.tracked.get(full);
          const activity = Math.max(mtime, prev?.lastEvent ?? 0);
          if (!hasWal && activity < cutoff && !prev) continue;
          const sig = `${st.size}:${st.mtimeMs}:${walSt?.size ?? 0}:${walSt?.mtimeMs ?? 0}:${shmSt?.mtimeMs ?? 0}`;
          candidates.push({ file: full, mtime, activity, sig, dbSize: st.size, hasWal });
        } catch { /* ignore */ }
      }
    }

    // 优先按真实活动时间（兼容 NTFS 陈旧 mtime）与活跃 WAL 排序，最多保留 MAX_TRACKED_DBS（512）个对话库，
    // 防止超过旧 48 上限时因 NTFS mtime 漂移误淘汰今日对话导致今日峰值与用量突然下降。
    candidates.sort((a, b) => b.activity - a.activity || Number(b.hasWal) - Number(a.hasWal));
    const active = candidates.slice(0, MAX_TRACKED_DBS);
    const keep = new Set(active.map(c => c.file));
    for (const key of this.tracked.keys()) if (!keep.has(key)) this.tracked.delete(key);

    const sessions: Session[] = [];
    for (const item of active) {
      if (this.disposed) break;
      const existing = this.tracked.get(item.file);
      let state = existing;
      if (state && item.dbSize < state.dbSize) {
        // 数据库被截断或替换时重建游标；若本次读取短暂失败则保留旧状态不丢数据。
        state = undefined;
      }
      if (!state) {
        const fresh = createTrackedDb(item.file);
        fresh.sig = item.sig;
        fresh.dbSize = item.dbSize;
        fresh.lastPollAt = now;
        const session = pollAntigravityDbIncremental(fresh, now);
        if (session) {
          this.tracked.set(item.file, fresh);
          sessions.push(session);
        } else if (existing) {
          sessions.push(buildAntigravitySession(existing, now));
        }
        continue;
      }
      // Windows NTFS 对保持打开状态的 -wal 文件不会实时更新 lstat 元数据：
      // 近 10 分钟有活动或存在未完成步骤的库每 500ms 增量轮询；长期空闲的残留 -wal 库按 5s 节流轮询以节省开销。
      const recentlyActive = state.lastEvent >= now - 600_000 || state.openSteps.size > 0;
      const sigChanged = state.sig !== item.sig;
      if (!force && !sigChanged && !recentlyActive) {
        if (!item.hasWal || now - state.lastPollAt < IDLE_WAL_POLL_MS) {
          sessions.push(buildAntigravitySession(state, now));
          continue;
        }
      }
      state.sig = item.sig;
      state.dbSize = item.dbSize;
      state.lastPollAt = now;
      const session = pollAntigravityDbIncremental(state, now);
      if (session) sessions.push(session);
      else sessions.push(buildAntigravitySession(state, now));
    }
    this.cachedSessions = sessions;
  }

  private async probeAgyUsage(now: number): Promise<void> {
    if (this.disposed || this.agyRunning) return;
    this.agyRunning = true;
    try {
      const bin = process.platform === 'win32' ? 'agy.exe' : 'agy';
      const childEnv: NodeJS.ProcessEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
      if (this.agySupported === undefined) {
        const verOut = await runCommandAsync(bin, ['--version'], childEnv, 5000);
        if (!verOut) return; // 失败或超时不缓存，下轮重试
        this.agySupported = isAgyVersionSupported(verOut);
      }
      if (!this.agySupported || this.disposed) return;
      const out = await runCommandAsync(bin, ['-p', '/usage', '--output-format', 'json', '--print-timeout', '30s'], childEnv, 35000);
      if (out && !this.disposed) {
        const snap = parseAgyUsageReport(out, now);
        if (snap) {
          this.retainedQuotaWindows = mergeAntigravityQuotaWindows(this.retainedQuotaWindows, snap.windows, now);
          this.cachedQuota = {
            observed: now,
            plan: snap.plan,
            windows: this.retainedQuotaWindows.map(entry => entry.window)
          };
        }
      }
    } catch {
      // agy 不存在或未登录时静默跳过。
    } finally {
      this.agyRunning = false;
    }
  }
}
