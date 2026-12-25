import { describe, expect, it, vi } from 'vitest'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { z } from 'zod'
import { paramsFor, resolveConfig, type Config, type ResolvedConfig } from '../src/config.ts'
import { AccCompactionError } from '../src/error.ts'
import { pricing } from '../src/measure.ts'
import { computeRoundPlan, computeSummaryBudget } from '../src/plan.ts'
import { ACC_COMPRESS_RECORD_TYPE, accCompressDataSchema } from '../src/projection.ts'
import {
  compressContext,
  decideNotices,
  freshManifest,
  runtimeOf,
  statusFields,
  statusText,
  takeSnapshot,
  type AccRuntime,
  type AccSnapshot,
} from '../src/runtime.ts'
import { ROUTE, bulk, createSession, foldOf, writeSystem, writeTurn } from './support.ts'

interface Fixture {
  session: Session
  fold: AccFoldState
  runtime: AccRuntime
  snapshot: AccSnapshot
  config: ResolvedConfig
}

/** 压缩工具返回的 JSON 结果；只列出断言用到的字段。 */
const compressResult = z.object({
  ok: z.boolean(),
  method: z.string(),
  forced: z.boolean().optional(),
  compressed: z.object({ blocks: z.number(), tokens: z.number() }),
  kept: z.object({ blocks: z.number(), tokens: z.number() }),
  tier: z.string(),
  countedAsSuccess: z.boolean(),
  projectedTokensAfter: z.number(),
  warning: z.string().optional(),
}).loose()

/** 四个 turn：前三个各带一条大输入与回复，第四个是受保护的当前 turn。 */
/** 用例按 token 写预算，配置层按千 token 存储。 */
function budget(config: Config): Config {
  const toK = (value: number | undefined): number | undefined => value === undefined ? undefined : value / 1000
  return {
    ...config,
    target: toK(config.target),
    minCompress: toK(config.minCompress),
    summaryBudgetMax: toK(config.summaryBudgetMax),
    tailTokens: toK(config.tailTokens),
  }
}

/** 测试按 token 写预算，因此每个 token 字段都显式用千 token 单位。 */
const FIXED_UNITS: Partial<Config> = {
  l1Unit: 'fixed',
  l2Unit: 'fixed',
  l3Unit: 'fixed',
  targetUnit: 'fixed',
  minCompressUnit: 'fixed',
  summaryBudgetMaxUnit: 'fixed',
  tailTokensUnit: 'fixed',
}

function fixture(config: Config = {}): Fixture {
  const resolved = resolveConfig(budget(Object.assign({
    l1: 200,
    l2: 400,
    l3: 600,
    ...FIXED_UNITS,
    minCompress: 50,
    tailTurns: 1,
    tailTokens: 20,
    tailUserMessages: 0,
  }, config)))
  const session = createSession('runtime')
  writeSystem(session)
  writeTurn(session, 1, { prompt: bulk('a', 300), text: bulk('A', 300) })
  writeTurn(session, 2, { prompt: bulk('b', 300), text: bulk('B', 300) })
  writeTurn(session, 3, { prompt: bulk('c', 300), text: bulk('C', 300) })
  writeTurn(session, 4, { prompt: 'current turn' })
  const fold = foldOf(session)
  const runtime = runtimeOf(session)
  const snapshot = atTotal(takeSnapshot(session, fold, resolved, null, ROUTE), 2_000)
  return { session, fold, runtime, snapshot, config: resolved }
}

/** 把快照的总量换成指定值，档位随之重算；保险线默认不存在。 */
function atTotal(base: AccSnapshot, total: number): AccSnapshot {
  const candidateTokens = base.view.candidates.reduce((sum, block) => sum + block.tokens, 0)
  return {
    ...base,
    total,
    plan: computeRoundPlan(total, base.params),
    projected: Math.max(0, total - candidateTokens + computeSummaryBudget(candidateTokens, 0, base.params)),
  }
}

function armed(snapshot: AccSnapshot, runtime: AccRuntime): void {
  runtime.manifest = freshManifest(snapshot)
}

function failure(code: string): Record<string, string> {
  return { name: 'AccCompactionError', code }
}

const p = paramsFor(resolveConfig({}), undefined)
/** 候选块短号，按清单顺序（token 相同时短号升序）。 */
const LISTED = ['b1', 'b4', 'b7', 'b3', 'b6']
/** 一条 1200 字符的输入约 308 token；回复里的 text 块不带角色框架，约 304 token。 */
const PROMPT_TOKENS = 308
const TEXT_TOKENS = 304
/** 保留 b1 时被压的四块合计。 */
const FOLDED_TOKENS = 2 * PROMPT_TOKENS + 2 * TEXT_TOKENS

describe('runtimeOf', () => {
  it('keeps one volatile runtime per session', () => {
    const first = createSession('one')
    const second = createSession('two')
    expect(runtimeOf(first)).toBe(runtimeOf(first))
    expect(runtimeOf(second)).not.toBe(runtimeOf(first))
    expect(runtimeOf(second)).toEqual({
      manifest: null,
      anchor: null,
      milestone: 0,
      milestoneTier: 'none',
      ultimatumShown: false,
      forced: false,
      failures: 0,
      fallback: false,
      overflowed: false,
      lastStatusTokens: null,
      hintCount: 0,
      compressedThisStep: false,
      reported: false,
    })
  })
})

describe('takeSnapshot', () => {
  it('summarises the view, the plan, the manifest, and the projected total', () => {
    const { snapshot } = fixture()
    const candidateTokens = snapshot.view.candidates.reduce((sum, block) => sum + block.tokens, 0)
    expect(candidateTokens).toBe(3 * PROMPT_TOKENS + 2 * TEXT_TOKENS)
    expect(snapshot.plan).toEqual({ tier: 'none', method: 'normal', pendingStrong: false })
    expect(snapshot.manifest.numbers.map(number => `b${number}`)).toEqual(LISTED)
    expect(snapshot.projected).toBe(snapshot.total - candidateTokens + computeSummaryBudget(candidateTokens, 0, snapshot.params))
    expect(statusFields(snapshot)).toEqual({
      tier: 'none',
      method: 'normal',
      pendingStrong: false,
      zoneTokens: 0,
      activeTokens: candidateTokens + snapshot.view.protectedBlocks.reduce((sum, block) => sum + block.tokens, 0),
      projectedTokens: snapshot.projected,
      activeBlocks: snapshot.view.blocks.length,
      manifestText: snapshot.manifest.text,
    })
  })

  it('limits the manifest by the configured render budget', () => {
    const tight = fixture({ manifestRenderBudget: 1 })
    expect(tight.snapshot.manifest.numbers).toHaveLength(1)
    expect(tight.snapshot.manifest.exempt).toBe(4)
    const roomy = fixture({ manifestRenderBudget: 8_000 })
    expect(roomy.snapshot.manifest.numbers.map(number => `b${number}`)).toEqual(LISTED)
    expect(roomy.snapshot.manifest.exempt).toBe(0)
  })

  it('refuses a session whose compression writes are incomplete', () => {
    const session = createSession('broken')
    const stray: UserMessage = createUserMessage({
      content: [{ type: 'text', text: 'stray summary' }],
      source: { kind: 'acc-summary', depth: 1, method: 'normal' },
    })
    session.append('user/message', stray, { surfaceOp: 'append' })
    expect(() => takeSnapshot(session, foldOf(session), resolveConfig({}), null, ROUTE)).toThrow(/incomplete compression write group/)
    expect(() => takeSnapshot(session, foldOf(session), resolveConfig({}), null, ROUTE)).toThrow(expect.objectContaining(failure('ACC_DEGRADED')))
  })
})

describe('manifest and status text', () => {
  it('pins the listed candidates as the round manifest and renders the status text', () => {
    const { snapshot, runtime } = fixture()
    expect(freshManifest(snapshot)).toEqual({ blocks: snapshot.view.candidates, consumed: false })
    const text = statusText(snapshot, runtime, false)
    expect(text).toContain(`b1 | ${PROMPT_TOKENS} | `)
    expect(text).toContain(`| a${'x'.repeat(98)}…`)
    expect(text).toContain('[context-status] tier=none')
    // 清单状态里的块保持 surface 顺序，面板上的清单才按大小降序显示。
    expect(runtime.manifest?.blocks.map(block => block.number)).toEqual([1, 3, 4, 6, 7])
    const forced = statusText(snapshot, runtime, true)
    expect(forced).toContain('compress=strong')
    expect(forced).toContain('Forced strong compression')
    expect(forced).toContain('Compress from this list now:')
  })
})

describe('decideNotices', () => {
  it('injects nothing at or below L2 and resets the cursors', () => {
    const { snapshot, runtime } = fixture()
    runtime.milestone = 4
    runtime.ultimatumShown = true
    expect(decideNotices(atTotal(snapshot, p.l2), runtime)).toEqual([])
    expect(runtime).toMatchObject({ milestone: 0, ultimatumShown: false, manifest: null, forced: false })
  })

  it('injects the ultimatum with the manifest once above L3 and saturates the milestone cursor', () => {
    const { snapshot, runtime } = fixture()
    const over = atTotal(snapshot, p.l3 + 1)
    const first = decideNotices(over, runtime)
    expect(first).toHaveLength(2)
    expect(first[0]).toContain('tier=L3 compress=strong')
    expect(first[0]).toContain('Final notice (L3)')
    expect(first[1]).toContain('[context-status]')
    expect(runtime).toMatchObject({ ultimatumShown: true, milestone: p.milestoneSteps, forced: false })
    expect(runtime.manifest?.consumed).toBe(false)
    expect(decideNotices(over, runtime)).toEqual([])
    expect(runtime.ultimatumShown).toBe(true)
  })

  it('waits past the L2 entry band, injects each reached milestone once, and never backfills a skipped line', () => {
    const { snapshot, runtime } = fixture()
    const span = p.l3 - p.l2
    // 刚越过 L2 不再立刻算作里程碑 1，避免压缩回 L1 后一进 L2 又提醒。
    expect(decideNotices(atTotal(snapshot, p.l2 + 1), runtime)).toEqual([])
    expect(runtime.milestone).toBe(0)
    const firstLine = p.l2 + Math.ceil(span / (p.milestoneSteps + 1))
    const early = decideNotices(atTotal(snapshot, firstLine), runtime)
    expect(early).toHaveLength(1)
    expect(early[0]).toContain(` milestone=1/${p.milestoneSteps}\nContext total is large (L2).`)
    expect(runtime.milestone).toBe(1)
    expect(decideNotices(atTotal(snapshot, firstLine - 1), runtime)).toEqual([])
    const skipped = decideNotices(atTotal(snapshot, p.l2 + Math.floor(span * 0.7)), runtime)
    expect(skipped).toHaveLength(1)
    expect(skipped[0]).toContain(` milestone=7/${p.milestoneSteps}\n`)
    expect(runtime.milestone).toBe(7)
    // 降档重置游标并解除通牒。
    runtime.ultimatumShown = true
    expect(decideNotices(atTotal(snapshot, p.l2), runtime)).toEqual([])
    expect(runtime).toMatchObject({ milestone: 0, ultimatumShown: false })
  })

  it('keeps consumed milestones across compression inside L2 and resets only on a tier change', () => {
    const { snapshot, runtime } = fixture()
    const span = p.l3 - p.l2
    const firstLine = p.l2 + Math.ceil(span / (p.milestoneSteps + 1))
    expect(decideNotices(atTotal(snapshot, firstLine), runtime)).toHaveLength(1)
    expect(runtime).toMatchObject({ milestone: 1, milestoneTier: 'L2' })
    // 压缩后总量回落但仍在 L2：提醒额度不恢复，重新爬回同一分界点也不重复提醒。
    expect(decideNotices(atTotal(snapshot, p.l2 + 1), runtime)).toEqual([])
    expect(runtime).toMatchObject({ milestone: 1, milestoneTier: 'L2' })
    expect(decideNotices(atTotal(snapshot, firstLine), runtime)).toEqual([])
    expect(runtime.milestone).toBe(1)
    // L2→L1：档位变化，清零；在 L1 内增长不触发 L2 提醒。
    expect(decideNotices(atTotal(snapshot, p.l1 + 1), runtime)).toEqual([])
    expect(runtime).toMatchObject({ milestone: 0, milestoneTier: 'L1' })
    // 重新进入 L2 的入口区仍不提醒，重新到达分界点后额度可用。
    expect(decideNotices(atTotal(snapshot, p.l2 + 1), runtime)).toEqual([])
    expect(runtime).toMatchObject({ milestone: 0, milestoneTier: 'L2' })
    expect(decideNotices(atTotal(snapshot, firstLine), runtime)).toHaveLength(1)
    expect(runtime.milestone).toBe(1)
  })

  it('injects a fresh forced notice on every request while forced', () => {
    const { snapshot, runtime } = fixture()
    runtime.forced = true
    const first = decideNotices(atTotal(snapshot, p.l1 + 1), runtime)
    expect(first).toHaveLength(2)
    expect(first[0]).toContain('compress=strong')
    expect(first[0]).toContain('Forced strong compression')
    expect(first[1]).toContain('b1 |')
    if (runtime.manifest === null) throw new Error('fixture: no manifest')
    runtime.manifest.consumed = true
    expect(decideNotices(atTotal(snapshot, p.l1 + 1), runtime)).toHaveLength(2)
    expect(runtime.manifest.consumed).toBe(false)
  })

  it('clears a forced round and its failure streak once the total is back at or below L1', () => {
    const { snapshot, runtime } = fixture()
    Object.assign(runtime, { forced: true, failures: 2, ultimatumShown: true, milestone: 3 })
    expect(decideNotices(atTotal(snapshot, p.l1), runtime)).toEqual([])
    expect(runtime).toMatchObject({ forced: false, failures: 0, ultimatumShown: false, milestone: 0 })
  })

})

describe('compressContext', () => {
  function run(fixture: Fixture, keep: string[], summary = 'folded', forced = false, snapshot = fixture.snapshot): string {
    return compressContext(fixture.session, fixture.fold, snapshot, fixture.runtime, keep, summary, forced)
  }

  it('rejects in the documented order without touching the log or the manifest', () => {
    const current = fixture()
    const { session, runtime, snapshot } = current
    const before = session.snapshotEvents().length
    const rejected = (keep: string[], summary: string, code: string, message: RegExp): void => {
      let thrown: unknown
      try {
        run(current, keep, summary)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toMatchObject(failure(code))
      expect((thrown as AccCompactionError).message).toMatch(message)
      expect(session.snapshotEvents().length).toBe(before)
    }
    rejected([], 'x', 'ACC_NO_MANIFEST', /call context_status to get one/)
    armed(snapshot, runtime)
    if (runtime.manifest === null) throw new Error('fixture: no manifest')
    runtime.manifest.consumed = true
    rejected([], 'x', 'ACC_MANIFEST_CONSUMED', /already consumed/)
    expect(runtime.manifest.consumed).toBe(true)
    armed(snapshot, runtime)
    rejected(['b999', 'abc'], 'x', 'ACC_INVALID_KEEP', /Valid candidates: b1, b3, b4, b6, b7/)
    // b10 是受保护的当前 turn 输入：仍然活跃，但 keep 不得包含它。
    rejected(['b10'], 'x', 'ACC_INVALID_KEEP', /b10 \(protected tail\)/)
    armed(snapshot, runtime)
    rejected(LISTED, 'fine', 'ACC_SUMMARY_OVER_BUDGET', /keep covers the entire manifest/)
    rejected(['b1', 'b1'], '   ', 'ACC_EMPTY_SUMMARY', /summary must not be empty/)
    expect(runtime.manifest.consumed).toBe(false)
    expect(candidatesOf(snapshot)).toEqual(LISTED)
  })

  it('reports the zero summary budget when a later round has no candidate left', () => {
    const current = fixture()
    const { session, runtime } = current
    armed(current.snapshot, runtime)
    // 保留 b1 并压缩其余候选。
    run(current, ['b1'], 'first summary')
    const nextSnapshot = takeSnapshot(session, foldOf(session), current.config, null, ROUTE)
    armed(nextSnapshot, runtime)
    const before = session.snapshotEvents().length
    expect(() => compressContext(session, foldOf(session), nextSnapshot, runtime, ['b1'], 'next', false))
      .toThrow(expect.objectContaining(failure('ACC_SUMMARY_OVER_BUDGET')))
    expect(session.snapshotEvents().length).toBe(before)
  })

  it('rejects a keep set over target', () => {
    const current = fixture({ target: 150 })
    armed(current.snapshot, current.runtime)
    const before = current.session.snapshotEvents().length
    expect(() => run(current, ['b1', 'b3'])).toThrow(/keep \(\d+ tokens\) > target 150/)
    expect(() => run(current, ['b1', 'b3'])).toThrow(expect.objectContaining(failure('ACC_OVER_TARGET')))
    expect(current.session.snapshotEvents().length).toBe(before)
  })

  it('allows an empty keep when the protected tail alone exceeds target', () => {
    const current = fixture({ target: 0 })
    armed(current.snapshot, current.runtime)
    expect(() => run(current, ['b1'])).toThrow(/keep \(\d+ tokens\) > target 0/)
    expect(compressResult.parse(JSON.parse(run(current, [])))).toMatchObject({ ok: true, kept: { blocks: 0 } })
  })

  it('does not count the protected tail toward target', () => {
    const probe = fixture()
    const keepTokens = probe.snapshot.view.candidates.find(block => block.number === 1)?.tokens ?? 0
    const protectedTokens = probe.snapshot.view.protectedBlocks.reduce((sum, block) => sum + block.tokens, 0)
    expect(protectedTokens).toBeGreaterThan(0)
    const tight = fixture({ target: keepTokens - 1 })
    armed(tight.snapshot, tight.runtime)
    expect(() => run(tight, ['b1'])).toThrow(/keep \(\d+ tokens\) > target/)
    const exact = fixture({ target: keepTokens })
    armed(exact.snapshot, exact.runtime)
    expect(compressResult.parse(JSON.parse(run(exact, ['b1'])))).toMatchObject({ ok: true, kept: { blocks: 1 } })
  })

  it('rejects a summary over the round budget, then a round with nothing to fold', () => {
    const current = fixture({ summaryBudgetMax: 30 })
    armed(current.snapshot, current.runtime)
    expect(() => run(current, ['b1'], 'x'.repeat(400))).toThrow(/summary is \d+ tokens, over the budget 30 = min\(\(compressed \d+ \+ merged old summaries 0\) \/ 3, 30\); shorten it\./)
    expect(() => run(current, ['b1'], 'x'.repeat(400))).toThrow(expect.objectContaining(failure('ACC_SUMMARY_OVER_BUDGET')))
    expect(current.runtime.manifest?.consumed).toBe(false)
  })

  it('commits one batch, consumes the manifest, and clears the forced state', () => {
    const current = fixture()
    const { session, runtime, snapshot } = current
    armed(snapshot, runtime)
    statusText(snapshot, runtime, true)
    runtime.hintCount = 2
    const before = session.snapshotEvents().length
    Object.assign(runtime, { forced: true, failures: 2, ultimatumShown: true, overflowed: true })
    const text = run(current, ['b1'], 'folded state', true)
    const result = compressResult.parse(JSON.parse(text))
    expect(result).toMatchObject({
      ok: true,
      method: 'strong',
      forced: true,
      compressed: { blocks: 4, tokens: FOLDED_TOKENS },
      kept: { blocks: 1, tokens: PROMPT_TOKENS },
      tier: 'none',
      countedAsSuccess: true,
    })
    expect(result.projectedTokensAfter).toBeLessThan(result.compressed.tokens + 2_000)
    expect(result).not.toHaveProperty('warning')
    // 声明、摘要、空节点在同一次提交里：日志只多出一组连续事件。
    expect(session.snapshotEvents().slice(before).map(event => event.type)).toEqual([
      ACC_COMPRESS_RECORD_TYPE, 'user/message', 'developer/message',
    ])
    // 压缩记录带上状态面板与提示次数的遥测，成功后计数清零。
    const declared = session.snapshotEvents().slice(before).find(event => event.type === ACC_COMPRESS_RECORD_TYPE)
    if (declared === undefined) throw new Error('fixture: compression record missing')
    const data = accCompressDataSchema.parse(pluginRecordOf(declared)?.data)
    expect(data).toMatchObject({ hints: 2 })
    expect(data.statusTokens).toBeGreaterThan(0)
    expect(runtime).toMatchObject({
      lastStatusTokens: null,
      hintCount: 0,
      compressedThisStep: true,
      failures: 0,
      fallback: false,
      overflowed: false,
      forced: false,
      ultimatumShown: false,
    })
    expect(runtime.manifest?.consumed).toBe(true)
    const derived = session.deriveMessages().map(message => message.content.map(block => block.type === 'text' ? block.text : block.type).join(''))
    expect(derived.some(text => text.includes('folded state'))).toBe(true)
    expect(derived.some(text => text.startsWith('a' + 'x'))).toBe(true)
    expect(derived.some(text => text.startsWith('B'))).toBe(false)
    expect(foldOf(session)).toMatchObject({ broken: false, expect: 0 })
    expect(() => run(current, ['b1'])).toThrow(expect.objectContaining(failure('ACC_MANIFEST_CONSUMED')))
  })

  it('allows an undersized fold with a warning at L2, but not as success at L3', () => {
    const low = fixture({ minCompress: 2_000 })
    const lowSnapshot = atTotal(low.snapshot, p.l2 + 1)
    armed(lowSnapshot, low.runtime)
    const warned = compressResult.parse(JSON.parse(compressContext(
      low.session,
      low.fold,
      lowSnapshot,
      low.runtime,
      LISTED.slice(0, 1),
      'folded',
      false,
    )))
    const netReclaimed = lowSnapshot.total - (warned.projectedTokensAfter as number)
    expect(netReclaimed).toBeGreaterThan(0)
    expect(warned).toMatchObject({ countedAsSuccess: false, warning: `compressed ${netReclaimed} tokens is under minCompress 2000; allowed with warning at L2 tier.` })
    expect(low.runtime.compressedThisStep).toBe(false)

    const high = fixture({ minCompress: 2_000 })
    const highSnapshot = atTotal(high.snapshot, p.l3 + 1)
    armed(highSnapshot, high.runtime)
    high.runtime.forced = true
    const final = compressResult.parse(JSON.parse(compressContext(
      high.session,
      high.fold,
      highSnapshot,
      high.runtime,
      LISTED.slice(0, 1),
      'folded',
      false,
    )))
    expect(final).toMatchObject({ countedAsSuccess: false, method: 'strong' })
    expect(final).not.toHaveProperty('warning')
    expect(high.runtime.forced).toBe(true)
  })

  it('counts a full-manifest fold as success when the manifest itself is under minCompress', () => {
    const manifestTokens = freshManifest(fixture().snapshot).blocks.reduce((sum, block) => sum + block.tokens, 0)
    const current = fixture({ minCompress: manifestTokens * 2 })
    const snapshot = atTotal(current.snapshot, p.l3 + 1)
    armed(snapshot, current.runtime)
    current.runtime.forced = true
    const final = compressResult.parse(JSON.parse(compressContext(
      current.session,
      current.fold,
      snapshot,
      current.runtime,
      [],
      'folded',
      true,
    )))
    expect(final).toMatchObject({ countedAsSuccess: true, method: 'strong', tier: 'L2' })
    expect(current.runtime.forced).toBe(false)
  })

  it('counts a fold that drops the total to tier none as success even under minCompress', () => {
    const current = fixture({ l1: 1.5, l2: 4, l3: 5, minCompress: 1_500 })
    armed(current.snapshot, current.runtime)
    Object.assign(current.runtime, { forced: true, failures: 2, ultimatumShown: true })
    const final = compressResult.parse(JSON.parse(compressContext(
      current.session,
      current.fold,
      current.snapshot,
      current.runtime,
      LISTED.slice(0, 1),
      'folded',
      true,
    )))
    expect(final).toMatchObject({ countedAsSuccess: true, tier: 'none' })
    expect(current.runtime).toMatchObject({ forced: false, failures: 0, ultimatumShown: false })
  })

  it('allows a pure strong reset that folds the frozen prefix', () => {
    const current = fixture()
    const { session, runtime } = current
    armed(current.snapshot, runtime)
    // 第一次压缩保留最早的一条输入，它成为摘要之前的冻结区。
    run(current, ['b1'], 'first')
    const fold = foldOf(session)
    const snapshot = takeSnapshot(session, fold, current.config, null, ROUTE)
    const oldSummary = session.surface.nodes[2]
    if (oldSummary === undefined) throw new Error('fixture: no summary')
    armed(snapshot, runtime)
    const text = compressContext(session, fold, { ...snapshot, plan: { tier: 'L1', method: 'strong', pendingStrong: true } }, runtime, candidatesOf(snapshot), 'second', false)
    expect(JSON.parse(text)).toMatchObject({ ok: true, method: 'strong', compressed: { blocks: 1, tokens: PROMPT_TOKENS }, kept: { blocks: 0, tokens: 0 } })
    const declared = session.snapshotEvents().findLast(event => event.type === ACC_COMPRESS_RECORD_TYPE)
    const record = declared === undefined ? undefined : pluginRecordOf(declared)
    if (record === undefined) throw new Error('fixture: no declaration')
    expect(accCompressDataSchema.parse(record.data)).toMatchObject({ method: 'strong', supersedes: [oldSummary], depth: 2 })
    // 旧摘要与它后面的空节点被同一个空节点接替。
    expect(session.surface.nodes).toEqual([0, 28, 29, 16, 20])
    const derived = session.deriveMessages().map(message => message.content.map(block => block.type === 'text' ? block.text : block.type).join(''))
    expect(derived).toHaveLength(4)
    expect(derived[1]).toContain('second')
  })

  it('counts superseded summary tokens toward minCompress and tokensAfter on a pure strong reset', () => {
    const current = fixture({ minCompress: 200 })
    const { session, runtime } = current
    armed(current.snapshot, runtime)
    // 不保留任何块，产生一份大摘要（无非摘要冻结块）。
    run(current, [], bulk('SUMMARY_OLD ', 220))
    writeTurn(session, 5, { prompt: bulk('d', 300), text: bulk('D', 300) })
    const fold = foldOf(session)
    const snapshot = atTotal(takeSnapshot(session, fold, current.config, null, ROUTE), 3_000)
    const oldZoneTokens = snapshot.view.zoneTokens
    expect(oldZoneTokens).toBeGreaterThanOrEqual(200)
    armed(snapshot, runtime)
    runtime.forced = true
    const beforeMessageTokens = session.deriveMessages().reduce((sum, message) => sum + pricing.message(message), 0)
    // 全部当前候选进 keep，强压缩纯重置只折叠旧摘要。
    const text = compressContext(
      session,
      fold,
      { ...snapshot, plan: { tier: 'L3', method: 'strong', pendingStrong: true } },
      runtime,
      candidatesOf(snapshot),
      'short reset',
      true,
    )
    const result = compressResult.parse(JSON.parse(text))
    const declared = session.snapshotEvents().findLast(event => event.type === ACC_COMPRESS_RECORD_TYPE)
    const record = declared === undefined ? undefined : pluginRecordOf(declared)
    if (record === undefined) throw new Error('fixture: no declaration')
    expect(result).toMatchObject({
      ok: true,
      method: 'strong',
      forced: true,
      compressed: { blocks: 0, tokens: 0 },
      countedAsSuccess: true,
      projectedTokensAfter: Math.max(0, Math.round(3_000 - (beforeMessageTokens - session.deriveMessages().reduce((sum, message) => sum + pricing.message(message), 0)))),
    })
    expect(accCompressDataSchema.parse(record.data).tokensAfter).toBe(result.projectedTokensAfter)
    expect(runtime.forced).toBe(false)
  })

  it('wraps a write the session rejects and leaves the manifest unconsumed', () => {
    const current = fixture()
    const { session, runtime } = current
    armed(current.snapshot, runtime)
    const spy = vi.spyOn(session, 'append').mockImplementationOnce(() => {
      throw new Error('surface rejected')
    })
    let thrown: unknown
    try {
      run(current, ['b1'])
    } catch (error) {
      thrown = error
    }
    spy.mockRestore()
    expect(thrown).toMatchObject({ ...failure('ACC_INVARIANT_VIOLATED'), message: "acc: the session rejected this compression's writes: surface rejected" })
    expect((thrown as AccCompactionError).cause).toMatchObject({ message: 'surface rejected' })
    expect(runtime.manifest?.consumed).toBe(false)
  })
})

function candidatesOf(snapshot: AccSnapshot): string[] {
  return snapshot.manifest.numbers.map(number => `b${number}`)
}
