// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { createElement, useEffect, useState } from 'react'
import { Context, Service } from '@deepseek-ai/cordis'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { allowAllAccess, contextMenuHook } from './client-test-runtime-stub.ts'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots/client'
import { RemoteError, type RemoteResult, type TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply, AccSettingsSection, NS, type AccSettingsInjected, type AccSettingsSectionProps,
} from '../src/client/index.ts'
import type { AccOverviewSnapshot } from '../src/types.ts'


function assertInjected(value: Record<string, unknown>): asserts value is Record<string, unknown> & AccSettingsInjected {
  assert(typeof value.load === 'function')
  assert(typeof value.toggleAllPresets === 'function')
  assert(typeof value.togglePreset === 'function')
  assert(typeof value.hooks === 'object' && value.hooks !== null)
  const hooks = value.hooks as Record<string, unknown>
  assert(typeof hooks.accOverview === 'object' && hooks.accOverview !== null)
  assert(typeof hooks.accConfig === 'object' && hooks.accConfig !== null)
}

function unusedHook(): never {
  throw new Error('This section does not read global slot sources')
}

function makeSnapshot(overrides: Partial<AccOverviewSnapshot> = {}): AccOverviewSnapshot {
  return {
    writable: true,
    presets: [
      {
        entryId: 'preset-standard',
        presetId: 'standard',
        name: 'Standard',
        autoCompactionDisabled: false,
        manualCompactHidden: false,
        accReady: false,
      },
      {
        entryId: 'preset-minimal',
        presetId: 'minimal',
        autoCompactionDisabled: true,
        manualCompactHidden: true,
        accReady: true,
      },
    ],
    allPresetsAccReady: false,
    summary: {
      totalCompressions: 2,
      strongCompressions: 1,
      forcedCompressions: 1,
      totalSavedTokens: 1_250_000,
      totalAvoidedTokens: 12_404_000,
      totalCompressedBlocks: 12,
      averageSummaryTokens: 12_500,
      totalExtraInput: 300,
      totalExtraOutput: 100,
      totalExtraCacheRead: 2_700,
      totalExtraCacheWrite: 0,
      totalPageFaults: 1,
      averageRequestsAfter: 6,
    },
    rows: [
      {
        id: 's1:5',
        sessionId: 's1',
        sessionTitle: 'Investigate bug',
        agentPreset: 'standard',
        model: 'deepseek-chat',
        timestamp: 1_700_000_000_000,
        seq: 5,
        method: 'normal',
        forced: false,
        degradedAppend: false,
        depth: 1,
        compressedCount: 5,
        keptCount: 2,
        tokensBefore: 18_000,
        tokensAfter: 6_000,
        savedTokens: 12_000,
        avoidedTokens: 24_000,
        requestsAfter: 2,
        promptDropTokens: 500,
        prefixRetention: 0.8,
        pageFaults: 1,
        statusTokens: 320,
        hints: 2,
        extraInput: 100,
        extraOutput: 40,
        extraCacheRead: 900,
        extraCacheWrite: 0,
        summaryTokens: 450,
        supersedesCount: 0,
      },
      {
        id: 's2:9',
        sessionId: 's2',
        model: 'deepseek-reasoner',
        timestamp: 1_700_000_100_000,
        seq: 9,
        method: 'strong',
        forced: true,
        degradedAppend: true,
        depth: 2,
        compressedCount: 7,
        keptCount: 0,
        tokensBefore: 1_300_000,
        tokensAfter: 62_000,
        savedTokens: 1_238_000,
        avoidedTokens: 12_380_000,
        requestsAfter: 10,
        promptDropTokens: null,
        prefixRetention: null,
        pageFaults: 0,
        statusTokens: null,
        hints: null,
        extraInput: 200,
        extraOutput: 60,
        extraCacheRead: 1_800,
        extraCacheWrite: 0,
        summaryTokens: 24_550,
        supersedesCount: 1,
      },
    ],
    ...overrides,
  }
}

/** 设置服务的最小替身：固定一个 ready 的 namespace，记录提交的字段操作。 */
function makeConfigForms(value: Record<string, unknown>, mutate: (ops: unknown[], revision?: number) => Promise<boolean>) {
  const snapshot = { status: 'ready' as const, value, base: {}, user: value, writable: true, revision: 3 }
  const mirror = {
    getSnapshot: () => ({
      status: 'ready' as const,
      view: { namespaces: [{ ns: 'active-compression' }], writable: true, hasDocument: true },
      error: null,
    }),
    subscribe: () => () => {},
    ensure: async () => {},
  }
  return {
    describe: () => mirror,
    get: () => ({
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      mutate,
    }),
  }
}

async function setupClient(
  overviewFn: (signal: AbortSignal) => Promise<RemoteResult<AccOverviewSnapshot>>,
  toggleFn: (enabled: boolean, signal: AbortSignal) => Promise<RemoteResult<AccOverviewSnapshot>>,
  configForms?: unknown,
  toggleOneFn?: (entryId: string, enabled: boolean, signal: AbortSignal) => Promise<RemoteResult<AccOverviewSnapshot>>,
) {
  const ctx = new Context()
  const unmountRemote = vi.fn(async () => {})
  class TestRemote extends Service {
    constructor() { super(ctx, 'remote') }
    $on() { return () => {} }
    async $mount(value: TypertRemoteContribution) {
      expect([...value.descriptors].length).toBeGreaterThan(0)
      return unmountRemote
    }
  }
  new TestRemote()
  ctx.provide('remote.activeCompression', {
    overview: overviewFn,
    setPresetsAccEnabled: (enabled: boolean, entryId: string, signal: AbortSignal) =>
      entryId === ''
        ? toggleFn(enabled, signal)
        : (toggleOneFn ?? ((_entryId: string, next: boolean, nextSignal: AbortSignal) => toggleFn(next, nextSignal)))(entryId, enabled, signal),
  } as never)
  ctx.provide('locale', new LocaleRuntime(ctx))
  if (configForms !== undefined) ctx.provide('configForms', configForms as never)
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({
    name: 'root',
    children: {
      'settings.section': { kind: 'list', scope: 'root' },
      'conversation.composer.dock': { kind: 'list', scope: 'root' },
    },
  } as never, () => null)

  const fiber = ctx.plugin({
    inject: ['remote', 'slots', 'locale'],
    apply,
  }, {})
  await waitFor(() => {
    expect(ctx.slots.entries('settings.section')).toHaveLength(1)
  })
  const entry = ctx.slots.entries('settings.section')[0]!
  expect(resolveSlotLabel((entry.options as { label?: string | (() => string) }).label)).toBe('Active context compression')
  assert(typeof entry.inject === 'function')
  const rawInjected = (entry.inject as () => Record<string, unknown>)()
  assertInjected(rawInjected)
  const injected: AccSettingsInjected = rawInjected
  return { ctx, fiber, injected, unmountRemote }
}

function renderSection(ctx: Context, injected: AccSettingsInjected) {
  // cordis 4.2 在 dispose 后会撤下 provide 的服务，而本用例在 dispose 后仍渲染同一棵树。
  const t = ctx.locale.bind(NS)
  const ReactWrapper = () => {
    const [, setTick] = useState(0)
    useEffect(() => {
      const unsubOverview = injected.hooks.accOverview.subscribe(() => { setTick(n => n + 1) })
      const unsubConfig = injected.hooks.accConfig.subscribe(() => { setTick(n => n + 1) })
      return () => {
        unsubOverview()
        unsubConfig()
      }
    }, [])
    const props: AccSettingsSectionProps = {
      close: () => {},
      t,
      usePanelInfo: unusedHook,
      useSessions: unusedHook,
      useSessionStatus: unusedHook,
      useSessionRetainInfo: unusedHook,
      useWorkspaces: unusedHook,
      useResource: unusedHook,
      ...allowAllAccess,
      useContextMenu: contextMenuHook(),
      useAccOverview: selector => selector(injected.hooks.accOverview.getSnapshot()),
      useAccConfig: selector => selector(injected.hooks.accConfig.getSnapshot()),
      load: injected.load,
      toggleAllPresets: injected.toggleAllPresets,
      togglePreset: injected.togglePreset,
    }
    return <AccSettingsSection {...props} />
  }
  return render(<ReactWrapper />)
}

afterEach(() => {
  cleanup()
})

describe('active-compression client settings & stats section', () => {
  it('renders preset controls, toggles presets, filters models, and cleans up on dispose', async () => {
    let current = makeSnapshot()
    const overview = vi.fn(async () => ({ ok: true as const, value: current }))
    const toggle = vi.fn(async (enabled: boolean) => {
      current = makeSnapshot({
        allPresetsAccReady: enabled,
        presets: current.presets.map(p => ({
          ...p,
          autoCompactionDisabled: enabled,
          manualCompactHidden: enabled,
          accReady: enabled,
        })),
      })
      return { ok: true as const, value: current }
    })

    const { ctx, injected, unmountRemote } = await setupClient(overview, toggle)
    renderSection(ctx, injected)

    await waitFor(() => {
      expect(screen.getByText('Standard')).toBeTruthy()
    })
    expect(screen.getByText('Investigate bug')).toBeTruthy()
    expect(screen.getByText('Untitled session')).toBeTruthy()
    expect(screen.getByText('1.25M')).toBeTruthy()
    expect(screen.getByText('12.5K')).toBeTruthy()

    // Filter by model.
    const select = screen.getByLabelText('Filter by model') as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'deepseek-chat' } })
    expect(screen.getByText('Investigate bug')).toBeTruthy()
    expect(screen.queryByText('Untitled session')).toBeNull()
    fireEvent.change(select, { target: { value: '' } })
    expect(screen.getByText('Untitled session')).toBeTruthy()

    // Aggregate cards recompute over the selected range; both fixtures are far in the past.
    expect(screen.getByText('12.40M')).toBeTruthy()
    expect(screen.getByText('est. avoided 24.0K')).toBeTruthy()
    expect(screen.getByText('80%')).toBeTruthy()
    const rangeSelect = screen.getByLabelText('Time range') as HTMLSelectElement
    fireEvent.change(rangeSelect, { target: { value: '24h' } })
    expect(screen.queryByText('Investigate bug')).toBeNull()
    expect(screen.getByText('No active compression events recorded yet.')).toBeTruthy()
    fireEvent.change(rangeSelect, { target: { value: 'all' } })
    expect(screen.getByText('Investigate bug')).toBeTruthy()

    // Toggle all presets to ACC active.
    const enableBtn = screen.getByRole('button', { name: 'Take over all' })
    fireEvent.click(enableBtn)
    await waitFor(() => {
      expect(toggle).toHaveBeenCalledWith(true, expect.any(AbortSignal))
      expect(screen.getByText('All presets use active compression')).toBeTruthy()
    })

    // Restore presets back to native compaction.
    const restoreBtn = screen.getByRole('button', { name: 'Restore all' })
    fireEvent.click(restoreBtn)
    await waitFor(() => {
      expect(toggle).toHaveBeenCalledWith(false, expect.any(AbortSignal))
      expect(screen.getByText('Built-in compaction active on presets')).toBeTruthy()
    })

    // Refresh button and connection/reset reload.
    const beforeCalls = overview.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => { expect(overview.mock.calls.length).toBeGreaterThan(beforeCalls) })
    ctx.emit('connection/reset')
    await waitFor(() => { expect(overview.mock.calls.length).toBeGreaterThan(beforeCalls + 1) })

    await ctx.fiber.dispose()
    expect(unmountRemote).toHaveBeenCalledTimes(1)
  })

  it('toggles one preset without touching the others', async () => {
    let current = makeSnapshot({
      writable: true,
      allPresetsAccReady: false,
      presets: [
        { entryId: 'preset-standard', presetId: 'standard', name: 'Standard', autoCompactionDisabled: false, manualCompactHidden: false, accReady: false },
        { entryId: 'preset-ptc', presetId: 'ptc', name: 'PTC', autoCompactionDisabled: true, manualCompactHidden: true, accReady: true },
      ],
    })
    const overview = vi.fn(async () => ({ ok: true as const, value: current }))
    const toggleAll = vi.fn(async () => ({ ok: true as const, value: current }))
    const toggleOne = vi.fn(async (entryId: string, enabled: boolean) => {
      current = {
        ...current,
        presets: current.presets.map(preset => preset.entryId === entryId
          ? { ...preset, autoCompactionDisabled: enabled, manualCompactHidden: enabled, accReady: enabled }
          : preset),
        allPresetsAccReady: false,
      }
      return { ok: true as const, value: current }
    })
    const { ctx, injected } = await setupClient(overview, toggleAll, undefined, toggleOne)
    renderSection(ctx, injected)

    await waitFor(() => { expect(screen.getByText('Standard')).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: 'Use active compression' }))
    await waitFor(() => {
      expect(toggleOne).toHaveBeenCalledWith('preset-standard', true, expect.any(AbortSignal))
      expect(screen.getByRole('button', { name: 'Restore native' })).toBeTruthy()
    })
    expect(toggleAll).not.toHaveBeenCalled()
  })

  it('surfaces load and toggle failures, read-only state, and empty states', async () => {
    let mode: 'fail-ok' | 'fail-throw' | 'readonly' | 'empty' = 'fail-ok'
    let toggleMode: 'fail-ok' | 'fail-throw' = 'fail-ok'
    const overview = vi.fn(async (): Promise<RemoteResult<AccOverviewSnapshot>> => {
      if (mode === 'fail-ok') return { ok: false, error: new RemoteError('activeCompression/toggle-failed', 'boom', { message: 'boom' }) }
      if (mode === 'fail-throw') throw new Error('network down')
      if (mode === 'readonly') {
        return {
          ok: true,
          value: makeSnapshot({
            writable: false,
            presets: [],
            allPresetsAccReady: false,
            rows: [],
            summary: {
              totalCompressions: 0, strongCompressions: 0, forcedCompressions: 0,
              totalSavedTokens: 0, totalAvoidedTokens: 0, totalCompressedBlocks: 0, averageSummaryTokens: 0,
              totalExtraInput: 0, totalExtraOutput: 0, totalExtraCacheRead: 0, totalExtraCacheWrite: 0,
              totalPageFaults: 0, averageRequestsAfter: 0,
            },
          }),
        }
      }
      return {
        ok: true,
        value: makeSnapshot({
          writable: true,
          presets: [],
          allPresetsAccReady: false,
          rows: [],
          summary: {
            totalCompressions: 0, strongCompressions: 0, forcedCompressions: 0,
            totalSavedTokens: 0, totalCompressedBlocks: 0, averageSummaryTokens: 0,
          },
        }),
      }
    })
    const toggle = vi.fn(async (): Promise<RemoteResult<AccOverviewSnapshot>> => {
      if (toggleMode === 'fail-ok') return { ok: false, error: new RemoteError('activeCompression/toggle-failed', 'toggle boom', { message: 'toggle boom' }) }
      throw 'string-failure'
    })

    const { ctx, injected } = await setupClient(overview, toggle)
    renderSection(ctx, injected)

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('boom')
    })

    mode = 'fail-throw'
    await injected.load()
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('network down')
    })

    mode = 'readonly'
    await injected.load()
    await waitFor(() => {
      expect(screen.getByText('Preset editing is unavailable in this deployment.')).toBeTruthy()
      expect(screen.getByText('No active compression events recorded yet.')).toBeTruthy()
    })

    mode = 'empty'
    await injected.load()
    await waitFor(() => {
      expect(screen.getByText('No editable agent presets were found in this profile.')).toBeTruthy()
    })

    await injected.toggleAllPresets(true)
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('toggle boom')
    })

    toggleMode = 'fail-throw'
    await injected.toggleAllPresets(true)
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('string-failure')
    })

    // Calling load/toggle while already in-flight then disposing ignores late settlement and aborts.
    let resolvePending!: (value: RemoteResult<AccOverviewSnapshot>) => void
    overview.mockImplementationOnce(() => new Promise((resolve) => { resolvePending = resolve }))
    const pendingLoad = injected.load()
    const disposing = ctx.fiber.dispose()
    resolvePending({ ok: true, value: makeSnapshot() })
    await Promise.all([pendingLoad, disposing])
    await injected.load()

    // Setup failure inside ui.inject rolls back mounted Remote.
    const badCtx = new Context()
    const badUnmount = vi.fn(async () => {})
    class BadRemote extends Service {
      constructor() { super(badCtx, 'remote') }
      $on() { return () => {} }
      async $mount() { return badUnmount }
    }
    new BadRemote()
    badCtx.provide('remote.activeCompression', { overview, setPresetsAccEnabled: toggle } as never)
    badCtx.provide('locale', { register: () => { throw new Error('locale boom') } } as never)
    await badCtx.plugin(SlotRegistry)
    await expect(apply(badCtx)).rejects.toThrow('locale boom')
    expect(badUnmount).toHaveBeenCalledTimes(1)

    // Disposing during a rejected in-flight call also exits cleanly.
    const lateErrCtx = new Context()
    class LateErrRemote extends Service {
      constructor() { super(lateErrCtx, 'remote') }
      $on() { return () => {} }
      async $mount() { return async () => {} }
    }
    new LateErrRemote()
    let rejectPending!: (reason?: unknown) => void
    lateErrCtx.provide('remote.activeCompression', {
      overview: () => new Promise((_, reject) => { rejectPending = reject }),
      setPresetsAccEnabled: toggle,
    } as never)
    lateErrCtx.provide('locale', new LocaleRuntime(lateErrCtx))
    await lateErrCtx.plugin(SlotRegistry)
    lateErrCtx.slots.register({ name: 'root', children: { 'settings.section': { kind: 'list', scope: 'root' } } } as never, () => null)
    const lateFiber = lateErrCtx.plugin({
      inject: ['remote', 'slots', 'locale'],
      apply,
    })
    await waitFor(() => { expect(lateErrCtx.slots.entries('settings.section')).toHaveLength(1) })
    const lateEntry = lateErrCtx.slots.entries('settings.section')[0]!
    assert(typeof lateEntry.inject === 'function')
    const lateInjected = (lateEntry.inject as () => Record<string, unknown>)()
    assertInjected(lateInjected)
    const rejectedLoad = lateInjected.load()
    const disposingLate = lateFiber.dispose()
    rejectPending(new Error('late boom'))
    await Promise.all([rejectedLoad, disposingLate])
  })

  it('shows each field built-in default as its input placeholder', async () => {
    const overview = vi.fn(async () => ({ ok: true as const, value: makeSnapshot() }))
    const toggle = vi.fn(async () => ({ ok: true as const, value: makeSnapshot() }))
    const { ctx, injected } = await setupClient(overview, toggle, makeConfigForms({}, async () => true))
    renderSection(ctx, injected)

    await waitFor(() => { expect(screen.getByLabelText('Activation line (l1)')).toBeTruthy() })
    const placeholderOf = (label: string): string | null =>
      (screen.getByLabelText(label) as HTMLInputElement).getAttribute('placeholder')

    expect(placeholderOf('Activation line (l1)')).toBe('25')
    expect(placeholderOf('Pressure line (l2)')).toBe('50')
    expect(placeholderOf('Ultimatum line (l3)')).toBe('80')
    expect(placeholderOf('Verbatim ceiling')).toBe('10')
    expect(placeholderOf('Minimum fold')).toBe('15')
    expect(placeholderOf('Summary budget cap')).toBe('1')
    expect(placeholderOf('Manifest render budget')).toBe('8000')
    expect(placeholderOf('Tail turns')).toBe('4')
    expect(placeholderOf('Tail tokens')).toBe('1')
    expect(placeholderOf('Tail user messages')).toBe('20')
    expect(placeholderOf('Milestone steps')).toBe('10')
    expect(placeholderOf('Zone limit')).toBe('35')
    expect(placeholderOf('Max long edge')).toBe('1568')
    expect(placeholderOf('Target size')).toBe('200')
    expect(placeholderOf('Hard size cap')).toBe('350')

    // 切到 K 后，提示值换成该单位的内置默认值。
    fireEvent.click(document.querySelector('[data-acc-field="l1"] button[aria-label="Unit"]') as HTMLButtonElement)
    await waitFor(() => { expect(placeholderOf('Activation line (l1)')).toBe('200') })
  })

  it('renders every compaction parameter and saves staged edits as one mutation', async () => {
    const overview = vi.fn(async () => ({ ok: true as const, value: makeSnapshot() }))
    const toggle = vi.fn(async () => ({ ok: true as const, value: makeSnapshot() }))
    const mutate = vi.fn(async () => true)
    const configForms = makeConfigForms({ l1: 150, l1Unit: 'fixed' }, mutate)

    const { ctx, injected } = await setupClient(overview, toggle, configForms)
    renderSection(ctx, injected)

    await waitFor(() => { expect(screen.getByLabelText('Activation line (l1)')).toBeTruthy() })
    expect(document.querySelectorAll('[data-acc-field]')).toHaveLength(25)
    const fields = Array.from(document.querySelectorAll('[data-acc-field]'))
    expect(fields[0]?.getAttribute('data-acc-field')).toBe('overrideOfficialDock')
    expect(fields[1]?.getAttribute('data-acc-field')).toBe('thinkingMode')
    expect(screen.getByText('Deterministic work ledger')).toBeTruthy()
    expect(screen.getByText('Ingest-time result externalization (experimental)')).toBeTruthy()
    expect(screen.getByText('Ingest externalization threshold: structured/JSON (chars)')).toBeTruthy()
    expect(screen.getByText('Ingest externalization threshold: search/plain text (chars)')).toBeTruthy()
    expect((screen.getByLabelText('Ingest externalization threshold: structured/JSON (chars)') as HTMLInputElement).placeholder).toBe('8192')
    expect((screen.getByLabelText('Ingest externalization threshold: search/plain text (chars)') as HTMLInputElement).placeholder).toBe('49152')
    expect(screen.getByText('Background warm handoff draft (experimental)')).toBeTruthy()
    expect(screen.getByText('Archive folded image references')).toBeTruthy()
    expect(document.querySelector('[data-acc-field="l3"] button[aria-label="L3 cap"]')).toBeTruthy()

    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('Activation line (l1)'), { target: { value: '200' } })
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    await waitFor(() => {
      expect(mutate).toHaveBeenCalledWith([{ op: 'set', path: ['l1'], value: 200 }], 3)
    })
    await waitFor(() => { expect(save.disabled).toBe(true) })

    fireEvent.click(document.querySelector('[data-acc-field="l1"] button[aria-label="Unit"]') as HTMLButtonElement)
    await waitFor(() => { expect(save.disabled).toBe(false) })
    fireEvent.click(save)
    await waitFor(() => {
      expect(mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['l1Unit'], value: 'percent' }], 3)
    })

    const imageField = document.querySelector('[data-acc-field="imageCompression"]') as HTMLElement
    fireEvent.click(within(imageField).getByRole('tab', { name: 'Off' }))
    await waitFor(() => { expect(save.disabled).toBe(false) })
    fireEvent.click(save)
    await waitFor(() => {
      expect(mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['imageCompression'], value: false }], 3)
    })
  })

  it('offers the official dock override above thinking mode and saves it as a boolean', async () => {
    const overview = vi.fn(async () => ({ ok: true as const, value: makeSnapshot() }))
    const toggle = vi.fn(async () => ({ ok: true as const, value: makeSnapshot() }))
    const mutate = vi.fn(async () => true)
    const { ctx, injected } = await setupClient(overview, toggle, makeConfigForms({}, mutate))
    renderSection(ctx, injected)

    await waitFor(() => { expect(screen.getByLabelText('Replace DSH context dock')).toBeTruthy() })
    const fields = Array.from(document.querySelectorAll('[data-acc-field]'))
    expect(fields[0]?.getAttribute('data-acc-field')).toBe('overrideOfficialDock')
    expect(fields[1]?.getAttribute('data-acc-field')).toBe('thinkingMode')
    const dockField = fields[0] as HTMLElement
    fireEvent.click(within(dockField).getByRole('tab', { name: 'Off' }))
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    await waitFor(() => { expect(save.disabled).toBe(false) })
    fireEvent.click(save)
    await waitFor(() => {
      expect(mutate).toHaveBeenCalledWith([{ op: 'set', path: ['overrideOfficialDock'], value: false }], 3)
    })
  })

  it('registers the built-in compression dock on the composer slot', async () => {
    const overview = vi.fn(async () => ({ ok: true as const, value: makeSnapshot() }))
    const toggle = vi.fn(async () => ({ ok: true as const, value: makeSnapshot() }))
    const { ctx } = await setupClient(overview, toggle, makeConfigForms({}, async () => true))
    await waitFor(() => {
      expect(ctx.slots.entries('conversation.composer.dock')).toHaveLength(1)
    })
    const dock = ctx.slots.entries('conversation.composer.dock')[0]!
    expect((dock.options as { id?: string }).id).toBe('active-compression#dock')
    const view = render(createElement(dock.component as never, {
      sessionId: 'session-dock-test',
      useProjection: (key: string) => key === 'contextPressure' ? { projectedTokens: 100, contextWindow: 1_000 } : undefined,
    }))
    await waitFor(() => {
      expect(view.container.querySelector('.ctx-trigger')?.textContent).toContain('10%')
    })
  })

  it('switches each token field unit independently', async () => {
    const overview = vi.fn(async () => ({ ok: true as const, value: makeSnapshot() }))
    const toggle = vi.fn(async () => ({ ok: true as const, value: makeSnapshot() }))
    const configForms = makeConfigForms({ l1: 15, l1Unit: 'fixed' }, async () => true)

    const { ctx, injected } = await setupClient(overview, toggle, configForms)
    renderSection(ctx, injected)

    const unitButton = (field: string): HTMLButtonElement =>
      document.querySelector(`[data-acc-field="${field}"] button[aria-label="Unit"]`) as HTMLButtonElement
    await waitFor(() => { expect(unitButton('l1').textContent).toBe('K') })
    for (const field of ['l2', 'l3', 'target', 'minCompress', 'summaryBudgetMax', 'tailTokens']) {
      expect(unitButton(field).textContent).toBe('%')
    }

    fireEvent.click(unitButton('l1'))
    await waitFor(() => {
      expect(unitButton('l1').textContent).toBe('%')
      expect(unitButton('target').textContent).toBe('%')
    })
    expect(unitButton('zoneLimitRatio').textContent).toBe('%')
    fireEvent.click(unitButton('zoneLimitRatio'))
    await waitFor(() => {
      expect(unitButton('zoneLimitRatio').textContent).toBe('K')
    })
    expect(document.querySelector('[role="tooltip"]')).toBeTruthy()
  })

  it('keeps preset controls working when the settings service is absent', async () => {
    const overview = vi.fn(async () => ({ ok: true as const, value: makeSnapshot() }))
    const toggle = vi.fn(async () => ({ ok: true as const, value: makeSnapshot() }))
    const { ctx, injected } = await setupClient(overview, toggle)
    renderSection(ctx, injected)

    expect(screen.getByText('The settings service is not available in this deployment.')).toBeTruthy()
    await waitFor(() => { expect(screen.getByText('Standard')).toBeTruthy() })
  })

  it('paginates compression history, disables edge buttons, resets on filtering, and clamps a stale page', async () => {
    const now = Date.now()
    const template = makeSnapshot().rows[0]!
    const rows = Array.from({ length: 23 }, (_, index) => ({
      ...template,
      id: `page:${index + 1}`,
      seq: index + 1,
      sessionTitle: `History ${String(index + 1).padStart(2, '0')}`,
      timestamp: now - index * 1000,
      model: index % 2 === 0 ? 'deepseek-chat' : 'deepseek-reasoner',
    }))
    let current = makeSnapshot({ rows })
    const overview = vi.fn(async () => ({ ok: true as const, value: current }))
    const toggle = vi.fn(async () => ({ ok: true as const, value: current }))
    const { ctx, injected } = await setupClient(overview, toggle)
    renderSection(ctx, injected)

    await waitFor(() => { expect(screen.getByText('History 01')).toBeTruthy() })
    expect(screen.getByText('Showing 1–10 of 23')).toBeTruthy()
    expect(screen.getByText('Page 1 / 3')).toBeTruthy()
    expect(screen.queryByText('History 11')).toBeNull()
    const previous = () => screen.getByRole('button', { name: 'Previous' }) as HTMLButtonElement
    const next = () => screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement
    expect(previous().disabled).toBe(true)
    expect(next().disabled).toBe(false)

    fireEvent.click(next())
    await waitFor(() => { expect(screen.getByText('History 11')).toBeTruthy() })
    expect(screen.queryByText('History 01')).toBeNull()
    expect(screen.getByText('Showing 11–20 of 23')).toBeTruthy()
    expect(screen.getByText('Page 2 / 3')).toBeTruthy()
    expect(previous().disabled).toBe(false)

    fireEvent.click(next())
    await waitFor(() => { expect(screen.getByText('History 21')).toBeTruthy() })
    expect(screen.getByText('Showing 21–23 of 23')).toBeTruthy()
    expect(screen.getByText('Page 3 / 3')).toBeTruthy()
    expect(next().disabled).toBe(true)

    // 从第3页切到只有11条的模型筛选，应立即回到第1页，而不是显示空页或停在越界页码。
    fireEvent.change(screen.getByLabelText('Filter by model'), { target: { value: 'deepseek-reasoner' } })
    await waitFor(() => { expect(screen.getByText('Page 1 / 2')).toBeTruthy() })
    expect(screen.getByText('Showing 1–10 of 11')).toBeTruthy()
    expect(screen.getByText('History 02')).toBeTruthy()
    expect(screen.queryByText('History 21')).toBeNull()

    fireEvent.click(next())
    await waitFor(() => { expect(screen.getByText('History 22')).toBeTruthy() })
    expect(screen.getByText('Showing 11–11 of 11')).toBeTruthy()

    // 数据刷新导致总页数缩小时，当前页必须被夹到最后一页。
    current = makeSnapshot({ rows: rows.slice(0, 3).map(row => ({ ...row, model: 'deepseek-reasoner' })) })
    await injected.load()
    await waitFor(() => { expect(screen.getByText('Page 1 / 1')).toBeTruthy() })
    expect(screen.getByText('History 02')).toBeTruthy()
    expect(screen.getByText('Showing 1–3 of 3')).toBeTruthy()
    expect(previous().disabled).toBe(true)
    expect(next().disabled).toBe(true)
  })
})
