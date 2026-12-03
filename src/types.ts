import type { QuotaSnapshot } from './metrics/types';
import type { SourceKind, SourceToggles } from './sources/types';

/** 解析器识别的会话状态；工具执行不计入模型生成耗时。 */
export type Phase = 'idle' | 'generating' | 'tools';

/** 一次有 token 计数的模型响应；时间取自服务器日志。 */
export interface Sample {
  /** 跨会话去重标识，优先采用服务端 response_id。 */
  key: string;
  /** 请求起点；截断日志无法确定起点时为空。 */
  start: number | undefined;
  /** 首段 reasoning、assistant 或工具调用事件的落盘时间；不是逐 token 到达时间。 */
  firstContent?: number;
  /** 用量记录时间，单位为毫秒。 */
  end: number;
  /** 输出 token，已包含 reasoning，不能再次加上 reasoning。 */
  output: number;
  /** 输入 token 总数，包含缓存命中；缺失时保留零并用 inputKnown 标识。 */
  input: number;
  /** 来源确实提供了有效输入计数，旧缓存缺失时不能假定已知。 */
  inputKnown?: boolean;
  /** 缓存命中的输入 token；缺失与明确为零必须区分。 */
  cachedInput?: number;
  /** 来源单独报告的缓存写入 token，本版本不计入三项费用。 */
  cacheWriteInput?: number;
  /** 调用对应的模型名。 */
  model: string;
  /** 是否已完成终态响应（缺省视为 true）；false 表示流式未结束快照，按在途估算处理且不污染参考速度。 */
  final?: boolean;
}

/** 供速度引擎消费的会话快照，不保存对话内容。 */
export interface Session {
  /** 日志来源类型；缺省时视为 codex 以保持向后兼容。 */
  source?: SourceKind;
  /** 当前日志文件的绝对路径。 */
  file: string;
  /** 会话身份，可用于识别复制历史和并行会话。 */
  id: string;
  /** 创建会话时的工作目录。 */
  cwd: string;
  /** 最近模型。 */
  model: string;
  /** 当前运行阶段。 */
  phase: Phase;
  /** 当前模型调用的起点。 */
  pendingStart: number | undefined;
  /** 当前请求首段内容事件的时间，输入、完成和取消时重置。 */
  firstContent?: number;
  /** 此日志最近一次账户额度，不受响应去重影响。 */
  quota?: QuotaSnapshot;
  /** 最近有效事件的日志时间。 */
  lastEvent: number;
  /** 近半小时的已解析响应。 */
  samples: Sample[];
}

/** 远程扩展宿主使用的监控配置。 */
export interface MonitorOptions {
  /** Codex 数据目录，包含 sessions 子目录。 */
  home: string;
  /** 扫描日期范围。 */
  scanDays: number;
  /** 增量轮询周期。 */
  pollIntervalMs: number;
  /** 选择主机全部会话或当前工作区会话。 */
  scope: 'all' | 'workspace';
  /** 当前工作区的服务器路径。 */
  workspaces: string[];
  /** 是否在生成中估算尚未完成的区间，实测与估算始终分别保留。 */
  showEstimates: boolean;
  /** 附加自动探测来源开关；缺省时只使用传入的附加提供者列表。 */
  sources?: SourceToggles;
}

/** UI 所需的测速结果，与 VS Code API 解耦以便回放验证。 */
export interface Snapshot {
  /** 采用三秒滑动窗口汇总的输出 token/s。 */
  rate: number;
  /** 状态栏数字的来源或等待状态。 */
  kind: 'measured' | 'estimated' | 'waiting' | 'tools' | 'idle';
  /** 最近三秒窗口内已完成计数贡献的速度。 */
  measuredRate: number;
  /** 最近三秒窗口内在途估算贡献的速度。 */
  estimatedRate: number;
  /** 估算速度占总速度的比例，范围为 0 到 1；零速度时为零。 */
  estimatedShare: number;
  /** 有效的正在生成会话数。 */
  active: number;
  /** 范围内已跟踪的会话数。 */
  sessions: number;
  /** 近半小时可用的去重响应数。 */
  responses: number;
  /** 近半小时有计数记录的输出 token 总和。 */
  output: number;
  /** 最近一条具备有效耗时的响应。 */
  latest: Sample | undefined;
  /** 当前贡献速度或最近活跃的日志来源列表（按实时贡献与活跃度排序）。 */
  sources?: SourceKind[];
}

/** 只允许写入操作信息和错误代码的诊断接口。 */
export type Log = (message: string) => void;
