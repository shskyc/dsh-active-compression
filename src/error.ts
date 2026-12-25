/**
 * ACC 压缩的机器可路由失败：一个错误类承载一个封闭的 code 集合。
 *
 * @module
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/**
 * {@link AccCompactionError} 的全部失败码：
 * - `ACC_COMPOSITION_INVALID` — 装配不满足前提（引擎不是 `compaction-basic`、其 `auto` 未关闭）。
 * - `ACC_DEGRADED` — 会话的压缩写入组不完整，本会话的 ACC 已停用。
 * - `ACC_CONTEXT_TOO_SMALL` — 总上下文未超过 L1 激活线。
 * - `ACC_NO_MANIFEST` — 本轮尚未生成候选清单。
 * - `ACC_MANIFEST_CONSUMED` — 本轮清单已被一次成功提交消费。
 * - `ACC_INVALID_KEEP` — keep 含不存在、已不活跃或处于保护区的块。
 * - `ACC_OVER_TARGET` — keep 超过目标线。
 * - `ACC_EMPTY_SUMMARY` — 摘要为空。
 * - `ACC_SUMMARY_OVER_BUDGET` — 摘要超出预算。
 * - `ACC_NOTHING_TO_COMPRESS` — 被压集为空。
 * - `ACC_INVARIANT_VIOLATED` — 写入前的表面不变量校验失败。
 * - `ACC_FORCED_ROUND` — 强制轮内调用了 `compress_context` 以外的工具。
 * - `ACC_ARCHIVE_FAILED` — 无损工具结果归档写入失败，本次压缩未提交。
 * - `ACC_ARCHIVE_NOT_FOUND` — 请求的归档 id 不属于当前会话或已不可读。
 * - `ACC_INVALID_ARGUMENT` — 只读归档检索的查询或行范围参数无效。
 * - `ACC_PREPARED_HANDOFF_UNAVAILABLE` — usePrepared 没有可用草稿，或草稿路由/方法/覆盖范围已不适用。
 * - `ACC_MEDIA_ARCHIVE_FAILED` — 折叠前保存图像引用索引失败，本次压缩未提交。
 * - `ACC_CONCURRENT_COMPRESS` — compress_context 与其他工具并行或嵌套调用，被拒绝。
 * - `ACC_MANIFEST_STALE` — 普通压缩使用的清单在提交前已失效（块进入保护区或不再是候选）。
 */
export const ACC_ERROR_CODES = [
  'ACC_COMPOSITION_INVALID',
  'ACC_DEGRADED',
  'ACC_CONTEXT_TOO_SMALL',
  'ACC_NO_MANIFEST',
  'ACC_MANIFEST_CONSUMED',
  'ACC_INVALID_KEEP',
  'ACC_OVER_TARGET',
  'ACC_EMPTY_SUMMARY',
  'ACC_SUMMARY_OVER_BUDGET',
  'ACC_NOTHING_TO_COMPRESS',
  'ACC_INVARIANT_VIOLATED',
  'ACC_FORCED_ROUND',
  'ACC_ARCHIVE_FAILED',
  'ACC_ARCHIVE_NOT_FOUND',
  'ACC_INVALID_ARGUMENT',
  'ACC_PREPARED_HANDOFF_UNAVAILABLE',
  'ACC_MEDIA_ARCHIVE_FAILED',
  'ACC_CONCURRENT_COMPRESS',
  'ACC_MANIFEST_STALE',
] as const

/** {@link AccCompactionError} 的失败码集合。 */
export type AccErrorCode = (typeof ACC_ERROR_CODES)[number]

/** ACC 压缩预期失败，携带稳定的 {@link AccErrorCode}。 */
export class AccCompactionError extends HarnessError {
  override readonly code: AccErrorCode

  /**
   * @param message - 模型或用户可读的失败说明与纠正动作。
   * @param code - 失败类别。
   * @param options - 标准的 `cause` 链。
   */
  constructor(message: string, code: AccErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'AccCompactionError'
    this.code = code
  }
}
