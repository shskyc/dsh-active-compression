/**
 * 压缩写入计划：把"压哪些块"翻译成一次批量提交的事件序列。
 *
 * 一个 `acc/compress` 声明事件开头，随后是摘要节点、空节点与残桩结果，全部放进同一个 append 批次：
 * 批次整组预校验，任何一步不合法则整组不落日志，压缩不会出现部分生效的中间态。
 *
 * 工具对不能靠消息投影删除调用：surface 的配对账本与不加载本插件的读者都只看事件本身，
 * 删掉调用而置空结果会留下无人回答的调用。所以调用方保留时，被压的结果换成一条占位结果；
 * 调用方整条移除时，它的全部结果节点一起移除。
 *
 * @module
 */

import type { ContentBlock, Message, MessageSourceMap, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import { createDeveloperMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { SessionSeq, type SessionEventInput } from '@deepseek-ai/dsh-session'
import type { AccBlock, AccPricing, AccView } from './blocks.ts'
import { pairToolEntries } from './blocks.ts'
import type { AccBlockPart, AccCompressData, AccRange, AccRewrite } from './projection.ts'
import type { AccFoldState, AccNode, ToolResultRest } from './rebuild.ts'

/** 一次压缩要提交的全部内容。 */
export interface AccWritePlan {
  /** `acc/compress` 声明事件的数据。 */
  data: AccCompressData
  /** 单次批量提交的事件输入，顺序固定：声明、摘要、空节点、残桩结果。 */
  inputs: SessionEventInput[]
  /** 被压块，按 surface 顺序。 */
  compressed: AccBlock[]
  /** 被压块的 token 之和。 */
  compressedTokens: number
  /** 强压缩被替换掉的旧摘要节点 token 之和。 */
  supersededTokens: number
  /** 按前后投影消息精确计价的净 token 回收（可为负：摘要信封比删掉的短内容更大时上下文略增）。 */
  reclaimedTokens: number
  /** 附加在摘要里的归档区间索引 UTF-8 字节数。 */
  archiveIndexBytes: number
}

/** 摘要节点里放在模型正文之前的一句说明。 */
export const CHECKPOINT_PREAMBLE
  = 'This is an automatically generated checkpoint of earlier history. Continue from the messages after it; do not repeat work it already records.'

/** 残桩结果写给模型的全部内容：调用方还留在上下文里，结果已经折叠。 */
export const STUB_RESULT_TEXT
  = '[Tool result folded into the compression summary. Call the tool again if you need its output.]'

/**
 * 块的持久标识：reasoning 与 text 块带各自的后缀，user 节点与 tool 对的结果节点用裸 seq。
 * @param seq - 块所在节点的 seq。
 * @param part - 块在节点里占的部分。
 * @returns 块标识。
 */
export function blockId(seq: SessionSeq, part: AccBlockPart): string {
  if (part === 'reasoning') return `${seq}#r`
  if (part === 'text') return `${seq}#t`
  return `${seq}`
}

/**
 * assistant 消息删除选定的 reasoning 与 text 块之后留下的内容块；工具调用总是留下。
 * @param message - 被改写的 assistant 消息。
 * @param dropReasoning - 是否删除全部 reasoning 块。
 * @param dropText - 是否删除全部 text 块。
 * @returns 留下的内容块。
 */
function remainingBlocks(message: Pick<Message, 'content'>, dropReasoning: boolean, dropText: boolean): ContentBlock[] {
  return message.content.filter((block) => {
    if (block.type === 'reasoning') return !dropReasoning
    return block.type !== 'text' || !dropText
  })
}

/**
 * 把折叠时记下的失败信息还原成事件载荷里的形态：`null` 表示事件里没有这个字段。
 * @param error - 折叠状态里的失败信息。
 * @returns `tool/result` 事件载荷的 `error` 字段。
 */
function errorOf(error: NonNullable<ToolResultRest['error']>): { name: string; code: string; reason?: string } {
  const { reason, ...rest } = error
  return { ...rest, ...(reason === null ? {} : { reason }) }
}

/**
 * 节点能否并入被空节点替换的段：system 节点与摘要宿主不能，其余被移除或不派生消息的节点可以。
 * @param node - 待判定的节点。
 * @param voided - 本次要替换成空节点的 seq。
 * @param host - 摘要宿主；它已被摘要的 replace 占用。
 * @returns 是否可并入。
 */
function joinable(node: AccNode | undefined, voided: ReadonlySet<SessionSeq>, host: SessionSeq | null): boolean {
  if (node === undefined || node.seq === host || node.role === 'system') return false
  return voided.has(node.seq) || node.empty
}

/**
 * surface 上将被空节点替换的连续节点段：被整节点移除的节点，加上与它们相邻、不派生消息的空节点。
 * @param nodes - 当前 surface 的完整节点序列。
 * @param voided - 本次要替换成空节点的 seq。
 * @param host - 摘要宿主；它已被摘要的 replace 占用，不并入任何段。
 * @returns 每个含至少一个被移除节点的连续段，及其全部成员 seq。
 */
function removedSpans(
  nodes: readonly AccNode[],
  voided: ReadonlySet<SessionSeq>,
  host: SessionSeq | null,
): { range: AccRange; seqs: SessionSeq[] }[] {
  const spans: { range: AccRange; seqs: SessionSeq[] }[] = []
  for (let index = 0; index < nodes.length;) {
    const first = nodes[index]
    if (first === undefined || !joinable(first, voided, host)) {
      index++
      continue
    }
    let last = first
    let joins = voided.has(first.seq)
    for (let next = index + 1; next < nodes.length; next++) {
      const node = nodes[next]
      if (node === undefined || !joinable(node, voided, host)) break
      last = node
      if (voided.has(node.seq)) joins = true
    }
    const seqs: SessionSeq[] = []
    for (const node of nodes.slice(index, nodes.indexOf(last) + 1)) seqs.push(node.seq)
    if (joins) spans.push({ range: { startSeq: first.seq, endSeq: last.seq }, seqs })
    index += seqs.length
  }
  return spans
}

/** 归档索引最多占用约 6K 字符；超出明确披露未列出的 ID 数。 */
const ARCHIVE_INDEX_MAX_CHARS = 6_000

/**
 * 把正整数 ID 排序去重后压缩为连续闭区间文本（如 `1-7, 9`）。
 * @param ids - 归档 ID 列表。
 * @returns 区间字符串。
 */
export function formatArchiveIdRanges(ids: readonly number[]): string {
  const unique = [...new Set(ids.filter(id => Number.isInteger(id) && id > 0))].sort((a, b) => a - b)
  const parts: string[] = []
  for (let index = 0; index < unique.length;) {
    const start = unique[index]!
    let end = start
    while (index + 1 < unique.length && unique[index + 1] === end + 1) {
      index++
      end = unique[index]!
    }
    parts.push(start === end ? `${start}` : `${start}-${end}`)
    index++
  }
  return parts.join(', ')
}

/**
 * 渲染被移除工具结果的紧凑账本索引；保留在 surface 上的残桩自身仍带编号，无需重复列。
 * @param ids - 本次从 surface 移除且可恢复的账本 ID。
 * @returns Markdown 段落；无 ID 时为空串。
 */
export function renderArchiveIndex(ids: readonly number[]): string {
  const unique = [...new Set(ids.filter(id => Number.isInteger(id) && id > 0))].sort((a, b) => a - b)
  if (unique.length === 0) return ''
  const header = '## Folded archive index (host-derived)\n\n'
    + 'Folded tool results remain recoverable in the local archive. Ranges are inclusive (`1-7` means IDs 1 through 7). '
    + 'Open one by ID with `read_archived_tool {"id":N}`, or locate entries with `search_archived_tools`. '
    + 'Original tool text is preserved in the local ledger.\n\nArchive IDs: '
  const items = formatArchiveIdRanges(unique).split(', ')
  const kept: string[] = []
  let keptCount = 0
  for (const item of items) {
    const dash = item.indexOf('-')
    const span = dash < 0 ? 1 : Number(item.slice(dash + 1)) - Number(item.slice(0, dash)) + 1
    const candidate = [...kept, item].join(', ')
    // 预留截断说明的字符预算，确保最终字符串仍严格受上限约束。
    if (`${header}${candidate}`.length + 140 > ARCHIVE_INDEX_MAX_CHARS) break
    kept.push(item)
    keptCount += span
  }
  const omitted = unique.length - keptCount
  const suffix = omitted > 0
    ? `\n[Archive index truncated: ${omitted} archived id(s) omitted here; use search_archived_tools to locate them.]`
    : ''
  return `${header}${kept.join(', ')}${suffix}`
}

/**
 * 一次压缩的写入计划。
 * @param view - 本次压缩之前的块视图。
 * @param fold - 当前折叠状态；区间在它的完整节点序列上合并。
 * @param manifest - 当轮清单里的块；没有被压缩的记为保留块。
 * @param compressed - 要压缩的块标识。
 * @param method - `normal` 在第一个被整体移除的节点处放置摘要；`strong` 同时重置冻结前缀与全部旧摘要。
 * @param forced - 是否由宿主强制轮触发。
 * @param body - 模型写的摘要正文。
 * @param placement - 写入空节点时使用的 turn 与 step。
 * @param tokensBefore - 压缩前的请求总量。
 * @param pricing - 启发式计价。
 * @param toolStubTexts - 可选的按 seq 指定的工具结果墓碑文本；缺省使用 ACC 通用残桩。
 * @param archiveIds - 本次已写入本地账本的“结果节点 seq → 账本 ID”，用于整组移除时生成摘要索引。
 * @returns 声明数据、待提交的事件序列与被压块。
 */
export function planWrites(
  view: AccView,
  fold: AccFoldState,
  manifest: readonly AccBlock[],
  compressed: ReadonlySet<string>,
  method: 'normal' | 'strong',
  forced: boolean,
  body: string,
  placement: { turn: number; step: number },
  tokensBefore: number,
  pricing: AccPricing,
  toolStubTexts?: ReadonlyMap<number, string>,
  archiveIds?: ReadonlyMap<number, number>,
): AccWritePlan {
  const strong = method === 'strong'
  const targets = new Set(compressed)
  // 强压缩把冻结区（最后一个摘要及其之前的全部节点）整段折进新摘要。
  if (strong) {
    for (const entry of view.entries.slice(0, view.zoneEdge + 1)) {
      for (const block of entry.blocks) targets.add(blockId(block.ref.seq, block.ref.part))
    }
  }
  // 按 surface 顺序一对一 FIFO 配对，防止跨 turn 重复 toolCallId 时 Map 覆盖导致删错调用壳、留下孤儿结果。
  const pairing = pairToolEntries(view.entries)

  // 第一遍决定哪些调用方整条移除：删完只剩工具调用，且这些调用回答的结果全部离开 surface。
  // 部分结果被压、部分保留的调用方必须留下，被压的结果换成残桩以保持宿主工具配对。
  // 非保护区的旧残桩允许随整组一起清掉；只要组内有一个 live 结果留下，该组旧残桩就不动。
  const callersToRemove = new Set<SessionSeq>()
  const deferredStubCallerIndices: number[] = []
  const protectedSeqs = new Set(
    view.entries.filter((_, index) => view.protectedIndices.has(index)).map(entry => entry.node.seq),
  )
  for (const [index, entry] of view.entries.entries()) {
    if (entry.message.role !== 'assistant') continue
    const dropReasoning = entry.blocks.some(block => block.ref.part === 'reasoning' && targets.has(blockId(block.ref.seq, 'reasoning')))
    const dropText = entry.blocks.some(block => block.ref.part === 'text' && targets.has(blockId(block.ref.seq, 'text')))
    const rest = remainingBlocks(entry.message, dropReasoning, dropText)
    let hasStubResult = false
    let hasLiveTargetedResult = false
    const resultsLeave = entry.message.content.every((block) => {
      if (block.type !== 'tool-call') return true
      const result = pairing.resultForCall.get(block)
      // 结果尚未落盘（如同一批并发执行中的工具）时调用方与迟到结果都还在，不能当成已离开整删调用壳。
      if (result === undefined) return false
      if (result.node.stub) {
        hasStubResult = true
        return !protectedSeqs.has(result.node.seq) && !protectedSeqs.has(entry.node.seq)
      }
      const leaves = result.blocks.every(item => targets.has(blockId(item.ref.seq, item.ref.part)))
      if (leaves) hasLiveTargetedResult = true
      return leaves
    })
    if (!rest.every(block => block.type === 'tool-call') || !resultsLeave) continue
    // normal 下纯旧残桩组暂缓到首个业务改动位置确定后再决定，避免跨越保留业务块前移摘要宿点、打断左侧前缀。
    if (!strong && hasStubResult && !hasLiveTargetedResult && !dropReasoning && !dropText) {
      deferredStubCallerIndices.push(index)
      continue
    }
    callersToRemove.add(entry.node.seq)
  }

  const removed = new Set<SessionSeq>()
  const stubbed: { node: AccNode; message: ToolResultMessage }[] = []
  const rewrites: AccRewrite[] = []
  const compressedBlocks: AccBlock[] = []
  const supersedes: SessionSeq[] = []
  let supersededTokens = 0
  let firstPrimaryMutationIndex = -1
  const markPrimaryMutation = (index: number): void => {
    if (firstPrimaryMutationIndex === -1) firstPrimaryMutationIndex = index
  }
  const deferredHintIndices: number[] = []
  for (const [index, entry] of view.entries.entries()) {
    const dropped = entry.blocks.filter(block => targets.has(blockId(block.ref.seq, block.ref.part)))
    compressedBlocks.push(...dropped)
    const inFrozen = strong && index <= view.zoneEdge
    if (entry.message.role === 'assistant') {
      if (callersToRemove.has(entry.node.seq)) {
        markPrimaryMutation(index)
        removed.add(entry.node.seq)
        for (const block of entry.message.content) {
          if (block.type === 'tool-call') {
            const result = pairing.resultForCall.get(block)
            if (result !== undefined) removed.add(result.node.seq)
          }
        }
      } else if (dropped.length > 0) {
        markPrimaryMutation(index)
        rewrites.push({
          seq: entry.node.seq,
          dropReasoning: dropped.some(block => block.ref.part === 'reasoning'),
          dropText: dropped.some(block => block.ref.part === 'text'),
        })
      }
      continue
    }
    if (entry.message.role === 'tool') {
      // 已随整组调用方移除的结果不能再塞进残桩，否则会把已删节点换成残桩而破坏配对。
      if (removed.has(entry.node.seq) || dropped.length === 0) continue
      // 调用方留下的结果不置空，换成残桩；孤儿结果照常整节点移除。
      markPrimaryMutation(index)
      if (!pairing.callForResultSeq.has(entry.node.seq)) removed.add(entry.node.seq)
      else stubbed.push({ node: entry.node, message: entry.message })
      continue
    }
    const sourceKind = (entry.message.source as { kind?: string } | undefined)?.kind
    const isHint = entry.message.role !== 'system' && sourceKind === 'acc-hint'
    if (dropped.length > 0) markPrimaryMutation(index)
    // 非冻结的旧 hint 延后到前缀边界判定；冻结区既有清理行为保持不变。
    if (isHint && dropped.length === 0 && !inFrozen) {
      deferredHintIndices.push(index)
    } else if (dropped.length > 0 || isHint || (inFrozen && entry.blocks.length === 0 && entry.message.role !== 'system')) {
      removed.add(entry.node.seq)
      if (entry.summary) {
        supersedes.push(entry.node.seq)
        supersededTokens += entry.tokens
      }
    }
  }

  // 非冻结区的前缀保护：若待清理的旧 hint 或纯残桩壳位于本轮业务改动之前且中间夹着保留的业务节点，
  // 现在删它会让摘要宿点越过那些保留节点、破坏左侧 KV 前缀，因此留给后续 strong 再清。
  const canCleanWithoutBreakingPrefix = (candidateIndex: number): boolean => {
    if (strong || candidateIndex <= view.zoneEdge) return true
    if (firstPrimaryMutationIndex === -1 || candidateIndex >= firstPrimaryMutationIndex) return true
    for (let cursor = candidateIndex + 1; cursor < firstPrimaryMutationIndex; cursor++) {
      const between = view.entries[cursor]
      if (between === undefined || removed.has(between.node.seq)) continue
      if (between.message.source.kind === 'acc-hint') continue
      if (between.message.role === 'tool' && between.node.stub) continue
      return false
    }
    return true
  }
  for (let i = deferredStubCallerIndices.length - 1; i >= 0; i -= 1) {
    const callerIndex = deferredStubCallerIndices[i]!
    if (!canCleanWithoutBreakingPrefix(callerIndex)) continue
    const callerEntry = view.entries[callerIndex]
    if (callerEntry === undefined) continue
    removed.add(callerEntry.node.seq)
    for (const block of callerEntry.message.content) {
      if (block.type !== 'tool-call') continue
      const result = pairing.resultForCall.get(block)
      if (result !== undefined) removed.add(result.node.seq)
    }
  }
  for (const hintIndex of deferredHintIndices) {
    if (canCleanWithoutBreakingPrefix(hintIndex)) {
      const entry = view.entries[hintIndex]
      if (entry !== undefined) removed.add(entry.node.seq)
    }
  }

  const removedArchiveIds = new Set<number>()
  for (const entry of view.entries) {
    if (entry.message.role !== 'tool' || !removed.has(entry.node.seq)) continue
    const mapped = archiveIds?.get(entry.node.seq)
    if (mapped !== undefined) removedArchiveIds.add(mapped)
    const text = entry.message.content.map(block => block.type === 'text' ? block.text : '').join('')
    // 只从残桩或已知外置指针提取旧 ID，避免把普通工具正文里碰巧出现的 #数字 当成账本 ID。
    if (!entry.node.stub && !text.startsWith('[已归档]') && !text.includes('archive #')) continue
    for (const match of text.matchAll(/\[已归档\]\s+#(\d+)/g)) removedArchiveIds.add(Number(match[1]))
    for (const match of text.matchAll(/(?:^|\s)archive\s+#(\d+)/g)) removedArchiveIds.add(Number(match[1]))
  }
  const archiveIndex = renderArchiveIndex([...removedArchiveIds])
  const archiveIndexBytes = Buffer.byteLength(archiveIndex, 'utf8')
  const fullBody = [body.trim(), archiveIndex].filter(section => section !== '').join('\n\n')

  // 摘要宿主是本次第一个被整体移除的节点：摘要落在它的位置，它之前的内容从此不再变化。
  const host = fold.nodes.find(node => removed.has(node.seq))
  const hostSeq = host === undefined ? null : host.seq
  const voided = new Set(removed)
  if (hostSeq !== null) voided.delete(hostSeq)
  const spans = removedSpans(fold.nodes, voided, hostSeq)
  // 空置占位节点是 developer/message：格式校验要求它落在打开的 turn 与 step 里。
  // 调用方传入的位置必须与折叠出的当前 turn/step 一致，否则整组写入会被拒绝。
  if (spans.length > 0 && (placement.turn !== fold.turn || placement.step !== fold.step)) {
    throw new Error(
      `acc: void placeholders require the open turn/step; placement ${placement.turn}/${placement.step} does not match the folded ${fold.turn}/${fold.step}`,
    )
  }
  const tokens = compressedBlocks.reduce((sum, block) => sum + block.tokens, 0)
  let depth = 1
  const previous = view.lastSummary?.message
  if (previous !== undefined && previous.role === 'user' && previous.source.kind === 'acc-summary') depth = previous.source.depth + 1
  const text = [
    `<acc-summary depth="${depth}" method="${method}" blocks="${compressedBlocks.length}" tokens="${tokens}">`,
    CHECKPOINT_PREAMBLE,
    fullBody,
    '</acc-summary>',
  ].join('\n')
  const summaryTokens = pricing.text(text)
  const source: MessageSourceMap['acc-summary'] = { kind: 'acc-summary', depth, method }
  if (forced) source.forced = true
  const summary = createUserMessage({ content: [{ type: 'text', text }], source })

  // 按前后投影消息逐条差计价，覆盖非块节点清理、空壳删除、消息重写、残桩与新摘要全部变化。
  const rewriteBySeq = new Map(rewrites.map(rewrite => [rewrite.seq, rewrite]))
  const stubTextBySeq = new Map(stubbed.map(stub => [stub.node.seq, toolStubTexts?.get(stub.node.seq) ?? STUB_RESULT_TEXT]))
  let beforeLiveTokens = 0
  let afterLiveTokens = 0
  for (const entry of view.entries) {
    beforeLiveTokens += entry.tokens
    if (removed.has(entry.node.seq)) continue
    const stubText = stubTextBySeq.get(entry.node.seq)
    if (stubText !== undefined) {
      afterLiveTokens += pricing.message({ ...entry.message, content: [{ type: 'text', text: stubText }] })
      continue
    }
    const rewrite = rewriteBySeq.get(entry.node.seq)
    if (rewrite !== undefined) {
      const nextContent = remainingBlocks(entry.message, rewrite.dropReasoning, rewrite.dropText)
      if (nextContent.length > 0) afterLiveTokens += pricing.message({ ...entry.message, content: nextContent })
      continue
    }
    afterLiveTokens += entry.tokens
  }
  afterLiveTokens += pricing.message(summary)
  const netDelta = beforeLiveTokens - afterLiveTokens
  const reclaimedTokens = Math.round(netDelta)
  const tokensAfter = Math.max(0, Math.round(tokensBefore - reclaimedTokens))
  const data: AccCompressData = {
    hostSeq,
    voidedRanges: spans.map(span => span.range),
    stubbedResults: stubbed.map(stub => stub.node.seq),
    rewrites,
    compressedBlockIds: compressedBlocks.map(block => blockId(block.ref.seq, block.ref.part)),
    keepSeqs: [
      ...new Set(manifest
        .filter(block => !targets.has(blockId(block.ref.seq, block.ref.part)))
        .map(block => block.ref.seq)),
    ],
    method,
    forced,
    degradedAppend: hostSeq === null,
    depth,
    tokensBefore,
    tokensAfter,
    summaryTokens,
    supersedes,
  }
  const inputs: SessionEventInput[] = []
  if (hostSeq === null) {
    inputs.push(['user/message', summary, { surfaceOp: 'append' }])
  } else {
    inputs.push([
      'user/message',
      summary,
      { surfaceOp: { op: 'replace', startSeq: hostSeq, endSeq: hostSeq }, sourceEventSeqs: [hostSeq] },
    ])
  }
  const placeholder = createDeveloperMessage({ content: [], source: { kind: 'acc-void' } })
  for (const span of spans) {
    inputs.push([
      'developer/message',
      { ...placement, message: placeholder },
      { surfaceOp: { op: 'replace', ...span.range }, sourceEventSeqs: span.seqs },
    ])
  }
  for (const stub of stubbed) {
    // surface 只允许工具结果的替换改内容：载荷的其余字段与消息身份原样带回。
    const rest = stub.node.result
    /* v8 ignore next -- every folded tool node records its payload when it enters the surface */
    if (rest === null) throw new Error(`acc: tool result at seq ${stub.node.seq} has no recorded payload`)
    inputs.push([
      'tool/result',
      {
        turn: rest.turn,
        step: rest.step,
        ...(rest.error === null ? {} : { error: errorOf(rest.error) }),
        ...(rest.meta === null ? {} : { meta: rest.meta }),
        message: deepFreeze({ ...stub.message, content: [{ type: 'text', text: toolStubTexts?.get(stub.node.seq) ?? STUB_RESULT_TEXT }] }),
      },
      { surfaceOp: { op: 'replace', startSeq: stub.node.seq, endSeq: stub.node.seq }, sourceEventSeqs: [stub.node.seq] },
    ])
  }
  return { data, inputs, compressed: compressedBlocks, compressedTokens: tokens, supersededTokens, reclaimedTokens, archiveIndexBytes }
}
