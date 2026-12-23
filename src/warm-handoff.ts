/**
 * 中期能力：缓存感知的后台 handoff 预生成（默认关闭）。
 *
 * 只观察宿主主循环发出的真实 `llm/stream` 请求；当回合结束且已进入 L2/L3 压力带时，
 * 在该请求的精确消息前缀后追加最终 assistant 回复和一条一次性摘要指令，调用同一路由
 * 生成候选 handoff。候选只保存在内存，不写会话、不自动压缩；模型必须在下一次
 * `compress_context` 显式选择 `usePrepared:true`，且 runtime 仍校验路由、方法和折叠范围。
 *
 * 限制：只控制请求内容，不保证 provider 一定命中前缀缓存；是否命中、节省多少应由
 * 上游 usage 观测。不同路由/过期/错误/工具调用/中止均丢弃候选，不静默降级为提交。
 *
 * @module
 */

import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { createUserMessage, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { AccAnchor } from './measure.ts'
import type { AccSnapshot } from './runtime.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {
    /** ACC 后台缓存的 handoff 草稿；不是普通对话/压缩调用。 */
    'acc-warm-handoff': true
  }
}

/** 后台请求的显式用途标记，适配器可据此区分普通对话。 */
export const WARM_HANDOFF_PURPOSE = 'acc-warm-handoff'

/** 单次候选生成的硬上限（含隐藏推理 token）；限制成本，摘要仍需通过正式预算校验。 */
export const WARM_HANDOFF_MAX_TOKENS = 2_400

/** 给隐藏推理预留的输出 token 余量；provider 会把 reasoning 计入 maxTokens。 */
export const WARM_HANDOFF_REASONING_HEADROOM = 1_500

/** 期望草稿正文的目标 token 上限（不含推理）；提示词要求尽量简洁。 */
export const WARM_HANDOFF_TARGET_DRAFT_TOKENS = 600

/** 摘要预算很小时仍允许的最小草稿目标 token；实际能否提交仍由 compress_context 校验。 */
export const WARM_HANDOFF_MIN_DRAFT_TOKENS = 200

/** 内存诊断记录的最大条数；只保存原因与计数，不保存草稿正文或秘密。 */
export const WARM_HANDOFF_DIAGNOSTIC_LIMIT = 32

/** 候选默认存活时间；过期后不提供给工具。 */
export const WARM_HANDOFF_TTL_MS = 10 * 60 * 1_000

/** 后台预生成使用的唯一追加指令。 */
export const WARM_HANDOFF_INSTRUCTION = [
  '[ACC background handoff preparation — not a user request and do not call tools.]',
  'Using the conversation above, write only the final plain-text handoff that could replace old context later; no preamble, no analysis, no code fences.',
  'Keep it concise, at most about 500 tokens, as short bullets: established findings, workspace state, remaining actions, exact constraints, failures, verification and unresolved risks.',
  'Do not claim any new verification or invent facts. Do not mention this background instruction.',
].join(' ')

/** 内存中的候选 handoff。 */
export interface WarmHandoffDraft {
  id: string
  summary: string
  chars: number
  baseSeq: number
  createdAt: number
  provider: string
  model: string
}

interface CapturedRequest {
  options: GenerateOptions
}

interface Pending {
  controller: AbortController
  promise: Promise<void>
}

/** 管理器外部依赖。 */
export interface WarmHandoffDeps {
  /** 通常为 `options => ctx.llm.stream(options)`；测试可注入假的流。 */
  stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>
  /** 时钟，仅用于 TTL/诊断。 */
  now?: () => number
  /** 告警出口；后台失败绝不能抛到主流程。 */
  warn?: (message: string) => void
  /** 候选存活毫秒。 */
  ttlMs?: number
  /** 最大输出 token。 */
  maxTokens?: number
}

/** 后台草稿被接受或丢弃的原因；不包含草稿正文。 */
export type WarmHandoffOutcomeReason = 'ok' | 'aborted' | 'tool-call' | 'length' | 'non-stop' | 'empty' | 'error'

/** 一次后台草稿收集的有界结果：只有原因、结束类型与计数。 */
export interface WarmHandoffOutcome {
  reason: WarmHandoffOutcomeReason
  finishKind: string | null
  textChars: number
  outputTokens: number | null
  reasoningTokens: number | null
}

/** 管理器保留的最近一次/最近若干次后台结果诊断（不含正文）。 */
export interface WarmHandoffDiagnostic extends WarmHandoffOutcome {
  sessionId: string
  at: number
  maxTokens: number
}

/** 一次收集的完整结果：草稿正文只在 text 中，诊断结构不携带正文。 */
export interface WarmHandoffCollection {
  text: string | null
  outcome: WarmHandoffOutcome
}

/**
 * 将成功流中的纯文本增量拼成候选；任何工具调用或非 stop 结束都视为不可用。
 * @param stream - provider 流。
 * @param signal - 后台取消信号。
 * @returns 完整候选正文；失败/中止/空内容返回 `null`。
 */
export async function collectWarmDraft(stream: AsyncIterable<StreamChunk>, signal: AbortSignal): Promise<string | null> {
  return (await collectWarmDraftOutcome(stream, signal)).text
}

/**
 * 收集候选并返回不含正文的有界诊断；仍严格要求 finish=stop 且无工具调用。
 * @param stream - provider 流。
 * @param signal - 后台取消信号。
 * @returns 草稿正文（不可用时为 null）与丢弃/接受原因、token 计数。
 */
export async function collectWarmDraftOutcome(stream: AsyncIterable<StreamChunk>, signal: AbortSignal): Promise<WarmHandoffCollection> {
  let text = ''
  let sawTool = false
  let finishKind: string | null = null
  let outputTokens: number | null = null
  let reasoningTokens: number | null = null
  const outcome = (reason: WarmHandoffOutcomeReason): WarmHandoffOutcome => ({
    reason,
    finishKind,
    textChars: text.length,
    outputTokens,
    reasoningTokens,
  })
  for await (const chunk of stream) {
    if (signal.aborted) return { text: null, outcome: outcome('aborted') }
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'tool-call-delta') sawTool = true
    else if (chunk.type === 'usage') {
      outputTokens = typeof chunk.usage.outputTokens === 'number' ? chunk.usage.outputTokens : null
      reasoningTokens = typeof chunk.usage.reasoningTokens === 'number' ? chunk.usage.reasoningTokens : null
    } else if (chunk.type === 'finish') finishKind = chunk.reason.kind
  }
  if (signal.aborted) return { text: null, outcome: outcome('aborted') }
  if (sawTool) return { text: null, outcome: outcome('tool-call') }
  if (finishKind === 'max-tokens') return { text: null, outcome: outcome('length') }
  if (finishKind !== 'stop') return { text: null, outcome: outcome('non-stop') }
  const trimmed = text.trim()
  if (trimmed === '') return { text: null, outcome: outcome('empty') }
  return { text: trimmed, outcome: outcome('ok') }
}

/**
 * 根据本轮摘要硬预算推导后台请求输出上限：给可见草稿留出预算内的目标额度，
 * 再为隐藏推理预留固定余量，最后受可配置硬顶约束。只影响 maxTokens，不改请求前缀。
 * @param snapshot - 当前 ACC 快照（读取 params.summaryBudgetMax）。
 * @param configuredMax - 可选硬顶（默认 WARM_HANDOFF_MAX_TOKENS）。
 * @returns 本次后台请求的 maxTokens。
 */
export function warmHandoffMaxTokens(
  snapshot: Pick<AccSnapshot, 'params'>,
  configuredMax: number = WARM_HANDOFF_MAX_TOKENS,
): number {
  const rawBudget = snapshot.params.summaryBudgetMax
  const budget = typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget > 0
    ? Math.floor(rawBudget)
    : WARM_HANDOFF_TARGET_DRAFT_TOKENS
  const draftTarget = Math.max(WARM_HANDOFF_MIN_DRAFT_TOKENS, Math.min(WARM_HANDOFF_TARGET_DRAFT_TOKENS, budget))
  return Math.min(configuredMax, draftTarget + WARM_HANDOFF_REASONING_HEADROOM)
}

/** 构造追加到精确旧前缀之后的后台请求；不修改被冻结的原请求或其消息。 */
export function buildWarmRequest(
  captured: GenerateOptions,
  finalAssistant: GenerateOptions['messages'][number],
  signal: AbortSignal,
  maxTokens: number,
): GenerateOptions {
  const instruction = createUserMessage({
    content: [{ type: 'text', text: WARM_HANDOFF_INSTRUCTION }],
    source: { kind: 'user' },
  })
  return {
    ...captured,
    messages: [...captured.messages, finalAssistant, instruction],
    maxTokens,
    signal,
    purpose: WARM_HANDOFF_PURPOSE,
  } as unknown as GenerateOptions
}

/** 给 `context_status` 的候选可用提示；不包含候选正文。 */
export function warmHandoffNotice(draft: WarmHandoffDraft): string {
  return `Prepared cached handoff: available (${draft.id}, ${draft.chars} chars, based on seq ${draft.baseSeq}, ${draft.provider}/${draft.model}). It was generated in the background and never applied automatically. To submit it, call compress_context with usePrepared:true and your keep list instead of summary; runtime will reject it if stale, over budget or unsuitable for strong compression.`
}

/** 每会话单飞的后台候选管理器；不写任何持久化状态。 */
export class WarmHandoffManager {
  private readonly deps: WarmHandoffDeps
  private enabled = false
  private readonly captures = new Map<string, CapturedRequest>()
  private readonly drafts = new Map<string, WarmHandoffDraft>()
  private readonly pending = new Map<string, Pending>()
  private readonly ttlMs: number
  private readonly maxTokens: number
  private counter = 0
  private readonly outcomes: WarmHandoffDiagnostic[] = []

  constructor(deps: WarmHandoffDeps) {
    this.deps = deps
    this.ttlMs = deps.ttlMs ?? WARM_HANDOFF_TTL_MS
    this.maxTokens = deps.maxTokens ?? WARM_HANDOFF_MAX_TOKENS
  }

  /**
   * 热切换开关。关闭立即中止所有后台请求并清除候选/捕获，不触碰会话日志。
   * @param enabled - 最新配置。
   */
  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return
    this.enabled = enabled
    if (!enabled) {
      for (const entry of this.pending.values()) entry.controller.abort()
      this.pending.clear()
      this.captures.clear()
      this.drafts.clear()
    }
  }

  /** 是否已启用（供诊断/测试）。 */
  get isEnabled(): boolean { return this.enabled }

  /** 最近的有限条后台结果诊断（不含草稿正文）；最多 WARM_HANDOFF_DIAGNOSTIC_LIMIT 条。 */
  diagnostics(limit: number = WARM_HANDOFF_DIAGNOSTIC_LIMIT): WarmHandoffDiagnostic[] {
    const n = Math.max(0, Math.min(WARM_HANDOFF_DIAGNOSTIC_LIMIT, Math.floor(limit)))
    if (n === 0) return []
    return this.outcomes.slice(-n).map(item => ({ ...item }))
  }

  private recordOutcome(sessionId: string, maxTokens: number, outcome: WarmHandoffOutcome): void {
    this.outcomes.push({ ...outcome, sessionId, at: this.deps.now?.() ?? Date.now(), maxTokens })
    if (this.outcomes.length > WARM_HANDOFF_DIAGNOSTIC_LIMIT) {
      this.outcomes.splice(0, this.outcomes.length - WARM_HANDOFF_DIAGNOSTIC_LIMIT)
    }
  }

  /**
   * 观察一个模型流：仅记录启用时由主循环发出的未标记辅助用途的请求；总是原样 next()。
   * @param options - 宿主完整请求，可能被深冻结。
   * @param next - 继续到下游中间件/provider。
   * @returns 下游原流，不消费/包装其块。
   */
  observe(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    if (this.enabled && isAgentLoopRequest(options) && options.purpose === undefined && options.sessionId !== undefined) {
      this.captures.set(String(options.sessionId), { options })
    }
    return next()
  }

  /**
   * 在 turn/end 后按压力决定是否启动后台候选。只读会话，不等待模型；已有候选/在途/低于 L2 时跳过。
   * @param session - 已结束回合的会话。
   * @param snapshot - 当前 ACC 快照（用于总量/档位/方法）。
   * @param anchor - 当前路由采样。
   * @returns 本次启动或已存在的后台 Promise；未启动为 `null`。
   */
  maybeStart(session: Session, snapshot: AccSnapshot, anchor: AccAnchor | null): Promise<void> | null {
    if (!this.enabled || anchor === null) return null
    if (snapshot.plan.method !== 'normal' || (snapshot.plan.tier !== 'L2' && snapshot.plan.tier !== 'L3')) return null
    const sessionId = String(session.header.id)
    const running = this.pending.get(sessionId)
    if (running !== undefined) return running.promise
    if (this.drafts.has(sessionId)) return null
    const captured = this.captures.get(sessionId)
    if (captured === undefined) return null
    const { options } = captured
    if (options.provider !== anchor.provider || options.model !== anchor.model) return null
    let finalAssistant: GenerateOptions['messages'][number] | undefined
    for (const event of session.snapshotEvents()) {
      if (event.type === 'assistant/message') finalAssistant = event.data.message
    }
    if (finalAssistant === undefined) return null
    const controller = new AbortController()
    const baseSeq = session.seq
    const maxTokens = warmHandoffMaxTokens(snapshot, this.maxTokens)
    const request = buildWarmRequest(options, finalAssistant, controller.signal, maxTokens)
    const promise = (async () => {
      try {
        const collected = await collectWarmDraftOutcome(this.deps.stream(request), controller.signal)
        if (collected.text === null || controller.signal.aborted || !this.enabled) {
          this.recordOutcome(sessionId, maxTokens, collected.outcome.reason === 'ok'
            ? { ...collected.outcome, reason: controller.signal.aborted ? 'aborted' : 'non-stop' }
            : collected.outcome)
          return
        }
        if (this.pending.get(sessionId)?.controller !== controller) {
          this.recordOutcome(sessionId, maxTokens, { ...collected.outcome, reason: 'aborted' })
          return
        }
        const now = this.deps.now?.() ?? Date.now()
        this.drafts.set(sessionId, {
          id: `warm-${++this.counter}`,
          summary: collected.text,
          chars: collected.text.length,
          baseSeq,
          createdAt: now,
          provider: options.provider,
          model: options.model,
        })
        this.recordOutcome(sessionId, maxTokens, collected.outcome)
      } catch (error: unknown) {
        if (!controller.signal.aborted) {
          this.recordOutcome(sessionId, maxTokens, { reason: 'error', finishKind: null, textChars: 0, outputTokens: null, reasoningTokens: null })
          this.deps.warn?.(`active-compression: background warm handoff failed: ${error instanceof Error ? error.message : String(error)}`)
        } else {
          this.recordOutcome(sessionId, maxTokens, { reason: 'aborted', finishKind: null, textChars: 0, outputTokens: null, reasoningTokens: null })
        }
      } finally {
        if (this.pending.get(sessionId)?.controller === controller) this.pending.delete(sessionId)
      }
    })()
    this.pending.set(sessionId, { controller, promise })
    return promise
  }

  /**
   * 查询当前会话可用候选（不消费）；关闭、过期、路由变化返回 null。
   * @param session - 当前会话。
   * @param anchor - 当前路由采样；提供时要求与生成路由一致。
   * @returns 候选或 null。
   */
  peek(session: Session, anchor?: AccAnchor | null): WarmHandoffDraft | null {
    if (!this.enabled) return null
    const sessionId = String(session.header.id)
    const draft = this.drafts.get(sessionId)
    if (draft === undefined) return null
    const now = this.deps.now?.() ?? Date.now()
    if (now - draft.createdAt > this.ttlMs) {
      this.drafts.delete(sessionId)
      return null
    }
    if (anchor === null) return null
    if (anchor !== undefined && (draft.provider !== anchor.provider || draft.model !== anchor.model)) return null
    return draft
  }

  /** 丢弃指定会话的候选；不取消在途请求。 */
  discard(sessionId: string): void { this.drafts.delete(sessionId) }

  /** 仅当 id 匹配时消费候选；返回是否删除。 */
  consume(sessionId: string, id: string): boolean {
    if (this.drafts.get(sessionId)?.id !== id) return false
    this.drafts.delete(sessionId)
    return true
  }

  /** 供测试等待所有已启动后台任务（不启动新任务）。 */
  async drain(): Promise<void> {
    await Promise.all([...this.pending.values()].map(entry => entry.promise))
  }

  /** 插件销毁：中止所有后台流并清空内存。 */
  dispose(): void {
    this.enabled = false
    for (const entry of this.pending.values()) entry.controller.abort()
    this.pending.clear()
    this.captures.clear()
    this.drafts.clear()
  }
}
