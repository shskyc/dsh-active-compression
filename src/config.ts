/**
 * ACC 压缩插件的部署配置：档位线、预算、保护区与各类比例。
 *
 * @module
 */

import z from '@deepseek-ai/schemastery'
import {
  ACC_DEFAULT_PARAMS,
  ACC_DEFAULT_PERCENT_PARAMS,
  ACC_IMAGE_DEFAULTS,
  tokenBudget,
  type AccParams,
  type TokenUnit,
} from './plan.ts'
import { INGEST_DEFAULT_MIN_CHARS, INGEST_TEXT_DEFAULT_MIN_CHARS } from './ingest.ts'

/** Deployment configuration of the ACC compaction plugin; every field has a default. */
export interface Config {
  /** Whether the ACC composer dock replaces DSH's built-in context meter. */
  overrideOfficialDock?: boolean
  /** Archive raw tool results to the local ledger before ACC folds them (lossless tombstone). */
  losslessToolArchive?: boolean
  /** Append a bounded, host-derived deterministic work ledger to folded summaries; no extra model call. */
  workLedger?: boolean
  /** Opt-in: externalize a new oversized tool result before it enters context, with a recoverable archive id. Never rewrites an old prefix. */
  ingestExternalize?: boolean
  /** Minimum chars for structured JSON output to be externalized at ingest time. */
  ingestMinChars?: number
  /** Minimum chars for search-outline/plain-text output to be externalized at ingest time. */
  ingestTextMinChars?: number
  /** Opt-in background handoff draft from the exact captured request prefix; memory only, never auto-applied. */
  warmHandoff?: boolean
  /** Opt-in stable references for original image attachments folded into a summary; no image bytes copied. */
  mediaArchive?: boolean
  /** 只读的 Fresh 工具结果影子评估；默认关闭，绝不改写表面。 */
  freshShadow?: boolean
  /**
   * independent folds a thinking block on its own; with-tools keeps it until the tool pairs of
   * the same assistant message fold, for providers that reject a thinking block whose tool calls vanished.
   */
  thinkingMode?: 'independent' | 'with-tools'
  /** Activation line L1: the context total at or below which the tools refuse to compress. */
  l1?: number
  /** Unit of l1. */
  l1Unit?: TokenUnit
  /** Pressure line L2; crossing it starts the milestone notices. */
  l2?: number
  /** Unit of l2. */
  l2Unit?: TokenUnit
  /** Ultimatum line L3; crossing it demands compression and starts forced rounds when a round ends without it. */
  l3?: number
  /** Unit of l3. */
  l3Unit?: TokenUnit
  /** Ceiling for the blocks a compression keeps verbatim. */
  target?: number
  /** Unit of target. */
  targetUnit?: TokenUnit
  /** Minimum fold for a compression to count as a success. */
  minCompress?: number
  /** Unit of minCompress. */
  minCompressUnit?: TokenUnit
  /** Hard ceiling of the summary budget. */
  summaryBudgetMax?: number
  /** Unit of summaryBudgetMax. */
  summaryBudgetMaxUnit?: TokenUnit
  /** 每轮 `context_status` 清单的渲染 token 预算；超出预算的较小块本轮豁免。 */
  manifestRenderBudget?: number
  /** Divisor applied to the folded tokens to derive the summary token budget. */
  summaryDivisor?: number
  /** Minimum number of recent turns the protected tail keeps. */
  tailTurns?: number
  /** Minimum number of recent tokens the protected tail keeps. */
  tailTokens?: number
  /** Unit of tailTokens. */
  tailTokensUnit?: TokenUnit
  /** Additional most recent genuine user inputs the protected tail keeps. */
  tailUserMessages?: number
  /** Milestone lines spread evenly between L2 and L3; 0 keeps that band silent. */
  milestoneSteps?: number
  /** Upper bound the compression zone may occupy. */
  zoneLimitRatio?: number
  /** Unit of zoneLimitRatio. */
  zoneLimitUnit?: TokenUnit
  /** 是否在模型请求前自动压缩超出预算的图片；默认开启。 */
  imageCompression?: boolean
  /** 发送给模型的图片长边像素上限；默认 1568px。 */
  imageMaxDimension?: number
  /** 单张请求图片的软压缩目标体积（KB）；超出时触发降质或转码，默认 200KB。 */
  imageTargetKB?: number
  /** 单张请求图片的硬上限体积（KB）；超出时继续缩小分辨率，默认 350KB。 */
  imageMaxKB?: number
  /** Space reserved for output. */
}

const UNIT = z.union([z.const('fixed'), z.const('percent')])

/**
 * ACC 压缩配置的 schema。
 *
 * 每个字段都标 volatile()：@deepseek-ai/dsh-settings 只把 volatile 字段投影成配置表单，
 * 浏览器侧因此能读到并写回本条目在 cordis.patch.yml 里的配置。volatile 字段在 Loader
 * 归一化后是引用包装，apply 入口一次性解包（见 src/index.ts）。
 */
export const Config = z.object({
  overrideOfficialDock: z.boolean().default(true).volatile(),
  losslessToolArchive: z.boolean().default(true).volatile(),
  workLedger: z.boolean().default(true).volatile(),
  ingestExternalize: z.boolean().default(false).volatile(),
  ingestMinChars: z.number().step(1).min(1).volatile(),
  ingestTextMinChars: z.number().step(1).min(1).volatile(),
  warmHandoff: z.boolean().default(false).volatile(),
  mediaArchive: z.boolean().default(false).volatile(),
  freshShadow: z.boolean().default(false).volatile(),
  thinkingMode: z.union([z.const('independent'), z.const('with-tools')]).default('independent').volatile(),
  // 设置页的数字字段一律不设 schema 默认值：空值才能显示默认值提示，内置值由 resolveConfig 填充。
  l1: z.number().step(1).min(0).volatile(),
  l1Unit: UNIT.default('percent').volatile(),
  l2: z.number().step(1).min(0).volatile(),
  l2Unit: UNIT.default('percent').volatile(),
  l3: z.number().step(1).min(0).volatile(),
  l3Unit: UNIT.default('percent').volatile(),
  target: z.number().step(1).min(0).volatile(),
  targetUnit: UNIT.default('percent').volatile(),
  minCompress: z.number().step(1).min(0).volatile(),
  minCompressUnit: UNIT.default('percent').volatile(),
  summaryBudgetMax: z.number().step(1).min(1).volatile(),
  summaryBudgetMaxUnit: UNIT.default('percent').volatile(),
  manifestRenderBudget: z.number().step(1).min(0).volatile(),
  summaryDivisor: z.number().step(1).min(1).default(ACC_DEFAULT_PARAMS.summaryDivisor).volatile(),
  tailTurns: z.number().step(1).min(0).volatile(),
  tailTokens: z.number().step(1).min(0).volatile(),
  tailTokensUnit: UNIT.default('percent').volatile(),
  tailUserMessages: z.number().step(1).min(0).volatile(),
  milestoneSteps: z.number().step(1).min(0).volatile(),
  zoneLimitRatio: z.number().min(0).volatile(),
  zoneLimitUnit: UNIT.default('percent').volatile(),
  imageCompression: z.boolean().default(ACC_IMAGE_DEFAULTS.enabled).volatile(),
  imageMaxDimension: z.number().step(1).min(1).volatile(),
  imageTargetKB: z.number().step(1).min(1).volatile(),
  imageMaxKB: z.number().step(1).min(1).volatile(),
})

/** 校验后的配置：token 类字段按各自的单位保存，换算延后到窗口可知时。 */
export interface ResolvedConfig {
  /** 是否用 ACC 压缩数据挂件覆盖 DSH 官方上下文挂件。 */
  readonly overrideOfficialDock: boolean
  readonly losslessToolArchive: boolean
  readonly workLedger: boolean
  readonly ingestExternalize: boolean
  readonly ingestMinChars: number
  readonly ingestTextMinChars: number
  readonly warmHandoff: boolean
  readonly mediaArchive: boolean
  readonly freshShadow: boolean
  readonly thinkingMode: 'independent' | 'with-tools'
  readonly lines: Readonly<Pick<AccParams, 'l1' | 'l2' | 'l3'>>
  readonly l1Unit: TokenUnit
  readonly l2Unit: TokenUnit
  readonly l3Unit: TokenUnit
  /** 保留上限的原始值。 */
  readonly target: number
  readonly targetUnit: TokenUnit
  /** 最小折叠量的原始值。 */
  readonly minCompress: number
  readonly minCompressUnit: TokenUnit
  /** 摘要预算上限的原始值。 */
  readonly summaryBudgetMax: number
  readonly summaryBudgetMaxUnit: TokenUnit
  /** 每轮 `context_status` 清单的渲染 token 预算。 */
  readonly manifestRenderBudget: number
  readonly summaryDivisor: number
  readonly tailTurns: number
  /** 尾部 token 下限的原始值。 */
  readonly tailTokens: number
  readonly tailTokensUnit: TokenUnit
  readonly tailUserMessages: number
  readonly milestoneSteps: number
  readonly zoneLimitRatio: number
  readonly zoneLimitUnit: TokenUnit
  /** 是否开启发送前图片自动压缩。 */
  readonly imageCompression: boolean
  /** 请求图片的长边像素上限。 */
  readonly imageMaxDimension: number
  /** 请求图片的软压缩目标体积（KB）。 */
  readonly imageTargetKB: number
  /** 请求图片的硬上限体积（KB）。 */
  readonly imageMaxKB: number
}

/** 档位判定使用的完整参数：档位参数加上 thinking 块的压缩方式。 */
export type AccRuntimeParams = AccParams & Pick<ResolvedConfig, 'thinkingMode'>

/** 解包 Cordis/Loader 给 volatile 字段套的引用包装；每次读取都调用 getter 以取得最新值。 */
export function plainConfig<T>(value: T): T {
  const wrapper = value as unknown as { get?: () => unknown }
  if (typeof wrapper?.get === 'function') return plainConfig(wrapper.get() as T)
  if (Array.isArray(value)) return value.map(plainConfig) as T
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, plainConfig(child)])) as T
  }
  return value
}

/** 构造按需解析入口：volatile 包装中的值变化后，下一次读取立即反映，无需重启插件。 */
export function liveConfigReader(config: Config): () => ResolvedConfig {
  return () => resolveConfig(plainConfig(config))
}

/**
 * 合并默认值；档位顺序留给 `paramsFor` 按窗口夹紧，允许乱序输入。
 * @param config - 部署提供的配置。
 * @returns 不可变的已解析配置。
 */
export function resolveConfig(config: Config = {}): ResolvedConfig {
  const defaults = ACC_DEFAULT_PERCENT_PARAMS
  const lines = {
    l1: config.l1 ?? defaults.l1,
    l2: config.l2 ?? defaults.l2,
    l3: config.l3 ?? defaults.l3,
  }
  return Object.freeze({
    overrideOfficialDock: config.overrideOfficialDock ?? true,
    losslessToolArchive: config.losslessToolArchive ?? true,
    workLedger: config.workLedger ?? true,
    ingestExternalize: config.ingestExternalize ?? false,
    ingestMinChars: config.ingestMinChars ?? INGEST_DEFAULT_MIN_CHARS,
    ingestTextMinChars: config.ingestTextMinChars ?? INGEST_TEXT_DEFAULT_MIN_CHARS,
    warmHandoff: config.warmHandoff ?? false,
    mediaArchive: config.mediaArchive ?? false,
    freshShadow: config.freshShadow ?? false,
    thinkingMode: config.thinkingMode ?? 'independent',
    lines: Object.freeze(lines),
    l1Unit: config.l1Unit ?? 'percent',
    l2Unit: config.l2Unit ?? 'percent',
    l3Unit: config.l3Unit ?? 'percent',
    target: config.target ?? defaults.target,
    targetUnit: config.targetUnit ?? 'percent',
    minCompress: config.minCompress ?? defaults.minCompress,
    minCompressUnit: config.minCompressUnit ?? 'percent',
    summaryBudgetMax: config.summaryBudgetMax ?? defaults.summaryBudgetMax,
    summaryBudgetMaxUnit: config.summaryBudgetMaxUnit ?? 'percent',
    manifestRenderBudget: config.manifestRenderBudget ?? defaults.manifestRenderBudget,
    summaryDivisor: config.summaryDivisor ?? ACC_DEFAULT_PARAMS.summaryDivisor,
    tailTurns: config.tailTurns ?? ACC_DEFAULT_PARAMS.tailTurns,
    tailTokens: config.tailTokens ?? defaults.tailTokens,
    tailTokensUnit: config.tailTokensUnit ?? 'percent',
    tailUserMessages: config.tailUserMessages ?? ACC_DEFAULT_PARAMS.tailUserMessages,
    milestoneSteps: config.milestoneSteps ?? ACC_DEFAULT_PARAMS.milestoneSteps,
    zoneLimitRatio: config.zoneLimitRatio ?? defaults.zoneLimitRatio,
    zoneLimitUnit: config.zoneLimitUnit ?? defaults.zoneLimitUnit,
    imageCompression: config.imageCompression ?? ACC_IMAGE_DEFAULTS.enabled,
    imageMaxDimension: config.imageMaxDimension ?? ACC_IMAGE_DEFAULTS.maxDimension,
    imageTargetKB: config.imageTargetKB ?? ACC_IMAGE_DEFAULTS.targetKB,
    imageMaxKB: config.imageMaxKB ?? ACC_IMAGE_DEFAULTS.maxKB,
  })
}

/**
 * 把已解析配置与当前模型的上下文窗口合成为档位判定参数。
 * @param config - 已解析配置。
 * @param contextWindow - 当前模型的上下文窗口；未知时传 undefined。
 * @returns 本轮判定使用的完整参数。
 */
export function paramsFor(config: ResolvedConfig, contextWindow: number | undefined): AccRuntimeParams {
  const l3 = Math.min(
    tokenBudget(config.lines.l3, config.l3Unit, contextWindow, ACC_DEFAULT_PARAMS.l3),
    contextWindow === undefined ? Number.POSITIVE_INFINITY : Math.floor(contextWindow * 0.8),
  )
  const l2 = Math.min(tokenBudget(config.lines.l2, config.l2Unit, contextWindow, ACC_DEFAULT_PARAMS.l2), l3)
  const l1 = Math.min(tokenBudget(config.lines.l1, config.l1Unit, contextWindow, ACC_DEFAULT_PARAMS.l1), l2)
  return {
    ...config,
    l1,
    l2,
    l3,
    target: tokenBudget(config.target, config.targetUnit, contextWindow, ACC_DEFAULT_PARAMS.target),
    minCompress: tokenBudget(config.minCompress, config.minCompressUnit, contextWindow, ACC_DEFAULT_PARAMS.minCompress),
    summaryBudgetMax: tokenBudget(config.summaryBudgetMax, config.summaryBudgetMaxUnit, contextWindow, ACC_DEFAULT_PARAMS.summaryBudgetMax),
    tailTokens: tokenBudget(config.tailTokens, config.tailTokensUnit, contextWindow, ACC_DEFAULT_PARAMS.tailTokens),
  }
}
