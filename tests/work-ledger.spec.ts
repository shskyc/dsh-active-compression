import { describe, expect, it } from 'vitest'
import { buildWorkLedger, extractWorkLedger, redactLedgerText, renderWorkLedger, WORK_LEDGER_DEFAULT_MAX_CHARS } from '../src/work-ledger.ts'

function call(seq: number, callId: string, name: string, args: unknown, turn = 1, step = 1) {
  return { seq, type: 'tool/call', data: { turn, step, callId, name, arguments: JSON.stringify(args) } }
}

function result(seq: number, callId: string, text: string, isError = false) {
  return { seq, type: 'tool/result', data: { message: { role: 'tool', toolCallId: callId, isError, content: [{ type: 'text', text }] } } }
}

describe('deterministic work ledger', () => {
  it('records only folded calls, explicit failure/exit evidence, verification and successful edits', () => {
    const events = [
      call(1, 'c1', 'pwsh', { command: 'pnpm test' }),
      result(2, 'c1', 'FAIL tests/unit.spec.ts\nAssertionError: expected 1 to be 2\n[exit code: 1]'),
      call(3, 'c2', 'edit', { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' }),
      result(4, 'c2', 'Edited src/a.ts'),
      call(5, 'c3', 'pwsh', { command: 'pnpm vitest run' }),
      result(6, 'c3', 'Test Files 3 passed\nTests 12 passed'),
      call(7, 'c4', 'apply_patch', { input: '*** Begin Patch\n*** Update File: src/b.ts\n@@\n-a\n+b\n*** Add File: src/new.ts\n+ok\n*** Delete File: old.txt\n*** End Patch' }),
      result(8, 'c4', 'Success'),
      call(9, 'c5', 'edit', { file_path: 'src/rejected.ts' }),
      result(10, 'c5', 'edit failed: target changed', true),
      call(11, 'c6', 'read', { file_path: 'README.md' }),
      result(12, 'c6', 'large read ignored by ledger'),
      // 本范围外结果不影响本次账本。
      call(20, 'c7', 'pwsh', { command: 'pnpm build' }),
      result(21, 'c7', 'done'),
    ]
    const scope = new Set([2, 4, 6, 8, 10, 12])
    const data = extractWorkLedger(events, scope)
    expect(data.commands).toHaveLength(2)
    expect(data.commands[0]).toMatchObject({
      callId: 'c1', tool: 'pwsh', command: 'pnpm test', status: 'failed', exitCode: 1,
      verification: true, turn: 1, step: 1,
    })
    expect(data.commands[0]!.errorLine).toContain('AssertionError')
    expect(data.commands[1]).toMatchObject({
      callId: 'c3', status: 'returned', exitCode: null, verification: true,
      errorLine: null,
    })
    expect(data.files).toEqual([
      { seq: 4, callId: 'c2', tool: 'edit', operation: 'edited', path: 'src/a.ts' },
      { seq: 8, callId: 'c4', tool: 'apply_patch', operation: 'edited', path: 'src/b.ts' },
      { seq: 8, callId: 'c4', tool: 'apply_patch', operation: 'created', path: 'src/new.ts' },
      { seq: 8, callId: 'c4', tool: 'apply_patch', operation: 'deleted', path: 'old.txt' },
    ])
    const text = renderWorkLedger(data)!
    expect(text).toContain('Deterministic work ledger (host-derived, not model-authored)')
    expect(text).toContain('Verification observations: 0 passed with explicit exit 0, 1 failed, 1 returned without confirmed exit status.')
    expect(text).toContain('[failed, exit=1, verification] pwsh: pnpm test — signal:')
    expect(text).toContain('[returned, exit unknown, verification] pwsh: pnpm vitest run')
    expect(text).not.toContain('exit=0')
    expect(text).toContain('created src/new.ts')
    expect(text).not.toContain('src/rejected.ts')
    expect(text).not.toContain('pnpm build')
  })

  it('distinguishes explicit exit 0 from an unconfirmed return and never claims a pass without evidence', () => {
    const events = [
      call(1, 'ok', 'bash', { command: 'pnpm lint' }),
      result(2, 'ok', 'exit code: 0'),
      call(3, 'unknown', 'sh', { command: 'cargo test' }),
      result(4, 'unknown', 'finished with no status'),
      call(5, 'bad', 'zsh', { command: 'pytest -q' }),
      result(6, 'bad', '1 failed\nExit code: 2', true),
    ]
    const data = extractWorkLedger(events, new Set([2, 4, 6]))
    expect(data.commands.map(command => [command.command, command.status, command.exitCode])).toEqual([
      ['pnpm lint', 'returned', 0],
      ['cargo test', 'returned', null],
      ['pytest -q', 'failed', 2],
    ])
    const text = renderWorkLedger(data)!
    expect(text).toContain('Verification observations: 1 passed with explicit exit 0, 1 failed, 1 returned without confirmed exit status.')
    expect(text).toContain('[returned, exit=0, verification] bash: pnpm lint')
    expect(text).toContain('[failed, exit=2, verification] zsh: pytest -q — signal:')
  })

  it('redacts common credentials from commands and error signals without hiding ordinary words', () => {
    const secret = 'ghp_ABCDEFGH1234567890SECRET'
    const redacted = redactLedgerText(`curl -H "Authorization: Bearer abc.def.ghi" "https://x.test/?token=querysecret&x=1" --password hunter2 ${secret}`)
    expect(redacted).not.toContain('abc.def.ghi')
    expect(redacted).not.toContain('querysecret')
    expect(redacted).not.toContain('hunter2')
    expect(redacted).not.toContain(secret)
    expect(redacted).toContain('[REDACTED]')
    expect(redactLedgerText('token count stayed below the limit')).toBe('token count stayed below the limit')
    const events = [
      call(1, 'pw', 'pwsh', { command: `curl -H "Authorization: Bearer topsecret" https://x?api_key=value123` }),
      result(2, 'pw', `Error: request with token=errorsecret rejected\nexit code: 1`),
    ]
    const text = buildWorkLedger(events, new Set([2]))!
    expect(text).not.toContain('topsecret')
    expect(text).not.toContain('value123')
    expect(text).not.toContain('errorsecret')
  })

  it('returns null for no work facts and bounds oversized ledgers with an explicit omission footer', () => {
    expect(buildWorkLedger([], new Set())).toBeNull()
    const events: ReturnType<typeof call | typeof result>[] = []
    for (let i = 0; i < 40; i += 1) {
      events.push(call(i * 2 + 1, `c${i}`, 'pwsh', { command: `npm run build -- --target=module-${i} ${'x'.repeat(150)}` }))
      events.push(result(i * 2 + 2, `c${i}`, 'build failed\n[exit code: 1]'))
    }
    const scope = new Set(events.filter(event => event.type === 'tool/result').map(event => event.seq))
    const data = extractWorkLedger(events, scope)
    const text = renderWorkLedger(data, 900)!
    expect(text.length).toBeLessThanOrEqual(900)
    expect(text).toContain('Ledger truncated by ACC: omitted')
    expect(text).toContain('command(s)')
    expect(text.endsWith('file fact(s).')).toBe(true)
    expect(renderWorkLedger(data)!.length).toBeLessThanOrEqual(WORK_LEDGER_DEFAULT_MAX_CHARS)
  })
})
