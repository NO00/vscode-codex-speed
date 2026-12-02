import type { Session } from '../types';
import { QuotaSnapshot, QuotaSummary, QuotaWindow, StatusBarQuotaMode } from './types';

/** 状态栏额度块输出，保留高用量告警和过期标记供 UI 着色。 */
export interface StatusBarQuotaView {
  text: string;
  critical: boolean;
  stale: boolean;
}

/** 不接受字符串数字、无限值或数组作为厂商元数据。 */
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Unix 毫秒必须能被 Date 精确表示；异常重置时间不污染有效百分比。 */
function date(value: number): number | undefined { return Number.isSafeInteger(value) && Math.abs(value) <= 8640000000000000 ? value : undefined; }

/** 独立解析 token_count 的额度，即使用量缺失或重复也可以更新账户快照。 */
export function readQuota(value: unknown, observed: number): QuotaSnapshot | undefined {
  const limits = object(value);
  if (!limits || !Number.isFinite(observed) || limits.limit_id != null && limits.limit_id !== 'codex') return;
  const windows: QuotaWindow[] = [];
  for (const key of ['primary', 'secondary']) {
    const raw = object(limits[key]);
    if (!raw || typeof raw.used_percent !== 'number' || !Number.isFinite(raw.used_percent)
      || typeof raw.window_minutes !== 'number' || !Number.isFinite(raw.window_minutes) || raw.window_minutes <= 0) continue;
    const minutes = raw.window_minutes;
    const kind = minutes >= 290 && minutes <= 310 ? 'fiveHour' : minutes >= 10000 && minutes <= 10160 ? 'sevenDay' : 'other';
    // 同类周期优先 primary；其他长度只在分钟数相同时视为重复。
    if (windows.some(window => window.kind === kind && (kind !== 'other' || window.minutes === minutes))) continue;
    const resetsAt = typeof raw.resets_at === 'number' && Number.isFinite(raw.resets_at) ? date(Math.trunc(raw.resets_at * 1000))
      : typeof raw.resets_in_seconds === 'number' && Number.isFinite(raw.resets_in_seconds) ? date(Math.trunc(observed + raw.resets_in_seconds * 1000)) : undefined;
    windows.push({ kind, minutes: kind === 'fiveHour' ? 300 : kind === 'sevenDay' ? 10080 : minutes, usedPercent: raw.used_percent, resetsAt });
  }
  if (!windows.length) return;
  const plan = typeof limits.plan_type === 'string' ? limits.plan_type.trim().slice(0, 64) : undefined;
  return { observed, plan: plan || undefined, windows: windows.sort((a, b) => a.minutes - b.minutes) };
}

/** 账户额度不随工作区改变；只选最近有效快照，不把多个会话的百分比相加。 */
export function summarizeQuota(sessions: Session[], now: number): QuotaSummary {
  let snapshot: QuotaSnapshot | undefined;
  for (const session of sessions) {
    const quota = session.quota;
    if (quota && quota.observed <= now && (!snapshot || quota.observed > snapshot.observed)) snapshot = quota;
  }
  return snapshot ? { state: now - snapshot.observed > 3600000 ? 'stale' : 'fresh', snapshot } : { state: 'unavailable' };
}

/** 规范化周期短标签，对齐上游 5h / 7d 展示习惯。 */
export function quotaWindowLabel(window: QuotaWindow): string {
  if (window.label) return window.label;
  if (window.kind === 'fiveHour') return '5h';
  if (window.kind === 'sevenDay') return '7d';
  if (window.minutes % 1440 === 0) return `${window.minutes / 1440}d`;
  if (window.minutes % 60 === 0) return `${window.minutes / 60}h`;
  return `${window.minutes}m`;
}

/** 计算当前模式下的展示百分比，限制在 0–100 整数范围内。 */
export function quotaDisplayPercent(usedPercent: number, mode: Exclude<StatusBarQuotaMode, 'off'>): number {
  const clamped = Math.max(0, Math.min(100, usedPercent));
  return Math.round(mode === 'remaining' ? 100 - clamped : clamped);
}

/** 按上游 #81 规范构造状态栏额度片段：最多前两个周期，≥95% 标记告警，超 1 小时标记过期。 */
export function formatStatusBarQuota(summary: QuotaSummary | undefined, mode: StatusBarQuotaMode): StatusBarQuotaView | undefined {
  if (mode === 'off' || !summary || summary.state === 'unavailable' || !summary.snapshot?.windows.length) return undefined;
  const shown = summary.snapshot.windows.slice(0, 2);
  const parts = shown.map(window => `${quotaWindowLabel(window)} ${quotaDisplayPercent(window.usedPercent, mode)}%`);
  const stale = summary.state === 'stale';
  const critical = shown.some(window => window.usedPercent >= 95);
  return { text: `${parts.join(' ')}${stale ? ' $(history)' : ''}`, critical, stale };
}

/** 格式化相对重置倒计时或距今时长，供状态栏悬浮提示使用。 */
export function formatRelativeDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours < 24) return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d ${remHours}h` : `${days}d`;
}
