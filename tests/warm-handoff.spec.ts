import { describe, expect, it, vi } from 'vitest'
import { createAssistantMessage, createUserMessage, markAgentLoopRequest, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { AccAnchor } from '../src/measure.ts'
import type { AccSnapshot } from '../src/runtime.ts'
import {
  buildWarmRequest,
  collectWarmDraft,
  collectWarmDraftOutcome,
  WarmHandoffManager,
  warmHandoffMaxTokens,
  WARM_HANDOFF_DIAGNOSTIC_LIMIT,
  WARM_HANDOFF_INSTRUCTION,
  WARM_HANDOFF_MAX_TOKENS,
  WARM_HANDOFF_PURPOSE,
  warmHandoffNotice,
} from '../src/warm-handoff.ts'

const ROUTE = { provider: 'acc-test', model: 'model-a' }
const ANCHOR: AccAnchor = { ...ROUTE, promptTokens: 500, local: 400, seq: 4 }

function snapshot(total = 600, method: 'normal' | 'strong' = 'normal'): AccSnapshot {
  return { total, plan: { tier: total > 600 ? 'L3' : total > 500 ? 'L2' : 'L1', method, pendingStrong: method === 'strong' }, params: { l2: 500, l3: 700 } } as unknown as AccSnapshot
}

function fakeSession(id = 's-warm', finalText = 'Final assistant answer.'): Session {
  const message = createAssistantMessage({ content: [{ type: 'text', text: finalText }], source: ROUTE })
  return {
    header: { id },
    seq: 12,
    snapshotEvents: () => [{ type: 'assistant/message', data: { message } }],
  } as unknown as Session
}

function capturedRequest(extra: Partial<GenerateOptions> = {}): GenerateOptions {
  return markAgentLoopRequest(Object.freeze({
    provider: ROUTE.provider,
    model: ROUTE.model,
    system: 'same system prompt',
    messages: Object.freeze([createUserMessage({ content: [{ type: 'text', text: 'original user request' }], source: { kind: 'user' } })]),
    tools: [{ name: 'same_tool', description: 'same schema', parameters: { type: 'object' } }],
    temperature: 0.2,
    sessionId: 's-warm',
    signal: new AbortController().signal,
    ...extra,
  })) as GenerateOptions
}

function successfulStream(text = 'Drafted handoff from background.'): (options: GenerateOptions) => AsyncIterable<StreamChunk> {
  return () => (async function* () {
    yield { type: 'text-delta', index: 0, text: text.slice(0, 8) } as StreamChunk
    yield { type: 'text-delta', index: 0, text: text.slice(8) } as StreamChunk
    yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
  })()
}

function enabledManager(stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>, now = () => 1_000) {
  const manager = new WarmHandoffManager({ stream, now, warn: vi.fn(), ttlMs: 100 })
  manager.setEnabled(true)
  return manager
}

describe('cache-aware background warm handoff', () => {
  it('is off by default: it neither captures a request nor starts a model call', () => {
    const stream = vi.fn(successfulStream())
    const manager = new WarmHandoffManager({ stream })
    const original = capturedRequest()
    const downstream = (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk })()
    expect(manager.observe(original, () => downstream)).toBe(downstream)
    expect(manager.maybeStart(fakeSession(), snapshot(), ANCHOR)).toBeNull()
    expect(stream).not.toHaveBeenCalled()
    expect(manager.peek(fakeSession(), ANCHOR)).toBeNull()
  })

  it('captures only marked main-loop requests and preserves the exact prefix while appending only the final reply and instruction', async () => {
    const calls: GenerateOptions[] = []
    const manager = enabledManager(options => { calls.push(options); return successfulStream()(options) })
    const original = capturedRequest()
    const handBuilt = capturedRequest()
    const auxiliary = capturedRequest({ purpose: 'compaction' as never })
    for (const options of [handBuilt, auxiliary]) {
      const unmarked = { ...options } as GenerateOptions
      manager.observe(unmarked, () => (async function* () {})())
    }
    const downstream = (async function* () {})()
    expect(manager.observe(original, () => downstream)).toBe(downstream)
    const session = fakeSession()
    const pending = manager.maybeStart(session, snapshot(), ANCHOR)
    expect(pending).toBeInstanceOf(Promise)
    await pending
    expect(calls).toHaveLength(1)
    const warm = calls[0]!
    expect(warm.provider).toBe(original.provider)
    expect(warm.model).toBe(original.model)
    expect(warm.system).toBe(original.system)
    expect(warm.tools).toBe(original.tools)
    expect(warm.temperature).toBe(original.temperature)
    expect(warm.sessionId).toBe(original.sessionId)
    expect(warm.purpose).toBe(WARM_HANDOFF_PURPOSE)
    expect(warm.maxTokens).toBe(warmHandoffMaxTokens(snapshot()))
    expect(warm.maxTokens).toBe(2_100)
    expect(warm.signal).not.toBe(original.signal)
    // 原请求前缀逐对象不变；新请求只在末尾增加最终 assistant 回复和一条指令。
    expect(warm.messages.slice(0, original.messages.length)).toEqual(original.messages)
    expect(original.messages).toHaveLength(1)
    expect(warm.messages).toHaveLength(3)
    expect(warm.messages[1]).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'Final assistant answer.' }] })
    expect(warm.messages[2]).toMatchObject({ role: 'user', content: [{ type: 'text', text: WARM_HANDOFF_INSTRUCTION }] })
    const draft = manager.peek(session, ANCHOR)!
    expect(draft).toMatchObject({ summary: 'Drafted handoff from background.', chars: 32, baseSeq: 12, ...ROUTE })
    expect(warmHandoffNotice(draft)).toContain('never applied automatically')
    expect(warmHandoffNotice(draft)).toContain('usePrepared:true')
    expect(warmHandoffNotice(draft)).not.toContain(draft.summary)
    // 已存在候选时不重复调用；消费后 id 不匹配不会误删。
    expect(manager.maybeStart(session, snapshot(), ANCHOR)).toBeNull()
    expect(calls).toHaveLength(1)
    expect(manager.consume('s-warm', 'wrong')).toBe(false)
    expect(manager.consume('s-warm', draft.id)).toBe(true)
    expect(manager.peek(session, ANCHOR)).toBeNull()
  })

  it('requires normal compression, L2 pressure, same route and skips while one request is in flight', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let count = 0
    const manager = enabledManager(options => (async function* () {
      count += 1
      yield { type: 'text-delta', index: 0, text: 'ready' } as StreamChunk
      await gate
      expect(options.signal?.aborted).toBe(false)
      yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
    })())
    const session = fakeSession()
    manager.observe(capturedRequest(), () => (async function* () {})())
    expect(manager.maybeStart(session, snapshot(500), ANCHOR)).toBeNull()
    expect(manager.maybeStart(session, snapshot(600, 'strong'), ANCHOR)).toBeNull()
    expect(manager.maybeStart(session, snapshot(600), { ...ANCHOR, model: 'other' })).toBeNull()
    const first = manager.maybeStart(session, snapshot(600), ANCHOR)
    expect(manager.maybeStart(session, snapshot(600), ANCHOR)).toBe(first)
    expect(count).toBe(1)
    release()
    await first
    expect(manager.peek(session, ANCHOR)?.summary).toBe('ready')
    expect(manager.peek(session, { ...ANCHOR, model: 'other' })).toBeNull()
  })

  it('discards tool-call, non-stop, empty, thrown and aborted outputs; never leaks rejection to the main flow', async () => {
    const warn = vi.fn()
    const cases: Array<() => AsyncIterable<StreamChunk>> = [
      () => (async function* () { yield { type: 'text-delta', index: 0, text: 'oops' }; yield { type: 'tool-call-delta', index: 1, id: 'c', argumentsDelta: '{}' }; yield { type: 'finish', reason: { kind: 'stop' } } })(),
      () => (async function* () { yield { type: 'text-delta', index: 0, text: 'partial' }; yield { type: 'finish', reason: { kind: 'max-tokens' } } })(),
      () => (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })(),
      () => (async function* () { yield { type: 'text-delta', index: 0, text: 'ignored' }; yield { type: 'finish', reason: { kind: 'error', failure: { code: 'X', message: 'failed' } } } })(),
      () => (async function* () { throw new Error('provider down') })(),
    ]
    for (const make of cases) {
      const manager = new WarmHandoffManager({ stream: () => make(), warn })
      manager.setEnabled(true)
      const session = fakeSession('bad')
      manager.observe(capturedRequest({ sessionId: 'bad' }), () => (async function* () {})())
      await manager.maybeStart(session, snapshot(), ANCHOR)
      expect(manager.peek(session, ANCHOR)).toBeNull()
    }
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('provider down')
    const aborted = new AbortController()
    await expect(collectWarmDraft((async function* () { yield { type: 'text-delta', index: 0, text: 'x' }; aborted.abort(); yield { type: 'finish', reason: { kind: 'stop' } } })(), aborted.signal)).resolves.toBeNull()
  })

  it('expires drafts, aborts and clears on disable, and clears everything on dispose', async () => {
    let now = 1_000
    const manager = enabledManager(successfulStream(), () => now)
    const session = fakeSession()
    manager.observe(capturedRequest(), () => (async function* () {})())
    await manager.maybeStart(session, snapshot(), ANCHOR)
    expect(manager.peek(session, ANCHOR)).not.toBeNull()
    now += 101
    expect(manager.peek(session, ANCHOR)).toBeNull()

    let seenSignal: AbortSignal | undefined
    const hanging = new WarmHandoffManager({
      stream: options => {
        seenSignal = options.signal
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'late' }
          await new Promise<void>(resolve => { options.signal?.addEventListener('abort', () => resolve(), { once: true }) })
          if (options.signal?.aborted === true) return
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    })
    hanging.setEnabled(true)
    hanging.observe(capturedRequest({ sessionId: 'hang' }), () => (async function* () {})())
    const pending = hanging.maybeStart(fakeSession('hang'), snapshot(), ANCHOR)
    await Promise.resolve()
    hanging.setEnabled(false)
    expect(seenSignal?.aborted).toBe(true)
    await pending
    expect(hanging.peek(fakeSession('hang'), ANCHOR)).toBeNull()
    hanging.dispose()
    expect(hanging.isEnabled).toBe(false)
  })

  it('builds a pure clone without mutating or consuming the original frozen request', () => {
    const original = capturedRequest()
    const assistant = createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: ROUTE })
    const signal = new AbortController().signal
    const warm = buildWarmRequest(original, assistant, signal, 300)
    expect(warm.messages).toHaveLength(3)
    expect(original.messages).toHaveLength(1)
    expect(warm.maxTokens).toBe(300)
    expect(warm.signal).toBe(signal)
    expect(warm.tools).toBe(original.tools)
  })

  it('derives a bounded output cap with reasoning headroom and respects summary budget / configured cap', () => {
    const snap = (summaryBudgetMax: number | undefined) => ({ params: { summaryBudgetMax } } as unknown as AccSnapshot)
    expect(WARM_HANDOFF_MAX_TOKENS).toBe(2_400)
    expect(warmHandoffMaxTokens(snap(8_000))).toBe(2_100)
    expect(warmHandoffMaxTokens(snap(300))).toBe(1_800)
    expect(warmHandoffMaxTokens(snap(50))).toBe(1_700)
    expect(warmHandoffMaxTokens(snap(undefined))).toBe(2_100)
    expect(warmHandoffMaxTokens(snap(8_000), 1_500)).toBe(1_500)
  })

  it('reports bounded outcome diagnostics for length/tool-call/non-stop/empty without exposing draft text', async () => {
    const signal = new AbortController().signal
    const run = (chunks: StreamChunk[]) => collectWarmDraftOutcome((async function* () { for (const chunk of chunks) yield chunk })(), signal)
    const usage = { type: 'usage', usage: { inputTokens: 10, outputTokens: 1_200, reasoningTokens: 850 } } as StreamChunk
    const length = await run([
      { type: 'text-delta', index: 0, text: 'SECRET_PARTIAL_TEXT' } as StreamChunk,
      usage,
      { type: 'finish', reason: { kind: 'max-tokens' } } as StreamChunk,
    ])
    expect(length.text).toBeNull()
    expect(length.outcome).toMatchObject({ reason: 'length', finishKind: 'max-tokens', outputTokens: 1_200, reasoningTokens: 850 })
    expect(length.outcome.textChars).toBe('SECRET_PARTIAL_TEXT'.length)
    expect(JSON.stringify(length.outcome)).not.toContain('SECRET_PARTIAL_TEXT')
    const tool = await run([
      { type: 'text-delta', index: 0, text: 'x' } as StreamChunk,
      { type: 'tool-call-delta', index: 1, id: 'c', argumentsDelta: '{}' } as StreamChunk,
      { type: 'finish', reason: { kind: 'stop' } } as StreamChunk,
    ])
    expect(tool).toMatchObject({ text: null, outcome: { reason: 'tool-call' } })
    const nonStop = await run([{ type: 'finish', reason: { kind: 'error', failure: { code: 'X', message: 'bad' } } } as StreamChunk])
    expect(nonStop).toMatchObject({ text: null, outcome: { reason: 'non-stop' } })
    const empty = await run([{ type: 'text-delta', index: 0, text: '   ' } as StreamChunk, { type: 'finish', reason: { kind: 'stop' } } as StreamChunk])
    expect(empty).toMatchObject({ text: null, outcome: { reason: 'empty' } })
    const ok = await run([
      { type: 'text-delta', index: 0, text: 'draft body' } as StreamChunk,
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 20, reasoningTokens: 10 } } as StreamChunk,
      { type: 'finish', reason: { kind: 'stop' } } as StreamChunk,
    ])
    expect(ok).toMatchObject({ text: 'draft body', outcome: { reason: 'ok', outputTokens: 20, reasoningTokens: 10 } })
  })

  it('keeps stop=length discarded but records bounded diagnostics without draft body and without relaxing finish=stop', async () => {
    const manager = new WarmHandoffManager({
      stream: () => (async function* () {
        yield { type: 'text-delta', index: 0, text: 'SECRET_DRAFT_BODY' } as StreamChunk
        yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 1_200, reasoningTokens: 818 } } as StreamChunk
        yield { type: 'finish', reason: { kind: 'max-tokens' } } as StreamChunk
      })(),
      now: () => 1_000,
    })
    manager.setEnabled(true)
    const session = fakeSession('length-case')
    manager.observe(capturedRequest({ sessionId: 'length-case' }), () => (async function* () {})())
    await manager.maybeStart(session, snapshot(), ANCHOR)
    expect(manager.peek(session, ANCHOR)).toBeNull()
    const diag = manager.diagnostics()
    expect(diag).toHaveLength(1)
    expect(diag[0]).toMatchObject({ sessionId: 'length-case', reason: 'length', finishKind: 'max-tokens', outputTokens: 1_200, reasoningTokens: 818, maxTokens: 2_100 })
    expect(JSON.stringify(diag)).not.toContain('SECRET_DRAFT_BODY')
    expect(manager.diagnostics(0)).toEqual([])

    const okManager = enabledManager(successfulStream('SECRET_VALID_DRAFT'))
    okManager.observe(capturedRequest(), () => (async function* () {})())
    await okManager.maybeStart(fakeSession(), snapshot(), ANCHOR)
    const okDiag = okManager.diagnostics()
    expect(okDiag).toHaveLength(1)
    expect(okDiag[0]).toMatchObject({ sessionId: 's-warm', reason: 'ok' })
    expect(JSON.stringify(okDiag)).not.toContain('SECRET_VALID_DRAFT')
  })

  it('bounds diagnostic history to WARM_HANDOFF_DIAGNOSTIC_LIMIT entries', async () => {
    const manager = enabledManager(successfulStream('tiny'))
    for (let i = 0; i < WARM_HANDOFF_DIAGNOSTIC_LIMIT + 5; i += 1) {
      const id = `s-${i}`
      manager.observe(capturedRequest({ sessionId: id }), () => (async function* () {})())
      await manager.maybeStart(fakeSession(id), snapshot(), ANCHOR)
    }
    const diag = manager.diagnostics()
    expect(diag).toHaveLength(WARM_HANDOFF_DIAGNOSTIC_LIMIT)
    expect(diag[0]?.sessionId).toBe('s-5')
    expect(diag.at(-1)?.sessionId).toBe(`s-${WARM_HANDOFF_DIAGNOSTIC_LIMIT + 4}`)
  })
})
