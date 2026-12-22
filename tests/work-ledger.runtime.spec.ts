import { describe, expect, it } from 'vitest'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { resolveConfig } from '../src/config.ts'
import { pricing } from '../src/measure.ts'
import { ACC_COMPRESS_RECORD_TYPE } from '../src/projection.ts'
import { compressContext, freshManifest, runtimeOf, takeSnapshot } from '../src/runtime.ts'
import { ROUTE, createSession, foldOf, writeSystem, writeTurn } from './support.ts'

function fixture() {
  const config = resolveConfig({
    l1: 200, l2: 400, l3: 600, l1Unit: 'fixed', l2Unit: 'fixed', l3Unit: 'fixed',
    target: 200, targetUnit: 'fixed', minCompress: 50, minCompressUnit: 'fixed',
    summaryBudgetMax: 50_000, summaryBudgetMaxUnit: 'fixed', summaryDivisor: 1,
    manifestRenderBudget: 100_000, tailTurns: 1, tailTokens: 20, tailTokensUnit: 'fixed', tailUserMessages: 0,
    losslessToolArchive: false, workLedger: true,
  })
  const session = createSession('ledger-runtime')
  writeSystem(session)
  writeTurn(session, 1, {
    prompt: 'Run the checks and update the file',
    text: 'working on it',
    tools: [
      ['pwsh', 'FAIL tests/unit.spec.ts\nAssertionError: expected 1 to be 2\n[exit code: 1]', JSON.stringify({ command: 'pnpm test -- --runInBand token=topsecret123' })],
      ['edit', 'Edited src/value.ts', JSON.stringify({ file_path: 'src/value.ts', old_string: '1', new_string: '2' })],
    ],
  })
  writeTurn(session, 2, { prompt: 'keep going', text: 'text ' + 'x'.repeat(2_000) })
  writeTurn(session, 3, { prompt: 'current task' })
  const fold = foldOf(session)
  const runtime = runtimeOf(session)
  const snapshot = takeSnapshot(session, fold, config, null, ROUTE)
  runtime.manifest = freshManifest(snapshot)
  return { session, fold, runtime, snapshot, config }
}

function summariesOf(session: ReturnType<typeof createSession>) {
  return session.deriveMessages().filter(message => message.source.kind === 'acc-summary')
}

describe('compressContext deterministic work ledger attachment', () => {
  it('appends a bounded host-derived ledger to the folded summary, counts it in summaryTokens, and never leaks secret assignments', () => {
    const { session, fold, runtime, snapshot } = fixture()
    const modelBody = 'Handoff: implementation step done; one test still fails.'
    const result = JSON.parse(compressContext(session, fold, snapshot, runtime, [], modelBody, false, {
      archive: false, workLedger: true,
    })) as { ok: boolean; workLedger?: { included: boolean; chars: number } }
    expect(result.ok).toBe(true)
    expect(result.workLedger).toMatchObject({ included: true })
    expect(result.workLedger!.chars).toBeGreaterThan(300)
    const summaryText = summariesOf(session)[0]!.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(summaryText).toContain(modelBody)
    expect(summaryText).toContain('## Deterministic work ledger (host-derived, not model-authored)')
    expect(summaryText).toContain('[failed, exit=1, verification] pwsh: pnpm test -- --runInBand token=[REDACTED]')
    expect(summaryText).toContain('AssertionError: expected 1 to be 2')
    expect(summaryText).toContain('edited src/value.ts (edit)')
    expect(summaryText).not.toContain('topsecret123')
    const record = session.snapshotEvents().map(pluginRecordOf).find(item => item?.type === ACC_COMPRESS_RECORD_TYPE)!
    expect((record.data as { summaryTokens: number }).summaryTokens).toBe(pricing.text(summaryText))
    expect((record.data as { summaryTokens: number }).summaryTokens).toBeGreaterThan(pricing.text(modelBody))
  })

  it('leaves summaries byte-for-byte model-authored when workLedger is disabled or there are no command/edit facts', () => {
    const off = fixture()
    const body = 'Handoff without ledger.'
    const result = JSON.parse(compressContext(off.session, off.fold, off.snapshot, off.runtime, [], body, false, {
      archive: false, workLedger: false,
    })) as Record<string, unknown>
    expect(result).not.toHaveProperty('workLedger')
    const offText = summariesOf(off.session)[0]!.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(offText).toContain(`\n${body}\n</acc-summary>`)
    expect(offText).not.toContain('Deterministic work ledger')

    const resolved = resolveConfig({
      l1: 0, l2: 100_000, l3: 100_000, l1Unit: 'fixed', l2Unit: 'fixed', l3Unit: 'fixed',
      target: 100_000, targetUnit: 'fixed', minCompress: 1, minCompressUnit: 'fixed', summaryBudgetMax: 50_000,
      summaryBudgetMaxUnit: 'fixed', summaryDivisor: 1, manifestRenderBudget: 100_000,
      tailTurns: 1, tailTokens: 0, tailTokensUnit: 'fixed', tailUserMessages: 0, losslessToolArchive: false,
    })
    const plain = createSession('ledger-empty')
    writeSystem(plain)
    writeTurn(plain, 1, { prompt: 'Read only', tools: [['read', 'file body']] })
    writeTurn(plain, 2, { prompt: 'current' })
    const fold = foldOf(plain)
    const runtime = runtimeOf(plain)
    const snapshot = takeSnapshot(plain, fold, resolved, null, ROUTE)
    runtime.manifest = freshManifest(snapshot)
    const out = JSON.parse(compressContext(plain, fold, snapshot, runtime, [], 'Plain handoff.', false, {
      archive: false, workLedger: true,
    })) as Record<string, unknown>
    expect(out).not.toHaveProperty('workLedger')
    const plainText = summariesOf(plain)[0]!.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(plainText).toContain('\nPlain handoff.\n</acc-summary>')
    expect(plainText).not.toContain('Deterministic work ledger')
  })

  it('rebuilds facts from the original event log during strong compression even when an earlier summary omitted the ledger', () => {
    const { session, fold, runtime, snapshot } = fixture()
    const first = JSON.parse(compressContext(session, fold, snapshot, runtime, [], 'First handoff only.', false, {
      archive: false, workLedger: false,
    })) as { ok: boolean }
    expect(first.ok).toBe(true)
    const nextFold = foldOf(session)
    const nextRuntime = runtimeOf(session)
    const nextSnapshot = takeSnapshot(session, nextFold, fixture().config, null, ROUTE)
    nextRuntime.manifest = freshManifest(nextSnapshot)
    const final = JSON.parse(compressContext(session, nextFold, nextSnapshot, nextRuntime, [], 'Strong handoff only.', true, {
      archive: false, workLedger: true,
    })) as { ok: boolean; method: string; workLedger?: unknown }
    expect(final).toMatchObject({ ok: true, method: 'strong' })
    expect(final.workLedger).toBeTruthy()
    const latest = summariesOf(session).at(-1)!
    const text = latest.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('Strong handoff only.')
    expect(text).toContain('pnpm test -- --runInBand token=[REDACTED]')
    expect(text).toContain('edited src/value.ts (edit)')
  })
})
