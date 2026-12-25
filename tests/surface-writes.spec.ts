import { describe, expect, it } from 'vitest'
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage, createUserMessage, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type { AccView } from '../src/blocks.ts'
import { pricing } from '../src/measure.ts'
import { ACC_COMPRESS_RECORD_TYPE, type AccBlockPart } from '../src/projection.ts'
import { CHECKPOINT_PREAMBLE, STUB_RESULT_TEXT, blockId, planWrites, type AccWritePlan } from '../src/surface-writes.ts'
import { ROUTE, createSession, foldOf, must, userMessage, viewOf, writeSystem, writeTurn } from './support.ts'

function commit(session: Session, result: AccWritePlan): void {
  appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, result.data)
  session.append(result.inputs)
}

interface PlanOptions {
  method?: 'normal' | 'strong'
  forced?: boolean
  body?: string
  tokensBefore?: number
}

function plan(session: Session, ids: readonly string[], options: PlanOptions = {}): AccWritePlan {
  const fold = foldOf(session)
  const view = viewOf(session)
  return planWrites(
    view,
    fold,
    view.blocks,
    new Set(ids),
    options.method ?? 'normal',
    options.forced ?? false,
    options.body ?? 'the summary',
    { turn: fold.turn, step: fold.step },
    options.tokensBefore ?? 5_000,
    pricing,
  )
}

/** 会话里指定部分的全部块标识，按 surface 顺序。 */
function ids(session: Session, part?: AccBlockPart): string[] {
  return viewOf(session).blocks
    .filter(block => part === undefined || block.ref.part === part)
    .map(block => blockId(block.ref.seq, block.ref.part))
}

function summaryText(depth: number, method: string, blocks: number, tokens: number, body = 'the summary'): string {
  return `<acc-summary depth="${depth}" method="${method}" blocks="${blocks}" tokens="${tokens}">\n${CHECKPOINT_PREAMBLE}\n${body}\n</acc-summary>`
}

function messageTokens(session: Session): number {
  return session.deriveMessages().reduce((sum, message) => sum + pricing.message(message), 0)
}

function expectExactTokensAfter(session: Session, beforeMessageTokens: number, tokensBefore: number, result: AccWritePlan): void {
  const afterMessageTokens = messageTokens(session)
  expect(result.data.tokensAfter).toBe(Math.max(0, Math.round(tokensBefore - (beforeMessageTokens - afterMessageTokens))))
}

/** 模型可见的消息轮廓：角色加内容块类型。 */
function outline(session: Session): string[] {
  return session.deriveMessages().map(message => `${message.role}:${message.content.map(block => block.type).join('+')}`)
}

function summarySource(session: Session): UserMessage['source'] {
  const summary = session.deriveMessages().find(message => message.source.kind === 'acc-summary')
  if (summary === undefined) throw new Error('fixture: no summary')
  return summary.source
}

function three(): Session {
  const session = createSession('three')
  writeSystem(session)
  writeTurn(session, 1, { prompt: 'one', text: 'reply one' })
  writeTurn(session, 2, { prompt: 'two', text: 'reply two' })
  writeTurn(session, 3, { prompt: 'three', text: 'reply three' })
  return session
}

describe('blockId', () => {
  it('names reasoning and text by suffix and everything else by its node', () => {
    expect(blockId(SessionSeq(7), 'reasoning')).toBe('7#r')
    expect(blockId(SessionSeq(7), 'text')).toBe('7#t')
    expect(blockId(SessionSeq(7), 'user')).toBe('7')
    expect(blockId(SessionSeq(7), 'tool')).toBe('7')
  })
})

describe('planWrites', () => {
  it('places the summary on the first removed node and voids the other removed nodes', () => {
    const session = three()
    // 事件 seq：system 0；turn 1 的输入 2、回复 4；turn 3 的输入 14。
    const beforeTokens = messageTokens(session)
    const result = plan(session, ['2', '4#t', '14'])
    expect(result.data).toMatchObject({
      hostSeq: 2,
      voidedRanges: [{ startSeq: 4, endSeq: 4 }, { startSeq: 14, endSeq: 14 }],
      rewrites: [],
      compressedBlockIds: ['2', '4#t', '14'],
      keepSeqs: [8, 10, 16],
      method: 'normal',
      forced: false,
      degradedAppend: false,
      depth: 1,
      tokensBefore: 5_000,
      supersedes: [],
    })
    expect(result.compressed.map(block => block.ref.part)).toEqual(['user', 'text', 'user'])
    expect(result.inputs.map(input => input[0])).toEqual(['user/message', 'developer/message', 'developer/message'])
    commit(session, result)
    expectExactTokensAfter(session, beforeTokens, 5_000, result)
    expect(outline(session)).toEqual(['system:text', 'user:text', 'user:text', 'assistant:text', 'assistant:text'])
    expect(session.deriveMessages()[1]?.content).toEqual([{ type: 'text', text: summaryText(1, 'normal', 3, result.compressedTokens) }])
    expect(summarySource(session)).toEqual({ kind: 'acc-summary', depth: 1, method: 'normal' })
    expect(session.surface.nodes).toEqual([0, 20, 21, 8, 10, 22, 16])
    expect(foldOf(session)).toMatchObject({ broken: false, expect: 0 })
  })

  it('spells out every replacement intent', () => {
    const session = three()
    const result = plan(session, ['2', '4#t', '14'])
    expect(result.inputs.map(input => input[2])).toEqual([
      { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [2] },
      { surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 }, sourceEventSeqs: [4] },
      { surfaceOp: { op: 'replace', startSeq: 14, endSeq: 14 }, sourceEventSeqs: [14] },
    ])
  })

  it('keeps a caller whose other blocks stay and replaces the folded result with a stub', () => {
    const session = createSession('partial')
    writeSystem(session)
    writeTurn(session, 1, { prompt: 'one', reasoning: 'think', text: 'say', tools: [['read', 'a'], ['write', 'b']] })
    // 事件 seq：输入 2、回复 4、第一个结果 6、第二个结果 8；批次的三个事件是 11、12、13。
    const result = plan(session, ['4#r', '8'])
    expect(result.data).toMatchObject({
      hostSeq: null,
      voidedRanges: [],
      stubbedResults: [8],
      degradedAppend: true,
      rewrites: [{ seq: 4, dropReasoning: true, dropText: false }],
      compressedBlockIds: ['4#r', '8'],
      keepSeqs: [2, 4, 6],
    })
    commit(session, result)
    // 调用留着，结果换成占位：调用与结果仍然成对，第一个工具对原样保留。
    expect(outline(session)).toEqual([
      'system:text',
      'user:text',
      'assistant:text+tool-call+tool-call',
      'tool:text',
      'tool:text',
      'user:text',
    ])
    expect(session.deriveMessages().at(-2)?.content).toEqual([{ type: 'text', text: STUB_RESULT_TEXT }])
    expect(session.deriveMessages().at(-1)?.content).toEqual([{ type: 'text', text: summaryText(1, 'normal', 2, result.compressedTokens) }])
    expect(session.surface.nodes).toEqual([0, 2, 4, 6, 13, 12])
    expect(foldOf(session)).toMatchObject({ broken: false, expect: 0 })
    // 残桩不再是候选。
    expect(viewOf(session).candidates.map(block => block.ref.seq)).not.toContain(13)
  })

  it('leaves a stub beside the call when a tool pair folds alone', () => {
    const session = createSession('pair')
    writeSystem(session)
    writeTurn(session, 1, { prompt: 'one', text: 'say', tools: [['read', 'a']] })
    const result = plan(session, ['6'])
    expect(result.data).toMatchObject({
      hostSeq: null,
      voidedRanges: [],
      stubbedResults: [6],
      degradedAppend: true,
      rewrites: [],
    })
    expect(result.data.compressedBlockIds).toEqual(['6'])
    commit(session, result)
    expect(outline(session)).toEqual(['system:text', 'user:text', 'assistant:text+tool-call', 'tool:text', 'user:text'])
    const tail = session.surface.nodes.at(-1)
    if (tail === undefined) throw new Error('fixture: empty surface')
    expect(toolPairingBalancedBefore(session, tail)).toBe(true)
  })

  it('removes a caller together with its tool pairs and keeps the surface pairing balanced', () => {
    const session = createSession('pair-gone')
    writeSystem(session)
    writeTurn(session, 1, { prompt: 'one', text: 'say', tools: [['read', 'a']] })
    // 事件 seq：输入 2、回复 4、结果 6。
    const result = plan(session, ['4#t', '6'])
    expect(result.data).toMatchObject({
      hostSeq: 4,
      voidedRanges: [{ startSeq: 6, endSeq: 6 }],
      stubbedResults: [],
      rewrites: [],
      degradedAppend: false,
    })
    commit(session, result)
    expect(outline(session)).toEqual(['system:text', 'user:text', 'user:text'])
    const tail = session.surface.nodes.at(-1)
    if (tail === undefined) throw new Error('fixture: empty surface')
    // surface 的配对账本只看事件：调用与结果一起离开，尾部仍然平衡。
    expect(toolPairingBalancedAfter(session, tail)).toBe(true)
    expect(toolPairingBalancedBefore(session, tail)).toBe(true)
  })

  it('carries the recorded failure and metadata of a stubbed result back unchanged', () => {
    const cases = [
      { error: { name: 'ToolError', code: 'E_READ', reason: 'missing' }, meta: { attempt: 1 } },
      { error: { name: 'ToolError', code: 'E_READ' } },
    ]
    for (const [index, extra] of cases.entries()) {
      const session = createSession(`failure-${index}`)
      writeSystem(session)
      session.append('turn/start', { turn: 1 })
      session.append('user/message', userMessage('one'), { surfaceOp: 'append' })
      session.append('step/start', { turn: 1, step: 1 })
      const callId = brandString<ToolCallId>(`call-1-${index}`)
      session.append('assistant/message', {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'say' }, { type: 'tool-call', id: callId, name: 'read', arguments: '{}' }],
          source: ROUTE,
        }),
      }, { surfaceOp: 'append' })
      session.append('tool/call', { turn: 1, step: 1, callId, name: 'read', arguments: '{}' })
      // 事件 seq：结果 6。
      session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId, content: [{ type: 'text', text: 'boom' }], isError: true }),
        ...extra,
      }, { surfaceOp: 'append' })
      const result = plan(session, ['6'])
      const stub = result.inputs.at(-1)
      if (stub?.[0] !== 'tool/result') throw new Error('fixture: the stub write is missing')
      expect(stub[1]).toMatchObject({ turn: 1, step: 1, ...extra })
      commit(session, result)
      expect(session.deriveMessages().find(message => message.role === 'tool')).toMatchObject({
        toolCallId: callId,
        isError: true,
        content: [{ type: 'text', text: STUB_RESULT_TEXT }],
      })
    }
  })

  it('appends the summary when no node leaves whole', () => {
    const session = createSession('append')
    writeSystem(session)
    writeTurn(session, 1, { prompt: 'one', reasoning: 'think', text: 'say', tools: [['read', 'a']] })
    const result = plan(session, ['4#r'], { tokensBefore: 0 })
    const beforeTokens = messageTokens(session)
    expect(result.data).toMatchObject({
      hostSeq: null,
      voidedRanges: [],
      degradedAppend: true,
    })
    expect(result.inputs).toHaveLength(1)
    expect(result.inputs[0]?.[2]).toEqual({ surfaceOp: 'append' })
    commit(session, result)
    expectExactTokensAfter(session, beforeTokens, 0, result)
    expect(outline(session).slice(-2)).toEqual(['tool:text', 'user:text'])
    expect(session.surface.nodes.at(-1)).toBe(10)
    expect(foldOf(session)).toMatchObject({ broken: false, expect: 0 })
  })

  it('marks a forced compression on the decision and the summary source', () => {
    const session = three()
    const result = plan(session, ['2', '4#t'], { forced: true })
    expect(result.data).toMatchObject({ forced: true, method: 'normal', hostSeq: 2 })
    commit(session, result)
    expect(summarySource(session)).toEqual({ kind: 'acc-summary', depth: 1, method: 'normal', forced: true })
  })

  it('absorbs neighbouring empty nodes into one void range and never touches the system node', () => {
    const session = createSession('absorb')
    writeSystem(session)
    const first = writeTurn(session, 1, { prompt: 'one', text: 'reply one' })
    const empty = session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({ content: [], source: ROUTE }),
    }, { surfaceOp: 'append' }).seq
    const second = writeTurn(session, 2, { prompt: 'two', text: 'reply two' })
    const result = plan(session, ids(session))
    expect(result.data.hostSeq).toBe(must(first.user))
    expect(result.data.voidedRanges).toEqual([{ startSeq: must(first.assistant), endSeq: must(second.assistant) }])
    expect(result.inputs[1]?.[2]).toEqual({
      surfaceOp: { op: 'replace', startSeq: must(first.assistant), endSeq: must(second.assistant) },
      sourceEventSeqs: [must(first.assistant), empty, must(second.user), must(second.assistant)],
    })
    commit(session, result)
    expect(outline(session)).toEqual(['system:text', 'user:text'])
    expect(session.surface.nodes).toEqual([0, 15, 16])
    expect(foldOf(session)).toMatchObject({ broken: false, expect: 0 })
  })

  it('folds the frozen prefix and the older summary into one strong summary', () => {
    const session = createSession('strong')
    writeSystem(session)
    writeTurn(session, 1, { prompt: 'keep me', text: 'reply one' })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'hint' }], source: { kind: 'acc-hint' } }), { surfaceOp: 'append' })
    writeTurn(session, 2, { prompt: 'fold me', text: 'reply two' })
    // 第一次常规压缩：摘要 15 落在 turn 2 的输入上，它之前的输入、回复与提示成为冻结区。
    commit(session, plan(session, ['9', '11#t']))
    writeTurn(session, 3, { prompt: 'three', text: 'reply three' })
    const beforeView = viewOf(session)
    const result = plan(session, ['18', '20#t'], { method: 'strong' })
    const beforeTokens = messageTokens(session)
    expect(result.supersededTokens).toBe(beforeView.zoneTokens)
    expect(result.supersededTokens).toBeGreaterThan(0)
    expect(result.data).toMatchObject({
      method: 'strong',
      hostSeq: 2,
      voidedRanges: [{ startSeq: 4, endSeq: 20 }],
      supersedes: [15],
      depth: 2,
      degradedAppend: false,
      compressedBlockIds: ['2', '4#t', '18', '20#t'],
    })
    commit(session, result)
    expectExactTokensAfter(session, beforeTokens, 5_000, result)
    expect(outline(session)).toEqual(['system:text', 'user:text'])
    expect(session.deriveMessages()[1]?.content).toEqual([{
      type: 'text',
      text: summaryText(2, 'strong', 4, result.compressedTokens),
    }])
    expect(summarySource(session)).toEqual({ kind: 'acc-summary', depth: 2, method: 'strong' })
    expect(session.surface.nodes).toEqual([0, 24, 25])
    expect(foldOf(session)).toMatchObject({ broken: false, expect: 0 })
  })

  it('keeps a caller whose result node has not landed instead of removing the call', () => {
    const session = createSession('orphan-call')
    writeSystem(session)
    writeTurn(session, 1, { prompt: 'one', text: 'say', tools: [['read', 'a']] })
    // 源视图里的另一种配对缺口：结果节点已不在 surface 上，调用却还在。
    const view = viewOf(session)
    const resultSeq = must(view.entries.find(entry => entry.message.role === 'tool')?.node.seq)
    const orphaned: AccView = {
      ...view,
      entries: view.entries.filter(entry => entry.message.role !== 'tool'),
      blocks: view.blocks.filter(block => block.ref.part !== 'tool'),
    }
    const whole = foldOf(session)
    const result = planWrites(
      orphaned,
      { ...whole, nodes: whole.nodes.filter(node => node.seq !== resultSeq) },
      orphaned.blocks,
      new Set(['4#t']),
      'normal',
      false,
      'body',
      { turn: 1, step: 1 },
      0,
      pricing,
    )
    // 无结果节点的调用不能当成“结果已离开”整删（并发工具可能尚未返回结果）；最多改写其文本块，调用保留。
    expect(result.data).toMatchObject({
      hostSeq: null,
      voidedRanges: [],
      stubbedResults: [],
      rewrites: [{ seq: 4, dropReasoning: false, dropText: true }],
      degradedAppend: true,
    })
  })

  it('voids an orphaned result without rewriting a caller', () => {
    const session = createSession('orphan')
    writeSystem(session)
    writeTurn(session, 1, { prompt: 'one', text: 'say', tools: [['read', 'a']] })
    // 源视图里的配对缺口：调用已不在 assistant 消息上，结果却还在。
    const view = viewOf(session)
    const orphaned: AccView = {
      ...view,
      entries: view.entries.map(entry => entry.message.role !== 'assistant' ? entry : {
        ...entry,
        message: { ...entry.message, content: entry.message.content.filter(block => block.type !== 'tool-call') },
      }),
    }
    const result = planWrites(orphaned, foldOf(session), view.blocks, new Set(['6']), 'normal', false, 'body', { turn: 1, step: 1 }, 0, pricing)
    expect(result.data).toMatchObject({ hostSeq: 6, voidedRanges: [], rewrites: [], degradedAppend: false })
    expect(result.data.compressedBlockIds).toEqual(['6'])
  })
})
