/**
 * `acc/compress` 事件、它的消息投影，以及 ACC 写入的三类消息来源。
 *
 * 事件既是只落日志的压缩决策记录，也是消息投影的定义事件：重放时缺少本投影定义，
 * 会话直接拒绝重建，被压缩的历史不会以原样回到请求里。摘要、提示与空置节点按
 * `source.kind` 识别：摘要界定候选窗口，提示与空置节点不可压缩。
 *
 * @module
 */

import { z } from 'zod'
import type { AssistantMessage, Message } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent, type SessionEventType } from '@deepseek-ai/dsh-session'
import type { SessionMessageProjection, SessionMessageProjectionContext } from '@deepseek-ai/dsh-session'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'

/** The part of a surface node one logical block occupies. */
export type AccBlockPart = 'user' | 'reasoning' | 'text' | 'tool'

/** One logical block, named by its surface node and the part of it that holds the block. */
export interface AccBlockRef {
  /** Surface node seq holding the block. */
  seq: SessionSeq
  /** Part of the node the block occupies; `tool` names the tool-result node of a tool pair. */
  part: AccBlockPart
}

/** An inclusive range of surface nodes, by seq. */
export interface AccRange {
  /** First replaced surface node. */
  startSeq: SessionSeq
  /** Last replaced surface node. */
  endSeq: SessionSeq
}

/** One assistant node whose blocks a compression removes. */
export interface AccRewrite {
  /** Surface node holding the assistant message. */
  seq: SessionSeq
  /** Whether every reasoning block leaves the message. */
  dropReasoning: boolean
  /** Whether every text block leaves the message. */
  dropText: boolean
}

/** 当前版本写出的压缩模式。 */
export type AccCompressMethod = 'normal' | 'strong'

/**
 * 日志里可能出现的压缩模式。0.7.0 及更早版本写过 `micro`（自动小刀），
 * 0.7.1 起不再产生，但旧日志仍要能读回与重放。
 */
export type AccStoredCompressMethod = AccCompressMethod | 'micro'

/** One durable compression decision. */
export interface AccCompressData {
  /** Decision-time correlation written by newer ACC versions; absent on historical records. */
  decision?: {
    /** Open turn when the compression was committed, when available. */
    turn: number | null
    /** Open step when the compression was committed, when available. */
    step: number | null
    /** Last valid usage sample observed by the runtime before this decision, when available. */
    anchorSeq: number | null
  } | undefined
  /** The surface node the summary replaces; `null` when the summary was appended. */
  hostSeq: SessionSeq | null
  /** Inclusive surface ranges replaced by empty nodes, one replacement each. */
  voidedRanges: AccRange[]
  /**
   * Tool result nodes replaced by a stub result, one replacement each. The calling assistant node
   * keeps its tool call, so the surface stays tool-pairing balanced for every reader, including
   * ones that do not apply the message projection.
   */
  stubbedResults: SessionSeq[]
  /** Assistant nodes whose content blocks this compression removes. */
  rewrites: AccRewrite[]
  /** Blocks this compression folds, by block id, in surface order. */
  compressedBlockIds: string[]
  /** Surface nodes holding the manifest blocks the model kept verbatim. */
  keepSeqs: SessionSeq[]
  /** `normal` places a summary; `strong` also resets the frozen prefix and every older summary. */
  method: AccStoredCompressMethod
  /** Whether a host-enforced forced round requested the compression. */
  forced: boolean
  /** Whether no node was removed whole and the summary was appended at the tail. */
  degradedAppend: boolean
  /** Summary generation; every new summary increments it. */
  depth: number
  /** Request tokens before the compression. */
  tokensBefore: number
  /** Request tokens after the compression. */
  tokensAfter: number
  /** Token size of the summary text. */
  summaryTokens: number
  /** Token size of the `context_status` return that fed this compression; absent on older logs. */
  statusTokens?: number | undefined
  /** `[compress-hint]` messages injected since the previous compression; absent on older logs. */
  hints?: number | undefined
  /** Large tool results archived to the lossless ledger before this compression; absent on older logs. */
  archivedToolCount?: number | undefined
  /** Raw UTF-8 bytes of archived tool results. */
  archivedRawBytes?: number | undefined
  /** UTF-8 bytes of the visible tombstones that replaced them. */
  archivedTombBytes?: number | undefined
  /** Summary nodes a strong reset replaced. */
  supersedes: SessionSeq[]
}

const seqSchema = z.number().int().nonnegative().transform(SessionSeq)

const rangeSchema = z.object({
  startSeq: seqSchema,
  endSeq: seqSchema,
}).strict()

/** Runtime validation of a durable {@link AccCompressData} read back from a log. */
export const accCompressDataSchema: z.ZodType<AccCompressData> = z.object({
  decision: z.object({
    turn: z.number().int().nonnegative().nullable(),
    step: z.number().int().nonnegative().nullable(),
    anchorSeq: seqSchema.nullable(),
  }).strict().optional(),
  hostSeq: seqSchema.nullable(),
  voidedRanges: z.array(rangeSchema),
  stubbedResults: z.array(seqSchema),
  rewrites: z.array(z.object({
    seq: seqSchema,
    dropReasoning: z.boolean(),
    dropText: z.boolean(),
  }).strict()),
  compressedBlockIds: z.array(z.string().min(1)),
  keepSeqs: z.array(seqSchema),
    method: z.enum(['normal', 'strong', 'micro']),
  forced: z.boolean(),
  degradedAppend: z.boolean(),
  depth: z.number().int().nonnegative(),
  tokensBefore: z.number().int().nonnegative(),
  tokensAfter: z.number().int().nonnegative(),
  summaryTokens: z.number().int().nonnegative(),
  statusTokens: z.number().int().nonnegative().optional(),
  hints: z.number().int().nonnegative().optional(),
  archivedToolCount: z.number().int().nonnegative().optional(),
  archivedRawBytes: z.number().int().nonnegative().optional(),
  archivedTombBytes: z.number().int().nonnegative().optional(),
  supersedes: z.array(seqSchema),
}).strict()

export const ACC_COMPRESS_RECORD_TYPE = 'plugin:active-compression/compress' as const

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [ACC_COMPRESS_RECORD_TYPE]: AccCompressData
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * One ACC compression summary standing in for the history it folded. A reader without the
     * plugin derives it as an ordinary user message; the kind carries no validation, replay, or
     * authority requirement.
     * @persistenceAttribution
     */
    'acc-summary': {
      kind: 'acc-summary'
      /** Summary generation; every new summary increments it. */
      depth: number
      /** Whether the summary was appended, or also reset the frozen prefix and every older summary. */
  method: AccStoredCompressMethod
      /** Present when a host-enforced forced round requested the compression. */
      forced?: true
    }
    /**
     * A host compression reminder injected for one request; never a compression candidate.
     * @persistenceAttribution
     */
    'acc-hint': { kind: 'acc-hint' }
    /**
     * An empty node left where ACC removed surface nodes; it derives no model message.
     * @persistenceAttribution
     */
    'acc-void': { kind: 'acc-void' }
  }
}

/**
 * 使 adapter 私有的重放信封与删块后的 content 保持逐块对应：没有逐块条目，或条目数
 * 与原 content 不匹配时原样返回，由 adapter 自己丢弃整个信封。
 * @param replay - assistant 消息 source 上的不透明重放状态。
 * @param kept - 每个原内容块是否保留。
 * @returns 裁剪后的重放状态。
 */
function pruneReplay(replay: unknown, kept: readonly boolean[]): unknown {
  if (typeof replay !== 'object' || replay === null || !('blocks' in replay)) return replay
  const blocks = replay.blocks
  if (!Array.isArray(blocks) || blocks.length !== kept.length) return replay
  return { ...replay, blocks: blocks.filter((_, index) => kept[index] === true) }
}

/**
 * 从 assistant 消息里删除一个改写指令选中的块，保留消息身份与其余字段。
 * @param message - 本次压缩之前已投影的消息。
 * @param rewrite - 要删除的块。
 * @returns 删块后的不可变消息。
 * @throws 当改写会留下空消息。
 */
function dropBlocks(message: AssistantMessage, rewrite: AccRewrite): AssistantMessage {
  const kept = message.content.map((block) => {
    if (block.type === 'reasoning') return !rewrite.dropReasoning
    if (block.type === 'text') return !rewrite.dropText
    return true
  })
  const content = message.content.filter((_, index) => kept[index])
  if (content.length === 0) {
    throw new Error(`acc/compress: rewriting seq ${rewrite.seq} would leave an empty assistant message; remove the node instead`)
  }
  const replayState = pruneReplay(message.source.replayState, kept)
  const source = message.source.replayState === undefined ? message.source : { ...message.source, replayState }
  return deepFreeze({ ...message, content, source })
}

/**
 * `acc/compress` 的消息投影：先完整校验持久决策，再返回被改写的 assistant 消息。
 * @param event - 候选事件，尚未进入 surface。
 * @param context - 该决策之前的历史。
 * @returns 以原节点 seq 为键的改写后消息。
 * @throws 当决策无法应用到这份历史：数据形状不合法、目标不是当前 surface 上的 assistant
 *   节点，或改写会留下空消息。
 */
export function projectAccCompress(
  event: SessionEvent,
  context: SessionMessageProjectionContext,
): ReadonlyMap<SessionSeq, Message> {
  const data = accCompressDataSchema.parse(event.data)
  const nodes = new Set(context.nodes)
  const messages = new Map<SessionSeq, Message>()
  for (const rewrite of data.rewrites) {
    if (messages.has(rewrite.seq)) throw new Error(`acc/compress: duplicate rewrite target seq ${rewrite.seq}`)
    if (!nodes.has(rewrite.seq)) throw new Error(`acc/compress: rewrite target seq ${rewrite.seq} is not a current surface node`)
    const source = context.events[rewrite.seq - context.baseSeq]
    if (source?.type !== 'assistant/message') {
      throw new Error(`acc/compress: rewrite target seq ${rewrite.seq} must be an assistant node`)
    }
    const previous = context.messages.get(rewrite.seq) ?? source.data.message
    if (previous.role !== 'assistant') {
      throw new Error(`acc/compress: the projected message at seq ${rewrite.seq} is not an assistant message`)
    }
    messages.set(rewrite.seq, dropBlocks(previous, rewrite))
  }
  return messages
}

/** `plugin:active-compression/compress` 的消息投影定义。 */
export const accCompressProjection: SessionMessageProjection = {
  type: ACC_COMPRESS_RECORD_TYPE as string as SessionEventType,
  project: projectAccCompress,
}
