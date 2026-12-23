/**
 * 设置页中的 ACC 分区：
 * 1. 压缩参数表单（`cordis.patch.yml` 的 volatile 字段，一次原子保存）；
 * 2. Preset 内置压缩与 `/compact` 的接管开关；
 * 3. 基于已有 `acc/compress` 事件的汇总指标与历史明细。
 */

import { useEffect, useMemo, useState } from 'react'
import {
  Button,
  SegmentedControl,
  SettingsForm,
  Tag,
  type SettingsFieldState,
  type SettingsFormActions,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { summarizeAccRows } from '../summary.ts'
import type { AccOverviewSnapshot } from '../types.ts'
import { ACC_CONFIG_GROUPS, type AccConfigField, type AccConfigFieldDef } from './config-fields.ts'
import type { AccConfigView } from './config-form.ts'
import type { NS } from './locales.ts'
import { formatCompactTokens } from './token-format.ts'
import css from './AccSettingsSection.module.css'

/** 前端 store 持有的加载、提交与快照状态。 */
export interface AccOverviewState {
  /** 是否正在拉取初始或刷新数据。 */
  loading: boolean
  /** 是否正在批量改写 preset 配置。 */
  toggling: boolean
  /** 最近一次拉取或切换错误消息。 */
  error: string | null
  /** 最近一次从 Host 拿到的控制状态与统计快照。 */
  snapshot: AccOverviewSnapshot | null
}

/** 设置页从客户端控制器注入的动作与 store。 */
export interface AccSettingsInjected {
  hooks: {
    accOverview: SnapshotStore<AccOverviewState>
    accConfig: SnapshotStore<AccConfigView>
  }
  load: () => Promise<void>
  toggleAllPresets: (enableAcc: boolean) => Promise<void>
  togglePreset: (entryId: string, enableAcc: boolean) => Promise<void>
}

/** ACC 设置分区组件的完整 props。 */
export type AccSettingsSectionProps = PropsRuntime<'settings.section'> & PropsLocale<typeof NS> & InjectFace<AccSettingsInjected>

type Translate = AccSettingsSectionProps['t']

/** 数字字段在读值后跟随的单位文案键。 */
type UnitKey = 'unitTokens' | 'unitKT' | 'unitPercent' | 'unitTurns' | 'unitItems' | 'unitWindowShare' | 'unitPx' | 'unitKB' | 'unitChars'

const FIELD_UNITS: Partial<Record<AccConfigField, UnitKey>> = {
  manifestRenderBudget: 'unitTokens',
  ingestMinChars: 'unitChars',
  ingestTextMinChars: 'unitChars',
  tailTurns: 'unitTurns',
  tailUserMessages: 'unitItems',
  milestoneSteps: 'unitItems',
  imageMaxDimension: 'unitPx',
  imageTargetKB: 'unitKB',
  imageMaxKB: 'unitKB',
}

const intFormatter = new Intl.NumberFormat()

/** 统计卡片与历史明细共用的时间范围。 */
type RangeKey = 'all' | '24h' | '7d' | '30d' | '90d'

const RANGE_MS: Record<RangeKey, number> = {
  all: Number.POSITIVE_INFINITY,
  '24h': 86_400_000,
  '7d': 604_800_000,
  '30d': 2_592_000_000,
  '90d': 7_776_000_000,
}

const RANGE_OPTIONS: readonly RangeKey[] = ['all', '24h', '7d', '30d', '90d']
/** 设置页历史压缩记录每页条数。 */
const HISTORY_PAGE_SIZE = 10

const RANGE_LABELS: Record<RangeKey, 'rangeAll' | 'range24h' | 'range7d' | 'range30d' | 'range90d'> = {
  all: 'rangeAll',
  '24h': 'range24h',
  '7d': 'range7d',
  '30d': 'range30d',
  '90d': 'range90d',
}

function formatTimestamp(timestamp: number): string {
  return new Date(timestamp).toLocaleString()
}

function formatPercent(value: number | null): string {
  return value === null ? '–' : `${Math.round(value * 100)}%`
}

function formatCount(value: number | null): string {
  return value === null ? '–' : intFormatter.format(value)
}

/** 历史行的单个指标：数值在前、短标签在后，成组换行。 */
function Metric({ label, value }: { label: string; value: string }) {
  return (
    <span className={css.metric}>
      <span className={css.metricValue}>{value}</span>
      <span className={css.metricLabel}>{label}</span>
    </span>
  )
}

interface FieldRowProps {
  def: AccConfigFieldDef
  state: SettingsFieldState
  /** token 字段的单位切换状态；不渲染单位按钮时为 undefined。 */
  unitState: SettingsFieldState | undefined
  disabled: boolean
  actions: SettingsFormActions
  t: Translate
}

/** 一行设置项：左侧标签与说明，右侧控件，行间以细线分隔。 */
function FieldRow({ def, state, unitState, disabled, actions, t }: FieldRowProps) {
  const id = `acc-config-${def.field}`
  const hintId = `${id}-hint`
  const unitField = def.kind === 'number' ? def.unitField : undefined
  const unit = unitField === undefined ? undefined : unitState?.text === 'fixed' ? 'fixed' : 'percent'
  const unitKey = unitField === undefined ? FIELD_UNITS[def.field] : undefined
  // 空输入框用内置默认值作提示；带单位字段跟随当前单位。
  const placeholder = def.kind === 'number' ? String(def.defaults[unit ?? 'percent']) : undefined
  const message = state.invalid ? t('fieldInvalid') : t(def.hintKey)
  const segmented = def.kind === 'choice'
    ? def.choices
    : def.kind === 'boolean'
      ? [{ value: 'true', labelKey: def.trueLabelKey }, { value: 'false', labelKey: def.falseLabelKey }]
      : undefined
  const current = segmented === undefined
    ? undefined
    : segmented.find(choice => choice.value === state.text)?.value ?? segmented[0]?.value ?? ''
  return (
    <div className={css.row} data-acc-field={def.field}>
      <div className={css.rowText}>
        <span className={css.labelLine}>
          {segmented !== undefined
            ? <span className={css.rowLabel}>{t(def.labelKey)}</span>
            : <label className={css.rowLabel} htmlFor={id}>{t(def.labelKey)}</label>}
          {def.field === 'l3' ? <L3Tip t={t} /> : null}
          {state.overridden ? (
            <span className={css.override}>
              <Tag tone="neutral">{t('fieldOverridden')}</Tag>
              <button
                type="button"
                className={css.reset}
                disabled={disabled}
                onClick={() => { actions.resetField(def.field) }}
              >
                {t('fieldReset')}
              </button>
            </span>
          ) : null}
        </span>
        <span id={hintId} className={css.rowHint} title={message}>{message}</span>
      </div>
      <div className={css.rowControl}>
        {segmented !== undefined
          ? (
            <SegmentedControl
              id={id}
              value={current ?? ''}
              options={segmented.map(choice => ({ value: choice.value, label: t(choice.labelKey) }))}
              onChange={(next) => { actions.edit(def.field, next) }}
              label={t(def.labelKey)}
              disabled={disabled}
            />
          )
          : (
            <>
              <input
                id={id}
                className={def.kind === 'number' ? css.numberInput : css.textInput}
                type="text"
                {...def.kind === 'number' ? { inputMode: 'numeric' as const } : {}}
                {...state.invalid ? { 'aria-invalid': true } : {}}
                aria-describedby={hintId}
                placeholder={placeholder}
                value={state.text}
                disabled={disabled}
                onChange={(event) => { actions.edit(def.field, event.target.value) }}
              />
              {unitField === undefined
                ? unitKey === undefined ? null : <span className={css.unit}>{t(unitKey)}</span>
                : (
                  <button
                    type="button"
                    className={css.unitToggle}
                    disabled={disabled}
                    aria-label={t('fieldUnitLabel')}
                    onClick={() => { actions.edit(unitField, unit === 'fixed' ? 'percent' : 'fixed') }}
                  >
                    {unit === 'fixed' ? 'K' : '%'}
                  </button>
                )}
            </>
          )}
      </div>
    </div>
  )
}

/** L3 的 80% 上限说明。 */
function L3Tip({ t }: { t: Translate }) {
  return (
    <span className={css.tipWrap}>
      <button type="button" className={css.tipButton} aria-label={t('fieldL3TipTitle')}>i</button>
      <span className={css.tipPanel} role="tooltip">
        <strong>{t('fieldL3TipTitle')}</strong>
        <span>{t('fieldL3TipBody')}</span>
      </span>
    </span>
  )
}

/** “压缩参数”标题右侧的单位说明。 */
function UnitTip({ t }: { t: Translate }) {
  return (
    <span className={css.tipWrap}>
      <button type="button" className={css.tipButton} aria-label={t('unitTipTitle')}>i</button>
      <span className={css.tipPanel} role="tooltip">
        <strong>{t('unitTipTitle')}</strong>
        <span>{t('unitTipPercent')}</span>
        <span>{t('unitTipFixed')}</span>
        <span>{t('unitTipFormula')}</span>
        <span>{t('unitTipFallback')}</span>
      </span>
    </span>
  )
}

/**
 * 渲染 ACC 设置页：参数表单、Preset 接管开关、压缩统计与历史明细。
 * @param props - 由 `settings.section` 与控制器注入的 store、动作和语言函数。
 * @returns 设置分区 JSX。
 */
export function AccSettingsSection({ useAccOverview, useAccConfig, load, toggleAllPresets, togglePreset, t }: AccSettingsSectionProps) {
  const state = useAccOverview(value => value)
  const config = useAccConfig(value => value)
  const [selectedModel, setSelectedModel] = useState<string>('')
  const [range, setRange] = useState<RangeKey>('all')
  const [page, setPage] = useState(1)

  useEffect(() => { void load() }, [load])

  const snapshot = state.snapshot
  const rangeRows = useMemo(() => {
    if (snapshot === null) return []
    const cutoff = Date.now() - RANGE_MS[range]
    return snapshot.rows.filter(row => row.timestamp >= cutoff)
  }, [snapshot, range])
  const summary = useMemo(() => summarizeAccRows(rangeRows), [rangeRows])
  const models = useMemo(
    () => [...new Set(rangeRows.map(row => row.model))].sort(),
    [rangeRows],
  )
  const filteredRows = useMemo(
    () => (selectedModel === '' ? rangeRows : rangeRows.filter(row => row.model === selectedModel)),
    [rangeRows, selectedModel],
  )
  const totalPages = Math.max(1, Math.ceil(filteredRows.length / HISTORY_PAGE_SIZE))
  const safePage = Math.min(page, totalPages)
  const pagedRows = useMemo(
    () => filteredRows.slice((safePage - 1) * HISTORY_PAGE_SIZE, safePage * HISTORY_PAGE_SIZE),
    [filteredRows, safePage],
  )
  useEffect(() => { setPage(1) }, [range, selectedModel])
  useEffect(() => { setPage(current => Math.min(current, totalPages)) }, [totalPages])

  const busy = state.loading || state.toggling
  const canToggle = snapshot !== null && snapshot.writable && snapshot.presets.length > 0 && !busy
  const nextEnableAcc = snapshot === null ? true : !snapshot.allPresetsAccReady
  const fieldDisabled = !config.shell.available || !config.shell.writable || config.shell.saving

  return (
    <section className={css.section}>
      <header className={css.header}>
        <h2 className={css.title}>{t('sectionTitle')}</h2>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => { void load() }}>
          {t('refresh')}
        </Button>
      </header>

      {state.error === null ? null : <p className={css.error} role="alert">{state.error}</p>}

      <div className={css.card}>
        {config.status === 'loading' ? (
          <p className={css.muted}>{t('configLoading')}</p>
        ) : (
          <SettingsForm
            labels={{
              unavailable: t('formUnavailable'),
              readOnly: t('formReadOnly'),
              saveFailed: t('formSaveFailed'),
              save: t('formSave'),
              saving: t('formSaving'),
            }}
            state={config.shell}
            onSave={config.actions.save}
            onDiscard={config.actions.discard}
          >
            <div className={css.configHead}>
              <h3 className={css.cardTitle}>{t('configTitle')}</h3>
              <UnitTip t={t} />
            </div>
            <div className={css.groups}>
              {ACC_CONFIG_GROUPS.map(group => (
                <section key={group.id} className={css.group}>
                  <h4 className={css.groupTitle}>{t(group.titleKey)}</h4>
                  {group.fields.map(def => (
                    <FieldRow
                      key={def.field}
                      def={def}
                      state={config.fields[def.field]}
                      unitState={def.kind === 'number' && def.unitField !== undefined ? config.fields[def.unitField] : undefined}
                      disabled={fieldDisabled}
                      actions={config.actions}
                      t={t}
                    />
                  ))}
                </section>
              ))}
            </div>
          </SettingsForm>
        )}
      </div>

      {snapshot === null ? (
        <div className={css.card}>
          <p className={css.muted}>{t('loading')}</p>
        </div>
      ) : (
        <>
          <div className={css.card}>
            <div className={css.cardHead}>
              <h3 className={css.cardTitle}>{t('presetCardTitle')}</h3>
              {snapshot.presets.length === 0 ? null : (
                <div className={css.cardActions}>
                  <Tag tone={snapshot.allPresetsAccReady ? 'success' : 'warning'}>
                    {t(snapshot.allPresetsAccReady ? 'presetCardStatusReady' : 'presetCardStatusMixed')}
                  </Tag>
                  <Button
                    size="sm"
                    variant={nextEnableAcc ? 'primary' : 'outline'}
                    disabled={!canToggle}
                    onClick={() => { void toggleAllPresets(nextEnableAcc) }}
                  >
                    {state.toggling
                      ? t('toggling')
                      : t(nextEnableAcc ? 'enableAllBtn' : 'restoreAllBtn')}
                  </Button>
                </div>
              )}
            </div>

            {!snapshot.writable ? (
              <p className={css.muted}>{t('readOnlyNotice')}</p>
            ) : snapshot.presets.length === 0 ? (
              <p className={css.muted}>{t('noPresetsNotice')}</p>
            ) : (
              <ul className={css.presetList}>
                {snapshot.presets.map(preset => (
                  <li key={preset.entryId} className={css.presetRow} data-acc-preset-id={preset.presetId}>
                    <span className={css.presetName}>{preset.name ?? preset.presetId}</span>
                    <span className={css.presetTags}>
                      <Tag tone={preset.autoCompactionDisabled ? 'info' : 'warning'}>
                        {t(preset.autoCompactionDisabled ? 'presetAutoOff' : 'presetAutoOn')}
                      </Tag>
                      <Tag tone={preset.manualCompactHidden ? 'info' : 'warning'}>
                        {t(preset.manualCompactHidden ? 'presetCompactHidden' : 'presetCompactVisible')}
                      </Tag>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canToggle}
                        onClick={() => { void togglePreset(preset.entryId, !preset.accReady) }}
                      >
                        {t(preset.accReady ? 'presetRestoreBtn' : 'presetEnableBtn')}
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            )}

          </div>

          <div className={css.card}>
            <div className={css.cardHead}>
              <h3 className={css.cardTitle}>{t('statsTitle')}</h3>
              <select
                className={css.select}
                aria-label={t('rangeLabel')}
                value={range}
                onChange={(event) => {
                  const next = event.target.value as RangeKey
                  setRange(next)
                  setSelectedModel('')
                  setPage(1)
                }}
              >
                {RANGE_OPTIONS.map(key => (
                  <option key={key} value={key}>{t(RANGE_LABELS[key])}</option>
                ))}
              </select>
            </div>
            <div className={css.stats}>
              <div className={css.stat}>
                <span className={css.statValue}>{intFormatter.format(summary.totalCompressions)}</span>
                <span className={css.statLabel}>{t('statTotalCompressions')}</span>
              </div>
              <div className={css.stat}>
                <span className={css.statValue}>{formatCompactTokens(summary.totalSavedTokens)}</span>
                <span className={css.statLabel}>{t('statTotalSaved')}</span>
              </div>
              <div className={css.stat}>
                <span className={css.statValue}>{formatCompactTokens(summary.totalAvoidedTokens)}</span>
                <span className={css.statLabel}>{t('statTotalAvoided')}</span>
              </div>
              <div className={css.stat}>
                <span className={css.statValue}>{formatCompactTokens(summary.averageSummaryTokens)}</span>
                <span className={css.statLabel}>{t('statAverageSummary')}</span>
              </div>
              <div className={css.stat}>
                <span className={css.statValue}>
                  {formatCompactTokens(summary.totalExtraInput + summary.totalExtraCacheRead + summary.totalExtraCacheWrite)}
                </span>
                <span className={css.statLabel}>{t('statExtraInput')}</span>
              </div>
              <div className={css.stat}>
                <span className={css.statValue}>{summary.averageRequestsAfter.toFixed(1)}</span>
                <span className={css.statLabel}>{t('statAverageRequests')}</span>
              </div>
            </div>
          </div>

          <div className={css.card}>
            <div className={css.cardHead}>
              <h3 className={css.cardTitle}>{t('statsTableTitle')}</h3>
              {models.length === 0 ? null : (
                <select
                  className={css.select}
                  aria-label={t('modelFilterLabel')}
                  value={selectedModel}
                  onChange={(event) => { setSelectedModel(event.target.value); setPage(1) }}
                >
                  <option value="">{t('allModels')}</option>
                  {models.map(model => (
                    <option key={model} value={model}>{model}</option>
                  ))}
                </select>
              )}
            </div>

            {filteredRows.length === 0 ? (
              <p className={css.muted}>{t('emptyStats')}</p>
            ) : (
              <ul className={css.history}>
                {pagedRows.map(row => (
                  <li key={row.id} className={css.historyItem}>
                    <span className={css.historyLine}>
                      <span className={css.historyTime}>{formatTimestamp(row.timestamp)}</span>
                      <span className={css.historySession} title={row.sessionTitle ?? row.sessionId}>
                        {row.sessionTitle ?? t('untitledSession')}
                      </span>
                      <span className={css.historySaved}>{`−${formatCompactTokens(row.savedTokens)}`}</span>
                    </span>
                    <span className={css.historyLine}>
                      <Tag tone={row.method === 'strong' ? 'warning' : 'neutral'}>
                          {t(row.method === 'strong' ? 'methodStrong' : 'methodNormal')}
                      </Tag>
                      {row.forced ? <Tag tone="info">{t('tagForced')}</Tag> : null}
                      {row.degradedAppend ? <Tag tone="quiet">{t('tagDegraded')}</Tag> : null}
                      <span className={css.historyNum}>
                        {`${row.compressedCount} / ${row.keptCount} · ${formatCompactTokens(row.tokensBefore)} → ${formatCompactTokens(row.tokensAfter)}`}
                      </span>
                      <span className={css.historyAvoided}>{t('tagAvoided', { tokens: formatCompactTokens(row.avoidedTokens) })}</span>
                    </span>
                    <span className={css.historyMetrics}>
                      <Metric label={t('metricSummary')} value={formatCompactTokens(row.summaryTokens)} />
                      <Metric label={t('metricStatus')} value={formatCount(row.statusTokens)} />
                      <Metric label={t('metricHints')} value={formatCount(row.hints)} />
                      <Metric label={t('metricRequests')} value={intFormatter.format(row.requestsAfter)} />
                      <Metric label={t('metricRetention')} value={formatPercent(row.prefixRetention)} />
                      <Metric label={t('metricPageFaults')} value={intFormatter.format(row.pageFaults)} />
                    </span>
                    <span className={css.historyMetrics}>
                      <Metric label={t('metricExtraInput')} value={formatCompactTokens(row.extraInput)} />
                      <Metric label={t('metricExtraOutput')} value={formatCompactTokens(row.extraOutput)} />
                      <Metric label={t('metricExtraCacheRead')} value={formatCompactTokens(row.extraCacheRead)} />
                      <Metric label={t('metricExtraCacheWrite')} value={formatCompactTokens(row.extraCacheWrite)} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {filteredRows.length > 0 ? (
              <div className={css.historyPagination}>
                <span className={css.historyPageRange}>
                  {t('historyPageRange', {
                    from: (safePage - 1) * HISTORY_PAGE_SIZE + 1,
                    to: Math.min(safePage * HISTORY_PAGE_SIZE, filteredRows.length),
                    total: filteredRows.length,
                  })}
                </span>
                <div className={css.pager}>
                  <Button size="sm" variant="outline" disabled={safePage <= 1} onClick={() => { setPage(current => Math.max(1, Math.min(current, totalPages) - 1)) }}>
                    {t('historyPrev')}
                  </Button>
                  <span className={css.historyPageInfo}>{t('historyPageInfo', { page: safePage, pages: totalPages })}</span>
                  <Button size="sm" variant="outline" disabled={safePage >= totalPages} onClick={() => { setPage(current => Math.min(totalPages, Math.min(current, totalPages) + 1)) }}>
                    {t('historyNext')}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </>
      )}
    </section>
  )
}
