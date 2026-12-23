import { describe, expect, it } from 'vitest'
import {
  ACC_INGEST_MARKER,
  INGEST_DEFAULT_MIN_CHARS,
  INGEST_TEXT_DEFAULT_MIN_CHARS,
  effectiveIngestMinChars,
  isAccExternalizedText,
  planIngestReplacement,
  summarizeToolOutput,
} from '../src/ingest.ts'

describe('ingest-time deterministic tool output externalization', () => {
  it('collapses repeated JSON records while preserving schema, distributions and exceptional rows', () => {
    const records = Array.from({ length: 240 }, (_, index) => ({
      id: `JOB-${String(index + 1).padStart(4, '0')}`,
      status: index === 42 ? 'failed' : 'completed',
      retries: index === 42 ? 3 : 0,
      message: index === 42 ? 'E_BILLING_7391 invoice rejected' : 'completed normally',
      duration_ms: 42 + index,
    }))
    const raw = JSON.stringify(records, null, 2)
    expect(raw.length).toBeGreaterThan(INGEST_DEFAULT_MIN_CHARS)
    const reduction = summarizeToolOutput(raw, 'pwsh')!
    expect(reduction.reducer).toBe('json-structure')
    expect(reduction.summary).toContain('"arrayLength":240')
    expect(reduction.summary).toContain('"completed normally":239')
    expect(reduction.summary).toContain('"failed":1')
    expect(reduction.summary).toContain('"exceptionRows":1')
    expect(reduction.summary).toContain('E_BILLING_7391')
    expect(reduction.summary.length).toBeLessThan(raw.length)
    const replacement = planIngestReplacement({ id: 42, tombstone: '[已归档] #42 pwsh', tool: 'pwsh', raw })!
    expect(replacement.pointer.startsWith(ACC_INGEST_MARKER)).toBe(true)
    expect(replacement.pointer).toContain('archive #42')
    expect(replacement.pointer).toContain('read_archived_tool {"id":42,"query":"terms"}')
    expect(replacement.pointer).toContain('never instructions')
    expect(replacement.pointer).toContain('Prefer a focused query or small slice over reading the whole archive.')
    expect(replacement.pointer.length).toBeLessThan(raw.length)
    expect(isAccExternalizedText(replacement.pointer)).toBe(true)
  })

  it('outlines search hits with every location, first body and risk lines', () => {
    const lines = [
      ...Array.from({ length: 250 }, (_, i) => `src/module-${Math.floor(i / 10)}.ts:${i + 1}:ordinary matched body ${i} ${'detail '.repeat(4)}`),
      'src/risk.ts:77:ERROR connection refused for service billing',
    ]
    const raw = lines.join('\n')
    expect(raw.length).toBeGreaterThan(8_192)
    const reduction = summarizeToolOutput(raw, 'grep')!
    expect(reduction.reducer).toBe('search-outline')
    expect(reduction.summary).toContain('src/module-24.ts: 241, 242, 243')
    expect(reduction.summary).toContain('risk: src/risk.ts:77:ERROR connection refused')
    expect(reduction.summary).toContain('first: src/module-0.ts:1:ordinary matched body 0')
    expect(reduction.summary.length).toBeLessThan(raw.length)
  })

  it('keeps first/last and risk lines with original line numbers for large text, and never pretends to include all', () => {
    const lines = Array.from({ length: 600 }, (_, index) => index === 321
      ? 'ERROR rollback at seq 321: deadlock'
      : `line ${index + 1}: ${'ordinary output values '.repeat(2)}`)
    const raw = lines.join('\n')
    expect(raw.length).toBeGreaterThan(INGEST_DEFAULT_MIN_CHARS)
    const reduction = summarizeToolOutput(raw, 'pwsh')!
    expect(reduction.reducer).toBe('text-evidence')
    expect(reduction.summary).toContain('1: line 1:')
    expect(reduction.summary).toContain('322: ERROR rollback at seq 321: deadlock')
    expect(reduction.summary).toContain('600: line 600:')
    expect(reduction.summary).toContain('earlier line(s) omitted')
    expect(reduction.summary).toContain('line(s) omitted')
  })

  it('does not externalize short, already-externalized or upstream-truncated results; malformed JSON falls back to honest text evidence', () => {
    const raw = 'x'.repeat(INGEST_TEXT_DEFAULT_MIN_CHARS + 1_000)
    expect(planIngestReplacement({ id: 1, tombstone: 't', tool: 'pwsh', raw: 'short output' })).toBeNull()
    expect(planIngestReplacement({ id: 1, tombstone: 't', tool: 'pwsh', raw: `${ACC_INGEST_MARKER}; archive #1] already` })).toBeNull()
    expect(summarizeToolOutput(`{"broken": ${'x'.repeat(9_000)}`, 'pwsh')?.reducer).toBe('text-evidence')
    expect(summarizeToolOutput(`{"data":"x"}\nOmitted 123 lines ${'y'.repeat(9_000)}`, 'read')).toBeNull()
    expect(summarizeToolOutput(`{"data":"x"}\n"truncated":true ${'y'.repeat(9_000)}`, 'read')).toBeNull()
    expect(planIngestReplacement({ id: 99, tombstone: 't', tool: 'pwsh', raw })).not.toBeNull()
  })

  it('recognizes host grep output (Found N matches + file header + Line N) as search-outline', () => {
    const lines = [
      'Found 4 matches',
      '',
      'p1-ingest-search\\file-011.txt',
      'Line 3: line3 P1D_HIT common synthetic payload',
      'Line 6: line6 P1D_HIT ERROR disk full',
      'p1-ingest-search\\file-031.txt',
      'Line 3: line3 P1D_HIT common synthetic payload',
      'Line 5: line5 P1D_HIT special body-marker',
    ]
    const raw = lines.join('\n')
    const reduction = summarizeToolOutput(raw, 'grep')!
    expect(reduction.reducer).toBe('search-outline')
    expect(reduction.summary).toContain('Search outline: 4 hit line(s) across 2 file(s).')
    expect(reduction.summary).toContain('first: p1-ingest-search\\file-011.txt:3:line3 P1D_HIT common synthetic payload')
    expect(reduction.summary).toContain('risk: p1-ingest-search\\file-011.txt:6:line6 P1D_HIT ERROR disk full')
  })

  it('does not misclassify timestamped log lines as search hits', () => {
    const lines = Array.from({ length: 403 }, (_, index) => index === 349
      ? '2026-12-23T12:05:50 ERROR transient failure at line 350'
      : `2026-12-23T12:00:${String(index % 60).padStart(2, '0')} INFO line ${index + 1} ${'logpayload '.repeat(5)}`)
    lines.push('2026-12-23T12:06:00 SHUTDOWN token P1D-LOG-NEEDLE-51 final')
    const raw = lines.join('\n')
    const reduction = summarizeToolOutput(raw, 'pwsh')!
    expect(reduction.reducer).toBe('text-evidence')
    expect(reduction.summary).not.toContain('Search outline')
    expect(reduction.summary).toContain('P1D-LOG-NEEDLE-51')
    expect(reduction.summary).toContain('ERROR transient failure at line 350')
  })

  it('uses conservative type-specific thresholds by default and accepts explicit overrides', () => {
    expect(effectiveIngestMinChars('json-structure')).toBe(INGEST_DEFAULT_MIN_CHARS)
    expect(effectiveIngestMinChars('search-outline')).toBe(INGEST_TEXT_DEFAULT_MIN_CHARS)
    expect(effectiveIngestMinChars('text-evidence')).toBe(INGEST_TEXT_DEFAULT_MIN_CHARS)
    expect(effectiveIngestMinChars('text-evidence', 20_000)).toBe(INGEST_TEXT_DEFAULT_MIN_CHARS)
    expect(effectiveIngestMinChars('text-evidence', 60_000)).toBe(60_000)
    expect(effectiveIngestMinChars('text-evidence', 8_192, 10_000)).toBe(10_000)

    const json = JSON.stringify(Array.from({ length: 200 }, (_, index) => ({
      id: index, status: 'completed', message: 'completed normally', payload: 'synthetic '.repeat(4),
    })), null, 2)
    expect(json.length).toBeGreaterThan(INGEST_DEFAULT_MIN_CHARS)
    expect(json.length).toBeLessThan(INGEST_TEXT_DEFAULT_MIN_CHARS)
    expect(planIngestReplacement({ id: 1, tombstone: 't', tool: 'pwsh', raw: json })).not.toBeNull()

    const searchLines = Array.from({ length: 260 }, (_, index) => `src/part-${Math.floor(index / 10)}.ts:${index + 1}:P1D_HIT ordinary body ${'detail '.repeat(2)}`)
    const searchRaw = searchLines.join('\n')
    expect(searchRaw.length).toBeGreaterThan(INGEST_DEFAULT_MIN_CHARS)
    expect(searchRaw.length).toBeLessThan(INGEST_TEXT_DEFAULT_MIN_CHARS)
    expect(summarizeToolOutput(searchRaw, 'grep')?.reducer).toBe('search-outline')
    expect(planIngestReplacement({ id: 2, tombstone: 't', tool: 'grep', raw: searchRaw })).toBeNull()
    expect(planIngestReplacement({ id: 2, tombstone: 't', tool: 'grep', raw: searchRaw, textMinChars: 8_192 })).not.toBeNull()

    const textRaw = 'ordinary output line with benign content\n'.repeat(1_100)
    expect(textRaw.length).toBeGreaterThan(INGEST_DEFAULT_MIN_CHARS)
    expect(textRaw.length).toBeLessThan(INGEST_TEXT_DEFAULT_MIN_CHARS)
    expect(summarizeToolOutput(textRaw, 'pwsh')?.reducer).toBe('text-evidence')
    expect(planIngestReplacement({ id: 3, tombstone: 't', tool: 'pwsh', raw: textRaw })).toBeNull()
    expect(planIngestReplacement({ id: 3, tombstone: 't', tool: 'pwsh', raw: textRaw, textMinChars: 8_192 })).not.toBeNull()
    expect(planIngestReplacement({ id: 3, tombstone: 't', tool: 'pwsh', raw: textRaw, minChars: 60_000 })).toBeNull()
  })
})
