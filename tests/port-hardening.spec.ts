import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { toolPairingBalancedAfter } from '@deepseek-ai/dsh-compaction'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage, type GenerateOptions, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { INGEST_EXCLUDED_TOOLS } from '../src/index.ts'
import { INGEST_MAX_RETAIN_RATIO, planIngestReplacement } from '../src/ingest.ts'
import { pricing } from '../src/measure.ts'
import { ACC_COMPRESS_RECORD_TYPE } from '../src/projection.ts'
import { planWrites } from '../src/surface-writes.ts'
import { resolveConfig, type Config } from '../src/config.ts'
import { concurrentCompressReason } from '../src/tools.ts'
import { compressContext, freshManifest, runtimeOf, takeSnapshot } from '../src/runtime.ts'
import { closeTombstoneStore, openTombstoneStore, readArchivedTool } from '../src/tombstone.ts'
import { bulk, createSession, foldOf, mountAcc, resultText, ROUTE, textReply, toolReply, viewOf, writeSystem, writeTurn } from './support.ts'

const originalDb = process.env.ACC_TOMBSTONE_DB
const tempDirs: string[] = []
const openedDbs: string[] = []
afterEach(() => {
  for (const db of openedDbs.splice(0)) closeTombstoneStore(db)
  if (originalDb === undefined) delete process.env.ACC_TOMBSTONE_DB
  else process.env.ACC_TOMBSTONE_DB = originalDb
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-hard-'))
  tempDirs.push(dir)
  const db = path.join(dir, 'ledger.sqlite')
  openedDbs.push(db)
  return db
}

function multiToolReply(calls: Array<[string, string, object]>) {
  return (request: GenerateOptions): StreamChunk[] => {
    const chunks: StreamChunk[] = []
    for (const [index, [id, name, args]] of calls.entries()) {
      const json = JSON.stringify(args)
      const callId = brandString<ToolCallId>(id)
      chunks.push(
        { type: 'block-start', index, blockType: 'tool-call' },
        { type: 'tool-call-delta', index, id: callId, name, argumentsDelta: json },
        { type: 'block-end', index, block: { type: 'tool-call', id: callId, name, arguments: json } },
      )
    }
    chunks.push({ type: 'usage', usage: { inputTokens: request.messages.length * 10, outputTokens: 20 } }, { type: 'finish', reason: { kind: 'tool-calls' } })
    return chunks
  }
}

describe('concurrent compress guard (P0-A)', () => {
  it('concurrentCompressReason flags parallel assistant tool calls and nested calls only', () => {
    const s = createSession('concurrency-unit')
    writeSystem(s)
    writeTurn(s, 1, { tools: [['bash', 'ok']], text: 'running', reasoning: undefined })
    // writeTurn 只生成单调用，直接 append 双调用 assistant 消息：
    s.append('assistant/message', {
      turn: 2,
      step: 1,
      stream: [],
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'parallel' },
          { type: 'tool-call', id: brandString<ToolCallId>('call-A'), name: 'context_status', arguments: '{}' },
          { type: 'tool-call', id: brandString<ToolCallId>('call-B'), name: 'compress_context', arguments: '{}' },
        ],
        source: { ...ROUTE, kind: 'model' },
      },
    }, { surfaceOp: 'append' })
    expect(concurrentCompressReason({ callId: 'call-A' }, s)).toContain('alone')
    expect(concurrentCompressReason({ callId: 'call-B' }, s)).toContain('alone')
    expect(concurrentCompressReason({ callId: 'call-B', parent: { callId: 'outer' } }, s)).toContain('nested')
    expect(concurrentCompressReason({ callId: 'call-B', rootCallId: 'other-root' }, s)).toContain('nested')
  })

  it('real pipeline guard rejects parallel compress_context with ACC_CONCURRENT_COMPRESS and writes no broken pairing', async () => {
    const script = multiToolReply([
      ['pc-status', 'context_status', {}],
      ['pc-compress', 'compress_context', { keep: [], summary: 'parallel summary' }],
    ])
    const h = await mountAcc([script, textReply('handled parallel rejection')])
    const agent = await h.agent('parallel-acc')
    await h.say(agent, 'try concurrent context calls')
    const toolTexts = agent.session.deriveMessages().filter(m => m.role === 'tool').map(resultText)
    const rejected = toolTexts.find(text => text.includes('must be called alone'))
    expect(rejected).toBeDefined()
    expect(rejected).toContain('Retry calling only compress_context')
    const records = agent.session.snapshotEvents().filter(e => (e.data as { type?: string }).type === ACC_COMPRESS_RECORD_TYPE)
    expect(records).toHaveLength(0)
    const tail = agent.session.surface.nodes.at(-1)!
    expect(toolPairingBalancedAfter(agent.session, tail)).toBe(true)
  })

  it('rejects nested compress_context through the execution guard reason', async () => {
    const h = await mountAcc([toolReply('root-c1', 'compress_context', { keep: [], summary: 'nested' }), textReply('ok')])
    const agent = await h.agent('nested-acc')
    await h.say(agent, 'normal single call at L1 passes concurrency guard then tier check')
    // 单独调用在 L1 非激活时被正常拒绝（上下文占比过低），而不是 ACC_CONCURRENT_COMPRESS。
    const texts = agent.session.deriveMessages().filter(m => m.role === 'tool').map(resultText)
    expect(texts).toHaveLength(1)
    expect(texts[0]).not.toContain('must be called alone')
    expect(agent.session.deriveMessages().length).toBeGreaterThan(2)
  })
})

describe('pending results are never treated as removed (P0-A)', () => {
  it('keeps a caller whose sibling result has not landed so a late result stays paired', () => {
    const s = createSession('pending-pairing')
    writeSystem(s)
    writeTurn(s, 1, { prompt: bulk('old turn ', 200), text: bulk('old answer ', 200) })
    s.append('turn/start', { turn: 2 })
    s.append('user/message', { role: 'user', content: [{ type: 'text', text: 'do two things' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
    s.append('step/start', { turn: 2, step: 1 })
    const cDone = brandString<ToolCallId>('done-call'), cPending = brandString<ToolCallId>('pending-call')
    const content = [
      { type: 'tool-call' as const, id: cDone, name: 'bash', arguments: '{"command":"q"}' },
      { type: 'tool-call' as const, id: cPending, name: 'bash', arguments: '{"command":"s"}' },
    ]
    s.append('assistant/message', { turn: 2, step: 1, stream: [], message: createAssistantMessage({ content, source: ROUTE }) }, { surfaceOp: 'append' })
    const doneSeq = s.append('tool/result', { turn: 2, step: 1, message: createToolResultMessage({ callId: cDone, content: [{ type: 'text', text: bulk('q out ', 100) }], isError: false }) }, { surfaceOp: 'append' }).seq

    const fold = foldOf(s), view = viewOf(s)
    const targets = new Set(view.blocks.filter(b => (b.ref.part === 'text' && b.ref.seq < doneSeq) || b.ref.seq === doneSeq).map(b => `${b.ref.seq}${b.ref.part === 'text' ? '#t' : ''}`))
    const plan = planWrites(view, fold, view.blocks, targets, 'normal', false, 'summary', { turn: fold.turn, step: fold.step }, 10_000, pricing)
    appendPluginRecord(s, ACC_COMPRESS_RECORD_TYPE, plan.data)
    s.append(plan.inputs)
    // 调用方保留，迟到的结果仍能配对成功。
    expect(s.deriveMessages().some(m => m.role === 'assistant' && m.content.some(b => b.type === 'tool-call' && b.id === cPending))).toBe(true)
    s.append('tool/result', { turn: 2, step: 1, message: createToolResultMessage({ callId: cPending, content: [{ type: 'text', text: 'late result' }], isError: false }) }, { surfaceOp: 'append' })
    expect(toolPairingBalancedAfter(s, s.surface.nodes.at(-1)!)).toBe(true)
    expect(foldOf(s).broken).toBe(false)
  })
})

describe('ingest exclusions and net-saving floor (P0-B)', () => {
  it('excludes read/write/edit and rejects pointers retaining more than 85% of raw length', () => {
    for (const name of ['read', 'read_file', 'view', 'fs_read', 'str_replace_editor', 'write', 'edit', 'todo_write', 'job_kill', 'job_list']) {
      expect(INGEST_EXCLUDED_TOOLS.has(name)).toBe(true)
    }
    const bigJson = JSON.stringify({ content: bulk('line-data ', 12_000), note: 'exact file body must stay verbatim' })
    expect(bigJson.length).toBeGreaterThan(8_192)
    // 同样大小的 JSON 来自普通 bash 工具时可外置（证明下方 read 测试确实是因为排除名单而非门槛不够）。
    expect(planIngestReplacement({ id: 1, tombstone: '[t]', tool: 'bash', raw: bigJson })).not.toBeNull()
    // 小原文字符下 pointer 相对占比超 85%：即使阈值满足也不外置。
    const moderate = JSON.stringify(Array.from({ length: 45 }, (_, i) => ({ id: i, value: `v${i}` })))
    expect(moderate.length).toBeGreaterThan(1_000)
    const result = planIngestReplacement({ id: 1, tombstone: '[t]', tool: 'bash', raw: moderate, minChars: 1_000 })
    if (result !== null) {
      expect(result.pointer.length).toBeLessThanOrEqual(moderate.length * INGEST_MAX_RETAIN_RATIO)
    }
  })

  it('real post-execute leaves a read tool\'s large JSON verbatim even when ingestExternalize=true', async () => {
    const db = tempDb()
    process.env.ACC_TOMBSTONE_DB = db
    const rawJson = JSON.stringify(Array.from({ length: 300 }, (_, i) => ({ line: i + 1, code: `return value${i} + 1;` })), null, 2)
    const fakeRead = defineTool({
      name: 'read',
      description: 'Read a file verbatim.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute() { return rawJson },
    })
    const h = await mountAcc([
      toolReply('r1', 'read', {}),
      textReply('read complete'),
    ], {
      config: { ingestExternalize: true },
      before: async (ctx) => { ctx.tools.register(fakeRead) },
    })
    const agent = await h.agent('read-no-ingest')
    await h.say(agent, 'read config')
    const msg = agent.session.deriveMessages().find(m => m.role === 'tool')!
    expect(resultText(msg)).toBe(rawJson)
    const rows = openTombstoneStore().db.prepare('SELECT count(*) AS n FROM ledger WHERE session_id = ?').get(String(agent.session.header.id)) as { n: number }
    expect(rows.n).toBe(0)
    expect(fs.existsSync(db)).toBe(true) // openTombstoneStore() 创建空库但无本结果归档行
  })
})

describe('stale normal manifest revalidation (P1-B)', () => {
  const c1 = resolveConfig({
    l1: 5, l2: 10, l3: 20, l1Unit: 'percent', l2Unit: 'percent', l3Unit: 'percent',
    target: 4, targetUnit: 'percent', minCompress: 1, minCompressUnit: 'percent',
    summaryBudgetMax: 5, summaryBudgetMaxUnit: 'percent', summaryDivisor: 1,
    tailTurns: 1, tailTokens: 1, tailTokensUnit: 'percent', tailUserMessages: 1,
  } as Config)
  const c2 = resolveConfig({ ...c1, tailTurns: 4 } as Config)

  function fixture() {
    const s = createSession('stale-manifest')
    writeSystem(s)
    writeTurn(s, 1, { prompt: bulk('t1 prompt ', 400), text: bulk('t1 reply ', 400) })
    writeTurn(s, 2, { prompt: bulk('t2 prompt ', 400), text: bulk('t2 unique needle ', 400) })
    writeTurn(s, 3, { prompt: 'turn three' })
    const rt = runtimeOf(s)
    rt.manifest = freshManifest(takeSnapshot(s, foldOf(s), c1, null, ROUTE))
    writeTurn(s, 4, { prompt: bulk('new user turn 4 ', 120), text: bulk('reply 4 ', 120) })
    writeTurn(s, 5, { prompt: 'latest user turn 5' })
    return { s, rt, snap2: takeSnapshot(s, foldOf(s), c2, null, ROUTE) }
  }

  it('rejects normal folds using blocks that moved into the protected tail, and succeeds after refreshing context_status', () => {
    const { s, rt, snap2 } = fixture()
    expect(() => compressContext(s, foldOf(s), snap2, rt, [], 'Should reject stale manifest', false, { archive: false, workLedger: false }))
      .toThrowError(expect.objectContaining({ code: 'ACC_MANIFEST_STALE' }))

    // 刷新清单（context_status 等价路径：新鲜 snapshot + freshManifest）后可正常压缩。
    rt.manifest = freshManifest(snap2)
    const out = JSON.parse(compressContext(s, foldOf(s), snap2, rt, [], 'Refreshed summary body.', false, { archive: false, workLedger: false })) as { ok: boolean }
    expect(out.ok).toBe(true)
  })

  it('strong folds from current candidates and is not blocked by a stale normal manifest', () => {
    const { s, rt, snap2 } = fixture()
    const forcedSnap = { ...snap2, plan: { ...snap2.plan, method: 'strong' as const } }
    rt.manifest = freshManifest(snap2)
    const out = JSON.parse(compressContext(s, foldOf(s), forcedSnap, rt, [], 'Strong fresh fold.', true, { archive: false, workLedger: false })) as { ok: boolean; method: string }
    expect(out).toMatchObject({ ok: true, method: 'strong' })
  })
})
