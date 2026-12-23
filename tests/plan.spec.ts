import { describe, expect, it } from 'vitest'
import { Config, liveConfigReader, paramsFor, resolveConfig } from '../src/config.ts'
import { INGEST_DEFAULT_MIN_CHARS, INGEST_TEXT_DEFAULT_MIN_CHARS } from '../src/ingest.ts'
import {
  ACC_DEFAULT_PARAMS,
  ACC_DEFAULT_PERCENT_PARAMS,
  ACC_IMAGE_DEFAULTS,
  computeRoundPlan,
  computeSummaryBudget,
  computeTier,
  milestoneFor,
  tokenBudget,
  zoneLimitTokens,
} from '../src/plan.ts'

const p = paramsFor(resolveConfig({}), undefined)

describe('computeTier', () => {
  it('keeps every boundary strictly greater', () => {
    expect(computeTier(0, p)).toBe('none')
    expect(computeTier(p.l1, p)).toBe('none')
    expect(computeTier(p.l1 + 1, p)).toBe('L1')
    expect(computeTier(p.l2, p)).toBe('L1')
    expect(computeTier(p.l2 + 1, p)).toBe('L2')
    expect(computeTier(p.l3, p)).toBe('L2')
    expect(computeTier(p.l3 + 1, p)).toBe('L3')
  })
})

describe('live volatile configuration', () => {
  it('re-resolves reference wrappers on every read so toggles take effect without restart', () => {
    let lossless = true
    let l1 = 25
    const config = {
      losslessToolArchive: { get: () => lossless },
      l1: { get: () => l1 },
      l1Unit: { get: () => 'percent' },
    } as unknown as Config
    const read = liveConfigReader(config)
    expect(read()).toMatchObject({ losslessToolArchive: true, lines: { l1: 25 } })
    lossless = false
    l1 = 40
    expect(read()).toMatchObject({ losslessToolArchive: false, lines: { l1: 40 } })
    lossless = true
    expect(read()).toMatchObject({ losslessToolArchive: true, lines: { l1: 40 } })
  })
})

describe('milestoneFor', () => {
  it('stays at 0 at or below L2 and outside a usable band', () => {
    expect(milestoneFor(p.l2, p)).toBe(0)
    expect(milestoneFor(p.l2 + 1, { ...p, milestoneSteps: 0 })).toBe(0)
    expect(milestoneFor(p.l2 + 1, { ...p, l3: p.l2 })).toBe(0)
  })

  it('does not fire on the L2 entry band, reports each reached sub-line, and saturates at the step count', () => {
    const step = (p.l3 - p.l2) / (p.milestoneSteps + 1)
    expect(milestoneFor(p.l2 + 1, p)).toBe(0)
    expect(milestoneFor(p.l2 + Math.floor(step) - 1, p)).toBe(0)
    expect(milestoneFor(Math.ceil(p.l2 + step), p)).toBe(1)
    expect(milestoneFor(Math.ceil(p.l2 + 5 * step), p)).toBe(5)
    expect(milestoneFor(p.l3, p)).toBe(10)
    expect(milestoneFor(p.l3 + 500_000, p)).toBe(10)
  })

  it('divides 50%..70% into milestoneSteps+1 equal bands: two milestones at 56.67% and 63.33%', () => {
    const two = { ...p, l2: 500_000, l3: 700_000, milestoneSteps: 2 }
    expect(milestoneFor(500_001, two)).toBe(0)
    expect(milestoneFor(566_666, two)).toBe(0)
    expect(milestoneFor(566_667, two)).toBe(1)
    expect(milestoneFor(633_333, two)).toBe(1)
    expect(milestoneFor(633_334, two)).toBe(2)
    expect(milestoneFor(699_999, two)).toBe(2)
  })
})

describe('computeRoundPlan', () => {
  it('maps the seven decision rows', () => {
    const over = { tokens: 50_000, limitTokens: 20_000 }
    const under = { tokens: 20_000, limitTokens: 50_000 }
    expect(computeRoundPlan(p.l1, p)).toEqual({ tier: 'none', method: 'normal', pendingStrong: false })
    expect(computeRoundPlan(p.l1 + 1, p)).toEqual({ tier: 'L1', method: 'normal', pendingStrong: false })
    expect(computeRoundPlan(p.l1 + 1, p, under)).toEqual({ tier: 'L1', method: 'normal', pendingStrong: false })
    expect(computeRoundPlan(p.l1 + 1, p, over)).toEqual({ tier: 'L1', method: 'strong', pendingStrong: true })
    expect(computeRoundPlan(p.l2 + 1, p, over)).toEqual({ tier: 'L2', method: 'strong', pendingStrong: true })
    expect(computeRoundPlan(p.l2 + 1, p, under)).toEqual({ tier: 'L2', method: 'normal', pendingStrong: false })
    expect(computeRoundPlan(p.l3 + 1, p)).toEqual({ tier: 'L3', method: 'strong', pendingStrong: false })
  })

  it('never flags a pending strong without a positive zone limit', () => {
    expect(computeRoundPlan(p.l3 + 1, p, { tokens: 900_000, limitTokens: 0 }).pendingStrong).toBe(false)
    expect(computeRoundPlan(p.l1 + 1, p, { tokens: 900_000, limitTokens: 0 }).method).toBe('normal')
    expect(computeRoundPlan(p.l1 + 1, p, { tokens: 20_000, limitTokens: 20_000 }).pendingStrong).toBe(false)
  })
})

describe('computeSummaryBudget', () => {
  it('divides the folded base and caps it', () => {
    expect(computeSummaryBudget(6_000, 0, p)).toBe(2_000)
    expect(computeSummaryBudget(6_002, 0, p)).toBe(2_000)
    expect(computeSummaryBudget(0, 0, p)).toBe(0)
    expect(computeSummaryBudget(30_000, 0, p)).toBe(8_000)
  })

  it('counts merged old summaries as part of a strong reset base', () => {
    expect(computeSummaryBudget(0, 12_000, p)).toBe(4_000)
    expect(computeSummaryBudget(6_000, 6_000, p)).toBe(4_000)
  })
})

describe('window-derived lines', () => {
  it('derives the zone limit from the window', () => {
    expect(zoneLimitTokens(100_001, p)).toBe(35_000)
    expect(zoneLimitTokens(undefined, p)).toBe(0)
    expect(zoneLimitTokens(100_001, { ...p, zoneLimitUnit: 'fixed', zoneLimitRatio: 35 })).toBe(35_000)
    expect(zoneLimitTokens(undefined, { ...p, zoneLimitUnit: 'fixed', zoneLimitRatio: 35 })).toBe(35_000)
  })
})

describe('tokenBudget', () => {
  it('reads fixed values as thousands of tokens', () => {
    expect(tokenBudget(10, 'fixed', 1000, 100)).toBe(10_000)
    expect(tokenBudget(10, 'fixed', undefined, 100)).toBe(10_000)
  })

  it('converts percentages against the window', () => {
    expect(tokenBudget(10, 'percent', 1000, 100)).toBe(100)
    expect(tokenBudget(15, 'percent', 128_000, 150)).toBe(19_200)
  })

  it('falls back to the fixed default when the window is unusable', () => {
    for (const window of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(tokenBudget(10, 'percent', window, 100)).toBe(100_000)
    }
  })
})

/** 解包 volatile 字段的引用包装：设置表单读取的就是包装里的当前值。 */
function plainValues(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).map(([key, value]) => {
    const wrapper = value as { get?: () => unknown }
    return [key, typeof wrapper?.get === 'function' ? wrapper.get() : value]
  }))
}

describe('configuration', () => {
  it('marks every field volatile so the settings form can project it', () => {
    const dict = (Config as unknown as { dict: Record<string, { meta?: { volatile?: boolean } }> }).dict
    expect(Object.keys(dict)).toHaveLength(35)
    expect(Object.entries(dict).filter(([, node]) => node.meta?.volatile !== true)).toEqual([])
  })

  it('defaults only the enum and unit fields, leaving numbers to resolveConfig', () => {
    expect(plainValues(Config({}))).toEqual({
      overrideOfficialDock: true,
      losslessToolArchive: true,
      workLedger: true,
      ingestExternalize: false,
      ingestMinChars: undefined,
      ingestTextMinChars: undefined,
      warmHandoff: false,
      mediaArchive: false,
      freshShadow: false,
      thinkingMode: 'independent',
      l1: undefined,
      l1Unit: 'percent',
      l2: undefined,
      l2Unit: 'percent',
      l3: undefined,
      l3Unit: 'percent',
      target: undefined,
      targetUnit: 'percent',
      minCompress: undefined,
      minCompressUnit: 'percent',
      summaryBudgetMax: undefined,
      summaryBudgetMaxUnit: 'percent',
      manifestRenderBudget: undefined,
      summaryDivisor: ACC_DEFAULT_PARAMS.summaryDivisor,
      tailTurns: undefined,
      tailTokens: undefined,
      tailTokensUnit: 'percent',
      tailUserMessages: undefined,
      milestoneSteps: undefined,
      zoneLimitRatio: undefined,
      zoneLimitUnit: 'percent',
      imageCompression: ACC_IMAGE_DEFAULTS.enabled,
      imageMaxDimension: undefined,
      imageTargetKB: undefined,
      imageMaxKB: undefined,
    })
    const raw: Record<string, unknown> = { thinkingMode: 'with-tools', l3: 900, extra: 1 }
    expect(plainValues(Config(raw) as unknown as Record<string, unknown>)).toMatchObject({ thinkingMode: 'with-tools', l3: 900 })
  })

  it('resolves built-in token values with percent units by default', () => {
    expect(resolveConfig({})).toMatchObject({
      overrideOfficialDock: true,
      ingestMinChars: INGEST_DEFAULT_MIN_CHARS,
      ingestTextMinChars: INGEST_TEXT_DEFAULT_MIN_CHARS,
      lines: { l1: 25, l2: 50, l3: 80 },
      l1Unit: 'percent',
      l2Unit: 'percent',
      l3Unit: 'percent',
      target: ACC_DEFAULT_PERCENT_PARAMS.target,
      targetUnit: 'percent',
      minCompress: ACC_DEFAULT_PERCENT_PARAMS.minCompress,
      minCompressUnit: 'percent',
      summaryBudgetMax: ACC_DEFAULT_PERCENT_PARAMS.summaryBudgetMax,
      summaryBudgetMaxUnit: 'percent',
      manifestRenderBudget: 8_000,
      tailTokens: ACC_DEFAULT_PERCENT_PARAMS.tailTokens,
      tailTokensUnit: 'percent',
      tailTurns: ACC_DEFAULT_PARAMS.tailTurns,
      tailUserMessages: ACC_DEFAULT_PARAMS.tailUserMessages,
      milestoneSteps: ACC_DEFAULT_PARAMS.milestoneSteps,
      zoneLimitRatio: ACC_DEFAULT_PERCENT_PARAMS.zoneLimitRatio,
      imageCompression: ACC_IMAGE_DEFAULTS.enabled,
      imageMaxDimension: ACC_IMAGE_DEFAULTS.maxDimension,
      imageTargetKB: ACC_IMAGE_DEFAULTS.targetKB,
      imageMaxKB: ACC_IMAGE_DEFAULTS.maxKB,
    })
    expect(resolveConfig({ overrideOfficialDock: false, thinkingMode: 'with-tools', tailTurns: 0, imageCompression: false, imageMaxDimension: 1280 })).toMatchObject({
      lines: { l1: 25, l2: 50, l3: 80 },
      overrideOfficialDock: false,
      thinkingMode: 'with-tools',
      tailTurns: 0,
      imageCompression: false,
      imageMaxDimension: 1280,
    })
  })

  it('orders tier lines by capping lower lines instead of rejecting input', () => {
    expect(paramsFor(resolveConfig({ l1: 300, l2: 200, l3: 100 }), 1000)).toMatchObject({ l1: 800, l2: 800, l3: 800 })
    expect(paramsFor(resolveConfig({ l1: 100, l2: 100, l3: 200 }), 1000)).toMatchObject({ l1: 800, l2: 800, l3: 800 })
  })

  it('combines the resolved config with the live window', () => {
    const resolved = resolveConfig({ thinkingMode: 'with-tools' })
    expect(paramsFor(resolved, 1000)).toMatchObject({
      l1: 250,
      l2: 500,
      l3: 800,
      target: 100,
      minCompress: 150,
      summaryBudgetMax: 10,
      manifestRenderBudget: 8_000,
      tailTokens: 10,
      thinkingMode: 'with-tools',
      tailTurns: p.tailTurns,
    })
    expect(paramsFor(resolved, undefined)).toMatchObject({
      l3: p.l3,
      target: p.target,
      minCompress: p.minCompress,
      summaryBudgetMax: p.summaryBudgetMax,
      manifestRenderBudget: 8_000,
      tailTokens: p.tailTokens,
    })
    const fixed = resolveConfig({
      l1Unit: 'fixed',
      l2Unit: 'fixed',
      l3Unit: 'fixed',
      targetUnit: 'fixed',
      minCompressUnit: 'fixed',
      summaryBudgetMaxUnit: 'fixed',
      tailTokensUnit: 'fixed',
    })
    expect(paramsFor(fixed, 1_000_000)).toMatchObject({
      l1: 25_000,
      l2: 50_000,
      l3: 80_000,
      target: 10_000,
      minCompress: 15_000,
      summaryBudgetMax: 1_000,
      manifestRenderBudget: 8_000,
      tailTokens: 1_000,
    })
    const mixed = resolveConfig({
      l1: 40,
      l1Unit: 'fixed',
      l2: 50,
      l2Unit: 'percent',
      l3: 80,
      l3Unit: 'percent',
    })
    expect(paramsFor(mixed, 200_000)).toMatchObject({ l1: 40_000, l2: 100_000, l3: 160_000 })
  })

  it('reads the manifest render budget as an absolute token count', () => {
    const resolved = resolveConfig({ manifestRenderBudget: 20_000 })
    expect(resolved.manifestRenderBudget).toBe(20_000)
    expect(paramsFor(resolved, 1_000).manifestRenderBudget).toBe(20_000)
    expect(paramsFor(resolved, undefined).manifestRenderBudget).toBe(20_000)
  })

  it('caps L3 at 80% of the live window and keeps the lower lines ordered', () => {
    const capped = resolveConfig({ l1: 70, l2: 85, l3: 90 })
    expect(paramsFor(capped, 1000)).toMatchObject({ l1: 700, l2: 800, l3: 800 })

    const overCapped = resolveConfig({ l1: 90, l2: 95, l3: 99 })
    expect(paramsFor(overCapped, 1000)).toMatchObject({ l1: 800, l2: 800, l3: 800 })

    const fixedOver = resolveConfig({ l1Unit: 'fixed', l2Unit: 'fixed', l3Unit: 'fixed', l1: 200, l2: 400, l3: 600 })
    expect(paramsFor(fixedOver, 100_000)).toMatchObject({ l1: 80_000, l2: 80_000, l3: 80_000 })
  })
})
