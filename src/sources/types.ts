import fs from 'node:fs/promises';
import type { MonitorOptions, Session } from '../types';
import type { QuotaSnapshot } from '../metrics/types';

/** 插件支持的所有 Agent 日志来源标识。 */
export type SourceKind = 'codex' | 'codebuddy' | 'openbitfun' | 'claude' | 'antigravity' | 'qoder' | 'commandcode';

/** 状态栏与提示中使用的简短来源展示名。 */
export function sourceDisplayName(kind: SourceKind): string {
  switch (kind) {
    case 'codex': return 'Codex';
    case 'claude': return 'Claude';
    case 'antigravity': return 'Antigravity';
    case 'qoder': return 'Qoder';
    case 'codebuddy': return 'CodeBuddy';
    case 'openbitfun': return 'OpenBitFun';
    case 'commandcode': return 'Command Code';
  }
}

/** 可选来源开关，默认全部自动探测（缺少对应目录时静默跳过）。 */
export interface SourceToggles {
  codebuddy: boolean;
  openbitfun: boolean;
  claude: boolean;
  antigravity: boolean;
  qoder: boolean;
  commandcode?: boolean;
}

/** 单次来源轮询结果；只返回元数据、计数与可选账户额度。 */
export interface SourcePollResult {
  sessions: Session[];
  quota?: QuotaSnapshot;
  readErrors: number;
  limited: boolean;
}

/** 统一只读来源提供者接口；缺失本地目录时必须静默返回空列表而不报错。 */
export interface SourceProvider {
  readonly kind: SourceKind;
  poll(options: MonitorOptions, force: boolean, now: number): Promise<SourcePollResult>;
  dispose(): void;
}

/** 通用有界 JSONL 增量行解析接口，供各 JSONL 来源复用。 */
export interface LineSessionParser extends Session {
  consume(line: string): void;
  seedMetadata?(line: string): void;
}

const CHUNK = 256 * 1024;
const MAX_LINE = 2 * 1024 * 1024;
const INITIAL_TAIL = 8 * 1024 * 1024;
const POLL_BUDGET = 4 * 1024 * 1024;

/** 通用有界 JSONL 增量读取器，支持多字节半行、截断重建与原子替换。 */
export class JsonlTailer<T extends LineSessionParser> {
  parser: T;
  private offset = 0;
  private identity = '';
  private pending = Buffer.alloc(0);
  private skipping = false;
  private initialEnd = 0;

  constructor(readonly file: string, private readonly createParser: (file: string) => T) {
    this.parser = createParser(file);
  }

  async poll(): Promise<boolean> {
    const handle = await fs.open(this.file, 'r');
    try {
      const stat = await handle.stat();
      const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
      if (identity !== this.identity || stat.size < this.offset) {
        this.identity = identity;
        this.offset = 0;
        this.pending = Buffer.alloc(0);
        this.skipping = false;
        this.parser = this.createParser(this.file);
        this.initialEnd = stat.size;
        if (stat.size > INITIAL_TAIL) {
          if (this.parser.seedMetadata) {
            const head = Buffer.alloc(65536);
            const read = await handle.read(head, 0, head.length, 0);
            const lines = head.subarray(0, read.bytesRead).toString('utf8').split('\n');
            for (const line of lines.slice(0, -1)) this.parser.seedMetadata(line);
          }
          this.offset = stat.size - INITIAL_TAIL;
          this.skipping = true;
        }
      }
      const limit = Math.min(stat.size, this.offset + (this.offset < this.initialEnd ? INITIAL_TAIL : POLL_BUDGET));
      while (this.offset < limit) {
        const chunk = Buffer.alloc(Math.min(CHUNK, limit - this.offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, this.offset);
        if (bytesRead === 0) break;
        this.offset += bytesRead;
        this.consume(chunk.subarray(0, bytesRead));
      }
      return this.offset >= stat.size;
    } finally {
      await handle.close();
    }
  }

  private consume(chunk: Buffer): void {
    let start = 0;
    for (let index = 0; index < chunk.length; index++) {
      if (chunk[index] !== 10) continue;
      const segment = chunk.subarray(start, index);
      if (!this.skipping && this.pending.length + segment.length <= MAX_LINE) {
        const line = this.pending.length ? Buffer.concat([this.pending, segment]) : segment;
        this.parser.consume(line.toString('utf8'));
      }
      this.pending = Buffer.alloc(0);
      this.skipping = false;
      start = index + 1;
    }
    if (start < chunk.length && !this.skipping) {
      const rest = chunk.subarray(start);
      if (this.pending.length + rest.length > MAX_LINE) {
        this.pending = Buffer.alloc(0);
        this.skipping = true;
      } else {
        this.pending = Buffer.concat([this.pending, rest]);
      }
    }
  }
}

/** 将未知值收窄为普通 JSON 对象。 */
export function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** 读取非负有限整数 token 计数。 */
export function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

/** 解析毫秒时间戳（支持 ISO 字符串或正有限数值）。 */
export function parseTimeMs(value: unknown): number | undefined {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.trunc(value);
  return undefined;
}
