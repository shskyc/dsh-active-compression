/**
 * ACC 的会话运行态：当轮清单、锚点、强制轮与后备的易失状态，以及两个工具的执行体。
 *
 * 运行态只在内存里。可恢复的事实（surface 副本、短号、存活摘要）由日志折叠重建；
 * 失败计数与强制轮是重试策略，不跨重启保存。
 *
 * @module
 */

import type { Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { ACC_COMPRESS_RECORD_TYPE, type AccCompressData } from './projection.ts'
import { buildView, renderManifest, type AccBlock, type AccManifest, type AccView } from './blocks.ts'
import { paramsFor, type AccRuntimeParams, type ResolvedConfig } from './config.ts'
import { AccCompactionError } from './error.ts'
import { renderEphemeral, renderMilestone, renderStatus, type AccStatusFields } from './hint.ts'
import { contextWindowOf, pricing, totalTokens, type AccAnchor, type ModelRoute } from './measure.ts'
import {
  computeRoundPlan,
  computeSummaryBudget,
  computeTier,
  milestoneFor,
  zoneLimitTokens,
  type AccRoundPlan,
  type AccTier,
} from './plan.ts'
import type { AccFoldState } from './rebuild.ts'
import { blockId, planWrites } from './surface-writes.ts'
import { archiveToolText, openTombstoneStore } from './tombstone.ts'
import { buildMicroCard, chooseMicroCandidate, evaluateMicroEconomics, microAboveTokens, MICRO_DEFAULTS } from './micro.ts'

/** 连续多少个强制 step 失败后放弃强制、交给原生兜底。 */
export const ACC_MAX_FORCED_FAILURES = 3

/** 小于该字符数的工具结果留在 ACC 普通残桩里，不值得为墓碑付出账本与元数据开销。 */
export const ACC_ARCHIVE_MIN_CHARS = 512

/** 建立本次压缩的“工具结果 seq → 无损墓碑文本”映射；失败时抛错，由调用方阻止本次提交。 */
function archiveTargetTools(
  session: Session,
  view: AccView,
  compressed: ReadonlySet<string>,
  strong: boolean,
): { stubs: Map<number, string>; count: number; rawBytes: number; tombBytes: number } {
  const out = new Map<number, string>()
  let rawBytes = 0
  let tombBytes = 0
  const callNames = new Map<string, string>()
  for (const entry of view.entries) {
    if (entry.message.role !== 'assistant') continue
    for (const block of entry.message.content) {
      if (block.type === 'tool-call') callNames.set(block.id, block.name)
    }
  }
  const store = openTombstoneStore()
  for (const [index, entry] of view.entries.entries()) {
    if (entry.message.role !== 'tool') continue
    const targeted = entry.blocks.some(block => compressed.has(blockId(block.ref.seq, block.ref.part)))
    if (!targeted && !(strong && index <= view.zoneEdge)) continue
    const text = entry.message.content.map(block => block.type === 'text' ? block.text : '').join('')
    if (text.length < ACC_ARCHIVE_MIN_CHARS) continue
    const archived = archiveToolText(store, {
      sessionId: session.header.id,
      tool: callNames.get(entry.message.toolCallId) ?? 'tool',
      callId: entry.message.toolCallId,
      text,
    })
    if (archived.tomb.length < text.length) {
      out.set(entry.node.seq, archived.tomb)
      rawBytes += Buffer.byteLength(text, 'utf8')
      tombBytes += Buffer.byteLength(archived.tomb, 'utf8')
    }
  }
  return { stubs: out, count: out.size, rawBytes, tombBytes }
}

/** 当轮清单：`context_status` 最近一次返回的候选块。 */
export interface AccManifestState {
  /** 清单里的块。 */
  blocks: readonly AccBlock[]
  /** 是否已被一次 `compress_context` 提交消费。 */
  consumed: boolean
}

/** 一个会话的易失运行态。 */
export interface AccRuntime {
  /** 当轮清单；尚未生成时为 `null`。 */
  manifest: AccManifestState | null
  /** 最近一次用量采样；尚无采样时为 `null`。 */
  anchor: AccAnchor | null
  /** 当前档位内已消耗到的最高里程碑序号；压缩不重置，档位变化才清零。 */
  milestone: number
  /** 上次判定里程碑所在的档位；与当前档位不同时清零里程碑计数。 */
  milestoneTier: AccTier
  /** 是否已送达 L3 通牒；下一步进入强制。 */
  ultimatumShown: boolean
  /** 下一个请求是否处于强制轮。 */
  forced: boolean
  /** 强制 step 的连续失败次数。 */
  failures: number
  /** 是否已把压缩交给后备。 */
  fallback: boolean
  /** 自进入后备以来是否发生过真实的上下文溢出。 */
  overflowed: boolean
  /** 最近一次 `context_status` 返回文本的估算 token；尚无调用时为 `null`。 */
  lastStatusTokens: number | null
  /** 自上次成功压缩以来注入的提示条数。 */
  hintCount: number
  /** 当前 step 是否已有一次成功压缩。 */
  compressedThisStep: boolean
  /** 写坏是否已报过错，避免每次请求重复报错。 */
  reported: boolean
  /** 上次小刀切完后的对话 token 估值；null 表示尚未切过或已被模型压缩重置。 */
  microLastConversationTokens: number | null
  /** 上次小刀时间戳（毫秒）；仅用于诊断。 */
  microLastAt: number | null
  /** 最近一次自动小刀判定/触发的可观测原因；仅内存诊断，不落盘。 */
  microDiagnostic: string | null
  /** 最近一次尝试自动小刀的 `turn:step`；同一 step 的请求重试不再重复判定。 */
  microStep: string | null
}

/** 一次判定用的完整快照。 */
export interface AccSnapshot {
  /** 块视图。 */
  view: AccView
  /** 本轮的档位参数。 */
  params: AccRuntimeParams
  /** 完整请求总量的判定值。 */
  total: number
  /** 档位与本次压缩方式。 */
  plan: AccRoundPlan
  /** 当轮清单的渲染结果。 */
  manifest: AccManifest
  /** 把全部候选压掉并写入一份摘要后的总量估计。 */
  projected: number
}

const runtimes = new WeakMap<Session, AccRuntime>()

/**
 * 取会话的运行态，没有时按初始值建立。
 * @param session - 目标会话。
 * @returns 该会话的运行态。
 */
export function runtimeOf(session: Session): AccRuntime {
  let runtime = runtimes.get(session)
  if (runtime === undefined) {
    runtime = {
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
      microLastConversationTokens: null,
      microLastAt: null,
      microDiagnostic: null,
      microStep: null,
    }
    runtimes.set(session, runtime)
  }
  return runtime
}

/**
 * 为一次判定取快照：折叠状态、块视图、总量、档位与清单。
 * @param session - 被测量的会话。
 * @param fold - 该会话的折叠状态。
 * @param config - 已解析配置。
 * @param anchor - 最近一次用量采样。
 * @param selection - 本次判定对应的模型路由。
 * @returns 快照。
 * @throws {@link AccCompactionError} `ACC_DEGRADED`：会话的压缩写入组不完整。
 */
export function takeSnapshot(
  session: Session,
  fold: AccFoldState,
  config: ResolvedConfig,
  anchor: AccAnchor | null,
  selection: ModelRoute,
): AccSnapshot {
  if (fold.broken) {
    throw new AccCompactionError(
      `acc: session ${session.header.id} has an incomplete compression write group; ACC is disabled for this session`,
      'ACC_DEGRADED',
    )
  }
  const window = contextWindowOf(session, selection)
  const params = paramsFor(config, window)
  const view = buildView(fold, session.deriveMessages(), pricing, params)
  const total = totalTokens(session, anchor, selection)
  const candidateTokens = view.candidates.reduce((sum, block) => sum + block.tokens, 0)
  return {
    view,
    params,
    total,
    plan: computeRoundPlan(total, params, { tokens: view.zoneTokens, limitTokens: zoneLimitTokens(window, params) }),
    manifest: renderManifest(view.candidates, pricing, params.manifestRenderBudget),
    projected: Math.max(0, total - candidateTokens + computeSummaryBudget(candidateTokens, 0, params)),
  }
}

/**
 * 自动小刀：在模型请求前，若达到小刀启用区且通过刀长、净收益、缓存回本与增长门槛，
 * 把一段靠后的旧对话替换为本地确定性提取卡。它不调用模型，也不代替 normal/strong。
 *
 * 必须在 step 已打开时调用（`agent/request`）：空置占位节点是 `developer/message`，
 * 格式校验要求它匹配一个打开的 turn 与 step；`agent/pre-step` 发生在 `step/start` 之前，
 * 那时写出的空置节点会让会话日志在校验时被判损坏。
 * @returns 实际切掉时返回块数与净收益；未触发或被成本守卫拦下时返回 null。
 */
export function runMicroCut(
  session: Session,
  fold: AccFoldState,
  snapshot: AccSnapshot,
  runtime: AccRuntime,
  options: { archive?: boolean; placement: { turn: number; step: number } },
): { compressedBlocks: number; compressedTokens: number; cardTokens: number; netGain: number; payback: number | null } | null {
  const above = microAboveTokens(snapshot.params.l1)
  if (snapshot.total <= above) {
    runtime.microDiagnostic = `below-threshold(total=${snapshot.total}, above=${above})`
    return null
  }
  if (runtime.forced || runtime.ultimatumShown || runtime.fallback) {
    runtime.microDiagnostic = `blocked(tier=${runtime.forced ? 'forced' : runtime.ultimatumShown ? 'ultimatum' : 'fallback'})`
    return null
  }
  const view = snapshot.view
  const conversationTokens = view.entries.reduce((sum, entry) => sum + entry.tokens, 0)
  const candidate = chooseMicroCandidate(view, view.protectedIndices, conversationTokens)
  if (candidate === null) {
    const protectedTokens = [...view.protectedIndices].reduce((sum, index) => sum + (view.entries[index]?.tokens ?? 0), 0)
    const eligibleEntries = view.entries.filter((entry, index) => index > view.zoneEdge && !view.protectedIndices.has(index) && !entry.node.stub && entry.blocks.length > 0).length
    runtime.microDiagnostic = `no-candidate(conversation=${conversationTokens}, protectedTokens=${protectedTokens}, lastSummaryIndex=${view.zoneEdge}, eligibleEntries=${eligibleEntries}, chunk=${MICRO_DEFAULTS.chunkMinTokens}..${MICRO_DEFAULTS.chunkMaxTokens})`
    return null
  }
  const body = buildMicroCard(candidate.entries)
  const cardTokens = pricing.text(body)
  const verdict = evaluateMicroEconomics({
    conversationTokens,
    spanTokens: candidate.spanTokens,
    cardTokens,
    prefixTokens: candidate.prefixTokens,
    lastMicroConversationTokens: runtime.microLastConversationTokens,
  })
  if (!verdict.allow) {
    // 增长不足时保留上次基准；成本不划算则在本次上下文规模上记下已评估，避免每步重复尝试同一刀。
    const growth = runtime.microLastConversationTokens === null ? 'first' : `${Math.max(0, conversationTokens - runtime.microLastConversationTokens)}/${MICRO_DEFAULTS.minGrowthTokens}`
    if (verdict.reason !== 'growth') runtime.microLastConversationTokens = conversationTokens
    runtime.microDiagnostic = `rejected:${verdict.reason}(total=${snapshot.total}, conversation=${conversationTokens}, span=${candidate.spanTokens}, card=${cardTokens}, prefix=${candidate.prefixTokens}, netGain=${verdict.netGain}, rewrite=${verdict.rewriteTokens}, payback=${verdict.payback === null ? '-' : verdict.payback.toFixed(2)}/${MICRO_DEFAULTS.paybackSteps}, growth=${growth})`
    return null
  }
  const compressedSet = new Set(candidate.blocks.map(block => blockId(block.ref.seq, block.ref.part)))
  let toolStubTexts: ReadonlyMap<number, string> | undefined
  let archiveBatch: ReturnType<typeof archiveTargetTools> | undefined
  if (options.archive === true) {
    try {
      archiveBatch = archiveTargetTools(session, view, compressedSet, false)
      toolStubTexts = archiveBatch.stubs
    } catch (error: unknown) {
      throw new AccCompactionError(
        `acc: could not archive raw tool results before micro cut; nothing was folded: ${error instanceof Error ? error.message : String(error)}`,
        'ACC_ARCHIVE_FAILED',
        { cause: error },
      )
    }
  }
  const plan = planWrites(
    view,
    fold,
    candidate.blocks,
    compressedSet,
    'micro',
    false,
    body,
    options.placement,
    snapshot.total,
    pricing,
    toolStubTexts,
  )
  if (archiveBatch !== undefined && archiveBatch.count > 0) {
    plan.data.archivedToolCount = archiveBatch.count
    plan.data.archivedRawBytes = archiveBatch.rawBytes
    plan.data.archivedTombBytes = archiveBatch.tombBytes
  }
  const record: AccCompressData = {
    ...plan.data,
    decision: { turn: fold.turn, step: fold.step, anchorSeq: runtime.anchor?.seq ?? null },
    hints: runtime.hintCount,
  }
  appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, record)
  session.append(plan.inputs)
  runtime.microLastConversationTokens = Math.max(0, conversationTokens - candidate.spanTokens + plan.data.summaryTokens)
  runtime.microLastAt = Date.now()
  runtime.microDiagnostic = `triggered(blocks=${plan.compressed.length}, span=${candidate.spanTokens}, card=${plan.data.summaryTokens}, netGain=${verdict.netGain}, rewrite=${verdict.rewriteTokens}, payback=${verdict.payback === null ? '-' : verdict.payback.toFixed(2)})`
  return {
    compressedBlocks: plan.compressed.length,
    compressedTokens: plan.compressedTokens,
    cardTokens: plan.data.summaryTokens,
    netGain: verdict.netGain,
    payback: verdict.payback,
  }
}

/**
 * 把快照里纳入清单的候选块固定为当轮清单。
 * @param snapshot - 本轮快照。
 * @returns 新的清单状态。
 */
export function freshManifest(snapshot: AccSnapshot): AccManifestState {
  const listed = new Set(snapshot.manifest.numbers)
  return { blocks: snapshot.view.candidates.filter(block => listed.has(block.number)), consumed: false }
}

/**
 * 提示与状态面板共用的本轮状态字段。
 * @param snapshot - 本轮快照。
 * @returns 状态字段。
 */
export function statusFields(snapshot: AccSnapshot): AccStatusFields {
  const { view } = snapshot
  return {
    tier: snapshot.plan.tier,
    method: snapshot.plan.method,
    pendingStrong: snapshot.plan.pendingStrong,
    zoneTokens: view.zoneTokens,
    activeTokens: view.blocks.reduce((sum, block) => sum + block.tokens, 0),
    projectedTokens: snapshot.projected,
    activeBlocks: view.blocks.length,
    manifestText: snapshot.manifest.text,
  }
}

/**
 * `context_status` 的返回文本，同时把本轮候选固定为当轮清单。
 * @param snapshot - 本轮快照。
 * @param runtime - 会话运行态。
 * @param forced - 是否处于强制轮。
 * @returns 状态面板文本。
 */
export function statusText(snapshot: AccSnapshot, runtime: AccRuntime, forced: boolean): string {
  runtime.manifest = freshManifest(snapshot)
  const text = renderStatus(statusFields(snapshot), snapshot.params, forced)
  runtime.lastStatusTokens = pricing.text(text)
  return runtime.microDiagnostic === null ? text : `${text}\n\nMicro-cut diagnostic: ${runtime.microDiagnostic}`
}

/** 短号 `bN` 的数值。 */
const SHORT_ID = /^b?(\d+)$/

/**
 * `compress_context` 的执行体：六步校验后一次批量提交，任一校验失败都不动日志、不消费清单。
 * @param session - 目标会话。
 * @param fold - 该会话的折叠状态。
 * @param snapshot - 本轮快照。
 * @param runtime - 会话运行态。
 * @param keep - 要保留原文的块短号。
 * @param summary - 模型写的摘要正文。
 * @param forced - 是否处于强制轮。
 * @returns 提交结果的 JSON 文本。
 * @throws {@link AccCompactionError} 校验失败、被压集为空，或写入被会话拒绝。
 */
export function compressContext(
  session: Session,
  fold: AccFoldState,
  snapshot: AccSnapshot,
  runtime: AccRuntime,
  keep: readonly string[],
  summary: string,
  forced: boolean,
  options: { archive?: boolean } = {},
): string {
  const { params, view } = snapshot
  const manifest = runtime.manifest
  if (manifest === null) {
    throw new AccCompactionError('No compression manifest for this round — call context_status to get one.', 'ACC_NO_MANIFEST')
  }
  if (manifest.consumed) {
    throw new AccCompactionError('This round\'s manifest is already consumed; call context_status for the next round\'s manifest.', 'ACC_MANIFEST_CONSUMED')
  }
  const byNumber = new Map(view.blocks.map(block => [block.number, block]))
  const protectedNumbers = new Set(view.protectedBlocks.map(block => block.number))
  const kept: AccBlock[] = []
  const invalid: string[] = []
  for (const id of keep) {
    const matched = SHORT_ID.exec(id.trim())
    const number = matched === null ? undefined : Number(matched[1])
    const block = number === undefined ? undefined : byNumber.get(number)
    if (block === undefined || protectedNumbers.has(block.number)) invalid.push(id)
    else if (!kept.includes(block)) kept.push(block)
  }
  if (invalid.length > 0) {
    const reasons = invalid.map(id => {
      const matched = SHORT_ID.exec(id.trim())
      const number = matched === null ? undefined : Number(matched[1])
      if (number !== undefined && protectedNumbers.has(number)) return `b${number} (protected tail)`
      return `${id} (nonexistent)`
    })
    const valid = view.candidates.map(block => `b${block.number}`)
    throw new AccCompactionError(
      `keep contains invalid block ids: ${reasons.join(', ')}. Valid candidates: ${valid.length > 0 ? valid.join(', ') : '(none)'}.`,
      'ACC_INVALID_KEEP',
    )
  }
  const keptTokens = kept.reduce((sum, block) => sum + block.tokens, 0)
  if (keptTokens > params.target) {
    const over = keptTokens - params.target
    throw new AccCompactionError(
      `keep (${keptTokens} tokens) > target ${params.target}; reduce keep by ${over} more tokens.`,
      'ACC_OVER_TARGET',
    )
  }
  const body = summary.trim()
  if (body === '') {
    throw new AccCompactionError('summary must not be empty.', 'ACC_EMPTY_SUMMARY')
  }
  const keptNumbers = new Set(kept.map(block => block.number))
  const compressed = manifest.blocks.filter(block => !keptNumbers.has(block.number))
  const compressedTokens = compressed.reduce((sum, block) => sum + block.tokens, 0)
  const method = forced ? 'strong' : snapshot.plan.method
  // 强压缩允许纯重置：冻结区与旧摘要并入新摘要，清单内没有要压的块也能提交。
  const merged = method === 'strong' ? view.zoneTokens : 0
  const budget = computeSummaryBudget(compressedTokens, merged, params)
  const summaryTokens = pricing.text(body)
  if (summaryTokens > budget) {
    throw new AccCompactionError(
      compressed.length === 0 && method !== 'strong'
        ? `keep covers the entire manifest — nothing would be compressed, so the summary budget is 0 (${summaryTokens} > ${budget}); unkeep some candidate blocks.`
        : `summary is ${summaryTokens} tokens, over the budget ${budget} = min((compressed ${compressedTokens} + merged old summaries ${merged}) / ${params.summaryDivisor}, ${params.summaryBudgetMax}); shorten it.`,
      'ACC_SUMMARY_OVER_BUDGET',
    )
  }
  if (compressed.length === 0 && merged === 0) {
    throw new AccCompactionError('Nothing to compress: the manifest minus keep intersects no active block.', 'ACC_NOTHING_TO_COMPRESS')
  }
  let toolStubTexts: ReadonlyMap<number, string> | undefined
  let archiveBatch: ReturnType<typeof archiveTargetTools> | undefined
  if (options.archive === true) {
    try {
      archiveBatch = archiveTargetTools(session, view, new Set(compressed.map(block => blockId(block.ref.seq, block.ref.part))), method === 'strong')
      toolStubTexts = archiveBatch.stubs
    } catch (error: unknown) {
      throw new AccCompactionError(
        `acc: could not archive raw tool results before compression; nothing was folded: ${error instanceof Error ? error.message : String(error)}`,
        'ACC_ARCHIVE_FAILED',
        { cause: error },
      )
    }
  }
  const plan = planWrites(
    view,
    fold,
    manifest.blocks,
    new Set(compressed.map(block => blockId(block.ref.seq, block.ref.part))),
    method,
    forced,
    body,
    { turn: fold.turn, step: fold.step },
    snapshot.total,
    pricing,
    toolStubTexts,
  )
  if (archiveBatch !== undefined && archiveBatch.count > 0) {
    plan.data.archivedToolCount = archiveBatch.count
    plan.data.archivedRawBytes = archiveBatch.rawBytes
    plan.data.archivedTombBytes = archiveBatch.tombBytes
  }
  const record: AccCompressData = {
    ...plan.data,
    decision: { turn: fold.turn, step: fold.step, anchorSeq: runtime.anchor?.seq ?? null },
    hints: runtime.hintCount,
    ...(runtime.lastStatusTokens === null ? {} : { statusTokens: runtime.lastStatusTokens }),
  }
  try {
    appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, record)
    session.append(plan.inputs)
  } catch (error: unknown) {
    /* v8 ignore next -- unreachable String() arm: session.append throws Error instances */
    throw new AccCompactionError(
      `acc: the session rejected this compression's writes: ${error instanceof Error ? error.message : String(error)}`,
      'ACC_INVARIANT_VIOLATED',
      { cause: error },
    )
  }
  manifest.consumed = true
  runtime.hintCount = 0
  runtime.lastStatusTokens = null
  const reclaimedTokens = plan.compressedTokens + plan.supersededTokens
  const projectedAfter = plan.data.tokensAfter
  const afterTier = computeTier(projectedAfter, params)
  const manifestTokens = manifest.blocks.reduce((sum, block) => sum + block.tokens, 0)
  // 渲染预算可能让整张清单都不到 minCompress；压后回到激活线以下也不必再压。
  const countedAsSuccess = reclaimedTokens >= Math.min(params.minCompress, manifestTokens)
    || afterTier === 'none'
  if (countedAsSuccess) {
    runtime.compressedThisStep = true
    runtime.failures = 0
    runtime.fallback = false
    runtime.overflowed = false
    runtime.forced = false
    runtime.ultimatumShown = false
    runtime.microLastConversationTokens = null
  }
  return JSON.stringify({
    ok: true,
    method,
    forced,
    compressed: { blocks: plan.compressed.length, tokens: plan.compressedTokens },
    kept: { blocks: kept.length, tokens: keptTokens },
    projectedTokensAfter: projectedAfter,
    tier: afterTier,
    countedAsSuccess,
    ...(!countedAsSuccess && snapshot.plan.tier === 'L2'
      ? { warning: `compressed ${reclaimedTokens} tokens is under minCompress ${params.minCompress}; allowed with warning at L2 tier.` }
      : {}),
  })
}

/**
 * 上下文已回落到激活线以下时，撤销尚未执行的强制轮并清空它的失败游标。
 * @param snapshot - 本轮快照。
 * @param runtime - 会话运行态。
 */
export function cancelForcedBelowActivation(snapshot: AccSnapshot, runtime: AccRuntime): void {
  if (snapshot.plan.tier !== 'none') return
  runtime.forced = false
  runtime.failures = 0
  runtime.ultimatumShown = false
}

/**
 * 为即将发出的请求决定注入哪些提示，并推进里程碑游标与通牒标记。
 * @param snapshot - 本轮快照。
 * @param runtime - 会话运行态。
 * @returns 注入的提示文本，一到一个两条；不注入时为空数组。
 */
export function decideNotices(snapshot: AccSnapshot, runtime: AccRuntime): string[] {
  const { params, total } = snapshot
  cancelForcedBelowActivation(snapshot, runtime)
  const tier = snapshot.plan.tier
  if (runtime.milestoneTier !== tier) {
    runtime.milestoneTier = tier
    runtime.milestone = 0
  }
  const fields = statusFields(snapshot)
  let texts: string[] = []
  if (runtime.forced) {
    runtime.manifest = freshManifest(snapshot)
    // 强制轮禁掉 context_status，所以当轮清单随提示一起送达（OMP 用合成工具对，这里用第二条 user 消息）。
    texts = [renderEphemeral(fields, params, true), renderStatus(fields, params, true)]
  } else if (total > params.l3) {
    // 通牒只在首次越过 L3 时注入一次，并附带当轮清单。
    if (!runtime.ultimatumShown) {
      runtime.ultimatumShown = true
      runtime.manifest = freshManifest(snapshot)
      texts = [renderEphemeral(fields, params), renderStatus(fields, params)]
    }
    runtime.milestone = params.milestoneSteps
  } else if (total > params.l2) {
    runtime.ultimatumShown = false
    const milestone = milestoneFor(total, params)
    if (milestone > runtime.milestone) {
      runtime.milestone = milestone
      texts = [renderMilestone(fields, params, milestone)]
    }
  } else {
    runtime.ultimatumShown = false
    runtime.milestone = 0
  }
  runtime.hintCount += texts.length
  return texts
}
