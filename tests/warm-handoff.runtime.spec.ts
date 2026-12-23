import { describe, expect, it } from 'vitest'
import { createUserMessage, markAgentLoopRequest, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { resolveConfig } from '../src/config.ts'
import { AccCompactionError } from '../src/error.ts'
import { compressContext, freshManifest, runtimeOf, takeSnapshot } from '../src/runtime.ts'
import { createAccTools } from '../src/tools.ts'
import { WarmHandoffManager, warmHandoffNotice } from '../src/warm-handoff.ts'
import { ROUTE, createSession, foldOf, writeSystem, writeTurn } from './support.ts'

const anchor = { ...ROUTE, promptTokens: 500, local: 400, seq: 1 }

function fixture(summary = 'Prepared warm handoff: preserve the verified workspace state.') {
  const config = resolveConfig({
    l1: 0, l2: 0, l3: 100, l1Unit: 'fixed', l2Unit: 'fixed', l3Unit: 'fixed',
    target: 50_000, targetUnit: 'fixed', minCompress: 1, minCompressUnit: 'fixed', summaryBudgetMax: 50_000,
    summaryBudgetMaxUnit: 'fixed', summaryDivisor: 1, manifestRenderBudget: 100_000,
    tailTurns: 1, tailTokens: 0, tailTokensUnit: 'fixed', tailUserMessages: 0,
    losslessToolArchive: false, workLedger: false, mediaArchive: false, warmHandoff: true,
  })
  const session = createSession('warm-runtime')
  writeSystem(session)
  writeTurn(session, 1, { prompt: 'Investigate the issue', text: 'Established finding: ' + 'detail '.repeat(300) })
  writeTurn(session, 2, { prompt: 'continue', text: 'More verified state ' + 'x'.repeat(1_200) })
  writeTurn(session, 3, { prompt: 'current task' })
  const fold = foldOf(session)
  const runtime = runtimeOf(session)
  runtime.anchor = anchor
  const snapshot = takeSnapshot(session, fold, config, runtime.anchor, ROUTE)
  runtime.manifest = freshManifest(snapshot)
  expect(snapshot.plan).toMatchObject({ tier: 'L2', method: 'normal' })
  const warm = new WarmHandoffManager({
    stream: () => (async function* () {
      yield { type: 'text-delta', index: 0, text: summary } as StreamChunk
      yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
    })(),
    now: () => 1_000,
  })
  warm.setEnabled(true)
  const original = markAgentLoopRequest(Object.freeze({
    provider: ROUTE.provider,
    model: ROUTE.model,
    messages: Object.freeze([createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'prefix message' }] })]),
    sessionId: session.header.id,
    signal: new AbortController().signal,
  })) as GenerateOptions
  warm.observe(original, () => (async function* () {})())
  const tools = createAccTools({ config, fold: { stateOf: () => fold } as never, warm })
  const compress = tools.find(tool => tool.name === 'compress_context')!
  const status = tools.find(tool => tool.name === 'context_status')!
  const exec = { agent: { session } } as unknown as ToolRunContext
  return { config, session, fold, runtime, snapshot, warm, compress, status, exec }
}

describe('explicit usePrepared warm handoff integration', () => {
  it('advertises only availability in context_status, then submits the memory draft only on explicit compress_context usePrepared', async () => {
    const f = fixture()
    await f.warm.maybeStart(f.session, f.snapshot, anchor)
    const draft = f.warm.peek(f.session, anchor)!
    expect(draft).not.toBeNull()
    const status = await f.status.execute({}, f.exec) as string
    expect(status).toContain('Prepared cached handoff: available')
    expect(status).toContain(warmHandoffNotice(draft))
    expect(status).not.toContain(draft.summary)
    // context_status is read-only and never consumes the draft or compresses.
    expect(f.warm.peek(f.session, anchor)?.id).toBe(draft.id)
    expect(f.session.deriveMessages().some(message => message.source.kind === 'acc-summary')).toBe(false)
    const result = JSON.parse(await f.compress.execute({ keep: [], usePrepared: true }, f.exec) as string) as { ok: boolean; method: string; compressed: { blocks: number } }
    expect(result).toMatchObject({ ok: true, method: 'normal' })
    expect(result.compressed.blocks).toBeGreaterThan(0)
    const summary = f.session.deriveMessages().find(message => message.source.kind === 'acc-summary')!
    const text = summary.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain(draft.summary)
    expect(text).not.toContain('warm-')
    expect(f.warm.peek(f.session, anchor)).toBeNull()
  })

  it('rejects usePrepared without a ready same-route draft and keeps ordinary summary submission unchanged', async () => {
    const missing = fixture()
    await expect(missing.compress.execute({ keep: [], usePrepared: true }, missing.exec)).rejects.toMatchObject({ code: 'ACC_PREPARED_HANDOFF_UNAVAILABLE' })
    expect(missing.session.deriveMessages().some(message => message.source.kind === 'acc-summary')).toBe(false)
    const manual = fixture()
    await manual.warm.maybeStart(manual.session, manual.snapshot, anchor)
    expect(manual.warm.peek(manual.session, anchor)).not.toBeNull()
    const result = JSON.parse(await manual.compress.execute({ keep: [], summary: 'Explicit model summary.' }, manual.exec) as string) as { ok: boolean }
    expect(result.ok).toBe(true)
    // 任何成功压缩都会使旧后台候选失效，即使用户/模型没有使用它。
    expect(manual.warm.peek(manual.session, anchor)).toBeNull()
    const text = manual.session.deriveMessages().find(message => message.source.kind === 'acc-summary')!.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('Explicit model summary.')
    expect(text).not.toContain('Prepared warm handoff:')
  })

  it('runtime rejects prepared drafts for strong compression or when selected blocks exceed the draft coverage boundary', () => {
    const f = fixture()
    const body = 'Prepared summary.'
    const call = (preparedBase: number, forced: boolean) => compressContext(
      f.session, f.fold, f.snapshot, f.runtime, [], body, forced,
      { archive: false, workLedger: false, mediaArchive: false, preparedHandoff: { baseSeq: preparedBase } },
    )
    for (const run of [() => call(f.session.seq, true), () => call(0, false)]) {
      let caught: unknown
      try { run() } catch (error: unknown) { caught = error }
      expect(caught).toBeInstanceOf(AccCompactionError)
      expect((caught as AccCompactionError).code).toBe('ACC_PREPARED_HANDOFF_UNAVAILABLE')
    }
    expect(f.session.deriveMessages().some(message => message.source.kind === 'acc-summary')).toBe(false)
    expect(f.runtime.manifest?.consumed).toBe(false)
    // 覆盖边界足够且为 normal 时可用；仍然只写调用时传入的正文。
    const ok = JSON.parse(call(f.session.seq, false)) as { ok: boolean; method: string }
    expect(ok).toMatchObject({ ok: true, method: 'normal' })
  })
})
