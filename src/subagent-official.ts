/**
 * 把子代理的压缩管理归还给 DSH 官方逻辑。
 *
 * ACC 接管的 preset 把官方 `compaction-basic` 设为 `auto: false` 并关掉 `/compact`，
 * 而 ACC 自身的 `ownsSession` 又排除 `origin === 'subagent'`。由于子代理通常与父会话共用
 * 同一个 preset generation（同一个 `compaction-basic` 实例），不能直接打开 preset 的 `auto`。
 *
 * 本模块为每个被 ACC 关闭自动压缩的官方引擎（`auto: false`）配套一个独立的官方
 * `BasicCompactionEngine`（`auto: true`，沿用该 preset 引擎的官方参数与隔离的 `toolResultPruner`），
 * 并把它注册的 4 个官方自动压缩监听器过滤为只响应 `origin === 'subagent'` 的事件：
 * - 子代理：走官方 step pressure、model-switch pressure、context-overflow 恢复重试与 pruner。
 * - 主会话：这些监听器一律 `next()` 放行，仍只由 ACC 管理，绝不双压。
 * - preset 自身 `auto: true`（未交 ACC 接管）时：不配套额外引擎，由 preset 原生引擎负责，防双压。
 *
 * @module
 */

import { Context, symbols, type Fiber } from '@deepseek-ai/cordis'
import { BasicCompactionEngine, type BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'

type SubagentNativePlugin = new (ctx: Context, config?: BasicCompactionConfig) => BasicCompactionEngine

interface SubagentNativeEntry {
  readonly fiber: Fiber & PromiseLike<Fiber>
}

const WATERFALL_EVENTS: ReadonlySet<string> = new Set(['agent/pre-step', 'agent/request-error'])

/**
 * 跳过某条事件：waterfall 事件必须调用末尾的 `next()` 把流程交还给后续监听者与原始动作，
 * 普通事件（`session/event`、`agent/status`）返回 undefined。
 */
function skipEvent(event: string | symbol, args: unknown[]): unknown {
  if (typeof event === 'string' && WATERFALL_EVENTS.has(event)) {
    const next = args[args.length - 1]
    if (typeof next === 'function') return (next as () => unknown)()
  }
  return undefined
}

/** 从官方 4 类监听器的事件参数里提取会话；非会话事件返回 undefined。 */
function sessionFromArgs(event: string | symbol, args: unknown[]): { header?: { origin?: string } } | undefined {
  if (event === 'session/event') {
    return args[0] as { header?: { origin?: string } } | undefined
  }
  return (args[0] as { agent?: { session?: { header?: { origin?: string } } } } | undefined)?.agent?.session
}

/** 读取官方引擎实例上的 Service 上下文（TS protected，运行时公开字段）。 */
function contextOfEngine(engine: BasicCompactionEngine): Context | undefined {
  return (engine as unknown as { ctx?: Context }).ctx
}

/**
 * 安装子代理官方压缩接管。
 * @param ctx - ACC 插件上下文；所有子代理引擎 Fiber 与监听器都挂在其生命周期下，ACC 卸载时自动清理。
 */
export async function installSubagentOfficialCompaction(
  ctx: Context,
): Promise<void> {
  const entries = new Map<BasicCompactionEngine, SubagentNativeEntry>()
  const ownEngines = new WeakSet<BasicCompactionEngine>()
  let disposed = false

  /** 从根 store 枚举当前仍存活的、被 ACC 关闭自动压缩的 preset 官方引擎。 */
  function collectManagedPresetEngines(): BasicCompactionEngine[] {
    const store = ctx.reflect.store
    const found: BasicCompactionEngine[] = []
    for (const key of Object.getOwnPropertySymbols(store)) {
      const impl = store[key]
      if (impl?.name !== 'compaction') continue
      const value = impl.value
      if (!(value instanceof BasicCompactionEngine)) continue
      if (ownEngines.has(value) || value.config.auto !== false) continue
      found.push(unwrapService(value) as BasicCompactionEngine)
    }
    return found
  }

  function mountOne(presetEngine: BasicCompactionEngine): SubagentNativeEntry {
    // 只新建隔离的 `compaction` 标签，避免占用 preset 或根上的 `compaction` 服务槽；
    // `toolResultPruner` 标签沿用该 preset 引擎上下文中的标签，使 `ctx.get('toolResultPruner')` 找到本 preset 的裁剪器。
    const presetCtx = contextOfEngine(presetEngine)
    const prunerLabel = presetCtx?.[Context.isolate]?.toolResultPruner ?? Symbol('acc-subagent-no-pruner')
    const base = ctx.isolate('compaction').isolate('toolResultPruner', prunerLabel)
    const EngineClass = makeSubagentEngineClass(ctx, presetEngine)
    const raw = presetEngine.config
    const nativeConfig: BasicCompactionConfig = {
      ...raw,
      modelPolicies: raw.modelPolicies.map(policy => ({ ...policy })),
      auto: true,
    }
    const fiber = base.plugin(EngineClass, nativeConfig)
    entries.set(presetEngine, { fiber })
    return { fiber }
  }

  async function runSync(): Promise<void> {
    if (disposed) return
    const live = collectManagedPresetEngines()
    const liveSet = new Set(live)

    // preset 引擎卸载（store 中移除）后，对应的子代理官方引擎一并销毁。
    for (const [presetEngine, entry] of [...entries]) {
      if (liveSet.has(presetEngine)) continue
      entries.delete(presetEngine)
      try {
        await Promise.resolve(entry.fiber.dispose())
      } catch (error: unknown) {
        ctx.logger.warn(`active-compression: failed to dispose subagent native compaction fiber: ${String(error)}`)
      }
    }

    const toMount = live.filter(presetEngine => !entries.has(presetEngine))
    if (toMount.length === 0) return

    // 同步先全部占位并启动 Fiber，再统一 await 激活，保证并发 sync 不会重复挂载。
    const started = toMount.map(presetEngine => ({ presetEngine, ...mountOne(presetEngine) }))
    await Promise.all(started.map(async ({ presetEngine, fiber }) => {
      try {
        await fiber
        if (disposed) return
        const own = fiber.ctx.get('compaction')
        if (own instanceof BasicCompactionEngine) ownEngines.add(own)
        ctx.logger.info(
          `active-compression: subagent native compaction attached `
          + `(preset thresholdRatio=${presetEngine.config.thresholdRatio}, auto=true)`,
        )
      } catch (error: unknown) {
        entries.delete(presetEngine)
        ctx.logger.error(
          `active-compression: failed to attach subagent native compaction: `
          + `${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
        )
      }
    }))
  }

  // 串行化同步任务，避免 `internal/service` 与 `agent/created` 并发触发重复挂载/误删刚挂载的条目。
  let chain: Promise<void> = Promise.resolve()
  const enqueueSync = (): Promise<void> => {
    const run = chain.then(runSync, runSync)
    chain = run.catch((error: unknown) => {
      ctx.logger.error(
        `active-compression: subagent native compaction sync failed: `
        + `${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      )
    })
    return run
  }

  ctx.on('internal/service', (name: string) => {
    if (name === 'compaction') void enqueueSync()
  }, { global: true })

  // `agent/created` 是 serial 事件：等待子代理引擎激活后再放行子代理首个 step，消除首步竞态。
  ctx.on('agent/created', async ({ agent }) => {
    if (agent.session.header.origin !== 'subagent') return
    await enqueueSync()
  })

  ctx.effect(() => () => {
    disposed = true
    const pending = [...entries.values()].map(entry => Promise.resolve(entry.fiber.dispose()).catch(() => undefined))
    entries.clear()
    return Promise.all(pending).then(() => undefined)
  })

  await enqueueSync()
}

/**
 * 解包 Cordis `getTraceable` 服务代理。
 * `Service` 带 `symbols.tracker`，每次 `ctx.get()` 都会新建一个包装代理，
 * 而 `reflect.store[key].value` 保存的是原始实例；做归属同一性比较前必须解到原始实例。
 */
function unwrapService(value: unknown): unknown {
  let current = value
  for (let depth = 0; depth < 8 && current !== null && (typeof current === 'object' || typeof current === 'function'); depth++) {
    const original = (current as Record<symbol, unknown>)[symbols.original]
    if (!original || original === current) break
    current = original
  }
  return current
}

/** 与 ACC `compactionEngineFor` 相同的作用域引擎解析规则，用于把子代理限定到所属 preset 的引擎。 */
function engineForAgent(rootCtx: Context, agent: unknown): unknown {
  const sessionAgent = agent as { readonly session?: unknown } | undefined
  if (sessionAgent?.session === undefined) return undefined
  // `agentPresets.serviceFor` 按 agent 的 preset 挂载解析隔离的 `compaction` 服务。
  const service = rootCtx.get('agentPresets')?.serviceFor(sessionAgent as never, 'compaction')
    ?? rootCtx.get('compaction')
  return unwrapService(service)
}

/** 构造绑定当前安装实例的官方引擎子类（继承官方 `inject` 与 `Config` schema）。 */
function makeSubagentEngineClass(
  rootCtx: Context,
  presetEngine: BasicCompactionEngine,
): SubagentNativePlugin {
  return class SubagentNativeCompactionEngine extends BasicCompactionEngine {
    constructor(ctx: Context, config: BasicCompactionConfig = {}) {
      // `ctx` 是子 Fiber 的真实上下文；先捕获真实的 `ctx.on`，再用 own `on` 属性包装，
      // 使官方 `_registerAutomaticCompaction` 注册的监听器只服务本 preset 的子代理会话。
      const realOn = ctx.on.bind(ctx) as Context['on']
      const wrappedOn = ((event: string | symbol, listener: (...args: unknown[]) => unknown, options?: unknown) => {
        const gated = function (this: unknown, ...args: unknown[]): unknown {
          if (sessionFromArgs(event, args)?.header?.origin !== 'subagent') {
            return skipEvent(event, args)
          }
          if (event !== 'session/event') {
            // 多个 preset 同时被 ACC 接管时，各子代理只能由自己 preset 的引擎处理，避免跨 preset 重复压缩/错用 pruner。
            const agent = (args[0] as { agent?: unknown } | undefined)?.agent
            if (engineForAgent(rootCtx, agent) !== presetEngine) return skipEvent(event, args)
          }
          // `'session/event'` 的载荷是 `(session, event)`，没有 agent；官方监听器只按会话幂等清理溢出重试计数，
          // 多个引擎各自清理自己的计数表不会触发压缩，因此无需也无法按 `engineForAgent` 过滤。
          return Reflect.apply(listener, this, args)
        }
        return (realOn as (...callArgs: unknown[]) => unknown)(event, gated, options)
      }) as unknown as Context['on']
      const engineCtx = ctx.extend({ on: wrappedOn })
      super(engineCtx, { ...config, auto: true })
    }
  } as unknown as SubagentNativePlugin
}
