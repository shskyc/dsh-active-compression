/**
 * 块模型：把折叠状态与当前派生消息合成逻辑块，并划分候选窗口与尾部保护区。
 *
 * 折叠状态只回答“每个 surface 节点占了哪些短号位”；块的内容、token 与意图都来自此刻
 * `Session.deriveMessages()` 的投影后消息，两者按模型可见顺序一一对应。
 *
 * @module
 */

import type { ContentBlock, Message, ToolCallBlock } from '@deepseek-ai/dsh-llm'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import type { AccParams } from './plan.ts'
import type { AccBlockRef } from './projection.ts'
import type { AccFoldState, AccNode } from './rebuild.ts'

/** 启发式计价：整条消息、消息的部分内容块，或一段文本。 */
export interface AccPricing {
  /** @param message - 提供角色的消息。@param content - 只计价这些块；省略时计价整条消息。@returns token 数。 */
  message(message: Message, content?: readonly ContentBlock[]): number
  /** @param text - 待计价的文本。@returns token 数。 */
  text(text: string): number
}

/** 一个可压缩的逻辑块。 */
export interface AccBlock {
  /** 稳定的块引用。 */
  ref: AccBlockRef
  /** 面向模型的短号。 */
  number: number
  /** 块的 token 数。 */
  tokens: number
  /** 块距今的真实用户 turn 数；当前 turn 为 0。 */
  age: number
  /** 清单用的一行意图。 */
  intent: string
}

/** tool 对块：结果节点本身，加上它在 assistant 消息里的调用。 */
export interface AccToolBlock extends AccBlock {
  ref: AccBlockRef & { part: 'tool' }
  /** 调用 id。 */
  callId: string
}

/** surface 上一个派生消息的节点及其当前持有的块。 */
export interface AccEntry {
  node: AccNode
  message: Message
  /** 节点当前持有的块，按 content 顺序；没有可压缩块时为空数组。 */
  blocks: AccBlock[]
  /** 节点消息的 token 数。 */
  tokens: number
  /** 是否为 ACC 摘要节点。 */
  summary: boolean
}

/** 一组工具调用与结果的精确位置配对（按 surface 顺序一对一 FIFO 绑定，支持跨 turn 复用相同 `callId`）。 */
export interface AccToolPairing {
  /** 每个具体 `tool-call` 块对象对应的结果条目。 */
  readonly resultForCall: ReadonlyMap<ToolCallBlock, AccEntry>
  /** 每个 `tool` 结果节点（按唯一 `node.seq`）对应的调用方条目与 `tool-call` 块。 */
  readonly callForResultSeq: ReadonlyMap<SessionSeq, { readonly caller: AccEntry; readonly block: ToolCallBlock }>
}

/**
 * 按 surface 顺序把每条 `tool` 结果绑定到其之前最近一条尚未配对的同 `callId` 调用块。
 * @param entries - surface 上按模型可见顺序排列的条目列表。
 * @returns 调用块与结果节点之间的双向精确配对表。
 */
export function pairToolEntries(entries: readonly AccEntry[]): AccToolPairing {
  const pendingByCallId = new Map<string, Array<{ caller: AccEntry; block: ToolCallBlock }>>()
  const resultForCall = new Map<ToolCallBlock, AccEntry>()
  const callForResultSeq = new Map<SessionSeq, { readonly caller: AccEntry; readonly block: ToolCallBlock }>()
  for (const entry of entries) {
    if (entry.message.role === 'assistant') {
      for (const block of entry.message.content) {
        if (block.type !== 'tool-call') continue
        let queue = pendingByCallId.get(block.id)
        if (queue === undefined) {
          queue = []
          pendingByCallId.set(block.id, queue)
        }
        queue.push({ caller: entry, block })
      }
    } else if (entry.message.role === 'tool') {
      const matched = pendingByCallId.get(entry.message.toolCallId)?.shift()
      if (matched !== undefined) {
        resultForCall.set(matched.block, entry)
        callForResultSeq.set(entry.node.seq, matched)
      }
    }
  }
  return { resultForCall, callForResultSeq }
}

/** 一次快照的块视图。 */
export interface AccView {
  /** 当前 surface 上派生消息的节点，按模型可见顺序。 */
  entries: AccEntry[]
  /** 全部活跃块，按 surface 顺序。 */
  blocks: AccBlock[]
  /** 本轮可压缩的候选块：位于最后一个摘要之后且不在保护区。 */
  candidates: AccBlock[]
  /** 受保护区覆盖的条目下标。 */
  protectedIndices: ReadonlySet<number>
  /** 受保护条目持有的块。 */
  protectedBlocks: AccBlock[]
  /** 最后一个 ACC 摘要的条目下标；-1 表示尚无摘要。 */
  zoneEdge: number
  /** 存活摘要节点的 token 之和。 */
  zoneTokens: number
  /** 最后一个 ACC 摘要的条目；尚无摘要时为 `undefined`。 */
  lastSummary: AccEntry | undefined
}

/** 把空白折叠后截到 `limit` 个字符。 */
function clip(text: string, limit = 100): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/** 一条消息里某种类型的全部块。 */
function blocksOf<T extends ContentBlock['type']>(message: Message, type: T): Extract<ContentBlock, { type: T }>[] {
  return message.content.filter((block): block is Extract<ContentBlock, { type: T }> => block.type === type)
}

/**
 * 合成块视图：活跃块、候选、保护区与压缩区总量。
 * @param fold - 当前会话的折叠状态。
 * @param messages - `Session.deriveMessages()` 的当前结果。
 * @param pricing - 启发式计价。
 * @param params - 保护区参数与 thinking 块的压缩方式。
 * @returns 本轮的块视图。
 * @throws 当折叠出的节点与派生消息对不上，说明折叠副本已不可信。
 */
export function buildView(
  fold: AccFoldState,
  messages: readonly Message[],
  pricing: AccPricing,
  params: Pick<AccParams, 'tailTurns' | 'tailTokens' | 'tailUserMessages'> & Pick<{ thinkingMode: 'independent' | 'with-tools' }, 'thinkingMode'>,
): AccView {
  const live = fold.nodes.filter(node => !node.empty)
  if (live.length !== messages.length) {
    throw new Error(`acc: folded surface has ${live.length} message nodes but the session derives ${messages.length} messages`)
  }
  const calls = new Map<string, { entry: Message; block: ToolCallBlock }>()
  const entries: AccEntry[] = live.map((node, index) => {
    const message = messages[index] as Message
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'tool-call') calls.set(block.id, { entry: message, block })
      }
    }
    return { node, message, blocks: [], tokens: pricing.message(message), summary: message.source.kind === 'acc-summary' }
  })
  const blocks: AccBlock[] = []
  for (const entry of entries) {
    const { node, message } = entry
    if (node.count === 0) continue
    if (message.role === 'assistant') {
      const reasoning = blocksOf(message, 'reasoning')
      const text = blocksOf(message, 'text')
      if (reasoning.length > 0) {
        entry.blocks.push({ ref: { seq: node.seq, part: 'reasoning' }, number: node.base, tokens: pricing.message(message, reasoning), age: 0, intent: clip(reasoning.map(block => block.text).join('')) })
      }
      if (text.length > 0) {
        entry.blocks.push({ ref: { seq: node.seq, part: 'text' }, number: node.base + 1, tokens: pricing.message(message, text), age: 0, intent: clip(text.map(block => block.text).join('')) })
      }
    } else if (message.role === 'tool') {
      const call = calls.get(message.toolCallId)
      const tool: AccToolBlock = {
        ref: { seq: node.seq, part: 'tool' },
        number: node.base,
        tokens: pricing.message(message) + (call === undefined ? 0 : pricing.message(call.entry, [call.block])),
        age: 0,
        intent: clip(call === undefined ? messageContentText(message) : toolIntent(call.block)),
        callId: message.toolCallId,
      }
      entry.blocks.push(tool)
    } else {
      entry.blocks.push({ ref: { seq: node.seq, part: 'user' }, number: node.base, tokens: pricing.message(message), age: 0, intent: clip(messageContentText(message)) })
    }
    blocks.push(...entry.blocks)
  }
  // 块年龄按真实用户 turn 计：从尾部回溯，遇到真实用户输入前的块归入上一个 turn。
  let age = 0
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as AccEntry
    for (const block of entry.blocks) block.age = age
    if (entry.message.role === 'user' && entry.message.source.kind === 'user') age += 1
  }
  const zoneEdge = entries.findLastIndex(entry => entry.summary)
  const protectedIndices = protectedEntryIndices(entries, params)
  const candidates = entries.flatMap((entry, index) => {
    // 残桩结果只剩一行占位，再压没有收益。
    if (index <= zoneEdge || protectedIndices.has(index) || entry.node.stub) return []
    // with-tools：thinking 块只随所在消息的 tool 对一起离开，不单独进候选。
    if (params.thinkingMode === 'with-tools' && entry.message.role === 'assistant'
      && entry.message.content.some(block => block.type === 'tool-call')) {
      return entry.blocks.filter(block => block.ref.part !== 'reasoning')
    }
    return entry.blocks
  })
  return {
    entries,
    blocks,
    candidates,
    protectedIndices,
    protectedBlocks: entries.flatMap((entry, index) => protectedIndices.has(index) ? entry.blocks : []),
    zoneEdge,
    zoneTokens: entries.reduce((sum, entry) => sum + (entry.summary ? entry.tokens : 0), 0),
    lastSummary: zoneEdge === -1 ? undefined : entries[zoneEdge],
  }
}

/**
 * 工具块的一行意图：模型在参数里写的 `description` 优先，缺失时退回工具名加原始参数。
 * @param call - assistant 消息里的工具调用。
 * @returns 未截断的意图文本。
 */
function toolIntent(call: ToolCallBlock): string {
  const description = descriptionOf(call.arguments)
  return description === undefined ? `${call.name}: ${call.arguments}` : `${call.name}: ${description}`
}

/**
 * 参数 JSON 里的 `description`。历史参数是模型写的外部输入，不是合法 JSON、不是对象，
 * 或该字段不是非空字符串时返回 undefined，让调用方退回原始参数。
 * @param argumentsText - 工具调用的原始参数文本。
 * @returns 模型写的意图描述，或 undefined。
 */
function descriptionOf(argumentsText: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(argumentsText)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const description = (parsed as { description?: unknown }).description
  return typeof description === 'string' && description.trim() !== '' ? description : undefined
}

/** 取一条消息的全部文本；图片等非文本块没有可预览的文字。 */
function messageContentText(message: Message): string {
  /* v8 ignore next -- image blocks reference an attachment the unit fixture cannot mint; they contribute no text */
  return message.content.map(block => block.type === 'text' ? block.text : '').join('')
}

/**
 * 尾部保护区的条目下标：从最后一条开始逐条向前纳入，每纳入一条就比较累计 token 数与
 * 覆盖的 turn 数，任一超过对应限制就停止，先触发者生效。另把最近
 * `tailUserMessages` 条真实用户输入本身划入保护区，与连续尾段取并集。
 * @param entries - 当前 surface 的条目。
 * @param params - 保护区参数。
 * @returns 受保护条目的下标集合。
 */
export function protectedEntryIndices(
  entries: readonly AccEntry[],
  params: Pick<AccParams, 'tailTurns' | 'tailTokens' | 'tailUserMessages'>,
): ReadonlySet<number> {
  const indices = new Set<number>()
  let turns = 0
  let tokens = 0
  let turn: number | undefined
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as AccEntry
    indices.add(index)
    tokens += entry.tokens
    if (entry.node.turn !== turn) {
      turn = entry.node.turn
      turns += 1
    }
    if (turns > params.tailTurns || tokens > params.tailTokens) break
  }
  let users = 0
  for (let index = entries.length - 1; index >= 0 && users < params.tailUserMessages; index -= 1) {
    const message = (entries[index] as AccEntry).message
    if (message.role === 'user' && message.source.kind === 'user') {
      indices.add(index)
      users += 1
    }
  }
  return indices
}

/** 一轮候选清单的渲染结果。 */
export interface AccManifest {
  /** 清单文本，每块一行：`bN | tokens | age | intent`。 */
  text: string
  /** 纳入清单的短号，按渲染顺序。 */
  numbers: number[]
  /** 因超出渲染预算而本轮豁免的块数。 */
  exempt: number
}

/**
 * 渲染当轮清单：按块大小降序，渲染量超过预算后的较小块本轮豁免，下一轮重新进入。
 * @param candidates - 本轮候选块。
 * @param pricing - 启发式计价。
 * @param budget - 清单渲染的 token 预算。
 * @returns 清单文本、纳入的短号与豁免块数。
 */
export function renderManifest(candidates: readonly AccBlock[], pricing: AccPricing, budget: number): AccManifest {
  const ranked = [...candidates].sort((left, right) => right.tokens - left.tokens || left.number - right.number)
  const lines: string[] = []
  const numbers: number[] = []
  let used = 0
  let exempt = 0
  for (const block of ranked) {
    const line = `b${block.number} | ${block.tokens} | ${block.age}t | ${block.intent}`
    const cost = pricing.text(line)
    if (lines.length > 0 && used + cost > budget) {
      exempt += 1
      continue
    }
    lines.push(line)
    numbers.push(block.number)
    used += cost
  }
  return { text: lines.join('\n'), numbers, exempt }
}
