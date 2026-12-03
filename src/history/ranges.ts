import { inWorkspace, measured, sampleDuration, sampleRate } from '../engine';
import { MonitorOptions } from '../types';
import { UsageRange, UsageRecord, UsageSummary } from './types';
import { defaultPrices } from '../cost/catalog';
import { PriceBook } from '../cost/types';
import { estimateCost } from '../cost/estimate';
import { enrichUsage } from '../cost/usage';

/** 配置和 Webview 消息都只能选择既定时间范围。 */
export function usageRange(value: unknown): UsageRange { return value === '30m' || value === '7d' || value === '30d' ? value : 'today'; }

/** 校验客户端时区，拒绝任意路径或不可识别字符串，使用显式 UTC 回退。 */
export function validTimeZone(value: unknown): string {
  if (typeof value !== 'string' || value.length > 100) return 'UTC';
  try { return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone; } catch { return 'UTC'; }
}

/** 查找客户端今天的第一毫秒；按日历比较可正确处理夏令时和零点跳变。 */
export function rangeStart(range: UsageRange, now: number, timeZone: string): number {
  if (range !== 'today') return now - ({ '30m': 1800000, '7d': 7 * 86400000, '30d': 30 * 86400000 })[range];
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: validTimeZone(timeZone), year: 'numeric', month: '2-digit', day: '2-digit' });
  /** 使用显式年月日顺序，不依赖 locale 对日期分隔符的选择。 */
  const day = (time: number): string => {
    const parts = formatter.formatToParts(time);
    return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)!.value).join('');
  };
  const today = day(now);
  let low = now - 48 * 3600000, high = now;
  while (low < high) { const middle = Math.floor((low + high) / 2); if (day(middle) < today) low = middle + 1; else high = middle; }
  return low;
}

/** 按上游 METRICS 6.6 口径计算今日实测一秒桶的三秒滑动平均峰值与对应时刻。 */
export function computeDayPeak(records: Iterable<UsageRecord>, dayStart: number, now: number): { peak: number; at?: number } {
  if (now <= dayStart) return { peak: 0 };
  const firstSecond = Math.floor(dayStart / 1000);
  const lastSecond = Math.floor(now / 1000);
  const span = Math.min(86400 + 3600, lastSecond - firstSecond + 1);
  if (span <= 0) return { peak: 0 };
  const values = new Float64Array(span);
  const changes = new Float64Array(span + 1);
  const windowFrom = firstSecond * 1000;
  const windowUntil = (firstSecond + span) * 1000;
  let any = false;
  for (const record of records) {
    if (record.final === false || !measured(record)) continue;
    const duration = sampleDuration(record);
    const rate = sampleRate(record);
    if (rate <= 0) continue;
    const from = Math.max(record.end - duration, windowFrom);
    const until = Math.min(record.end, windowUntil);
    if (until <= from) continue;
    any = true;
    const first = Math.floor(from / 1000) - firstSecond;
    const last = Math.ceil(until / 1000) - 1 - firstSecond;
    if (first === last) {
      values[first]! += rate * (until - from) / 1000;
    } else {
      values[first]! += rate * ((firstSecond + first + 1) * 1000 - from) / 1000;
      values[last]! += rate * (until - (firstSecond + last) * 1000) / 1000;
      changes[first + 1]! += rate;
      changes[last]! -= rate;
    }
  }
  if (!any) return { peak: 0 };
  let running = 0, p1 = 0, p2 = 0, peak = 0;
  let at: number | undefined;
  for (let i = 0; i < span; i++) {
    running += changes[i]!;
    const raw = values[i]! + running;
    const cur = Math.abs(raw) < 1e-9 ? 0 : Math.max(0, raw);
    const avg = (p2 + p1 + cur) / 3;
    if (avg > peak) { peak = avg; at = (firstSecond + i) * 1000; }
    p2 = p1; p1 = cur;
  }
  return { peak, at };
}

/** 合并缓存和实时尾部的响应身份，避免回填完成前缺少当前用量或重复累加。 */
export function summarize(records: Iterable<UsageRecord>, range: UsageRange, timeZone: string,
  options: Pick<MonitorOptions, 'scope' | 'workspaces'>, now: number, prices: PriceBook = defaultPrices): UsageSummary {
  const zone = validTimeZone(timeZone), from = rangeStart(range, now, zone);
  const todayFrom = range === 'today' ? from : rangeStart('today', now, zone);
  const minFrom = Math.min(from, todayFrom);
  const unique = new Map<string, UsageRecord>();
  const todayUnique = range === 'today' ? unique : new Map<string, UsageRecord>();
  for (const record of records) {
    if (record.end < minFrom || record.end > now || options.scope === 'workspace' && !inWorkspace(record.cwd, options.workspaces)) continue;
    if (record.end >= from) {
      const old = unique.get(record.key);
      if (!old) unique.set(record.key, record);
      else unique.set(record.key, !measured(old) && measured(record) ? enrichUsage(record, old) : enrichUsage(old, record));
    }
    if (todayUnique !== unique && record.end >= todayFrom) {
      const old = todayUnique.get(record.key);
      if (!old) todayUnique.set(record.key, record);
      else todayUnique.set(record.key, !measured(old) && measured(record) ? enrichUsage(record, old) : enrichUsage(old, record));
    }
  }
  const bySession: UsageSummary['bySession'] = new Map();
  let input = 0, output = 0, timedOutput = 0, duration = 0;
  for (const record of unique.values()) {
    input += record.input; output += record.output;
    if (measured(record)) { duration += sampleDuration(record); timedOutput += record.output; }
    const totals = bySession.get(record.session) ?? { input: 0, output: 0, responses: 0 };
    totals.input += record.input; totals.output += record.output; totals.responses++; bySession.set(record.session, totals);
  }
  const dayPeak = computeDayPeak(todayUnique.values(), todayFrom, now);
  return { range, from, until: now, timeZone: zone, input, output, responses: unique.size, average: duration ? timedOutput * 1000 / duration : 0, todayPeak: dayPeak.peak, todayPeakAt: dayPeak.at, cost: estimateCost(unique.values(), prices), bySession };
}
