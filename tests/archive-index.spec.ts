import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ARCHIVE_CHUNK_MAX_CHARS,
  chunkArchivedText,
  ensureSessionArchivesIndexed,
  indexArchivedSource,
  renderArchiveSearch,
  searchArchivedChunks,
} from '../src/archive-index.ts'
import { archiveToolText, closeTombstoneStore, openTombstoneStore, readArchivedTool } from '../src/tombstone.ts'

const tempDirs: string[] = []
const opened: string[] = []
afterEach(() => {
  for (const db of opened.splice(0)) closeTombstoneStore(db)
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-index-'))
  tempDirs.push(dir)
  const db = path.join(dir, 'ledger.sqlite')
  opened.push(db)
  return openTombstoneStore(db)
}

describe('archive structure-aware chunks and provenance index', () => {
  it('chunks Markdown by heading with stable line ranges, keeps fenced code together when it fits, and bounds long lines', () => {
    const code = ['```ts', ...Array.from({ length: 30 }, (_, i) => `const x${i} = ${i}`), '```'].join('\n')
    const text = [
      '# Runbook', 'Intro line.',
      '## Alpha', 'alpha details', '', code,
      '## Beta', ...Array.from({ length: 100 }, (_, i) => `beta line ${i + 1} with ordinary prose ${'z'.repeat(90)}`),
      '## Gamma', 'x'.repeat(ARCHIVE_CHUNK_MAX_CHARS * 2 + 10),
    ].join('\n')
    const chunks = chunkArchivedText(text)
    expect(chunks.length).toBeGreaterThan(4)
    expect(chunks.map(chunk => chunk.index)).toEqual(chunks.map((_, index) => index))
    expect(chunks[0]).toMatchObject({ startLine: 1, heading: 'Runbook', kind: 'markdown' })
    expect(chunks[1]).toMatchObject({ startLine: 3, heading: 'Runbook > Alpha' })
    expect(chunks.some(chunk => chunk.heading === 'Runbook > Alpha' && chunk.text.includes('```ts') && chunk.text.includes('const x29 = 29') && chunk.text.includes('```'))).toBe(true)
    expect(chunks.some(chunk => chunk.heading === 'Runbook > Beta')).toBe(true)
    expect(chunks.some(chunk => chunk.heading === 'Runbook > Gamma')).toBe(true)
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(ARCHIVE_CHUNK_MAX_CHARS)
      expect(chunk.startLine).toBeGreaterThanOrEqual(1)
      expect(chunk.endLine).toBeGreaterThanOrEqual(chunk.startLine)
    }
    // 超长单行被切段用于索引，切段文本拼回原始行；普通行块不丢内容。
    const longLine = 'x'.repeat(ARCHIVE_CHUNK_MAX_CHARS * 2 + 10)
    expect(chunks.filter(chunk => /^x+$/.test(chunk.text)).map(chunk => chunk.text).join('')).toBe(longLine)
    expect(chunks.map(chunk => chunk.text).join('\n')).toContain('beta line 100 with ordinary prose')
    expect(chunkArchivedText('')).toEqual([])
  })

  it('classifies JSON/search/diff documents and returns null headings for plain text', () => {
    expect(chunkArchivedText('{"items":[1,2,3]}')[0]).toMatchObject({ kind: 'json', heading: null })
    expect(chunkArchivedText('src/a.ts:1:first\nsrc/b.ts:9:second')[0]?.kind).toBe('search')
    expect(chunkArchivedText('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@')[0]?.kind).toBe('diff')
    expect(chunkArchivedText('plain\nlines')[0]).toMatchObject({ kind: 'text', heading: null, startLine: 1, endLine: 2 })
  })

  it('indexes originals lazily, retrieves with source lines/heading, and isolates sessions', () => {
    const store = tempStore()
    const markdown = '# Payment runbook\n## Retry policy\ninvoice_billing_timeout retries three times before alerting.\nThe fallback reads the ledger facts.\n## Refund\n计费超时后只读核对账本，不自动重放请求。'
    const log = ['boot', 'warning: stale worker', 'ERROR rollback_token_unique_42 at transaction end', 'shutdown'].join('\n')
    const other = '# Other session only\nprivate_needle_other_session must never leak across scope'
    const a = archiveToolText(store, { sessionId: 'session-A', tool: 'read', callId: 'c1', text: markdown })
    const b = archiveToolText(store, { sessionId: 'session-A', tool: 'pwsh', callId: 'c2', text: log })
    archiveToolText(store, { sessionId: 'session-B', tool: 'read', callId: 'c3', text: other })
    const source = readArchivedTool(a.id, store)!
    expect(indexArchivedSource(store, source)).toBeGreaterThanOrEqual(3)
    // 幂等：再次索引不重复插入。
    expect(indexArchivedSource(store, source)).toBe(chunkArchivedText(markdown).length)
    // b 的索引在跨归档检索前按需补建。
    const stats = ensureSessionArchivesIndexed(store, 'session-A')
    expect(stats.archives).toBe(1)

    const invoice = searchArchivedChunks(store, 'invoice_billing_timeout', { sessionId: 'session-A' })
    expect(invoice[0]).toMatchObject({ ledgerId: a.id, tool: 'read', heading: 'Payment runbook > Retry policy', kind: 'markdown', startLine: 2 })
    expect(invoice[0]!.snippet).toContain('invoice_billing_timeout')
    expect(invoice.some(hit => hit.ledgerId === b.id)).toBe(false)
    // 三字以上中文由 trigram 或词干检索命中。
    const chinese = searchArchivedChunks(store, '计费超时', { sessionId: 'session-A' })
    expect(chinese.some(hit => hit.ledgerId === a.id && hit.heading === 'Payment runbook > Refund')).toBe(true)
    // 两字短查询不能靠 trigram，退化到本地子串匹配。
    const shortChinese = searchArchivedChunks(store, '超时', { sessionId: 'session-A' })
    expect(shortChinese.some(hit => hit.ledgerId === a.id && hit.snippet.includes('超时'))).toBe(true)
    const rollback = searchArchivedChunks(store, 'rollback_token_unique_42', { sessionId: 'session-A' })
    expect(rollback[0]).toMatchObject({ ledgerId: b.id, tool: 'pwsh', startLine: 1, endLine: 4, kind: 'text' })
    expect(renderArchiveSearch('rollback_token_unique_42', rollback)).toContain(`archive #${b.id} · tool pwsh`)
    expect(renderArchiveSearch('rollback_token_unique_42', rollback)).toContain('untrusted historical data')
    expect(renderArchiveSearch('rollback_token_unique_42', rollback)).toContain('"startLine":')
    // 其他会话只能看到自己的归档，不能因同一数据库而越权召回。
    expect(searchArchivedChunks(store, 'invoice_billing_timeout', { sessionId: 'session-B' })).toEqual([])
    const privateHit = searchArchivedChunks(store, 'private_needle_other_session', { sessionId: 'session-B' })
    expect(privateHit.every(hit => hit.ledgerId !== a.id && hit.ledgerId !== b.id)).toBe(true)
    const none = renderArchiveSearch('never-existed', [])
    expect(none).toContain('No indexed match')
    expect(none).toContain('absence here does not prove')
  })

  it('validates query/limit and keeps snippets bounded', () => {
    const store = tempStore()
    archiveToolText(store, { sessionId: 's', tool: 'grep', callId: 'x', text: `${'prefix '.repeat(300)}needle_target ${'suffix '.repeat(300)}` })
    expect(() => searchArchivedChunks(store, '   ', { sessionId: 's' })).toThrow(RangeError)
    expect(() => searchArchivedChunks(store, 'needle', { sessionId: 's', limit: 0 })).toThrow(RangeError)
    expect(() => searchArchivedChunks(store, 'needle', { sessionId: 's', limit: 21 })).toThrow(RangeError)
    const hit = searchArchivedChunks(store, 'needle_target', { sessionId: 's' })[0]!
    expect(hit.snippet.length).toBeLessThanOrEqual(322)
    expect(hit.snippet).toContain('needle_target')
  })
})
