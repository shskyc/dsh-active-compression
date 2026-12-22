/**
 * Host 与浏览器客户端共享的 ACC 控制状态与压缩统计类型。
 * 本模块不依赖 Node 专有 API，供 Host Remote 服务与浏览器设置页共用。
 * @module
 */

import type {} from '@deepseek-ai/dsh-typert-protocol'

/** 单个可编辑 Preset 的压缩接管状态。 */
export interface AccPresetStatus {
  /** Profile Loader 中的条目 id（如 `preset-standard`）。 */
  entryId: string
  /** Preset 自身标识（如 `standard`）。 */
  presetId: string
  /** Preset 配置声明的可选显示名。 */
  name?: string
  /** Preset 内的 `@deepseek-ai/dsh-compaction-basic` 是否已关闭 `auto`（或未启用自动压缩）。 */
  autoCompactionDisabled: boolean
  /** Preset 内的 `@deepseek-ai/dsh-command-compact`（`/compact`）是否已禁用或未挂载。 */
  manualCompactHidden: boolean
  /** 当内置自动压缩已关闭且 `/compact` 已隐藏时为 `true`，新会话即自动启用 ACC。 */
  accReady: boolean
}

/** 单次 `acc/compress` 决策事件的已有指标记录。 */
export interface AccCompressionStatRow {
  /** 表格行唯一标识（`${sessionId}:${seq}`）。 */
  id: string
  /** 发生压缩的会话 id。 */
  sessionId: string
  /** 会话标题（若日志记录了 `session/title`）。 */
  sessionTitle?: string
  /** 会话所属 preset（若会话头或选择事件记录）。 */
  agentPreset?: string
  /** 压缩发生时最近一次请求或助手消息解析到的模型标识。 */
  model: string
  /** 事件落盘时间戳（毫秒）。 */
  timestamp: number
  /** 事件序号。 */
  seq: number
  /** 压缩模式：`normal`、重置冻结前缀的 `strong`，或 0.7.0 及更早日志里的旧 `micro`。 */
  method: 'normal' | 'strong' | 'micro'
  /** 是否由宿主强制压缩轮触发。 */
  forced: boolean
  /** 是否因无法整节点移除而降级追加在尾部。 */
  degradedAppend: boolean
  /** 摘要深度代数。 */
  depth: number
  /** 本次折叠的逻辑块数量。 */
  compressedCount: number
  /** 本次原样保留的清单块数量。 */
  keptCount: number
  /** 压缩前估算请求 token。 */
  tokensBefore: number
  /** 压缩后估算请求 token。 */
  tokensAfter: number
  /** 单次压缩净释放的估算 token（`Math.max(0, tokensBefore - tokensAfter)`）。 */
  savedTokens: number
  /** 折叠估算量乘以到下一次 ACC 改写前的请求数；是毛估算，不是增量账单节省。 */
  avoidedTokens: number
  /** 压缩记录之后、下一次 ACC 改写之前的 assistant 请求数（含未成功的样本）。 */
  requestsAfter: number
  /** 同决策请求锚点的 seq；历史记录无显式决策元数据时取记录前最近有效请求。 */
  decisionAnchorSeq: number | null
  /** 压缩提交时打开的 turn；旧记录不可得为 `null`。 */
  decisionTurn: number | null
  /** 压缩提交时打开的 step；旧记录不可得为 `null`。 */
  decisionStep: number | null
  /** 压缩后首个有效请求的 seq；不存在为 `null`。 */
  firstAfterSeq: number | null
  /** 压缩后首个有效请求相对同路由前一条有效请求的相邻复用率；不可比为 `null`。 */
  firstAfterCacheHit: number | null
  /** 本记录之后到下一次记录之前（含边界首请求）的区间加权缓存率；无样本为 `null`。 */
  intervalWeightedCacheHit: number | null
  /** 压缩后首个成功请求的 prompt 相对同决策请求锚点下降的 token；无法比较时为 `null`。 */
  promptDropTokens: number | null
  /** 压缩后到下一次压缩之间，非边界请求的平均前缀缓存命中率（0..1）；无样本时为 `null`。 */
  prefixRetention: number | null
  /** 被折叠的只读文件在压缩后三轮内、未被编辑就再次读取的路径数。 */
  pageFaults: number
  /** 压缩时 `context_status` 返回文本的估算 token；旧记录没有该字段时为 `null`。 */
  statusTokens: number | null
  /** 自上次压缩以来注入的提示条数；旧记录没有该字段时为 `null`。 */
  hints: number | null
  /** 压缩相关调用（`context_status`、`compress_context` 及其触发的请求）的已缓存输入 token。 */
  extraCacheRead: number
  /** 压缩相关调用的缓存写 token。 */
  extraCacheWrite: number
  /** 压缩相关调用的未缓存输入 token。 */
  extraInput: number
  /** 压缩相关调用的输出 token。 */
  extraOutput: number
  /** 本次生成的摘要文本估算 token。 */
  summaryTokens: number
  /** 本次折叠前无损归档到账本的大型工具结果数量；旧记录或未归档时缺省为 0。 */
  archivedToolCount?: number
  /** 被归档工具结果的原始 UTF-8 字节数。 */
  archivedRawBytes?: number
  /** 留在一行墓碑中的 UTF-8 字节数。 */
  archivedTombBytes?: number
  /** `strong` 模式替换掉的旧摘要节点数量。 */
  supersedesCount: number
}

/** 基于已有 `acc/compress` 事件汇总的总览指标。 */
export interface AccStatsSummary {
  /** 累计记录到的压缩次数。 */
  totalCompressions: number
  /** 其中 `strong` 强重置次数。 */
  strongCompressions: number
  /** 其中由宿主强制压缩轮触发的次数。 */
  forcedCompressions: number
  /** 累计净释放估算 token 之和。 */
  totalSavedTokens: number
  /** 累计避免 token（每条记录 `avoidedTokens` 之和）。 */
  totalAvoidedTokens: number
  /** 累计折叠块数量之和。 */
  totalCompressedBlocks: number
  /** 单次摘要平均估算 token（无记录时为 0）。 */
  averageSummaryTokens: number
  /** 压缩相关调用的累计额外输入 token。 */
  totalExtraInput: number
  /** 压缩相关调用的累计额外输出 token。 */
  totalExtraOutput: number
  /** 压缩相关调用的累计额外缓存读 token。 */
  totalExtraCacheRead: number
  /** 压缩相关调用的累计额外缓存写 token。 */
  totalExtraCacheWrite: number
  /** 累计页错误数。 */
  totalPageFaults: number
  /** 每条记录后续请求数均值（无记录时为 0）。 */
  averageRequestsAfter: number
}

/** 会话日志可见口径的整体缓存统计；不代表上游未计费的内部缓存。 */
export interface AccCacheStats {
  /** 有效 usage 样本数。 */
  requests: number
  /** 总输入 token（未缓存输入+缓存读+缓存写）。 */
  promptTokens: number
  /** 未缓存输入 token。 */
  inputTokens: number
  /** 缓存读取 token。 */
  cacheReadTokens: number
  /** 缓存写入 token。 */
  cacheWriteTokens: number
  /** 输出 token，不进入命中率分母。 */
  outputTokens: number
  /** 整体加权命中率 `ΣcacheRead/Σprompt`；无有效样本为 `null`。 */
  weightedHitRate: number | null
  /** 各请求 `cacheRead/prompt` 的算术平均；无有效样本为 `null`。 */
  meanRequestHitRate: number | null
  /** 同路由相邻请求复用率 `min(1,R_i/P_(i-1))` 的平均，含 ACC 边界；无样本为 `null`。 */
  adjacentReuseRate: number | null
  /** 参与相邻复用计算的请求对数。 */
  adjacentPairs: number
  /** ACC 记录后的首个有效请求数量（按记录计数）。 */
  accBoundaryRequests: number
  /** 这些 ACC 边界首请求的未缓存输入合计。 */
  accBoundaryUncachedInput: number
}

/** 设置页一次拉取或切换操作返回的完整快照。 */
export interface AccOverviewSnapshot {
  /** 当前部署是否挂载了可写的 `configEditor`，用于修改 `cordis.patch.yml`。 */
  writable: boolean
  /** 当前所有可编辑 preset 的压缩接管状态。 */
  presets: readonly AccPresetStatus[]
  /** 至少存在一个可编辑 preset 且全部处于 ACC 就绪状态。 */
  allPresetsAccReady: boolean
  /** 全量 `acc/compress` 统计汇总。 */
  summary: AccStatsSummary
  /** 按时间倒序排列的压缩记录明细。 */
  rows: readonly AccCompressionStatRow[]
  /** 会话日志可见的整体缓存统计（不是压缩后稳态值）。 */
  cache: AccCacheStats
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** 切换 preset 压缩配置失败时的诊断信息。 */
    'activeCompression/toggle-failed': {
      /** 失败原因说明。 */
      message: string
    }
  }
}
