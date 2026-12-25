import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { resolveConfig } from '../src/config.ts'
import { AccCompactionError } from '../src/error.ts'
import { compressContext, freshManifest, runtimeOf, takeSnapshot } from '../src/runtime.ts'
import { archiveToolText, closeTombstoneStore, listArchivedTools, openTombstoneStore, readArchivedTool } from '../src/tombstone.ts'
import { ROUTE, bulk, createSession, foldOf, writeSystem, writeTurn } from './support.ts'

const originalDb = process.env.ACC_TOMBSTONE_DB
const tempDirs: string[] = []
const openedDbs: string[] = []
afterEach(() => {
  for (const db of openedDbs.splice(0)) closeTombstoneStore(db)
  if (originalDb === undefined) delete process.env.ACC_TOMBSTONE_DB
  else process.env.ACC_TOMBSTONE_DB = originalDb
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('lossless tool archive (Plan B)', () => {
  it('archives raw tool text and replaces the folded result with a CTM-compatible tombstone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-tomb-'))
    tempDirs.push(dir)
    const db = path.join(dir, 'ledger.sqlite')
    openedDbs.push(db)
    process.env.ACC_TOMBSTONE_DB = db
    const resolved = resolveConfig({
      l1: 200, l2: 400, l3: 600, l1Unit: 'fixed', l2Unit: 'fixed', l3Unit: 'fixed',
      target: 200, targetUnit: 'fixed', minCompress: 50, minCompressUnit: 'fixed',
      summaryBudgetMax: 50_000, summaryBudgetMaxUnit: 'fixed', summaryDivisor: 1, manifestRenderBudget: 100_000, tailTurns: 1, tailTokens: 20, tailTokensUnit: 'fixed', tailUserMessages: 0,
      losslessToolArchive: true,
    })
    const session = createSession('archive-session')
    writeSystem(session)
    const raw = bulk('T', 1800)
    writeTurn(session, 1, { prompt: 'inspect output', tools: [['bash', raw]] })
    writeTurn(session, 2, { prompt: 'older follow-up', text: 'follow-up answer' })
    writeTurn(session, 3, { prompt: 'current' })
    const fold = foldOf(session)
    const runtime = runtimeOf(session)
    const snapshot = takeSnapshot(session, fold, resolved, null, ROUTE)
    runtime.manifest = freshManifest(snapshot)
    const result = JSON.parse(compressContext(session, fold, snapshot, runtime, [], 'ok', false, { archive: true })) as { ok: boolean; method: string }
    expect(result.ok).toBe(true)
    expect(result.method).toBe('normal')
    const store = openTombstoneStore(db)
    const rows = listArchivedTools('archive-session', store)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.tool).toBe('bash')
    const restored = readArchivedTool(rows[0]!.id, store)
    expect(restored?.text).toBe(raw)
    const record = session.snapshotEvents().map(pluginRecordOf).find(item => item?.type === 'plugin:active-compression/compress')
    expect(record?.data).toMatchObject({ archivedToolCount: 1, archivedRawBytes: Buffer.byteLength(raw, 'utf8'), archivedTombBytes: expect.any(Number) })
    expect((record?.data as { archivedTombBytes?: number }).archivedTombBytes).toBeGreaterThan(0)
    expect((record?.data as { archivedTombBytes?: number }).archivedTombBytes!).toBeLessThan(Buffer.byteLength(raw, 'utf8'))
    // 纯工具调用组整组离开 surface 后，编号收敛进摘要索引；原文仍可从账本按 ID 逐字节恢复。
    const summaryText = session.deriveMessages()
      .filter(message => message.source.kind === 'acc-summary')
      .map(message => message.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .join('\n')
    expect(summaryText).toContain('Folded archive index')
    expect(summaryText).toContain(`Archive IDs: ${rows[0]!.id}`)
  })

  it('deduplicates identical raw text in one session and returns the same ledger id', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-tomb-'))
    tempDirs.push(dir)
    const db = path.join(dir, 'ledger.sqlite')
    openedDbs.push(db)
    const store = openTombstoneStore(db)
    const first = archiveToolText(store, { sessionId: 's', tool: 'grep', text: 'Error: port 8080 failed\n' + 'x'.repeat(600) })
    const second = archiveToolText(store, { sessionId: 's', tool: 'grep', text: 'Error: port 8080 failed\n' + 'x'.repeat(600) })
    expect(second.id).toBe(first.id)
    expect(readArchivedTool(first.id, store)?.text).toContain('port 8080 failed')
  })

  it('commits nothing when the archive ledger cannot be opened', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-tomb-fail-'))
    tempDirs.push(dir)
    process.env.ACC_TOMBSTONE_DB = dir // a directory cannot be opened as SQLite
    const resolved = resolveConfig({
      l1: 200, l2: 400, l3: 600, l1Unit: 'fixed', l2Unit: 'fixed', l3Unit: 'fixed',
      target: 200, targetUnit: 'fixed', minCompress: 50, minCompressUnit: 'fixed',
      summaryBudgetMax: 50_000, summaryBudgetMaxUnit: 'fixed', summaryDivisor: 1, manifestRenderBudget: 100_000,
      tailTurns: 1, tailTokens: 20, tailTokensUnit: 'fixed', tailUserMessages: 0, losslessToolArchive: true,
    })
    const session = createSession('archive-failure')
    writeSystem(session)
    writeTurn(session, 1, { prompt: 'inspect output', tools: [['bash', bulk('T', 1800)]] })
    writeTurn(session, 2, { prompt: 'older follow-up', text: 'follow-up answer' })
    writeTurn(session, 3, { prompt: 'current' })
    const fold = foldOf(session)
    const runtime = runtimeOf(session)
    const snapshot = takeSnapshot(session, fold, resolved, null, ROUTE)
    runtime.manifest = freshManifest(snapshot)
    const messageCount = session.deriveMessages().length
    let caught: unknown
    try {
      compressContext(session, fold, snapshot, runtime, [], 'ok', false, { archive: true })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AccCompactionError)
    expect((caught as AccCompactionError).code).toBe('ACC_ARCHIVE_FAILED')
    expect(session.deriveMessages().length).toBe(messageCount)
    expect(runtime.manifest?.consumed).toBe(false)
  })
})
