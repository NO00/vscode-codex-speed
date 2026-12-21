import crypto from 'node:crypto';
import { ModelPrice, PriceBook } from './types';

/** 标准文本 API 价格快照，来源 OpenAI / Anthropic / Google / MiniMax 官方定价与 Agent Speed 价格表 v19（2026-12-21 核验）。 */
export const PRICE_DATE = '2026-12-21';
/** 模型文档确认的长上下文倍率；严格大于 272K 才适用。 */
const longContext = { threshold: 272000, input: 2, cachedInput: 2, output: 1.5 };
/** Claude Haiku 5.5 超过 100K 输入时整体按 5 倍长上下文计费。 */
const haikuLongContext = { threshold: 100000, input: 5, cachedInput: 5, output: 5 };
/** 只收录核对过的模型；不把相似名称自动映射到别的收费模型。 */
const builtin: Readonly<Record<string, ModelPrice>> = {
  'gpt-6.3-astra': { input: 8, cachedInput: 0.4, output: 40, cacheWrites: true, longContext },
  'gpt-6.3-astra-fast': { input: 16, cachedInput: 0.8, output: 80, cacheWrites: true, longContext },
  'gpt-6.2-astra': { input: 8, cachedInput: 0.4, output: 40, cacheWrites: true, longContext },
  'gpt-6.2-astra-fast': { input: 16, cachedInput: 0.8, output: 80, cacheWrites: true, longContext },
  'gpt-6.2-sol': { input: 2, cachedInput: 0.1, output: 10, cacheWrites: true, longContext },
  'gpt-6.2-sol-fast': { input: 4, cachedInput: 0.2, output: 20, cacheWrites: true, longContext },
  'gpt-6-astra': { input: 10, cachedInput: 1, output: 50, cacheWrites: true, longContext },
  'gpt-6.1-sol': { input: 2, cachedInput: 0.1, output: 10, cacheWrites: true, longContext },
  'gpt-6.1-terra': { input: 1, cachedInput: 0.05, output: 5, cacheWrites: true, longContext },
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5, cacheWrites: true, longContext },
  'gpt-5.6-sol': { input: 4, cachedInput: 0.4, output: 20, cacheWrites: true, longContext },
  'gpt-5.3-codex': { input: 1.75, cachedInput: 0.175, output: 14, cacheWrites: false },
  'claude-opus-5-5': { input: 4, cachedInput: 0.2, output: 20, cacheWrites: true },
  'claude-opus-5-5-fast': { input: 8, cachedInput: 0.4, output: 40, cacheWrites: true },
  'claude-fable-5-2': { input: 8, cachedInput: 0.2, output: 40, cacheWrites: true },
  'claude-fable-5-2-fast': { input: 16, cachedInput: 0.4, output: 80, cacheWrites: true },
  'claude-mythos-5-2': { input: 8, cachedInput: 0.2, output: 40, cacheWrites: true },
  'claude-mythos-5-2-fast': { input: 16, cachedInput: 0.4, output: 80, cacheWrites: true },
  'claude-mythos-5': { input: 10, cachedInput: 1, output: 50, cacheWrites: true },
  'claude-sonnet-5-5': { input: 2, cachedInput: 0.1, output: 10, cacheWrites: true },
  'claude-haiku-5-5': { input: 0.1, cachedInput: 0.01, output: 0.5, cacheWrites: true, longContext: haikuLongContext },
  'gemini-4-neon': { input: 3, cachedInput: 0.15, output: 15, cacheWrites: false },
  'gemini-helium': { input: 1.5, cachedInput: 0.075, output: 7.5, cacheWrites: false },
  'gemini-4-hydrogen': { input: 1.5, cachedInput: 0.075, output: 7.5, cacheWrites: false },
  'gemini-4-carbon': { input: 4, cachedInput: 0.2, output: 20, cacheWrites: false },
  'gemini-4-argon': { input: 4, cachedInput: 0.2, output: 20, cacheWrites: false },
  'gemini-3.8-flash': { input: 0.75, cachedInput: 0.075, output: 3.75, cacheWrites: false },
  'minimax-m4': { input: 0.8, cachedInput: 0.05, output: 3.1, cacheWrites: false },
  'minimax-m4-highspeed': { input: 1.6, cachedInput: 0.1, output: 6.2, cacheWrites: false }
};
/** 仅使用官方模型文档或上游价格表确认的别名（按小写匹配），不剥除任意日期后缀猜价格。 */
const aliases: Readonly<Record<string, string>> = {
  'gpt-5.6': 'gpt-5.6-sol',
  'openai/gpt-6.3-astra': 'gpt-6.3-astra',
  'openai/gpt-6.3-astra-fast': 'gpt-6.3-astra-fast',
  'openai/gpt-6.2-astra': 'gpt-6.2-astra',
  'openai/gpt-6.2-astra-fast': 'gpt-6.2-astra-fast',
  'openai/gpt-6.2-sol': 'gpt-6.2-sol',
  'openai/gpt-6.2-sol-fast': 'gpt-6.2-sol-fast',
  'gemini 4 neon': 'gemini-4-neon',
  'gemini 4 neon (low)': 'gemini-4-neon',
  'gemini 4 neon (medium)': 'gemini-4-neon',
  'gemini 4 neon (high)': 'gemini-4-neon',
  'gemini 4 neon (xhigh)': 'gemini-4-neon',
  'gemini 4 neon (extra)': 'gemini-4-neon',
  'gemini-4-neon-low': 'gemini-4-neon',
  'gemini-4-neon-medium': 'gemini-4-neon',
  'gemini-4-neon-high': 'gemini-4-neon',
  'gemini-4-neon-xhigh': 'gemini-4-neon',
  'gemini-4-neon-control': 'gemini-4-neon',
  'gemini-pro-orchestrator-neon': 'gemini-4-neon',
  'orchestrator (neon)': 'gemini-4-neon',
  'models/gemini-helium': 'gemini-helium',
  'google/gemini-helium': 'gemini-helium',
  'gemini helium': 'gemini-helium',
  'gemini helium (low)': 'gemini-helium',
  'gemini helium (medium)': 'gemini-helium',
  'gemini helium (high)': 'gemini-helium',
  'gemini helium (xhigh)': 'gemini-helium',
  'gemini helium (extra)': 'gemini-helium',
  'gemini-helium-low': 'gemini-helium',
  'gemini-helium-medium': 'gemini-helium',
  'gemini-helium-high': 'gemini-helium',
  'gemini-helium-xhigh': 'gemini-helium',
  'gemini-helium-tiered': 'gemini-helium',
  'gemini-helium-tiered-low': 'gemini-helium',
  'gemini-helium-tiered-medium': 'gemini-helium',
  'gemini-helium-tiered-high': 'gemini-helium',
  'gemini-helium-tiered-xhigh': 'gemini-helium',
  'gemini-helium-control': 'gemini-helium',
  'gemini 4 hydrogen': 'gemini-4-hydrogen',
  'gemini 4 hydrogen (low)': 'gemini-4-hydrogen',
  'gemini 4 hydrogen (medium)': 'gemini-4-hydrogen',
  'gemini 4 hydrogen (high)': 'gemini-4-hydrogen',
  'gemini 4 hydrogen (xhigh)': 'gemini-4-hydrogen',
  'gemini 4 hydrogen (extra)': 'gemini-4-hydrogen',
  'gemini-4-hydrogen-low': 'gemini-4-hydrogen',
  'gemini-4-hydrogen-medium': 'gemini-4-hydrogen',
  'gemini-4-hydrogen-high': 'gemini-4-hydrogen',
  'gemini-4-hydrogen-xhigh': 'gemini-4-hydrogen',
  'gemini-4-hydrogen-control': 'gemini-4-hydrogen',
  'gemini-flash-worker-agy': 'gemini-4-hydrogen',
  'gemini 4 hydrogen (orchestrator)': 'gemini-4-hydrogen',
  'gemini 4 carbon': 'gemini-4-carbon',
  'gemini 4 carbon (low)': 'gemini-4-carbon',
  'gemini 4 carbon (medium)': 'gemini-4-carbon',
  'gemini 4 carbon (high)': 'gemini-4-carbon',
  'gemini 4 carbon (xhigh)': 'gemini-4-carbon',
  'gemini-4-carbon-low': 'gemini-4-carbon',
  'gemini-4-carbon-medium': 'gemini-4-carbon',
  'gemini-4-carbon-high': 'gemini-4-carbon',
  'gemini-4-carbon-xhigh': 'gemini-4-carbon',
  'gemini-4-carbon-control': 'gemini-4-carbon',
  'gemini 4 argon': 'gemini-4-argon',
  'gemini 4 argon (low)': 'gemini-4-argon',
  'gemini 4 argon (medium)': 'gemini-4-argon',
  'gemini 4 argon (high)': 'gemini-4-argon',
  'gemini 4 argon (xhigh)': 'gemini-4-argon',
  'gemini-4-argon-control': 'gemini-4-argon',
  'gemini 3.8 flash': 'gemini-3.8-flash',
  'gemini 3.8 flash (low)': 'gemini-3.8-flash',
  'gemini 3.8 flash (medium)': 'gemini-3.8-flash',
  'gemini 3.8 flash (high)': 'gemini-3.8-flash',
  'claude-sonnet-5-5-low': 'claude-sonnet-5-5',
  'claude-sonnet-5-5-medium': 'claude-sonnet-5-5',
  'claude-sonnet-5-5-high': 'claude-sonnet-5-5',
  'claude-sonnet-5-5-xhigh': 'claude-sonnet-5-5',
  'claude-sonnet-5-5-max': 'claude-sonnet-5-5',
  'claude sonnet 5.5': 'claude-sonnet-5-5',
  'claude sonnet 5.5 (low)': 'claude-sonnet-5-5',
  'claude sonnet 5.5 (medium)': 'claude-sonnet-5-5',
  'claude sonnet 5.5 (high)': 'claude-sonnet-5-5',
  'claude sonnet 5.5 (xhigh)': 'claude-sonnet-5-5',
  'claude sonnet 5.5 (extra)': 'claude-sonnet-5-5',
  'claude-opus-5-5-low': 'claude-opus-5-5',
  'claude-opus-5-5-medium': 'claude-opus-5-5',
  'claude-opus-5-5-high': 'claude-opus-5-5',
  'claude-opus-5-5-xhigh': 'claude-opus-5-5',
  'claude-opus-5-5-max': 'claude-opus-5-5',
  'claude opus 5.5': 'claude-opus-5-5',
  'claude opus 5.5 (low)': 'claude-opus-5-5',
  'claude opus 5.5 (medium)': 'claude-opus-5-5',
  'claude opus 5.5 (high)': 'claude-opus-5-5',
  'claude opus 5.5 (xhigh)': 'claude-opus-5-5',
  'claude opus 5.5 (extra)': 'claude-opus-5-5',
  'claude-fable-5-2-low': 'claude-fable-5-2',
  'claude-fable-5-2-medium': 'claude-fable-5-2',
  'claude-fable-5-2-high': 'claude-fable-5-2',
  'claude-fable-5-2-xhigh': 'claude-fable-5-2',
  'claude-fable-5-2-max': 'claude-fable-5-2',
  'claude fable 5.2': 'claude-fable-5-2',
  'claude fable 5.2 (high)': 'claude-fable-5-2'
};

/** 只接受普通 JSON 对象，拒绝数组和空值。 */
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** 零价格合法；负数、溢出、字符串以及缺失分项均不能进入计算。 */
function valid(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1000000; }

/** 校验用户的每百万 token 单价和可选长上下文规则。 */
function price(value: unknown): ModelPrice | null {
  const p = object(value);
  if (!p || !valid(p.input) || !valid(p.cachedInput) || !valid(p.output)) return null;
  const result: ModelPrice = { input: p.input, cachedInput: p.cachedInput, output: p.output };
  if (p.cacheWrites !== undefined) {
    if (typeof p.cacheWrites !== 'boolean') return null;
    result.cacheWrites = p.cacheWrites;
  }
  if (p.longContext !== undefined) {
    const rule = object(p.longContext);
    if (!rule || !valid(rule.threshold) || !Number.isSafeInteger(rule.threshold) || !valid(rule.input) || !valid(rule.cachedInput) || !valid(rule.output)) return null;
    result.longContext = { threshold: rule.threshold, input: rule.input, cachedInput: rule.cachedInput, output: rule.output };
  }
  return result;
}

/** 仅在配置变化时构建，稳定签名使已缓存历史按新单价重新计价。 */
export function createPriceBook(settings: unknown = {}): PriceBook {
  const entries = Object.entries(object(settings) ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([model, value]) => [model, price(value)] as const);
  return { overrides: new Map(entries), signature: crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex') };
}

/** 默认查询共享同一个离线价格表，不增加任何联网请求。 */
export const defaultPrices = createPriceBook();

/** 优先精确匹配自定义条目，其次只匹配内置名及已核实的官方别名。 */
export function findPrice(model: string, book: PriceBook): { price?: ModelPrice; source: 'builtin' | 'custom' | 'unknown' } {
  const normalized = model.trim().toLowerCase();
  const base = Object.hasOwn(aliases, model) ? aliases[model]! : Object.hasOwn(aliases, normalized) ? aliases[normalized]! : model;
  const p = Object.hasOwn(builtin, base) ? builtin[base] : Object.hasOwn(builtin, normalized) ? builtin[normalized] : undefined;
  if (book.overrides.has(model)) {
    const custom = book.overrides.get(model);
    return custom ? { price: { ...custom, cacheWrites: custom.cacheWrites ?? p?.cacheWrites ?? true, longContext: custom.longContext ?? p?.longContext }, source: 'custom' } : { source: 'unknown' };
  }
  return p ? { price: p, source: 'builtin' } : { source: 'unknown' };
}
