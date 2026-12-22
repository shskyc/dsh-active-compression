/**
 * 从持久化会话与内存活跃会话汇总 `acc/compress` 决策及其请求用量指标。
 *
 * 用量归因沿用 oh-my-pi 的 ACC 统计口径：一次压缩的额外成本是 `context_status`、
 * `compress_context` 两次调用（及其各自触发的请求）的用量；节省是折叠量乘以压缩后
 * 同会话还剩多少请求。DSH 的 `TokenUsage` 不携带金额，本模块只产出 token 指标。
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import {
  ACC_COMPRESS_RECORD_TYPE,
  accCompressDataSchema,
  type AccCompressData,
  type AccRange,
} from './projection.ts'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { summarizeAccRows } from './summary.ts'
import type { AccCacheStats, AccCompressionStatRow, AccStatsSummary } from './types.ts'

export { summarizeAccRows } from './summary.ts'

/** 被折叠后重读会算作页错误的只读工具。 */
const READ_TOOLS: ReadonlySet<string> = new Set(['read'])

/** 能消除页错误的写工具。 */
const WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit'])

const COMPRESS_TOOL = 'compress_context'
const STATUS_TOOL = 'context_status'

/** 页错误只看压缩后前三个成功请求。 */
const PAGE_FAULT_TURNS = 3

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readTitlePayload(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined
  return typeof data.title === 'string' && data.title !== '' ? data.title : undefined
}

function readSelectionModel(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined
  if (typeof data.model === 'string' && data.model !== '') return data.model
  return undefined
}

function resolveEventModel(event: SessionEvent): string | undefined {
  if (event.type === 'request/header') {
    const { model } = event.data.header.config
    return model !== '' ? model : undefined
  }
  if ((event.type as string) === 'model/selection') {
    return readSelectionModel(event.data)
  }
  return undefined
}

/** 一次工具调用在统计里的形状：页错误与额外成本只关心名称和文件路径。 */
interface UsageCall {
  id: string
  name: string
  path: string | null
}

/** 一条 assistant 消息实报的用量，以及它发出的工具调用。 */
interface UsageSample {
  seq: number
  provider: string
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** 未缓存输入、缓存读与缓存写三项之和；0 表示这次请求没有可用的用量。 */
  promptTokens: number
  /** 只有成功产生 prompt 的请求才能参与前缀命中率与 prompt 下降的比较。 */
  valid: boolean
  /** 这条消息发出的调用；PTC 子调用后来挂到同一个数组上。 */
  calls: UsageCall[]
}

/** 一条压缩记录及其发生时的会话上下文。 */
interface CompressRecord {
  seq: number
  time: number
  data: AccCompressData
  model: string
  sessionTitle?: string
  agentPreset?: string
}

function pathOfArguments(raw: unknown): string | null {
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!isRecord(parsed)) return null
  for (const key of ['file_path', 'path', 'filePath']) {
    const value = parsed[key]
    if (typeof value !== 'string' || value.trim() === '') continue
    const path = value.trim().replace(/:\d+(?:-\d+)?$/, '')
    if (path !== '') return path
  }
  return null
}

function usageSampleOf(event: SessionEvent<'assistant/message'>): UsageSample | null {
  const usage = event.data.usage
  if (usage === undefined) return null
  const message = event.data.message
  const calls: UsageCall[] = []
  for (const block of message.content) {
    if (block.type !== 'tool-call') continue
    calls.push({ id: block.id, name: block.name, path: pathOfArguments(block.arguments) })
  }
  const input = usage.inputTokens
  const output = usage.outputTokens
  const cacheRead = usage.cacheReadTokens ?? 0
  const cacheWrite = usage.cacheWriteTokens ?? 0
  const promptTokens = input + cacheRead + cacheWrite
  return {
    seq: event.seq,
    provider: message.source.provider,
    model: message.source.model,
    input,
    output,
    cacheRead,
    cacheWrite,
    promptTokens,
    valid: promptTokens > 0,
    calls,
  }
}

function sameRoute(a: UsageSample, b: UsageSample): boolean {
  return a.provider === b.provider && a.model === b.model
}

function firstAfter(usage: readonly UsageSample[], seq: number): UsageSample | undefined {
  return usage.find(sample => sample.seq > seq)
}

/** 严格位于 seq 之前且有效的最近一条 usage。 */
function previousValidBefore(usage: readonly UsageSample[], seq: number): UsageSample | undefined {
  for (let index = usage.length - 1; index >= 0; index -= 1) {
    const sample = usage[index]
    if (sample !== undefined && sample.valid && sample.seq < seq) return sample
  }
  return undefined
}

/** 同路由相邻请求的复用率；不可比时返回 null。 */
function adjacentReuse(prev: UsageSample | undefined, curr: UsageSample | undefined): number | null {
  if (prev === undefined || curr === undefined || !prev.valid || !curr.valid) return null
  if (!sameRoute(prev, curr) || prev.promptTokens <= 0) return null
  return Math.min(1, curr.cacheRead / prev.promptTokens)
}

function inRanges(seq: number, ranges: readonly AccRange[]): boolean {
  return ranges.some(range => seq >= range.startSeq && seq <= range.endSeq)
}

/**
 * 相邻成功请求之间的前缀缓存命中率，压缩记录作为边界被跳过：
 * 压缩改变了请求前缀，跨边界的命中率不反映稳态。
 */
function steadyRates(
  usage: readonly UsageSample[],
  boundaries: readonly number[],
): Map<number, number> {
  const rates = new Map<number, number>()
  const valid = usage.filter(sample => sample.valid)
  for (let index = 1; index < valid.length; index += 1) {
    const prev = valid[index - 1]
    const curr = valid[index]
    if (prev === undefined || curr === undefined) continue
    if (!sameRoute(prev, curr) || prev.promptTokens <= 0) continue
    if (boundaries.some(seq => seq > prev.seq && seq < curr.seq)) continue
    rates.set(curr.seq, Math.min(1, curr.cacheRead / prev.promptTokens))
  }
  return rates
}

/**
 * 页错误：本次折叠掉的只读文件，在压缩后三轮内又被重新读取，且期间没有编辑过它。
 * 只比对路径，不关心读取参数；重读是折叠后的真实返工信号。
 */
function countPageFaults(
  record: CompressRecord,
  nextSeq: number,
  usage: readonly UsageSample[],
  resultCalls: ReadonlyMap<number, string>,
  callPaths: ReadonlyMap<string, UsageCall>,
): number {
  const folded = new Set<string>()
  for (const [seq, callId] of resultCalls) {
    if (!inRanges(seq, record.data.voidedRanges)) continue
    const call = callPaths.get(callId)
    if (call === undefined || !READ_TOOLS.has(call.name) || call.path === null) continue
    folded.add(call.path)
  }
  if (folded.size === 0) return 0

  const edited = new Set<string>()
  const faults = new Set<string>()
  let turns = 0
  for (const sample of usage) {
    if (sample.seq <= record.seq) continue
    if (sample.seq >= nextSeq) break
    if (!sample.valid) continue
    turns += 1
    if (turns > PAGE_FAULT_TURNS) break
    for (const call of sample.calls) {
      if (call.path === null) continue
      if (WRITE_TOOLS.has(call.name)) {
        edited.add(call.path)
        continue
      }
      if (!READ_TOOLS.has(call.name)) continue
      if (folded.has(call.path) && !edited.has(call.path)) faults.add(call.path)
    }
  }
  return faults.size
}

/**
 * 从单个会话的有序事件列表抽取全部 `acc/compress` 统计行。
 * @param header - 会话头信息。
 * @param events - 按 `seq` 递增的会话事件。
 * @returns 该会话内所有 ACC 压缩记录。
 */
export function extractSessionAccRows(
  header: SessionHeader,
  events: readonly SessionEvent[],
): AccCompressionStatRow[] {
  const usage: UsageSample[] = []
  const records: CompressRecord[] = []
  const callPaths = new Map<string, UsageCall>()
  const resultCalls = new Map<number, string>()
  /** PTC 的根调用 id → 发起它的 assistant 消息；子调用没有自己的 usage。 */
  const callOwners = new Map<string, UsageSample>()
  let currentModel = 'unknown'
  let sessionTitle: string | undefined
  let agentPreset = header.agentPreset

  for (const event of events) {
    const model = resolveEventModel(event)
    if (model !== undefined) currentModel = model

    if ((event.type as string) === 'session/title') {
      const title = readTitlePayload(event.data)
      if (title !== undefined) sessionTitle = title
      continue
    }

    if (event.type === 'agent-preset/selected') {
      agentPreset = event.data.agentPreset
      continue
    }

    if (event.type === 'assistant/message') {
      const sample = usageSampleOf(event)
      if (sample !== null) {
        usage.push(sample)
        currentModel = sample.model
        for (const call of sample.calls) callPaths.set(call.id, call)
      }
      continue
    }

    if (event.type === 'tool/call') {
      const callId = String(event.data.callId)
      callPaths.set(callId, {
        id: callId,
        name: event.data.name,
        path: pathOfArguments(event.data.arguments),
      })
      // PTC 子调用没有自己的 usage，只能挂在发起 run_code 的那条 assistant 消息上。
      const owner = usage[usage.length - 1]
      if (owner !== undefined) callOwners.set(callId, owner)
      continue
    }

    if ((event.type as string) === 'tool/ptc-dispatch-start') {
      const data = event.data as unknown as { rootCallId: string; subCallId: string; name: string; arguments: unknown }
      const owner = callOwners.get(String(data.rootCallId))
      if (owner !== undefined) {
        owner.calls.push({ id: String(data.subCallId), name: data.name, path: pathOfArguments(data.arguments) })
      }
      continue
    }

    if (event.type === 'tool/result') {
      resultCalls.set(event.seq, event.data.message.toolCallId)
      continue
    }

    const record = pluginRecordOf(event)
    if (record?.type !== ACC_COMPRESS_RECORD_TYPE) continue
    const parsed = accCompressDataSchema.safeParse(record.data)
    if (!parsed.success) continue
    records.push({
      seq: event.seq,
      time: event.time,
      data: parsed.data,
      model: currentModel,
      ...(sessionTitle === undefined ? {} : { sessionTitle }),
      ...(agentPreset === undefined ? {} : { agentPreset }),
    })
  }

  const steady = steadyRates(usage, records.map(record => record.seq))

  return records.map((record, index) => {
    const next = records[index + 1]
    const nextSeq = next === undefined ? Number.POSITIVE_INFINITY : next.seq
    const compressedTokens = Math.max(0, record.data.tokensBefore - record.data.tokensAfter)
    // avoidedTokens 只累计到下一次 ACC 改写为止；跨改写继续乘会把同一收益重复外推。
    const intervalUsage = usage.filter(sample => sample.seq > record.seq && sample.seq < nextSeq)
    const requestsAfter = intervalUsage.length

    // 新记录用提交时记录的同一决策锚点；仅完全没有 decision 的历史记录才回退。
    // 新记录显式 anchorSeq:null 表示同决策锚点不可得，不能借用上一条记录的旧调用。
    const hasDecision = record.data.decision !== undefined
    const explicitAnchorSeq = record.data.decision?.anchorSeq ?? null
    const decisionAnchor = !hasDecision
      ? previousValidBefore(usage, record.seq)
      : explicitAnchorSeq === null
        ? undefined
        : usage.find(sample => sample.seq === explicitAnchorSeq && sample.valid && sample.seq < record.seq)
    const previousRecordSeq = index === 0 ? -1 : records[index - 1]!.seq
    // 只有同决策的 compress_context 调用才是 compressAnchor，不能借用历史旧调用。
    const compressAnchor = decisionAnchor?.calls.some(call => call.name === COMPRESS_TOOL) === true
      ? decisionAnchor
      : undefined
    let statusAnchor: UsageSample | undefined
    if (compressAnchor !== undefined) {
      for (let cursor = usage.indexOf(compressAnchor) - 1; cursor >= 0; cursor -= 1) {
        const sample = usage[cursor]
        if (sample === undefined || !sample.valid || sample.seq <= previousRecordSeq) break
        if (sample.calls.some(call => call.name === STATUS_TOOL)) {
          statusAnchor = sample
          break
        }
      }
    }
    const extra = new Set<UsageSample>()
    for (const anchor of [statusAnchor, compressAnchor]) {
      if (anchor === undefined) continue
      extra.add(anchor)
      const next = firstAfter(usage, anchor.seq)
      if (next !== undefined) extra.add(next)
    }
    let extraInput = 0
    let extraOutput = 0
    let extraCacheRead = 0
    let extraCacheWrite = 0
    for (const sample of extra) {
      extraInput += sample.input
      extraOutput += sample.output
      extraCacheRead += sample.cacheRead
      extraCacheWrite += sample.cacheWrite
    }

    const firstValidAfter = usage.find(sample => sample.seq > record.seq && sample.valid)
    const beforeFirstAfter = firstValidAfter === undefined ? undefined : previousValidBefore(usage, firstValidAfter.seq)
    const firstAfterCacheHit = adjacentReuse(beforeFirstAfter, firstValidAfter)
    let promptDropTokens: number | null = null
    if (
      decisionAnchor !== undefined
      && compressAnchor !== undefined
      && firstValidAfter !== undefined
      && sameRoute(decisionAnchor, firstValidAfter)
    ) {
      promptDropTokens = Math.max(0, decisionAnchor.promptTokens - firstValidAfter.promptTokens)
    }

    const rates: number[] = []
    for (const sample of usage) {
      if (sample.seq <= record.seq) continue
      if (sample.seq >= nextSeq) break
      const rate = steady.get(sample.seq)
      if (rate !== undefined) rates.push(rate)
    }
    const validInterval = intervalUsage.filter(sample => sample.valid)
    const intervalPrompt = validInterval.reduce((sum, sample) => sum + sample.promptTokens, 0)
    const intervalCacheRead = validInterval.reduce((sum, sample) => sum + sample.cacheRead, 0)

    return {
      id: `${header.id}:${record.seq}`,
      sessionId: header.id,
      ...(record.sessionTitle === undefined ? {} : { sessionTitle: record.sessionTitle }),
      ...(record.agentPreset === undefined ? {} : { agentPreset: record.agentPreset }),
      model: record.model,
      timestamp: record.time,
      seq: record.seq,
      method: record.data.method,
      forced: record.data.forced,
      degradedAppend: record.data.degradedAppend,
      depth: record.data.depth,
      compressedCount: record.data.compressedBlockIds.length,
      keptCount: record.data.keepSeqs.length,
      tokensBefore: record.data.tokensBefore,
      tokensAfter: record.data.tokensAfter,
      savedTokens: compressedTokens,
      avoidedTokens: compressedTokens * requestsAfter,
      requestsAfter,
      decisionAnchorSeq: decisionAnchor?.seq ?? null,
      decisionTurn: record.data.decision?.turn ?? null,
      decisionStep: record.data.decision?.step ?? null,
      firstAfterSeq: firstValidAfter?.seq ?? null,
      firstAfterCacheHit,
      intervalWeightedCacheHit: intervalPrompt > 0 ? intervalCacheRead / intervalPrompt : null,
      promptDropTokens,
      prefixRetention: rates.length === 0 ? null : rates.reduce((sum, rate) => sum + rate, 0) / rates.length,
      pageFaults: countPageFaults(record, nextSeq, usage, resultCalls, callPaths),
      statusTokens: record.data.statusTokens ?? null,
      hints: record.data.hints ?? null,
      extraInput,
      extraOutput,
      extraCacheRead,
      extraCacheWrite,
      summaryTokens: record.data.summaryTokens,
      ...(record.data.archivedToolCount === undefined ? {} : {
        archivedToolCount: record.data.archivedToolCount,
        archivedRawBytes: record.data.archivedRawBytes ?? 0,
        archivedTombBytes: record.data.archivedTombBytes ?? 0,
      }),
      supersedesCount: record.data.supersedes.length,
    }
  })
}

/**
 * 只读汇总一个会话日志可见的请求缓存口径：整体加权、请求算术、相邻复用与 ACC 边界。
 * 不把上游未上报的内部缓存、金额或 TTL 当作已知事实。
 * @param events - 按 seq 递增的会话事件。
 * @returns 该会话的整体缓存统计。
 */
export function extractSessionCacheStats(events: readonly SessionEvent[]): AccCacheStats {
  const usage: UsageSample[] = []
  const boundaries: number[] = []
  for (const event of events) {
    if (event.type === 'assistant/message') {
      const sample = usageSampleOf(event)
      if (sample !== null) usage.push(sample)
      continue
    }
    if (pluginRecordOf(event)?.type === ACC_COMPRESS_RECORD_TYPE) boundaries.push(event.seq)
  }
  const valid = usage.filter(sample => sample.valid)
  const promptTokens = valid.reduce((sum, sample) => sum + sample.promptTokens, 0)
  const inputTokens = valid.reduce((sum, sample) => sum + sample.input, 0)
  const cacheReadTokens = valid.reduce((sum, sample) => sum + sample.cacheRead, 0)
  const cacheWriteTokens = valid.reduce((sum, sample) => sum + sample.cacheWrite, 0)
  const outputTokens = valid.reduce((sum, sample) => sum + sample.output, 0)
  const requestHits = valid.map(sample => sample.cacheRead / sample.promptTokens)
  let reuseSum = 0
  let adjacentPairs = 0
  for (let index = 1; index < valid.length; index += 1) {
    const rate = adjacentReuse(valid[index - 1], valid[index])
    if (rate === null) continue
    reuseSum += rate
    adjacentPairs += 1
  }
  let accBoundaryRequests = 0
  let accBoundaryUncachedInput = 0
  for (const boundary of boundaries) {
    const first = valid.find(sample => sample.seq > boundary)
    if (first === undefined) continue
    accBoundaryRequests += 1
    accBoundaryUncachedInput += first.input
  }
  return {
    requests: valid.length,
    promptTokens,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    weightedHitRate: promptTokens > 0 ? cacheReadTokens / promptTokens : null,
    meanRequestHitRate: requestHits.length === 0 ? null : requestHits.reduce((sum, rate) => sum + rate, 0) / requestHits.length,
    adjacentReuseRate: adjacentPairs > 0 ? reuseSum / adjacentPairs : null,
    adjacentPairs,
    accBoundaryRequests,
    accBoundaryUncachedInput,
  }
}

/** 合并多个会话的缓存统计；比率按各自原始分母重算，不平均平均值。 */
export function mergeAccCacheStats(items: readonly AccCacheStats[]): AccCacheStats {
  const total: AccCacheStats = {
    requests: 0, promptTokens: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
    weightedHitRate: null, meanRequestHitRate: null, adjacentReuseRate: null, adjacentPairs: 0,
    accBoundaryRequests: 0, accBoundaryUncachedInput: 0,
  }
  let requestHitsSum = 0
  let reuseSum = 0
  for (const item of items) {
    total.requests += item.requests
    total.promptTokens += item.promptTokens
    total.inputTokens += item.inputTokens
    total.cacheReadTokens += item.cacheReadTokens
    total.cacheWriteTokens += item.cacheWriteTokens
    total.outputTokens += item.outputTokens
    total.adjacentPairs += item.adjacentPairs
    total.accBoundaryRequests += item.accBoundaryRequests
    total.accBoundaryUncachedInput += item.accBoundaryUncachedInput
    if (item.meanRequestHitRate !== null) requestHitsSum += item.meanRequestHitRate * item.requests
    if (item.adjacentReuseRate !== null) reuseSum += item.adjacentReuseRate * item.adjacentPairs
  }
  total.weightedHitRate = total.promptTokens > 0 ? total.cacheReadTokens / total.promptTokens : null
  total.meanRequestHitRate = total.requests > 0 ? requestHitsSum / total.requests : null
  total.adjacentReuseRate = total.adjacentPairs > 0 ? reuseSum / total.adjacentPairs : null
  return total
}

/**
 * 汇总全部活跃会话与持久化会话中的 `acc/compress` 统计数据。
 * @param ctx - Host 插件上下文。
 * @param signal - 可选取消信号。
 * @returns 按时间倒序排列的明细记录及汇总指标。
 */
export async function collectAccStats(
  ctx: Context,
  signal?: AbortSignal,
): Promise<{ summary: AccStatsSummary; rows: AccCompressionStatRow[]; cache: AccCacheStats }> {
  const liveById = new Map<SessionId, Session>()
  for (const session of ctx.sessions.list()) liveById.set(session.id, session)

  const rows: AccCompressionStatRow[] = []
  const caches: AccCacheStats[] = []
  const seenIds = new Set<SessionId>()
  const persistence = ctx.get('sessionPersistence')

  if (persistence !== undefined) {
    const options = signal === undefined ? undefined : { signal }
    const snapshots = await persistence.list(options)
    for (const snapshot of snapshots) {
      signal?.throwIfAborted()
      const sessionId = snapshot.header.id
      seenIds.add(sessionId)
      const live = liveById.get(sessionId)
      if (live !== undefined) {
        // oxlint-disable-next-line typescript/no-deprecated -- Read-only stats scan across live in-memory events.
        const events = live.snapshotEvents()
        rows.push(...extractSessionAccRows(live.header, events))
        caches.push(extractSessionCacheStats(events))
        continue
      }
      try {
        await using handle = await persistence.open(sessionId, 'read', options)
        const slice = await handle.read(0, undefined, options)
        rows.push(...extractSessionAccRows(handle.header, slice.events))
        caches.push(extractSessionCacheStats(slice.events))
      } catch (error: unknown) {
        if (signal?.aborted) throw error
        const message = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`active-compression: skipped session ${sessionId} while collecting stats: ${message}`)
      }
    }
  }

  for (const [id, live] of liveById) {
    if (seenIds.has(id)) continue
    // oxlint-disable-next-line typescript/no-deprecated -- Read-only stats scan across live in-memory events.
    const events = live.snapshotEvents()
    rows.push(...extractSessionAccRows(live.header, events))
    caches.push(extractSessionCacheStats(events))
  }

  rows.sort((a, b) => (b.timestamp - a.timestamp) || (b.seq - a.seq))
  return { summary: summarizeAccRows(rows), rows, cache: mergeAccCacheStats(caches) }
}
