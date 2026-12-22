import { describe, expect, it } from 'vitest'
import {
  ACC_INGEST_MARKER,
  INGEST_DEFAULT_MIN_CHARS,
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
    const raw = 'x'.repeat(9_000)
    expect(planIngestReplacement({ id: 1, tombstone: 't', tool: 'pwsh', raw: 'short output' })).toBeNull()
    expect(planIngestReplacement({ id: 1, tombstone: 't', tool: 'pwsh', raw: `${ACC_INGEST_MARKER}; archive #1] already` })).toBeNull()
    expect(summarizeToolOutput(`{"broken": ${'x'.repeat(9_000)}`, 'pwsh')?.reducer).toBe('text-evidence')
    expect(summarizeToolOutput(`{"data":"x"}\nOmitted 123 lines ${'y'.repeat(9_000)}`, 'read')).toBeNull()
    expect(summarizeToolOutput(`{"data":"x"}\n"truncated":true ${'y'.repeat(9_000)}`, 'read')).toBeNull()
    expect(planIngestReplacement({ id: 99, tombstone: 't', tool: 'pwsh', raw })).not.toBeNull()
  })
})
