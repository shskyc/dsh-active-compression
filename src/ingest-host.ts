/**
 * 摄取外置的宿主适配：只在调用方已确认新工具结果满足策略后，先写无损账本，再返回
 * 可交给模型的短摘要+指针。归档失败直接抛出，调用方回退到未改动的原结果。
 * @module
 */

import {
  effectiveIngestMinChars,
  INGEST_DEFAULT_MIN_CHARS,
  planIngestReplacement,
  renderIngestPointer,
  summarizeToolOutput,
  type IngestSummary,
} from './ingest.ts'
import { archiveToolText } from './tombstone.ts'

/** 摄取外置成功后的归档事实。 */
export interface IngestExternalization {
  archiveId: number
  pointer: string
  reduction: IngestSummary
  originalChars: number
  originalLines: number
}

/**
 * 对单个新工具文本执行“判定 → 无损归档 → 结构化指针”。不写会话事件或 surface。
 * @param store - openTombstoneStore() 句柄。
 * @param input - 当前会话、工具调用与原始文本。
 * @returns 外置结果；不值得/不安全缩短时返回 null，此时不应替换模型结果。
 */
export function externalizeToolText(store: unknown, input: {
  sessionId: string
  tool: string
  callId: string
  raw: string
  minChars?: number
  textMinChars?: number
  now?: number
}): IngestExternalization | null {
  const minChars = input.minChars ?? INGEST_DEFAULT_MIN_CHARS
  if (Array.from(input.raw).length < minChars) return null
  const reduction = summarizeToolOutput(input.raw, input.tool)
  if (reduction === null) return null
  const threshold = effectiveIngestMinChars(reduction.reducer, minChars, input.textMinChars)
  if (Array.from(input.raw).length < threshold) return null
  // 先以保守占位上界估算，只有当摘要+指针确实显著短于原文才写账本。
  const probe = renderIngestPointer({
    id: Number.MAX_SAFE_INTEGER,
    tombstone: '[已归档] #9007199254740991 tool',
    tool: input.tool,
    raw: input.raw,
    reduction,
  })
  if (probe.length >= input.raw.length) return null
  const archived = archiveToolText(store, {
    sessionId: input.sessionId,
    tool: input.tool,
    callId: input.callId,
    text: input.raw,
    reason: 'acc-ingest',
    ...(input.now === undefined ? {} : { now: input.now }),
  })
  const planned = planIngestReplacement({
    id: archived.id,
    tombstone: archived.tomb,
    tool: input.tool,
    raw: input.raw,
    minChars,
    ...(input.textMinChars === undefined ? {} : { textMinChars: input.textMinChars }),
  })
  if (planned === null) return null
  return {
    archiveId: archived.id,
    pointer: planned.pointer,
    reduction: planned.reduction,
    originalChars: Array.from(input.raw).length,
    originalLines: input.raw.replaceAll('\r\n', '\n').split('\n').length,
  }
}
