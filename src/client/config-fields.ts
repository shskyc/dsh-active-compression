/**
 * 设置页的配置字段元数据：分组、控件形态、枚举选项与文案键。
 *
 * @module
 */

import { ACC_DEFAULT_PARAMS, ACC_DEFAULT_PERCENT_PARAMS, ACC_IMAGE_DEFAULTS, type AccParams, type TokenUnit } from '../plan.ts'
import { INGEST_DEFAULT_MIN_CHARS, INGEST_TEXT_DEFAULT_MIN_CHARS } from '../ingest.ts'
import type { AccCompactionLocaleKey } from './locales.ts'

/** 设置页可编辑的部署配置字段。 */
export type AccConfigField =
  | 'overrideOfficialDock'
  | 'losslessToolArchive'
  | 'workLedger'
  | 'ingestExternalize'
  | 'ingestMinChars'
  | 'ingestTextMinChars'
  | 'warmHandoff'
  | 'mediaArchive'
  | 'thinkingMode'
  | 'l1'
  | 'l1Unit'
  | 'l2'
  | 'l2Unit'
  | 'l3'
  | 'l3Unit'
  | 'target'
  | 'targetUnit'
  | 'minCompress'
  | 'minCompressUnit'
  | 'summaryBudgetMax'
  | 'summaryBudgetMaxUnit'
  | 'manifestRenderBudget'
  | 'tailTurns'
  | 'tailTokens'
  | 'tailTokensUnit'
  | 'tailUserMessages'
  | 'milestoneSteps'
  | 'zoneLimitRatio'
  | 'zoneLimitUnit'
  | 'imageCompression'
  | 'imageMaxDimension'
  | 'imageTargetKB'
  | 'imageMaxKB'

interface AccFieldBase {
  readonly field: AccConfigField
  readonly labelKey: AccCompactionLocaleKey
  readonly hintKey: AccCompactionLocaleKey
}

/** 数字输入字段；token 类字段额外带一个单位切换字段。 */
export interface AccNumberField extends AccFieldBase {
  readonly kind: 'number'
  readonly unitField?: AccConfigField
  /** 该字段的内置默认值；单位切换为 K 时取 fixed，其余取 percent。 */
  readonly defaults: Readonly<Record<TokenUnit, number>>
}

/**
 * 字段的内置默认值：与 Host 端 resolveConfig 同源，避免两处各写一份而漂移。
 * 无单位切换的字段在两种单位下同值。
 * @param field - 参数名。
 * @returns 两种单位下的默认值。
 */
function defaultsOf(field: keyof Omit<AccParams, 'zoneLimitUnit'>): Readonly<Record<TokenUnit, number>> {
  return { percent: ACC_DEFAULT_PERCENT_PARAMS[field], fixed: ACC_DEFAULT_PARAMS[field] }
}

/** 文本输入字段。 */
export interface AccTextField extends AccFieldBase {
  readonly kind: 'text'
}

/** 枚举字段，渲染为分段控件。 */
export interface AccChoiceField extends AccFieldBase {
  readonly kind: 'choice'
  readonly choices: readonly { readonly value: string; readonly labelKey: AccCompactionLocaleKey }[]
}

/** 布尔开关字段，渲染为开启/关闭分段控件。 */
export interface AccBooleanField extends AccFieldBase {
  readonly kind: 'boolean'
  readonly trueLabelKey: AccCompactionLocaleKey
  readonly falseLabelKey: AccCompactionLocaleKey
}

/** 一个字段的完整定义。 */
export type AccConfigFieldDef = AccNumberField | AccTextField | AccChoiceField | AccBooleanField

/** 配置区的一个分组。 */
export interface AccConfigGroupDef {
  readonly id: 'units' | 'budget' | 'tail' | 'guard' | 'image'
  readonly titleKey: AccCompactionLocaleKey
  readonly fields: readonly AccConfigFieldDef[]
}

/** 配置区的分组与字段顺序。 */
export const ACC_CONFIG_GROUPS: readonly AccConfigGroupDef[] = [
  {
    id: 'units',
    titleKey: 'groupUnits',
    fields: [
      {
        field: 'overrideOfficialDock',
        kind: 'boolean',
        labelKey: 'fieldOverrideOfficialDockLabel',
        hintKey: 'fieldOverrideOfficialDockHint',
        trueLabelKey: 'choiceOverrideOfficialDockOn',
        falseLabelKey: 'choiceOverrideOfficialDockOff',
      },
      {
        field: 'thinkingMode',
        kind: 'choice',
        labelKey: 'fieldThinkingModeLabel',
        hintKey: 'fieldThinkingModeHint',
        choices: [
          { value: 'independent', labelKey: 'choiceThinkingIndependent' },
          { value: 'with-tools', labelKey: 'choiceThinkingWithTools' },
        ],
      },
      { field: 'l1', kind: 'number', unitField: 'l1Unit', defaults: defaultsOf('l1'), labelKey: 'fieldL1Label', hintKey: 'fieldL1Hint' },
      { field: 'l2', kind: 'number', unitField: 'l2Unit', defaults: defaultsOf('l2'), labelKey: 'fieldL2Label', hintKey: 'fieldL2Hint' },
      { field: 'l3', kind: 'number', unitField: 'l3Unit', defaults: defaultsOf('l3'), labelKey: 'fieldL3Label', hintKey: 'fieldL3Hint' },
    ],
  },
  {
    id: 'budget',
    titleKey: 'groupBudget',
    fields: [
      {
        field: 'losslessToolArchive',
        kind: 'boolean',
        labelKey: 'fieldLosslessToolArchiveLabel',
        hintKey: 'fieldLosslessToolArchiveHint',
        trueLabelKey: 'choiceFeatureOn',
        falseLabelKey: 'choiceFeatureOff',
      },
      {
        field: 'workLedger',
        kind: 'boolean',
        labelKey: 'fieldWorkLedgerLabel',
        hintKey: 'fieldWorkLedgerHint',
        trueLabelKey: 'choiceFeatureOn',
        falseLabelKey: 'choiceFeatureOff',
      },
      {
        field: 'ingestExternalize',
        kind: 'boolean',
        labelKey: 'fieldIngestExternalizeLabel',
        hintKey: 'fieldIngestExternalizeHint',
        trueLabelKey: 'choiceFeatureOn',
        falseLabelKey: 'choiceFeatureOff',
      },
      {
        field: 'ingestMinChars',
        kind: 'number',
        defaults: { percent: INGEST_DEFAULT_MIN_CHARS, fixed: INGEST_DEFAULT_MIN_CHARS },
        labelKey: 'fieldIngestMinCharsLabel',
        hintKey: 'fieldIngestMinCharsHint',
      },
      {
        field: 'ingestTextMinChars',
        kind: 'number',
        defaults: { percent: INGEST_TEXT_DEFAULT_MIN_CHARS, fixed: INGEST_TEXT_DEFAULT_MIN_CHARS },
        labelKey: 'fieldIngestTextMinCharsLabel',
        hintKey: 'fieldIngestTextMinCharsHint',
      },
      {
        field: 'warmHandoff',
        kind: 'boolean',
        labelKey: 'fieldWarmHandoffLabel',
        hintKey: 'fieldWarmHandoffHint',
        trueLabelKey: 'choiceFeatureOn',
        falseLabelKey: 'choiceFeatureOff',
      },
      {
        field: 'mediaArchive',
        kind: 'boolean',
        labelKey: 'fieldMediaArchiveLabel',
        hintKey: 'fieldMediaArchiveHint',
        trueLabelKey: 'choiceFeatureOn',
        falseLabelKey: 'choiceFeatureOff',
      },
      { field: 'target', kind: 'number', unitField: 'targetUnit', defaults: defaultsOf('target'), labelKey: 'fieldTargetLabel', hintKey: 'fieldTargetHint' },
      { field: 'minCompress', kind: 'number', unitField: 'minCompressUnit', defaults: defaultsOf('minCompress'), labelKey: 'fieldMinCompressLabel', hintKey: 'fieldMinCompressHint' },
      { field: 'summaryBudgetMax', kind: 'number', unitField: 'summaryBudgetMaxUnit', defaults: defaultsOf('summaryBudgetMax'), labelKey: 'fieldSummaryBudgetMaxLabel', hintKey: 'fieldSummaryBudgetMaxHint' },
      { field: 'manifestRenderBudget', kind: 'number', defaults: defaultsOf('manifestRenderBudget'), labelKey: 'fieldManifestRenderBudgetLabel', hintKey: 'fieldManifestRenderBudgetHint' },
    ],
  },
  {
    id: 'tail',
    titleKey: 'groupTail',
    fields: [
      { field: 'tailTurns', kind: 'number', defaults: defaultsOf('tailTurns'), labelKey: 'fieldTailTurnsLabel', hintKey: 'fieldTailTurnsHint' },
      { field: 'tailTokens', kind: 'number', unitField: 'tailTokensUnit', defaults: defaultsOf('tailTokens'), labelKey: 'fieldTailTokensLabel', hintKey: 'fieldTailTokensHint' },
      { field: 'tailUserMessages', kind: 'number', defaults: defaultsOf('tailUserMessages'), labelKey: 'fieldTailUserMessagesLabel', hintKey: 'fieldTailUserMessagesHint' },
    ],
  },
  {
    id: 'guard',
    titleKey: 'groupGuard',
    fields: [
      { field: 'milestoneSteps', kind: 'number', defaults: defaultsOf('milestoneSteps'), labelKey: 'fieldMilestoneStepsLabel', hintKey: 'fieldMilestoneStepsHint' },
      { field: 'zoneLimitRatio', kind: 'number', unitField: 'zoneLimitUnit', defaults: defaultsOf('zoneLimitRatio'), labelKey: 'fieldZoneLimitRatioLabel', hintKey: 'fieldZoneLimitRatioHint' },
    ],
  },
  {
    id: 'image',
    titleKey: 'groupImage',
    fields: [
      {
        field: 'imageCompression',
        kind: 'boolean',
        labelKey: 'fieldImageCompressionLabel',
        hintKey: 'fieldImageCompressionHint',
        trueLabelKey: 'choiceImageOn',
        falseLabelKey: 'choiceImageOff',
      },
      {
        field: 'imageMaxDimension',
        kind: 'number',
        defaults: { percent: ACC_IMAGE_DEFAULTS.maxDimension, fixed: ACC_IMAGE_DEFAULTS.maxDimension },
        labelKey: 'fieldImageMaxDimensionLabel',
        hintKey: 'fieldImageMaxDimensionHint',
      },
      {
        field: 'imageTargetKB',
        kind: 'number',
        defaults: { percent: ACC_IMAGE_DEFAULTS.targetKB, fixed: ACC_IMAGE_DEFAULTS.targetKB },
        labelKey: 'fieldImageTargetKBLabel',
        hintKey: 'fieldImageTargetKBHint',
      },
      {
        field: 'imageMaxKB',
        kind: 'number',
        defaults: { percent: ACC_IMAGE_DEFAULTS.maxKB, fixed: ACC_IMAGE_DEFAULTS.maxKB },
        labelKey: 'fieldImageMaxKBLabel',
        hintKey: 'fieldImageMaxKBHint',
      },
    ],
  },
]

/** 单位字段的选项：% 或 K。 */
const UNIT_CHOICES = [
  { value: 'percent', labelKey: 'unitPercent' },
  { value: 'fixed', labelKey: 'unitKT' },
] as const

/**
 * 单位字段不单独成行，只作为 token 字段右侧按钮的编辑目标参与表单模型。
 * 它们必须进入 {@link ACC_CONFIG_FIELDS}，否则表单不会读取或保存它们。
 */
export const ACC_UNIT_FIELDS: readonly AccConfigFieldDef[] = (
  ['l1Unit', 'l2Unit', 'l3Unit', 'targetUnit', 'minCompressUnit', 'summaryBudgetMaxUnit', 'tailTokensUnit', 'zoneLimitUnit'] as const
).map(field => ({
  field,
  kind: 'choice' as const,
  labelKey: 'fieldUnitLabel' as const,
  hintKey: 'fieldUnitHint' as const,
  choices: UNIT_CHOICES,
}))

/** 全部字段，按渲染顺序展开；单位字段排在最后。 */
export const ACC_CONFIG_FIELDS: readonly AccConfigFieldDef[] = [
  ...ACC_CONFIG_GROUPS.flatMap(group => group.fields),
  ...ACC_UNIT_FIELDS,
]
