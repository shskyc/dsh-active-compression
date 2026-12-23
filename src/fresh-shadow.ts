/**
 * Fresh 工具结果裁剪的只读影子评估。
 *
 * 默认关闭；开启后只在内存中观察首次进入会话的 tool/result，估算字符/4 代理 token，
 * 试算少量保守规则并记录预算命中情况。它不调用模型、不写 surface、不归档、不改任何消息，
 * 也不把代理量当成供应商实收 token。重启即清零，不构成费用或发布依据。
 * @module
 */

/** 评审建议的两档观察阈值（token 代理量）。 */
export const FRESH_SHADOW_THRESHOLDS = [4_096, 8_192] as const
/** 完整替换的绝对上限（token 代理量）。 */
export const FRESH_SHADOW_ABSOLUTE_CAP = 3_072
/** 完整替换的相对上限：原文的 37.5%。 */
export const FRESH_SHADOW_RATIO_CAP = 0.375

const CONTROL_TOOLS: ReadonlySet<string> = new Set([
  'context_status', 'compress_context', 'read_archived_tool', 'search_archived_tools', 'read_archived_image', 'memory_search', 'memory_read_scene',
  'conversation_search', 'skill',
])

const TERMINAL_TOOLS: ReadonlySet<string> = new Set(['pwsh', 'bash', 'shell', 'sh', 'cmd', 'powershell'])
const SEARCH_TOOLS: ReadonlySet<string> = new Set(['grep', 'rg', 'search', 'glob'])
const RISK_PATTERN = /(?:\berror\b|\bfailed\b|\bfailure\b|\bexception\b|\btraceback\b|ENOENT|EACCES|\bfatal\b|\bpanic\b|\bwarning\b|exit code:\s*[1-9]|错误|失败|异常|警告)/iu
const UPSTREAM_OMITTED = /\bOmitted\s+\d+/i
const UPSTREAM_TRUNCATED = /["']?truncated["']?\s*[:=]\s*true/i
const ANSI = /\u001B\[[0-?]*[ -/]*[@-~]/gu

/** 一个只读试算候选。 */
export interface ShadowReduction {
  reducer: string
  text: string
}

/** 单 reducer 在单阈值下的计数。 */
export interface FreshShadowReducerBucket {
  candidates: number
  withinAbsolute: number
  withinRatio: number
  rawProxyTokens: number
  reducedProxyTokens: number
}

/** 单阈值影子汇总。 */
export interface FreshShadowThresholdBucket {
  threshold: number
  candidates: number
  byReducer: Record<string, FreshShadowReducerBucket>
  noRule: number
}

interface ShadowState {
  enabled: boolean
  calls: Map<string, string>
  results: number
  skipped: Record<string, number>
  thresholds: Map<number, FreshShadowThresholdBucket>
}

const states = new WeakMap<object, ShadowState>()

function emptyState(): ShadowState {
  return {
    enabled: false,
    calls: new Map(),
    results: 0,
    skipped: {},
    thresholds: new Map(FRESH_SHADOW_THRESHOLDS.map(threshold => [threshold, {
      threshold,
      candidates: 0,
      byReducer: {},
      noRule: 0,
    }])),
  }
}

function stateOf(session: object): ShadowState {
  let state = states.get(session)
  if (state === undefined) {
    state = emptyState()
    states.set(session, state)
  }
  return state
}

/** 字符/4 的代理量；仅用于影子观察，不是供应商实收 token。 */
export function shadowProxyTokens(text: string): number {
  const points = Array.from(text).length
  return points === 0 ? 1 : Math.max(1, Math.round(points / 4))
}

/**
 * 仅折叠严格相同的连续非空行；保留首行与重复次数，去 ANSI 控制序列。
 * @param raw - 工具结果原文。
 * @returns 严格变短时返回试算文本，否则 null。
 */
export function shadowTerminalDuplicateLines(raw: string): ShadowReduction | null {
  const lines = raw.replaceAll('\r\n', '\n').replace(ANSI, '').split('\n')
  const out: string[] = []
  let changed = false
  for (let index = 0; index < lines.length;) {
    const line = lines[index]!
    let end = index + 1
    while (end < lines.length && line.trim() !== '' && lines[end] === line) end += 1
    const count = end - index
    if (count > 1) {
      out.push(line, `[ACC shadow: previous line repeated ${count} times]`)
      changed = true
    } else {
      out.push(line)
    }
    index = end
  }
  if (!changed) return null
  const text = out.join('\n')
  return Array.from(text).length < Array.from(raw).length ? { reducer: 'terminal-duplicate-lines', text } : null
}

/**
 * 搜索输出的保守目录试算：保留每个文件的全部命中行号、每文件首条正文、风险词正文。
 * 仅识别标准 `path:line:body` 文本；不应用于真实 surface。
 * @param raw - 搜索工具结果原文。
 * @returns 严格变短时返回试算文本，否则 null。
 */
export function shadowSearchOutline(raw: string): ShadowReduction | null {
  const lines = raw.replaceAll('\r\n', '\n').split('\n')
  const groups = new Map<string, { numbers: number[]; first?: string; risks: string[] }>()
  let hits = 0
  for (const line of lines) {
    const match = /^(.+?):(\d+):(.*)$/u.exec(line)
    if (match === null) continue
    const [, file, numberText, body] = match
    if (file === undefined || numberText === undefined || body === undefined) continue
    hits += 1
    let group = groups.get(file)
    if (group === undefined) {
      group = { numbers: [], risks: [] }
      groups.set(file, group)
    }
    group.numbers.push(Number(numberText))
    group.first ??= `${file}:${numberText}:${body}`
    if (RISK_PATTERN.test(body)) group.risks.push(`${file}:${numberText}:${body}`)
  }
  if (hits < 2 || groups.size === 0) return null
  const out = ['[ACC shadow search outline — not applied]']
  for (const [file, group] of groups) out.push(`${file}: ${group.numbers.join(', ')}`)
  for (const group of groups.values()) if (group.first !== undefined) out.push(`first: ${group.first}`)
  for (const group of groups.values()) for (const risk of group.risks) out.push(`risk: ${risk}`)
  const text = out.join('\n')
  return Array.from(text).length < Array.from(raw).length ? { reducer: 'search-outline', text } : null
}

function singleText(event: Record<string, unknown>): string | null {
  const data = event.data as { error?: unknown; message?: { isError?: unknown; content?: unknown } } | undefined
  if (data?.error !== undefined || data?.message?.isError === true) return null
  const content = data?.message?.content
  if (!Array.isArray(content)) return null
  if (content.length !== 1) return null
  const block = content[0] as { type?: unknown; text?: unknown } | undefined
  return block?.type === 'text' && typeof block.text === 'string' ? block.text : null
}

/**
 * 观察一个会话事件；禁用时只维护尚未返回的调用名，绝不产出诊断或修改事件。
 * @param session - 用作内存作用域的会话对象。
 * @param event - 宿主 session/event 的原始事件。
 * @param enabled - 当前热配置的 freshShadow。
 */
export function observeFreshShadow(session: object, event: { type?: string; data?: unknown }, enabled: boolean): void {
  const state = stateOf(session)
  if (!enabled) {
    state.enabled = false
    return
  }
  state.enabled = true
  if (event.type === 'tool/call') {
    const data = event.data as { callId?: unknown; name?: unknown } | undefined
    if (typeof data?.callId === 'string' && typeof data.name === 'string') state.calls.set(data.callId, data.name)
    return
  }
  if (event.type !== 'tool/result') return
  state.results += 1
  const data = event.data as { error?: unknown; message?: { toolCallId?: unknown; isError?: unknown; content?: unknown } } | undefined
  const callId = typeof data?.message?.toolCallId === 'string' ? data.message.toolCallId : ''
  const tool = state.calls.get(callId) ?? 'unknown'
  state.calls.delete(callId)
  const skip = (reason: string): void => { state.skipped[reason] = (state.skipped[reason] ?? 0) + 1 }
  if (data?.error !== undefined || data?.message?.isError === true) return skip('error-result')
  if (CONTROL_TOOLS.has(tool)) return skip('control-tool')
  const content = data?.message?.content
  if (!Array.isArray(content)) return skip('non-text-result')
  if (content.length !== 1) return skip('mixed-or-multiple-blocks')
  const raw = singleText(event as Record<string, unknown>)
  if (raw === null) return skip('non-text-result')
  if (UPSTREAM_OMITTED.test(raw) || UPSTREAM_TRUNCATED.test(raw)) return skip('upstream-truncated')
  const points = Array.from(raw).length
  const rawProxy = shadowProxyTokens(raw)
  let candidate: ShadowReduction | null = null
  let noRule = false
  for (const threshold of FRESH_SHADOW_THRESHOLDS) {
    if (points <= threshold * 4) continue
    const bucket = state.thresholds.get(threshold)!
    bucket.candidates += 1
    if (candidate === null) {
      candidate = TERMINAL_TOOLS.has(tool)
        ? shadowTerminalDuplicateLines(raw)
        : SEARCH_TOOLS.has(tool) ? shadowSearchOutline(raw) : null
    }
    if (candidate === null) {
      bucket.noRule += 1
      noRule = true
      continue
    }
    const reduced = shadowProxyTokens(candidate.text)
    const item = bucket.byReducer[candidate.reducer] ??= {
      candidates: 0, withinAbsolute: 0, withinRatio: 0, rawProxyTokens: 0, reducedProxyTokens: 0,
    }
    item.candidates += 1
    item.rawProxyTokens += rawProxy
    item.reducedProxyTokens += reduced
    if (reduced < rawProxy && reduced <= FRESH_SHADOW_ABSOLUTE_CAP) item.withinAbsolute += 1
    if (reduced < rawProxy && reduced / rawProxy <= FRESH_SHADOW_RATIO_CAP) item.withinRatio += 1
  }
  if (points <= FRESH_SHADOW_THRESHOLDS[0] * 4) skip('below-threshold')
  else if (noRule && candidate === null) skip('no-shadow-rule')
}

/** 仅清理指定会话的内存影子状态；不影响会话事件。 */
export function resetFreshShadow(session: object): void {
  states.delete(session)
}

/**
 * 返回 context_status 可追加的只读诊断；禁用或尚无数据时为 null。
 * @param session - 目标会话对象。
 */
export function freshShadowDiagnostic(session: object): string | null {
  const state = states.get(session)
  if (state === undefined || !state.enabled || state.results === 0) return null
  const payload = {
    mode: 'read-only, no surface writes; characters/4 proxy only',
    results: state.results,
    skipped: state.skipped,
    thresholds: [...state.thresholds.values()],
  }
  return `Fresh shadow diagnostic: ${JSON.stringify(payload)}`
}
