import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createUserMessage, type ContentBlock, type Message, type ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
  type SessionMessageProjectionContext,
} from '@deepseek-ai/dsh-session'
import { Session, appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type { AccCompressData, AccRewrite } from '../src/projection.ts'
import { ACC_COMPRESS_RECORD_TYPE, accCompressProjection, projectAccCompress } from '../src/projection.ts'
import { createBareSession, createSession, must, writeSystem, writeTurn } from './support.ts'

function data(rewrites: AccRewrite[], rest: Partial<AccCompressData> = {}): AccCompressData {
  return {
    hostSeq: null,
    voidedRanges: [],
    stubbedResults: [],
    rewrites,
    compressedBlockIds: [],
    keepSeqs: [],
    method: 'normal',
    forced: false,
    degradedAppend: true,
    depth: 1,
    tokensBefore: 0,
    tokensAfter: 0,
    summaryTokens: 0,
    supersedes: [],
    ...rest,
  }
}

/** 取夹具里唯一的 assistant 事件 seq。 */
function assistantSeq(session: Session): SessionSeq {
  return must(session.snapshotEvents().find(entry => entry.type === 'assistant/message')?.seq)
}

function assistantOf(session: Session): Message {
  const message = session.deriveMessages().find(entry => entry.role === 'assistant')
  if (message === undefined) throw new Error('fixture: no assistant message')
  return message
}

function typesOf(message: Message): string[] {
  return message.content.map(block => block.type === 'tool-call' ? `call:${block.id}` : block.type)
}

/** 一条带 reasoning、text 与一个 tool 对的回复。 */
function mixed(): Session {
  const session = createSession('mixed')
  writeSystem(session)
  writeTurn(session, 1, { prompt: 'one', reasoning: 'think about it', text: 'an answer', tools: [['read', 'ok']] })
  return session
}

/** 断言一次提交被拒绝且日志零副作用。 */
function rejected(session: Session, payload: unknown, pattern: RegExp): void {
  const before = session.snapshotEvents()
  expect(() => appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, payload as never)).toThrow(pattern)
  expect(session.snapshotEvents()).toEqual(before)
}

/** 一条 assistant 消息，source 上带着 provider 私有的重放信封。 */
function withReplay(replayState: unknown): Session {
  const session = createSession('replay')
  const callId = brandString<ToolCallId>('c1')
  const content: ContentBlock[] = [
    { type: 'reasoning', text: 'think' },
    { type: 'text', text: 'say' },
    { type: 'tool-call', id: callId, name: 'read', arguments: '{}' },
  ]
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({ content, source: { provider: 'p', model: 'm', ...(replayState === undefined ? {} : { replayState }) } }),
  }, { surfaceOp: 'append' })
  return session
}

describe('plugin:active-compression/compress message projection', () => {
  it('is the projection definition of its event type', () => {
    expect(accCompressProjection.type).toBe(ACC_COMPRESS_RECORD_TYPE)
  })

  it('removes reasoning and text blocks while keeping the message identity', () => {
    const session = mixed()
    const seq = assistantSeq(session)
    const before = assistantOf(session)
    const nodes = session.surface.nodes
    const generation = session.surface.contentGeneration
    appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, data([{ seq, dropReasoning: true, dropText: true }]))
    const after = assistantOf(session)
    expect(typesOf(after)).toEqual(['call:call-1-0'])
    expect(after.id).toBe(before.id)
    expect(after.source).toMatchObject({ kind: 'model', provider: 'acc-test', model: 'acc-mock' })
    // 声明事件只落日志：节点序列与 replace 世代不变，内容世代前进一步。
    expect(session.surface.nodes).toEqual(nodes)
    expect(session.surface.replaceGeneration).toBe(0)
    expect(session.surface.contentGeneration).toBe(generation + 1)
  })

  it('never removes a tool call: the surface pairing ledger reads the event, not the projection', () => {
    const session = createSession('calls')
    writeTurn(session, 1, { prompt: 'one', text: 'two calls', tools: [['read', 'a'], ['write', 'b']] })
    const before = assistantOf(session)
    appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, data([{ seq: assistantSeq(session), dropReasoning: false, dropText: true }]))
    expect(typesOf(assistantOf(session))).toEqual(['call:call-1-0', 'call:call-1-1'])
    expect(assistantOf(session).id).toBe(before.id)
  })

  it('replays legacy micro records written before 0.7.1', () => {
    const session = mixed()
    const seq = assistantSeq(session)
    appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, data([{ seq, dropReasoning: true, dropText: false }], { method: 'micro' }))
    expect(typesOf(assistantOf(session))).toEqual(['text', 'call:call-1-0'])
  })

  it('accumulates rewrites of the same message across compressions', () => {
    const session = mixed()
    const seq = assistantSeq(session)
    appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, data([{ seq, dropReasoning: true, dropText: false }]))
    appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, data([{ seq, dropReasoning: false, dropText: true }], { depth: 2 }))
    expect(typesOf(assistantOf(session))).toEqual(['call:call-1-0'])
  })

  it('prunes the replay envelope block by block when it lines up with the content', () => {
    const aligned = withReplay({ response: { id: 'r1' }, blocks: ['b-think', 'b-say', 'b-call'] })
    appendPluginRecord(aligned, ACC_COMPRESS_RECORD_TYPE, data([{ seq: assistantSeq(aligned), dropReasoning: true, dropText: false }]))
    expect(assistantOf(aligned).source).toMatchObject({ replayState: { response: { id: 'r1' }, blocks: ['b-say', 'b-call'] } })
  })

  it('leaves a replay envelope alone when it has no matching per-block entries', () => {
    const cases: unknown[] = [
      { response: { id: 'r1' }, blocks: ['only-one'] },
      { response: { id: 'r1' }, blocks: 'not-an-array' },
      { response: { id: 'r1' } },
      'raw-provider-state',
    ]
    for (const replayState of cases) {
      const session = withReplay(replayState)
      appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, data([{ seq: assistantSeq(session), dropReasoning: true, dropText: false }]))
      expect(assistantOf(session).source).toMatchObject({ replayState })
    }
  })

  it('does not add a replay envelope to a message that never had one', () => {
    const session = withReplay(undefined)
    appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, data([{ seq: assistantSeq(session), dropReasoning: true, dropText: false }]))
    expect(assistantOf(session).source).not.toHaveProperty('replayState')
  })

  it('refuses a rewrite that would leave an empty assistant message', () => {
    const session = createSession('empty')
    writeTurn(session, 1, { prompt: 'one', reasoning: 'think', text: 'say' })
    rejected(session, data([{ seq: assistantSeq(session), dropReasoning: true, dropText: true }]),
      /would leave an empty assistant message; remove the node instead/)
  })

  it('refuses a target that is not an assistant node', () => {
    const session = mixed()
    const prompt = must(session.snapshotEvents().find(entry => entry.type === 'user/message')?.seq)
    rejected(session, data([{ seq: prompt, dropReasoning: true, dropText: false }]),
      /must be an assistant node/)
  })

  it('refuses a target that is no longer on the surface', () => {
    const session = mixed()
    const prompt = must(session.snapshotEvents().find(entry => entry.type === 'user/message')?.seq)
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'summary' }], source: { kind: 'user' } }), {
      surfaceOp: { op: 'replace', startSeq: prompt, endSeq: prompt },
      sourceEventSeqs: [prompt],
    })
    rejected(session, data([{ seq: prompt, dropReasoning: true, dropText: false }]),
      /is not a current surface node/)
  })

  it('refuses duplicate rewrite targets', () => {
    const session = mixed()
    const seq = assistantSeq(session)
    const rewrite = { seq, dropReasoning: true, dropText: false }
    rejected(session, data([rewrite, rewrite]), /duplicate rewrite target seq/)
  })

  it('refuses durable data that does not match its schema', () => {
    const session = mixed()
    rejected(session, Object.assign(data([]), { hostSeq: 'x' }), /Invalid input/)
    rejected(session, Object.assign(data([]), { extra: 1 }), /Unrecognized key/)
    rejected(session, Object.assign(data([]), { rewrites: null }), /Invalid input/)
    rejected(session, Object.assign(data([]), { voidedRanges: null }), /Invalid input/)
    rejected(session, Object.assign(data([]), { stubbedResults: null }), /Invalid input/)
  })

  it('refuses a projected message that is not an assistant message', () => {
    const session = mixed()
    const seq = assistantSeq(session)
    const event = {
      type: ACC_COMPRESS_RECORD_TYPE,
      seq: SessionSeq(seq + 100),
      time: 0,
      ignorable: true as const,
      data: data([{ seq, dropReasoning: true, dropText: false }]),
    } as SessionEvent
    const events = session.snapshotEvents()
    const base = events[0]?.seq
    if (base === undefined) throw new Error('fixture: empty log')
    const context: SessionMessageProjectionContext = {
      nodes: [seq],
      events,
      baseSeq: SessionLogOffset(base),
      messages: new Map([[seq, createUserMessage({ content: [{ type: 'text', text: 'not assistant' }], source: { kind: 'user' } })]]),
    }
    expect(() => projectAccCompress(event, context)).toThrow(/is not an assistant message/)
  })

  it('refuses a target whose own event is outside the supplied window', () => {
    const session = mixed()
    const seq = assistantSeq(session)
    const event = {
      type: ACC_COMPRESS_RECORD_TYPE,
      seq: SessionSeq(seq + 100),
      time: 0,
      ignorable: true as const,
      data: data([{ seq, dropReasoning: true, dropText: false }]),
    } as SessionEvent
    const context: SessionMessageProjectionContext = { nodes: [seq], events: [], baseSeq: SessionLogOffset(seq + 1), messages: new Map() }
    expect(() => projectAccCompress(event, context)).toThrow(/must be an assistant node/)
  })

  it('rebuilds the same projected history from the log with its projection and ignores it without', () => {
    const session = mixed()
    appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, data([{ seq: assistantSeq(session), dropReasoning: true, dropText: true }]))
    const events = session.snapshotEvents()
    const rebuilt = createSession('mixed', events, session.header)
    expect(rebuilt.deriveMessages()).toEqual(session.deriveMessages())
    const withoutProjection = createBareSession(session.header.id, events, session.header)
    expect(withoutProjection.deriveMessages().find(message => message.role === 'assistant')?.content.map(block => block.type))
      .toEqual(['reasoning', 'text', 'tool-call'])
  })
})
