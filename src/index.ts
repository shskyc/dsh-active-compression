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
import type { Session } from '@deepseek-ai/dsh-session'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { Config, liveConfigReader } from './config.ts'
import { registerAccDockRoutes } from './dock-host.ts'
import { imageClampPolicyOf, installImageRequestClamp } from './image-clamp.ts'
import { ACC_CONTEXT_BUDGET_PROMPT } from './prompt.ts'
import { anchorOf } from './measure.ts'
import { accCompressProjection } from './projection.ts'
import { accFoldProjectionDefinition } from './rebuild.ts'
import { AccCompactionRemote } from './remote.ts'
import {
  ACC_MAX_FORCED_FAILURES,
  cancelForcedBelowActivation,
  decideNotices,
  runtimeOf,
  takeSnapshot,
  type AccRuntime,
} from './runtime.ts'
import { concurrentCompressReason, createAccTools } from './tools.ts'
import { observeFreshShadow } from './fresh-shadow.ts'
import { WarmHandoffManager } from './warm-handoff.ts'
import { externalizeToolText } from './ingest-host.ts'
import { openTombstoneStore } from './tombstone.ts'

/** 摄取外置不处理的工具：读/写/编辑原始内容必须保真，ACC 与宿主控制工具亦不外置。 */
export const INGEST_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  'context_status', 'compress_context', 'read_archived_tool', 'search_archived_tools', 'read_archived_image',
  'memory_search', 'memory_read_scene', 'conversation_search', 'skill',
  'read', 'read_file', 'view', 'fs_read', 'str_replace_editor', 'write', 'edit', 'todo_write', 'job_kill', 'job_list',
])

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
 * 判断某个 agent 是否满足激活 ACC 的前置条件：
 * 归属当前配置面、所属作用域的 `compaction-basic` 已关闭 `auto`，且未同时可见 `/compact` 命令。
 * 未切换 Preset 的会话会自动让位给原生压缩，避免与 `compaction-basic` 或 `/compact` 冲突。
 */
function isAccEligible(ctx: Context, agent: Agent): boolean {
  if (!ownsSession(agent.session)) return false
  const engine = compactionEngineFor(ctx, agent)
  if (engine === undefined || engine.config.auto) return false
  if (ctx.get('commands')?.find(agent, 'compact') !== undefined) return false
  return true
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
 * @param config - 部署配置；volatile 字段以引用包装传入，这里一次性解包。
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  // Volatile settings are reference wrappers supplied by Cordis/Loader. Keep the
  // original config object and resolve on demand so saving a setting (archive,
  // thresholds) takes effect without restarting DSH.
  const readResolved = liveConfigReader(config)
  let resolved = readResolved()
  if (resolved.imageCompression) {
    ctx.inject(['attachments'], (child) => {
      installImageRequestClamp(child, imageClampPolicyOf(resolved))
    })
  }
  // 与 OMP 一致：ACC 会话的系统提示带上主动压缩规则；非 ACC 会话返回空串，不贡献文本。
  ctx.systemPrompt.section({
    name: 'acc:context-budget',
    order: 8900,
    text: ({ agent }) => agent !== undefined && isAccEligible(ctx, agent) ? ACC_CONTEXT_BUDGET_PROMPT : '',
  })
  ctx.sessions.registerMessageProjection(accCompressProjection)
  const fold = await ctx.sessionProjections.register(accFoldProjectionDefinition)
  ctx.inject(['typert'], (child) => { child.plugin(AccCompactionRemote) })

  /** 会话的 ACC 是否已停用：压缩写入组写坏了。 */
  function isDisabled(session: Session): boolean {
    return fold.stateOf(session).broken
  }
  const toolDeps = {
    fold,
    get config() { return readResolved() },
    warm: undefined as WarmHandoffManager | undefined,
  }
  let llmService: Context['llm'] | undefined
  ctx.inject(['llm'], (child) => { llmService = child.llm })
  const warm = new WarmHandoffManager({
    stream: (options) => {
      if (llmService === undefined) throw new Error('LLM service is not available for warm handoff')
      return llmService.stream(options)
    },
    warn: message => ctx.logger.warn(message),
  })
  warm.setEnabled(resolved.warmHandoff)
  toolDeps.warm = warm
  ctx.effect(() => () => { warm.dispose() }, 'active-compression: warm-handoff')
  ctx.on('llm/stream', (options, next) => {
    warm.setEnabled(readResolved().warmHandoff)
    return warm.observe(options, next)
  })
  const accTools = createAccTools(toolDeps)
  const agentTools = new AgentToolRegistry()
  for (const tool of accTools) agentTools.register(tool)
  ctx.tools.include(agentTools)
  const accToolNames = accTools.map(tool => tool.name)

  /** 按当前资格把两个 ACC 工具从该 Agent 的工具集里加上或撤下。 */
  function syncAgentTools(agent: Agent): void {
    agentTools.set(agent, isAccEligible(ctx, agent) && !isDisabled(agent.session) ? accToolNames : [])
  }
  const syncAllAgentTools = (): void => {
    for (const agent of ctx.agents.list()) syncAgentTools(agent)
  }
  syncAllAgentTools()
  ctx.on('agent/created', ({ agent }) => { syncAgentTools(agent) })
  ctx.on('tools/change', syncAllAgentTools)
  // /compact 的注册与卸载只发布 commands/change，错过它会让工具停留在旧资格上。
  ctx.on('commands/change', syncAllAgentTools)

  // compress_context 必须单独直接调用；强制轮只放行 compress_context。guard 在审批之后检查，人工批准绕不过。
  ctx.tools.guard((exec) => {
    const agent = exec.agent
    if (agent === undefined || !isAccEligible(ctx, agent)) return undefined
    const runtime = runtimeOf(agent.session)
    if (isDisabled(agent.session)) return undefined
    if (exec.name === 'compress_context') {
      const reason = concurrentCompressReason(exec, agent.session)
      if (reason === undefined) return undefined
      return { reason, info: { name: 'AccCompactionError', code: 'ACC_CONCURRENT_COMPRESS' } }
    }
    if (!runtime.forced) return undefined
    return {
      reason: 'Level-3 forced round: only compress_context is allowed on this step. Call compress_context now with keep (bN short ids from the manifest in the context_status return above) and a summary covering every block you are not keeping.',
      info: { name: 'AccCompactionError', code: 'ACC_FORCED_ROUND' },
    }
  })

  ctx.on('session/event', (session, event) => {
    const agent = ctx.agents.get(session.header.id)
    if (agent !== undefined) syncAgentTools(agent)
    if (!ownsSession(session)) return
    const current = readResolved()
    warm.setEnabled(current.warmHandoff)
    observeFreshShadow(session, event, current.freshShadow)
    if (event.type === 'assistant/message') runtimeOf(session).anchor = anchorOf(event, session)
    if (event.type === 'turn/end' && current.warmHandoff && agent !== undefined && isAccEligible(ctx, agent) && !isDisabled(session)) {
      const runtime = runtimeOf(session)
      const anchor = runtime.anchor
      if (anchor !== null) {
        const snapshot = takeSnapshot(session, fold.stateOf(session), current, anchor, { provider: anchor.provider, model: anchor.model })
        void warm.maybeStart(session, snapshot, anchor)
      }
    }
  })

  // 摄取时外置发生在工具刚返回、结果尚未落盘进入模型之前；只改这次新结果，不触碰旧前缀。
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept' || 'value' in decision) return decision
    const current = readResolved()
    const agent = exec.agent
    if (!current.ingestExternalize || exec.signal.aborted || agent === undefined || !isAccEligible(ctx, agent)) return decision
    if (INGEST_EXCLUDED_TOOLS.has(exec.name)) return decision
    const content = decision.content ?? result.content
    if (content.length !== 1) return decision
    const only = content[0] as { type?: unknown; text?: unknown } | undefined
    if (only?.type !== 'text' || typeof only.text !== 'string') return decision
    try {
      const externalized = externalizeToolText(openTombstoneStore(), {
        sessionId: agent.session.header.id,
        tool: exec.name,
        callId: String(exec.callId),
        raw: only.text,
        minChars: current.ingestMinChars,
        textMinChars: current.ingestTextMinChars,
      })
      if (externalized === null) return decision
      return { ...decision, content: [{ type: 'text' as const, text: externalized.pointer }] }
    } catch (error: unknown) {
      // 优化失败不能吞掉已执行成功的工具结果：账本失败时保留原内容放行。
      ctx.logger.warn(`active-compression: ingest externalization skipped for ${exec.name}: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  })

  ctx.on('agent/request-error', (payload, next) => {
    if (payload.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE && isAccEligible(ctx, payload.agent)) {
      // 真实溢出后不再往已超窗上下文里注入强制清单；下一个 step 前的原生兜底负责压缩。
      const runtime = runtimeOf(payload.agent.session)
      runtime.overflowed = true
      runtime.forced = false
      runtime.fallback = true
    }
    return next()
  })

  /**
   * 原生兜底：fallback 期间由每个 pre-step 驱动，交给 compaction-basic 判断是否需要压缩。
   * 返回 null 表示尚未到原生阈值，保持 fallback；成功后才恢复 ACC。
   * @param agent - 目标 agent。
   * @param signal - 当前 step 的取消信号。
   */
  async function runNativeFallback(agent: Agent, signal: AbortSignal): Promise<void> {
    const engine = compactionEngineFor(ctx, agent)
    /* v8 ignore next -- isAccEligible already verified the presence of BasicCompactionEngine */
    if (engine === undefined) return
    const session = agent.session
    const runtime = runtimeOf(session)
    try {
      const result = await engine.compactIfNeeded(agent, 'pressure', signal)
      if (result === null) return
      runtime.fallback = false
      runtime.failures = 0
      runtime.overflowed = false
      runtime.forced = false
      runtime.ultimatumShown = false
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
    if (decision.kind !== 'enter' || payload.signal.aborted || !isAccEligible(ctx, agent)) return decision
    let state = fold.stateOf(session)
    const runtime = runtimeOf(session)
    if (state.broken) {
      reportDisabled(ctx, runtime, `session ${session.header.id} has an incomplete compression write group; ACC tools and hints are disabled for it`)
      return decision
    }

    // fallback 期间暂停 ACC 提示，由原生压缩在每个 step 前判断是否该压。
    if (runtime.fallback) {
      await runNativeFallback(agent, payload.signal)
      if (runtime.fallback) return decision
      state = fold.stateOf(session)
    }

    // 先拿本轮快照：上下文一旦回落到激活线以下，不能再按 forced 的失败链计数。
    const current = readResolved()
    const snapshot = takeSnapshot(session, state, current, runtime.anchor, payload.modelSelection)
    cancelForcedBelowActivation(snapshot, runtime)

    if (runtime.compressedThisStep) {
      runtime.compressedThisStep = false
      runtime.failures = 0
      runtime.forced = false
      runtime.ultimatumShown = false
    } else if (runtime.forced) {
      runtime.failures += 1
      if (runtime.failures >= ACC_MAX_FORCED_FAILURES) {
        runtime.forced = false
        runtime.fallback = true
        runtime.ultimatumShown = false
        await runNativeFallback(agent, payload.signal)
        return decision
      }
    } else if (runtime.ultimatumShown) {
      runtime.forced = true
    }

    const texts = decideNotices(snapshot, runtime)
    if (texts.length === 0) return decision
    // 提示排在决定里的全部消息之后，由 agent 循环统一落盘：它出现在本轮真实用户输入之后。
    const hints = texts.map(text => createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'acc-hint' },
    }))
    return { ...decision, messages: [...decision.messages, ...hints] }
  }, { prepend: true })

  // Web-only enhancement: expose checkpoint metadata/actions for the composer dock.
  ctx.inject(['webServer'], (child) => {
    registerAccDockRoutes(child)
  })
}
