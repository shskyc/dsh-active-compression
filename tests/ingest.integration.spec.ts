import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ACC_INGEST_MARKER, INGEST_DEFAULT_MIN_CHARS, INGEST_TEXT_DEFAULT_MIN_CHARS } from '../src/ingest.ts'
import { externalizeToolText } from '../src/ingest-host.ts'
import { resolveConfig } from '../src/config.ts'
import { compressContext, freshManifest, runtimeOf, takeSnapshot } from '../src/runtime.ts'
import { closeTombstoneStore, openTombstoneStore, readArchivedTool } from '../src/tombstone.ts'
import { ROUTE, createSession, foldOf, mountAcc, resultText, textReply, toolReply, writeSystem, writeTurn } from './support.ts'

const originalDb = process.env.ACC_TOMBSTONE_DB
const tempDirs: string[] = []
const opened: string[] = []
afterEach(() => {
  for (const db of opened.splice(0)) closeTombstoneStore(db)
  if (originalDb === undefined) delete process.env.ACC_TOMBSTONE_DB
  else process.env.ACC_TOMBSTONE_DB = originalDb
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const rawJson = JSON.stringify(Array.from({ length: 240 }, (_, index) => ({
  id: `JOB-${String(index + 1).padStart(4, '0')}`,
  status: index === 42 ? 'failed' : 'completed',
  retries: index === 42 ? 3 : 0,
  message: index === 42 ? 'E_BILLING_7391 invoice rejected' : 'completed normally',
  duration_ms: 42 + index,
})), null, 2)

const dump = defineTool({
  name: 'dump_jobs',
  description: 'Returns a large job dump.',
  parameters: {},
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
  async execute() {
    return rawJson
  },
})

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-ingest-'))
  tempDirs.push(dir)
  const db = path.join(dir, 'ledger.sqlite')
  opened.push(db)
  return { dir, db }
}

describe('real post-execute ingest externalization', () => {
  it('is off by default and leaves the raw result and prompt prefix untouched', async () => {
    const { db } = tempDb()
    process.env.ACC_TOMBSTONE_DB = db
    const seen: GenerateOptions[] = []
    const first = toolReply('c1', 'dump_jobs', {})
    const h = await mountAcc([
      options => { seen.push(options); return first(options) },
      options => { seen.push(options); return textReply('done')(options) },
    ], { before: async (ctx) => { ctx.tools.register(dump) } })
    const agent = await h.agent('ingest-off')
    await h.say(agent, 'inspect jobs')
    expect(fs.existsSync(db)).toBe(false)
    const message = agent.session.deriveMessages().find(item => item.role === 'tool')!
    expect(resultText(message)).toBe(rawJson)
    const requestToolText = seen[1]!.messages.filter(message => message.role === 'tool').map(resultText).join('\n')
    expect(requestToolText).toContain('"E_BILLING_7391 invoice rejected"')
    expect(requestToolText).not.toContain(ACC_INGEST_MARKER)
  })

  it('externalizes a new result after lossless archival, keeps prior messages identical, and recovers originals', async () => {
    const { db } = tempDb()
    process.env.ACC_TOMBSTONE_DB = db
    const seen: GenerateOptions[] = []
    const first = toolReply('c1', 'dump_jobs', {})
    const h = await mountAcc([
      options => { seen.push(options); return first(options) },
      options => { seen.push(options); return textReply('done')(options) },
    ], {
      config: { ingestExternalize: true },
      before: async (ctx) => { ctx.tools.register(dump) },
    })
    const agent = await h.agent('ingest-on')
    await h.say(agent, 'inspect jobs')
    expect(seen).toHaveLength(2)
    // 只追加新的工具调用/结果；此前已发出的 system/user 前缀逐值不变。
    expect(seen[1]!.messages.slice(0, seen[0]!.messages.length)).toEqual(seen[0]!.messages)
    const result = agent.session.deriveMessages().find(item => item.role === 'tool')!
    const pointer = resultText(result)
    expect(pointer.startsWith(ACC_INGEST_MARKER)).toBe(true)
    expect(pointer).toContain('tool: dump_jobs')
    expect(pointer).toContain('E_BILLING_7391 invoice rejected')
    expect(pointer).toContain('"completed normally":239')
    expect(pointer.length).toBeLessThan(rawJson.length)
    const requestToolText = seen[1]!.messages.filter(message => message.role === 'tool').map(resultText).join('\n')
    expect(requestToolText).toContain(ACC_INGEST_MARKER)
    expect(requestToolText).toContain('completed normally":239')
    expect(requestToolText).toContain('E_BILLING_7391 invoice rejected')
    expect(requestToolText.length).toBeLessThan(rawJson.length)
    // 新结果落盘的就是指针；原始字节只留在本地账本，可按 ID 恢复。
    const store = openTombstoneStore(db)
    const rows = store.db.prepare('SELECT id, session_id, call_id, tool, reason FROM ledger').all() as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ session_id: agent.session.header.id, call_id: 'c1', tool: 'dump_jobs', reason: 'acc-ingest' })
    const restored = readArchivedTool(Number(rows[0]!.id), store)!
    expect(restored.text).toBe(rawJson)
    expect(restored.text.length).toBeGreaterThan(pointer.length * 4)
  })

  it('fails open on an unavailable ledger: original result still reaches the model and tool call succeeds', async () => {
    const { dir } = tempDb()
    process.env.ACC_TOMBSTONE_DB = dir // directory cannot be opened as SQLite
    const seen: GenerateOptions[] = []
    const first = toolReply('c1', 'dump_jobs', {})
    const h = await mountAcc([
      options => { seen.push(options); return first(options) },
      options => { seen.push(options); return textReply('done')(options) },
    ], {
      config: { ingestExternalize: true },
      before: async (ctx) => { ctx.tools.register(dump) },
    })
    const agent = await h.agent('ingest-fail-open')
    await h.say(agent, 'inspect jobs')
    const result = agent.session.deriveMessages().find(item => item.role === 'tool')!
    expect(resultText(result)).toBe(rawJson)
    const requestToolText = seen[1]!.messages.filter(message => message.role === 'tool').map(resultText).join('\n')
    expect(requestToolText).toContain('"E_BILLING_7391 invoice rejected"')
    expect(requestToolText).not.toContain(ACC_INGEST_MARKER)
  })
})

describe('later compaction preserves an already-ingested pointer', () => {
  it('does not archive the pointer as new raw output and keeps the archive id recoverable after folding', () => {
    const { db } = tempDb()
    process.env.ACC_TOMBSTONE_DB = db
    const store = openTombstoneStore(db)
    const externalized = externalizeToolText(store, {
      sessionId: 'ingested-later-fold',
      tool: 'dump_jobs',
      callId: 'call-1-0',
      raw: rawJson,
    })!
    expect(externalized).not.toBeNull()
    const config = resolveConfig({
      l1: 200, l2: 400, l3: 600, l1Unit: 'fixed', l2Unit: 'fixed', l3Unit: 'fixed',
      target: 200, targetUnit: 'fixed', minCompress: 50, minCompressUnit: 'fixed',
      summaryBudgetMax: 50_000, summaryBudgetMaxUnit: 'fixed', summaryDivisor: 1,
      manifestRenderBudget: 100_000, tailTurns: 1, tailTokens: 20, tailTokensUnit: 'fixed', tailUserMessages: 0,
      losslessToolArchive: true, workLedger: false,
    })
    const session = createSession('ingested-later-fold')
    writeSystem(session)
    writeTurn(session, 1, { prompt: 'inspect jobs', tools: [['dump_jobs', externalized.pointer, '{}']] })
    writeTurn(session, 2, { prompt: 'next', text: 'text ' + 'x'.repeat(2_000) })
    writeTurn(session, 3, { prompt: 'current' })
    const fold = foldOf(session)
    const runtime = runtimeOf(session)
    const snapshot = takeSnapshot(session, fold, config, null, ROUTE)
    runtime.manifest = freshManifest(snapshot)
    const result = JSON.parse(compressContext(session, fold, snapshot, runtime, [], 'Folded with pointer.', false, {
      archive: true, workLedger: false,
    })) as { ok: boolean; workLedger?: unknown }
    expect(result.ok).toBe(true)
    expect(result).not.toHaveProperty('workLedger')
    const rows = store.db.prepare('SELECT id, reason FROM ledger').all() as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: externalized.archiveId, reason: 'acc-ingest' })
    // 纯调用组整组折叠后外置指针不再滞留 surface，但其 archive ID 进入摘要区间索引。
    const summaryText = session.deriveMessages()
      .filter(message => message.source.kind === 'acc-summary')
      .map(message => resultText(message))
      .join('\n')
    expect(summaryText).toContain('Folded archive index')
    expect(summaryText).toContain(`${externalized.archiveId}`)
    expect(readArchivedTool(externalized.archiveId, store)?.text).toBe(rawJson)
  })
})

describe('host ingest externalization thresholds', () => {
  it('uses the conservative text threshold by default and honors configured thresholds', () => {
    const { db } = tempDb()
    process.env.ACC_TOMBSTONE_DB = db
    const store = openTombstoneStore(db)
    const jsonResult = externalizeToolText(store, {
      sessionId: 'threshold-json', tool: 'dump_jobs', callId: 't-json',
      raw: rawJson, minChars: INGEST_DEFAULT_MIN_CHARS, textMinChars: INGEST_TEXT_DEFAULT_MIN_CHARS,
    })
    expect(jsonResult).not.toBeNull()
    const mediumText = Array.from({ length: 400 }, (_, index) => `line ${index + 1} INFO ordinary output ${'payload '.repeat(5)}`).join('\n')
    expect(mediumText.length).toBeGreaterThan(INGEST_DEFAULT_MIN_CHARS)
    expect(mediumText.length).toBeLessThan(INGEST_TEXT_DEFAULT_MIN_CHARS)
    expect(externalizeToolText(store, {
      sessionId: 'threshold-text-default', tool: 'pwsh', callId: 't-text-1',
      raw: mediumText, minChars: INGEST_DEFAULT_MIN_CHARS, textMinChars: INGEST_TEXT_DEFAULT_MIN_CHARS,
    })).toBeNull()
    expect(externalizeToolText(store, {
      sessionId: 'threshold-text-custom', tool: 'pwsh', callId: 't-text-2',
      raw: mediumText, minChars: INGEST_DEFAULT_MIN_CHARS, textMinChars: INGEST_DEFAULT_MIN_CHARS,
    })).not.toBeNull()
    expect(externalizeToolText(store, {
      sessionId: 'threshold-json-blocked', tool: 'dump_jobs', callId: 't-json-2',
      raw: rawJson, minChars: rawJson.length + 1, textMinChars: INGEST_TEXT_DEFAULT_MIN_CHARS,
    })).toBeNull()
    const rows = store.db.prepare('SELECT id, reason FROM ledger ORDER BY id').all() as Array<Record<string, unknown>>
    expect(rows).toHaveLength(2)
    expect(rows.every(row => row.reason === 'acc-ingest')).toBe(true)
  })
})
