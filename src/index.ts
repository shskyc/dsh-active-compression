/**
 * ACC 双区增量压缩：模型自己决定压哪些历史块，宿主把它们折成位于前缀的摘要节点。
 *
 * 一次压缩只从"最后一个摘要之后"的活跃区摘块，摘要落在第一个被整体移除的节点位置；
 * 它之前的内容从此不再变化，压缩区因此逐轮扩大且始终命中缓存前缀。
 *
 * @module dsh-active-compression
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { CONTEXT_WINDOW_EXCEEDED_CODE, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ToolStep } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { Config, liveConfigReader } from './config.ts'
import { imageClampPolicyOf, installImageRequestClamp } from './image-clamp.ts'
import {
  captureShellTerminalValue,
  offloadPendingIngressResults,
  type ShellTerminalValue,
} from './ingress.ts'
import { ACC_ARCHIVE_PROMPT_ADDENDUM, ACC_CONTEXT_BUDGET_PROMPT } from './prompt.ts'
import { anchorOf, createPricing, currentRoute } from './measure.ts'
import { AccPricingStore } from './pricing-store.ts'
import { accCompressProjection } from './projection.ts'
import { accFoldProjectionDefinition } from './rebuild.ts'
import { AccCompactionRemote } from './remote.ts'
import { installSubagentOfficialCompaction } from './subagent-official.ts'
import {
  ACC_FALLBACK_COOLDOWN_STEPS,
  ACC_MAX_FORCED_FAILURES,
  planNotices,
  recordCompletedStep,
  runtimeOf,
  takeSnapshot,
  type AccRuntime,
} from './runtime.ts'
import type { AccFoldState } from './rebuild.ts'
import { concurrentCompressReason, createAccTools } from './tools.ts'

export const name = 'active-compression'
export const inject = ['sessions', 'agents', 'tools', 'tokenMeter', 'sessionProjections', 'systemPrompt']

export { AccCompactionError, type AccErrorCode } from './error.ts'
export { AccCompactionRemote } from './remote.ts'
export type * from './types.ts'
export { Config }

/**
 * 会话是否在 ACC 面上：子代理没有 ACC 面，其余主会话由所属 preset 的接管状态决定。
 * @param session - 待判定的会话。
 * @returns 是否在 ACC 面上。
 */
function ownsSession(session: Session): boolean {
  return session.header.origin !== 'subagent'
}

/**
 * 查找指定 agent 所属作用域的 `BasicCompactionEngine` 实例。
 * Web 端各 preset 在隔离作用域内挂载各自压缩引擎；根级组合回退到 `ctx.compaction`。
 */
function compactionEngineFor(ctx: Context, agent: Agent): BasicCompactionEngine | undefined {
  const engine = ctx.get('agentPresets')?.serviceFor(agent, 'compaction') ?? ctx.get('compaction')
  return engine instanceof BasicCompactionEngine ? engine : undefined
}

/**
 * 判断某个 agent 是否满足激活 ACC 的前置条件（不含直接工具可见性探测）：
 * 归属当前配置面、所属作用域的 `compaction-basic` 已关闭 `auto`，且未同时可见 `/compact` 命令。
 */
function isSessionScopeEligible(ctx: Context, agent: Agent): boolean {
  if (!ownsSession(agent.session)) return false
  const engine = compactionEngineFor(ctx, agent)
  if (engine === undefined || engine.config.auto) return false
  if (ctx.get('commands')?.find(agent, 'compact') !== undefined) return false
  return true
}

/**
 * 检查当前请求系列是否已有工具历史增量更新，或本步冻结工具集相对持久请求头发生了增删；
 * 若是，则不能在 `agent/pre-step` 做 `surfaceOp: replace`，避免推进 `contentGeneration` 引发
 * `request/header.reason = 'series'` 破坏 `in-history` `developer/message (tool-registry)` 缓存前缀。
 */
function hasPendingOrActiveToolHistoryUpdates(session: Session, stepTools: ToolStep): boolean {
  if (session.toolHistory().updates.length > 0) return true
  const baselineTools = session.requestHeader()?.tools
  if (baselineTools === undefined) return false
  const prevNames = new Set(baselineTools.map(tool => tool.name))
  const nextNames = new Set(stepTools.declarations.map(tool => tool.name))
  if (prevNames.size !== nextNames.size) return true
  for (const name of nextNames) {
    if (!prevNames.has(name)) return true
  }
  return false
}

/**
 * 判断当前 `pre-step` 是否为会真实发起模型请求的活跃步骤：
 * 排除空首步与空收尾（无决策消息且无待续工具结果），保留普通工具续步。
 */
function hasActiveStepInput(
  payload: { turn: number; step: number; messages: readonly unknown[] },
  decision: { messages: readonly unknown[] },
  fold: AccFoldState,
): boolean {
  if (decision.messages.length > 0) return true
  if (payload.step <= 1) return false
  if (payload.messages.length > 0) return false
  const lastLive = fold.nodes.findLast(node => !node.empty)
  return lastLive !== undefined
    && lastLive.role === 'tool'
    && lastLive.turn === payload.turn
    && lastLive.step === payload.step - 1
}

/**
 * 写坏的会话只报一次错，避免每个请求重复刷日志。
 * @param ctx - 插件上下文。
 * @param runtime - 会话运行态。
 * @param reason - 停用原因。
 */
function reportDisabled(ctx: Context, runtime: AccRuntime, reason: string): void {
  if (runtime.reported) return
  runtime.reported = true
  ctx.logger.error(`active-compression: ${reason}`)
}

/**
 * ACC 插件入口。
 * @param ctx - 插件上下文。
 * @param config - 部署配置；volatile 字段以引用包装传入，通过按需读取保持热更新。
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const readResolved = liveConfigReader(config)
  const initial = readResolved()
  await installSubagentOfficialCompaction(ctx)
  if (initial.imageCompression) {
    ctx.inject(['attachments'], (child) => {
      installImageRequestClamp(child, imageClampPolicyOf(initial))
    })
  }
  const pricingStore = new AccPricingStore({
    getSource: readResolved,
    ...(initial.pricingDshHome === undefined ? {} : { dshHome: initial.pricingDshHome }),
    logger: ctx.logger,
  })
  ctx.effect(() => () => { pricingStore.dispose() }, 'active-compression: pricing store')
  // 插件挂载即从本地缓存预热定价，不依赖 typert 是否存在即可在 pre-step 估算回本步数。
  pricingStore.warmUp()
  ctx.sessions.registerMessageProjection(accCompressProjection)
  const fold = await ctx.sessionProjections.register(accFoldProjectionDefinition)

  /** 会话的 ACC 是否已停用：压缩写入组写坏了。 */
  function isDisabled(session: Session): boolean {
    return fold.stateOf(session).broken
  }
  const accTools = createAccTools({
    fold,
    get config() { return readResolved() },
    getPricingLookup: () => pricingStore.peekLookup(),
  })
  const agentTools = new AgentToolRegistry()
  for (const tool of accTools) agentTools.register(tool)
  ctx.tools.include(agentTools)
  const coreToolNames = ['context_status', 'compress_context']
  const archiveToolNames = ['context_status', 'compress_context', 'recall_archived_tool']
  const exposedTools = new WeakMap<Agent, readonly string[]>()
  const latestToolStep = new WeakMap<Agent, ToolStep>()
  const pendingShellTerminal = new WeakMap<Session, Map<string, ShellTerminalValue>>()
  const shellTerminalsBySession = new WeakMap<Session, Map<SessionSeq, ShellTerminalValue>>()
  const unreachableOverflowRetries = new WeakMap<Agent, number>()
  const pendingNoticeCommit = new WeakMap<Session, {
    readonly remainingIds: Set<string>
    readonly commit: () => void
  }>()

  /**
   * 探测目标 agent 的根工具注册表与限制策略是否允许直接调用 `compress_context` 与 `context_status`。
   * 这样 PTC 根注册表（仅暴露 `run_code`）与被 `tools.restrict` 屏蔽的会话自动让位给原生压缩。
   */
  function supportsDirectAccTools(agent: Agent): boolean {
    const prev = exposedTools.get(agent) ?? []
    const needsProbe = !prev.includes('compress_context') || !prev.includes('context_status')
    if (needsProbe) agentTools.set(agent, coreToolNames)
    try {
      return ctx.tools.get('compress_context', agent) !== undefined
        && ctx.tools.get('context_status', agent) !== undefined
    } catch {
      return false
    } finally {
      if (needsProbe) agentTools.set(agent, prev)
    }
  }

  /** 判断某个 agent 是否同时满足作用域前置条件与直接工具可达性。 */
  function isEligible(agent: Agent): boolean {
    return isSessionScopeEligible(ctx, agent) && supportsDirectAccTools(agent)
  }

  /**
   * 作用域原本由 ACC 接管（`compaction-basic` 已设 `auto: false` 且无 `/compact`），但当前 agent
   * 因 PTC 根或 `tools.restrict` 无法直接调用 ACC 工具时，需要由 ACC 代为接力触发原生压缩与溢出恢复。
   */
  function needsNativeAutoRelay(agent: Agent): boolean {
    return isSessionScopeEligible(ctx, agent) && !supportsDirectAccTools(agent)
  }

  // 与 OMP 一致：ACC 会话的系统提示带上主动压缩规则；非 ACC 会话返回空串，不贡献文本。
  // 放在 fold 与工具资格闭包之后，避免异步注册窗口内同步渲染触发 TDZ。
  ctx.systemPrompt.section({
    name: 'acc:context-budget',
    order: 8900,
    text: ({ agent, toolStep }) => {
      // 在资格判定之前捕获本步冻结的 ToolStep，供后续 pre-step 校验 recall_archived_tool 与工具历史。
      if (agent !== undefined) {
        if (toolStep !== undefined) latestToolStep.set(agent, toolStep)
        else latestToolStep.delete(agent)
      }
      if (agent === undefined || !isEligible(agent)) return ''
      const showArchiveAddendum = readResolved().losslessToolArchive || fold.stateOf(agent.session).archivedSeqs.length > 0
      return showArchiveAddendum
        ? `${ACC_CONTEXT_BUDGET_PROMPT}${ACC_ARCHIVE_PROMPT_ADDENDUM}`
        : ACC_CONTEXT_BUDGET_PROMPT
    },
  })
  ctx.inject(['typert'], (child) => {
    child.plugin(AccCompactionRemote, { readConfig: readResolved, pricingStore })
  })

  /** 按当前资格与归档开关把 ACC 工具从该 Agent 的工具集里加上或撤下；已有归档的会话保留回取工具防死链。 */
  function syncAgentTools(agent: Agent): void {
    const next = !isEligible(agent) || isDisabled(agent.session)
      ? []
      : (readResolved().losslessToolArchive || fold.stateOf(agent.session).archivedSeqs.length > 0
          ? archiveToolNames
          : coreToolNames)
    exposedTools.set(agent, next)
    agentTools.set(agent, next)
  }
  const syncAllAgentTools = (): void => {
    for (const agent of ctx.agents.list()) syncAgentTools(agent)
  }
  syncAllAgentTools()
  ctx.on('agent/created', ({ agent }) => { syncAgentTools(agent) })
  ctx.on('tools/change', syncAllAgentTools)
  // /compact 的注册与卸载只发布 commands/change，错过它会让工具停留在旧资格上。
  ctx.on('commands/change', syncAllAgentTools)

  // 强制轮只放行单独调用的 compress_context；任何轮次都禁止 compress_context 与其他工具并发或嵌套调用。
  // guard 在审批之后检查，人工批准绕不过。
  ctx.tools.guard((exec) => {
    const agent = exec.agent
    if (agent === undefined || !isEligible(agent) || isDisabled(agent.session)) return undefined
    if (exec.name === 'compress_context') {
      const reason = concurrentCompressReason(exec, agent.session)
      return reason === undefined
        ? undefined
        : { reason, info: { name: 'AccCompactionError', code: 'ACC_CONCURRENT_COMPRESS' } }
    }
    const runtime = runtimeOf(agent.session)
    if (!runtime.forced) return undefined
    return {
      reason: 'Level-3 forced round: only compress_context is allowed on this step (context_status is unavailable). Call compress_context now with keep (bN short ids from the supplied manifest above) and a summary covering every block you are not keeping.',
      info: { name: 'AccCompactionError', code: 'ACC_FORCED_ROUND' },
    }
  })

  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') unreachableOverflowRetries.delete(agent)
  })

  ctx.on('session/event', (session, event) => {
    const agent = ctx.agents.get(session.header.id)
    if (agent !== undefined) syncAgentTools(agent)
    if (!ownsSession(session)) return
    if (event.type === 'user/message') {
      const pending = pendingNoticeCommit.get(session)
      if (pending !== undefined) {
        if (pending.remainingIds.size > 0) {
          if (event.data.source.kind === 'acc-hint') {
            pending.remainingIds.delete(event.data.id)
            if (pending.remainingIds.size === 0) {
              pendingNoticeCommit.delete(session)
              pending.commit()
            }
          }
        } else {
          pendingNoticeCommit.delete(session)
          pending.commit()
        }
      }
      return
    }
    if (event.type === 'request/header' || event.type === 'request/context' || event.type === 'assistant/attempt') {
      const pending = pendingNoticeCommit.get(session)
      if (pending !== undefined && pending.remainingIds.size === 0) {
        pendingNoticeCommit.delete(session)
        pending.commit()
      }
      return
    }
    if (event.type === 'step/end' || event.type === 'turn/end') {
      pendingNoticeCommit.delete(session)
      return
    }
    if (event.type === 'tool/result') {
      const pendingMap = pendingShellTerminal.get(session)
      const callId = event.data.message.toolCallId
      const captured = pendingMap?.get(callId)
      if (captured !== undefined) {
        pendingMap!.delete(callId)
        let bySeq = shellTerminalsBySession.get(session)
        if (bySeq === undefined) {
          bySeq = new Map()
          shellTerminalsBySession.set(session, bySeq)
        }
        bySeq.set(event.seq, captured)
      }
      return
    }
    if (event.type === 'assistant/message') {
      const pending = pendingNoticeCommit.get(session)
      if (pending !== undefined && pending.remainingIds.size === 0) {
        pendingNoticeCommit.delete(session)
        pending.commit()
      }
      const runtime = runtimeOf(session)
      runtime.anchor = anchorOf(event, session, createPricing(event.data.message.source.model))
      if (!event.data.interrupted) {
        recordCompletedStep(runtime, event.data.turn, event.data.step)
      }
      if (agent !== undefined) unreachableOverflowRetries.delete(agent)
      pendingShellTerminal.delete(session)
      shellTerminalsBySession.delete(session)
    }
  })

  ctx.on('tools/result', (exec, finalResult) => {
    if (exec.parent !== undefined || exec.agent === undefined) return
    const shellValue = captureShellTerminalValue(exec.name, finalResult)
    if (shellValue === undefined) return
    const session = exec.agent.session
    let map = pendingShellTerminal.get(session)
    if (map === undefined) {
      map = new Map()
      pendingShellTerminal.set(session, map)
    }
    map.set(String(exec.callId), shellValue)
  })

  ctx.on('agent/request-error', async (payload, next) => {
    if (payload.failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || payload.signal.aborted) return next()
    if (isEligible(payload.agent)) {
      // 真实溢出后不再往已超窗上下文里注入强制清单；下一个 step 前的原生兜底负责压缩。
      const runtime = runtimeOf(payload.agent.session)
      runtime.overflowed = true
      runtime.forced = false
      runtime.fallback = true
      runtime.fallbackSteps = 0
      return next()
    }
    if (!needsNativeAutoRelay(payload.agent)) return next()
    const engine = compactionEngineFor(ctx, payload.agent)
    if (engine === undefined) return next()
    const routed = payload.agent.session.requestHeader()?.config
    if (routed === undefined || routed.provider.length === 0 || routed.model.length === 0) return next()
    const modelOverride = engine.config.modelPolicies.find(
      policy => policy.provider === routed.provider && policy.model === routed.model,
    )
    const maxOverflowRetries = modelOverride?.maxOverflowRetries ?? engine.config.maxOverflowRetries
    const retries = unreachableOverflowRetries.get(payload.agent) ?? 0
    if (retries >= maxOverflowRetries) return next()
    const generation = payload.agent.session.surface.replaceGeneration
    try {
      await engine.compactIfNeeded(payload.agent, 'context-overflow', payload.signal)
    } catch (error: unknown) {
      if (!payload.signal.aborted && payload.agent.session.surface.replaceGeneration > generation) {
        unreachableOverflowRetries.set(payload.agent, retries + 1)
        return { kind: 'retry' }
      }
      const detail = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`active-compression: native overflow relay failed for session ${payload.agent.session.header.id}: ${detail}`)
      return next()
    }
    if (!payload.signal.aborted && payload.agent.session.surface.replaceGeneration > generation) {
      unreachableOverflowRetries.set(payload.agent, retries + 1)
      return { kind: 'retry' }
    }
    return next()
  })

  /**
   * 原生兜底：fallback 期间由每个 pre-step 驱动，交给 compaction-basic 判断是否需要压缩。
   * 返回 null 时若尚未发生真实溢出且处于后续冷却步，则累加 fallbackSteps，达到冷却步数后退出 fallback 以避免参考窗口上限导致长期锁死在原生阈值以下；成功后清空所有状态恢复 ACC。
   * @param agent - 目标 agent。
   * @param signal - 当前 step 的取消信号。
   * @param countCooldown - 是否将本次未压入冷却步数（刚进入 fallback 的那一步不计）。
   */
  async function runNativeFallback(agent: Agent, signal: AbortSignal, countCooldown: boolean): Promise<void> {
    const engine = compactionEngineFor(ctx, agent)
    /* v8 ignore next -- isAccEligible already verified the presence of BasicCompactionEngine */
    if (engine === undefined) return
    const session = agent.session
    const runtime = runtimeOf(session)
    try {
      const trigger = runtime.overflowed ? 'context-overflow' : 'pressure'
      const result = await engine.compactIfNeeded(agent, trigger, signal)
      if (result === null) {
        if (countCooldown && !runtime.overflowed) {
          runtime.fallbackSteps += 1
          if (runtime.fallbackSteps >= ACC_FALLBACK_COOLDOWN_STEPS) {
            runtime.fallback = false
            runtime.fallbackSteps = 0
            runtime.failures = 0
            runtime.forced = false
            runtime.ultimatumShown = false
          }
        }
        return
      }
      runtime.fallback = false
      runtime.fallbackSteps = 0
      runtime.failures = 0
      runtime.overflowed = false
      runtime.forced = false
      runtime.ultimatumShown = false
      runtime.pendingNativeReset = true
    } catch (error: unknown) {
      if (signal.aborted) return
      /* v8 ignore next -- unreachable String() arm: compaction throws Error instances */
      const detail = error instanceof Error ? error.message : String(error)
      // 与底座一致：一次失败只是本步没压成，下一步继续试；只有写坏的会话才停用 ACC。
      ctx.logger.warn(`active-compression: native fallback failed for session ${session.header.id}: ${detail}; staying in fallback`)
    }
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    const agent = payload.agent
    const session = agent.session
    const stepTools = latestToolStep.get(agent)
    latestToolStep.delete(agent)
    if (decision.kind !== 'enter' || payload.signal.aborted) return decision
    if (needsNativeAutoRelay(agent)) {
      syncAgentTools(agent)
      const runtime = runtimeOf(session)
      runtime.forced = false
      runtime.ultimatumShown = false
      runtime.failures = 0
      const engine = compactionEngineFor(ctx, agent)
      if (engine !== undefined) {
        try {
          await engine.compactIfNeeded(agent, 'pressure', payload.signal)
        } catch (error: unknown) {
          if (payload.signal.aborted) return decision
          const detail = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`active-compression: native relay compaction failed for session ${session.header.id}: ${detail}`)
        }
      }
      return decision
    }
    if (!isEligible(agent)) return decision
    syncAgentTools(agent)
    let state = fold.stateOf(session)
    const runtime = runtimeOf(session)
    if (state.broken) {
      reportDisabled(ctx, runtime, `session ${session.header.id} has an incomplete compression write group; ACC tools and hints are disabled for it`)
      return decision
    }
    if (!hasActiveStepInput(payload, decision, state)) return decision
    const stepKey = `${payload.turn}:${payload.step}`
    if (runtime.lastPreStepKey === stepKey) return decision
    pendingNoticeCommit.delete(session)

    // fallback 期间暂停 ACC 提示，由原生压缩在每个 step 前判断是否该压。
    if (runtime.fallback) {
      await runNativeFallback(agent, payload.signal, true)
      if (runtime.fallback) return decision
      state = fold.stateOf(session)
    }

    const currentConfig = readResolved()
    const liveRecallTool = ctx.tools.get('recall_archived_tool', agent)
    // 同时校验本步冻结 ToolStep 已声明 recall_archived_tool、当前仍可执行，且不存在历史工具更新以免触发 series 破坏缓存前缀。
    if (
      currentConfig.losslessToolArchive
      && currentConfig.ingressOffloadTokens > 0
      && liveRecallTool !== undefined
      && stepTools !== undefined
      && stepTools.declares(liveRecallTool)
      && !hasPendingOrActiveToolHistoryUpdates(session, stepTools)
    ) {
      const offloaded = offloadPendingIngressResults({
        session,
        getFold: () => fold.stateOf(session),
        minTokens: currentConfig.ingressOffloadTokens,
        model: payload.modelSelection?.model ?? currentRoute(session)?.model ?? agent.options.model,
        shellTerminals: shellTerminalsBySession.get(session),
        logger: ctx.logger,
      })
      if (offloaded > 0) {
        state = fold.stateOf(session)
        syncAgentTools(agent)
      }
    }

    // 先拿本轮快照：强制轮状态先在局部变量推演，待本步消息确认落盘后随 plan.commit() 统一提交。
    let snapshotForced = runtime.forced
    const activePricing = createPricing(payload.modelSelection?.model)
    const incomingTokens = decision.messages.reduce((sum, message) => sum + activePricing.message(message), 0)
    const snapshotOptions = {
      pricingLookup: pricingStore.peekLookup(),
      incomingTokens,
    }
    let snapshot = takeSnapshot(session, state, currentConfig, runtime.anchor, payload.modelSelection, snapshotForced, snapshotOptions)
    const belowActivation = snapshot.plan.tier === 'none'
    let nextForced = belowActivation ? false : runtime.forced
    let nextFailures = belowActivation ? 0 : runtime.failures
    let nextUltimatumShown = belowActivation ? false : runtime.ultimatumShown
    let nextCompressedThisStep = runtime.compressedThisStep

    if (nextCompressedThisStep) {
      nextCompressedThisStep = false
      nextFailures = 0
      nextForced = false
      nextUltimatumShown = false
    } else if (nextForced) {
      nextFailures += 1
      if (nextFailures >= ACC_MAX_FORCED_FAILURES) {
        runtime.failures = nextFailures
        runtime.forced = false
        runtime.fallback = true
        runtime.fallbackSteps = 0
        runtime.ultimatumShown = false
        await runNativeFallback(agent, payload.signal, false)
        if (payload.signal.aborted || runtime.fallback) return decision
        state = fold.stateOf(session)
        nextForced = false
        nextFailures = 0
        nextUltimatumShown = false
        snapshotForced = false
        snapshot = takeSnapshot(session, state, currentConfig, runtime.anchor, payload.modelSelection, false, snapshotOptions)
      }
    } else if (nextUltimatumShown) {
      nextForced = true
    }

    if (nextForced !== snapshotForced) {
      // forced 标记刚翻转：清单要按实际渲染的头部重新计价。
      snapshotForced = nextForced
      snapshot = takeSnapshot(session, state, currentConfig, runtime.anchor, payload.modelSelection, snapshotForced, snapshotOptions)
    }

    if (nextForced && snapshot.manifest.numbers.length === 0 && snapshot.view.zoneTokens === 0) {
      // 强制轮没有可列的清单、也没有旧摘要可供强压并入：怎么写摘要都会被拒，直接交给原生兜底。
      runtime.failures = nextFailures
      runtime.forced = false
      runtime.fallback = true
      runtime.fallbackSteps = 0
      runtime.ultimatumShown = false
      await runNativeFallback(agent, payload.signal, false)
      if (payload.signal.aborted || runtime.fallback) return decision
      state = fold.stateOf(session)
      nextForced = false
      nextFailures = 0
      nextUltimatumShown = false
      snapshotForced = false
      snapshot = takeSnapshot(session, state, currentConfig, runtime.anchor, payload.modelSelection, false, snapshotOptions)
    }

    if (payload.signal.aborted) return decision
    const plan = planNotices(snapshot, runtime, {
      stepKey,
      forcedState: {
        forced: nextForced,
        failures: nextFailures,
        ultimatumShown: nextUltimatumShown,
        compressedThisStep: nextCompressedThisStep,
      },
    })
    if (plan.texts.length === 0) {
      pendingNoticeCommit.set(session, { remainingIds: new Set(), commit: plan.commit })
      return decision
    }
    // 提示排在决定里的全部消息之后，由 agent 循环统一落盘：确认全部落盘后才提交提醒状态。
    const hints = plan.texts.map(text => createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'acc-hint' },
    }))
    pendingNoticeCommit.set(session, { remainingIds: new Set(hints.map(hint => hint.id)), commit: plan.commit })
    return { ...decision, messages: [...decision.messages, ...hints] }
  }, { prepend: true })
}
