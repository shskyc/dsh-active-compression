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
import { buildWorkLedger } from './work-ledger.ts'
import { isAccExternalizedText } from './ingest.ts'
import { archiveImageRefs, collectFoldedImageRefs, renderArchivedImages } from './media-archive.ts'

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
): { stubs: Map<number, string>; archiveIds: Map<number, number>; count: number; rawBytes: number; tombBytes: number } {
  const out = new Map<number, string>()
  const archiveIds = new Map<number, number>()
  const newIds = new Set<number>()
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
    // 摄取时已外置的指针本身不是新的原始工具输出；保留其恢复 ID，供后续折叠继续指回原件。
    if (isAccExternalizedText(text)) {
      out.set(entry.node.seq, text)
      const match = /(?:^|\s)archive\s+#(\d+)/.exec(text)
      if (match !== null) archiveIds.set(entry.node.seq, Number(match[1]))
      continue
    }
    const archived = archiveToolText(store, {
      sessionId: session.header.id,
      tool: callNames.get(entry.message.toolCallId) ?? 'tool',
      callId: entry.message.toolCallId,
      text,
    })
    archiveIds.set(entry.node.seq, archived.id)
    if (!newIds.has(archived.id)) {
      newIds.add(archived.id)
      rawBytes += Buffer.byteLength(text, 'utf8')
    }
    if (archived.tomb.length < text.length) {
      out.set(entry.node.seq, archived.tomb)
      tombBytes += Buffer.byteLength(archived.tomb, 'utf8')
    }
  }
  // count 表示本次归档的新唯一账本 ID 数（部分保留组仍会带墓碑留在 surface，已整组移除的则进入摘要索引）。
  return { stubs: out, archiveIds, count: newIds.size, rawBytes, tombBytes }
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
  return text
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
  options: {
    archive?: boolean
    workLedger?: boolean
    mediaArchive?: boolean
    /** 后台 warm draft 的覆盖上界；显式提供时才允许 usePrepared 路径。 */
    preparedHandoff?: { baseSeq: number }
  } = {},
): string {
  const { params, view } = snapshot
  const manifest = runtime.manifest
  if (manifest === null) {
    throw new AccCompactionError('No compression manifest for this round — call context_status to get one.', 'ACC_NO_MANIFEST')
  }
  if (manifest.consumed) {
    throw new AccCompactionError('This round\'s manifest is already consumed; call context_status for the next round\'s manifest.', 'ACC_MANIFEST_CONSUMED')
  }
  const method = forced ? 'strong' : snapshot.plan.method
  if (method === 'normal') {
    // normal 按固定的 manifest.blocks 压缩：提交前必须确认这些块在当前视图里仍是可压候选，
    // 防止上下文推进或保护区热调后清单块已进入尾部保护区却被旧清单压掉。
    const candidateByNumber = new Map(view.candidates.map(block => [block.number, block]))
    const stale = manifest.blocks.filter((block) => {
      const live = candidateByNumber.get(block.number)
      return live === undefined || live.ref.seq !== block.ref.seq || live.ref.part !== block.ref.part
    }).map(block => `b${block.number}`)
    if (stale.length > 0) {
      throw new AccCompactionError(
        `Stale compression manifest: ${stale.join(', ')} are no longer compressible candidates (e.g. now in the protected tail). Validation is all-or-nothing: call context_status once to refresh the whole manifest, then retry compress_context with the refreshed list.`,
        'ACC_MANIFEST_STALE',
      )
    }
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
  const modelBody = summary.trim()
  if (modelBody === '') {
    throw new AccCompactionError('summary must not be empty.', 'ACC_EMPTY_SUMMARY')
  }
  const keptNumbers = new Set(kept.map(block => block.number))
  // normal 只处理当轮 manifest；strong/forced 处理全部非 keep 候选，避免被 manifestRenderBudget 限制在一页。
  const selectionUniverse = method === 'strong' ? view.candidates : manifest.blocks
  const compressed = selectionUniverse.filter(block => !keptNumbers.has(block.number))
  const compressedTokens = compressed.reduce((sum, block) => sum + block.tokens, 0)
  if (options.preparedHandoff !== undefined) {
    if (method !== 'normal') {
      throw new AccCompactionError(
        'Prepared handoff is only valid for normal compression; for strong/forced compression write a fresh summary covering the whole zone.',
        'ACC_PREPARED_HANDOFF_UNAVAILABLE',
      )
    }
    if (compressed.some(block => block.ref.seq > options.preparedHandoff!.baseSeq)) {
      throw new AccCompactionError(
        'Prepared handoff is stale: it does not cover every selected block. Call context_status for fresh candidates or write a new summary.',
        'ACC_PREPARED_HANDOFF_UNAVAILABLE',
      )
    }
  }
  // 强压缩允许纯重置：冻结区与旧摘要并入新摘要，清单内没有要压的块也能提交。
  const merged = method === 'strong' ? view.zoneTokens : 0
  const budget = computeSummaryBudget(compressedTokens, merged, params)
  const modelSummaryTokens = pricing.text(modelBody)
  if (modelSummaryTokens > budget) {
    throw new AccCompactionError(
      compressed.length === 0 && method !== 'strong'
        ? `keep covers the entire manifest — nothing would be compressed, so the summary budget is 0 (${modelSummaryTokens} > ${budget}); unkeep some candidate blocks.`
        : `summary is ${modelSummaryTokens} tokens, over the budget ${budget} = min((compressed ${compressedTokens} + merged old summaries ${merged}) / ${params.summaryDivisor}, ${params.summaryBudgetMax}); shorten it.`,
      'ACC_SUMMARY_OVER_BUDGET',
    )
  }
  if (compressed.length === 0 && merged === 0) {
    throw new AccCompactionError('Nothing to compress: the manifest minus keep intersects no active block.', 'ACC_NOTHING_TO_COMPRESS')
  }
  let ledger: string | null = null
  if (options.workLedger !== false) {
    const foldedSeqs = new Set<number>()
    for (const block of compressed) foldedSeqs.add(block.ref.seq)
    if (method === 'strong') {
      for (const entry of view.entries.slice(0, view.zoneEdge + 1)) {
        for (const block of entry.blocks) foldedSeqs.add(block.ref.seq)
      }
      // 强压缩会丢弃旧摘要；从日志仍保留的原始工具结果重建整个会话执行事实，
      // 不依赖旧摘要是否携带账本。原始节点 seq 可能晚于摘要宿主节点，不能按宿主 seq 截断。
      for (const event of session.snapshotEvents()) {
        if (event.type === 'tool/result') foldedSeqs.add(event.seq)
      }
    }
    ledger = buildWorkLedger(session.snapshotEvents(), foldedSeqs)
  }
  let archivedImages: ReturnType<typeof archiveImageRefs> = []
  if (options.mediaArchive === true) {
    try {
      const imageRefs = collectFoldedImageRefs(view, new Set(compressed.map(block => blockId(block.ref.seq, block.ref.part))), method === 'strong')
      if (imageRefs.length > 0) archivedImages = archiveImageRefs(openTombstoneStore().db, session.header.id, imageRefs)
    } catch (error: unknown) {
      throw new AccCompactionError(
        `acc: could not archive image references before compression; nothing was folded: ${error instanceof Error ? error.message : String(error)}`,
        'ACC_MEDIA_ARCHIVE_FAILED',
        { cause: error },
      )
    }
  }
  const imageLedger = renderArchivedImages(archivedImages)
  // 模型摘要受原预算约束；账本/图像索引是独立有界的宿主证据区，完整计入写入后的摘要 token。
  const body = [modelBody, ledger ?? '', imageLedger].filter(section => section !== '').join('\n\n')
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
    selectionUniverse,
    new Set(compressed.map(block => blockId(block.ref.seq, block.ref.part))),
    method,
    forced,
    body,
    { turn: fold.turn, step: fold.step },
    snapshot.total,
    pricing,
    toolStubTexts,
    archiveBatch?.archiveIds,
  )
  if (archiveBatch !== undefined && archiveBatch.count > 0) {
    const keptStubIds = new Set<number>(plan.data.stubbedResults.map(Number))
    let survivingStubBytes = 0
    for (const [seq, text] of archiveBatch.stubs) {
      if (keptStubIds.has(seq)) survivingStubBytes += Buffer.byteLength(text, 'utf8')
    }
    plan.data.archivedToolCount = archiveBatch.count
    plan.data.archivedRawBytes = archiveBatch.rawBytes
    // 已随整组移除的新归档由摘要区间索引代表；仍留在保护/部分保留组的残桩直接可见。
    plan.data.archivedTombBytes = plan.archiveIndexBytes + survivingStubBytes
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
  const reclaimedTokens = plan.reclaimedTokens
  const projectedAfter = plan.data.tokensAfter
  const afterTier = computeTier(projectedAfter, params)
  const selectionTokens = selectionUniverse.reduce((sum, block) => sum + block.tokens, 0)
  const grossFoldedTokens = plan.compressedTokens + plan.supersededTokens
  // 渲染预算可能让整张清单都不到 minCompress；压后回到激活线以下也不必再压。
  // minCompress 衡量本次折叠工作规模（毛块量+被替换旧摘要），避免新摘要/残桩净开销改变阈值语义。
  const countedAsSuccess = grossFoldedTokens >= Math.min(params.minCompress, selectionTokens)
    || afterTier === 'none'
  if (countedAsSuccess) {
    runtime.compressedThisStep = true
    runtime.failures = 0
    runtime.fallback = false
    runtime.overflowed = false
    runtime.forced = false
    runtime.ultimatumShown = false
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
    ...(ledger === null ? {} : { workLedger: { included: true, chars: ledger.length } }),
    ...(archivedImages.length === 0 ? {} : { archivedImages: { count: archivedImages.length } }),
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
