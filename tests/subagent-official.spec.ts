/**
 * 子代理压缩归还 DSH 官方逻辑：主会话继续走 ACC，子代理走官方 `compaction-basic`（auto: true）
 * 的压力/溢出恢复与所属 preset 的 `toolResultPruner`，且互不双压、随 ACC 卸载清理。
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { BasicCompactionEngine, type BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { CONTEXT_WINDOW_EXCEEDED_CODE, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import type { Config } from '../src/config.ts'
import { runtimeOf } from '../src/runtime.ts'
import * as acc from '../src/index.ts'
import { bulk, mountAcc, textReply, toolReply, userMessage, WindowAdapter } from './support.ts'

/** 主会话 ACC 线设得很高（fixed）：ACC 保持激活（有工具/提示），但在压力测试里从不触发压缩。 */
const QUIET_ACC: Config = {
  l1Unit: 'fixed',
  l2Unit: 'fixed',
  l3Unit: 'fixed',
  targetUnit: 'fixed',
  minCompressUnit: 'fixed',
  summaryBudgetMaxUnit: 'fixed',
  tailTokensUnit: 'fixed',
  l1: 500_000,
  l2: 600_000,
  l3: 700_000,
  target: 10_000,
  minCompress: 10,
  summaryBudgetMax: 4_000,
  tailTurns: 1,
  tailTokens: 100,
  tailUserMessages: 0,
}

/** 官方压力测试基础预算：在 32K 窗口下预留充足摘要空间、保留较少的近期引用。 */
const PRESSURE_BASE: Partial<BasicCompactionConfig> = {
  headroomTokens: 2_000,
  maxTokens: 1_024,
}

const WINDOW_32K = 32_000

const echo = defineTool({
  name: 'echo',
  description: 'Echoes its text back.',
  parameters: { text: { type: 'string', required: true } },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  async execute(args) {
    return args.text
  },
})

function summaryEvents(session: Session) {
  return session.snapshotEvents().filter(event => event.type === 'compaction/summary')
}

function checkpointCount(session: Session): number {
  return session.deriveMessages().filter(message => message.source.kind === 'compact-checkpoint').length
}

function hintCount(session: Session): number {
  return session.snapshotEvents()
    .filter(event => event.type === 'user/message' && event.data.source.kind === 'acc-hint').length
}

function toolNames(options: GenerateOptions): string[] {
  return (options.tools ?? []).map(tool => tool.name)
}

function overflowChunks(): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'finish', reason: { kind: 'error', failure: { message: 'prompt is too long', code: CONTEXT_WINDOW_EXCEEDED_CODE } } },
  ]
}

function makeRouterScript(seen: GenerateOptions[], summaryRequests: GenerateOptions[]) {
  return (options: GenerateOptions): StreamChunk[] => {
    if (options.purpose === 'compaction') {
      summaryRequests.push(options)
      return textReply('OFFICIAL_SUBAGENT_SUMMARY')(options)
    }
    seen.push(options)
    return textReply('ok')(options)
  }
}

function scriptArray(script: (options: GenerateOptions) => StreamChunk[], length = 300) {
  return Array.from({ length }, () => script)
}

async function makeSubagent(ctx: Context, id: string): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId: brandString<SessionId>(id),
    agentOptions: { provider: 'acc-test', model: 'acc-mock' },
    meta: { origin: 'subagent' },
  })
  return handle.agent
}

describe('subagent official compaction handoff', () => {
  it('keeps main sessions on ACC while subagents compact at official pressure with no ACC surface', async () => {
    const seen: GenerateOptions[] = []
    const summaryRequests: GenerateOptions[] = []
    const h = await mountAcc(scriptArray(makeRouterScript(seen, summaryRequests)), {
      config: QUIET_ACC,
      contextWindow: WINDOW_32K,
      compaction: { ...PRESSURE_BASE, thresholdRatio: 0.5 }, // threshold ≈ 16K tokens
    })
    const sub = await makeSubagent(h.ctx, 'sub-pressure')

    // 低于官方阈值（3K tokens << 16K）：不触发官方压缩。
    for (let i = 0; i < 3; i++) await h.say(sub, bulk(`SMALL_${i} `, 1_000))
    expect(summaryEvents(sub.session)).toHaveLength(0)
    expect(summaryRequests).toHaveLength(0)

    // 用多轮已应答中等消息积累越过 16K 阈值：跨线后下一轮 pre-step 由官方引擎压缩。
    for (let i = 0; i < 10 && summaryEvents(sub.session).length === 0; i++) {
      await h.say(sub, bulk(`GROW_${i} `, 2_000))
    }
    expect(summaryEvents(sub.session).length).toBeGreaterThanOrEqual(1)
    expect(checkpointCount(sub.session)).toBeGreaterThanOrEqual(1)
    expect(summaryRequests.length).toBeGreaterThanOrEqual(1)

    // 子代理没有任何 ACC 面：无 ACC 工具、无 acc-hint、无 ACC summary 块。
    const subTurnRequests = seen.filter(options => options.sessionId === sub.session.id)
    expect(subTurnRequests.length).toBeGreaterThan(0)
    for (const request of subTurnRequests) {
      expect(toolNames(request)).not.toContain('context_status')
      expect(toolNames(request)).not.toContain('compress_context')
    }
    expect(hintCount(sub.session)).toBe(0)
    expect(sub.session.deriveMessages().some(message => message.source.kind === 'acc-summary')).toBe(false)

    // 主会话同样积累超过 16K 的官方阈值，也只受 ACC 管理：官方不压主会话，ACC 工具照常可见。
    const main = await h.agent('main-pressure')
    for (let i = 0; i < 10; i++) await h.say(main, bulk(`MAIN_GROW_${i} `, 2_000))
    expect(summaryEvents(main.session)).toHaveLength(0)
    expect(checkpointCount(main.session)).toBe(0)
    const mainTurnRequests = seen.filter(options => options.sessionId === main.session.id)
    expect(mainTurnRequests.length).toBeGreaterThanOrEqual(10)
    expect(toolNames(mainTurnRequests.at(-1)!)).toEqual(expect.arrayContaining(['context_status', 'compress_context']))
  })

  it('uses the owning preset threshold without cross-preset or main-session leakage', async () => {
    const seen: GenerateOptions[] = []
    const summaryRequests: GenerateOptions[] = []
    const bySession = new Map<string, BasicCompactionEngine>()
    let engineA: BasicCompactionEngine | undefined
    let engineB: BasicCompactionEngine | undefined
    let prunerA: ToolResultPruner | undefined
    let prunerB: ToolResultPruner | undefined

    const h = await mountAcc(scriptArray(makeRouterScript(seen, summaryRequests)), {
      config: QUIET_ACC,
      contextWindow: WINDOW_32K,
      compaction: { ...PRESSURE_BASE, thresholdRatio: 0.99 },
      before: async (ctx) => {
        ctx.tools.register(echo)
        const isoA = ctx.isolate('compaction').isolate('toolResultPruner')
        const isoB = ctx.isolate('compaction').isolate('toolResultPruner')
        await isoA.plugin(ToolResultPruner, { thresholdChars: 600, headChars: 80, tailChars: 80 })
        await isoB.plugin(ToolResultPruner, { thresholdChars: 600, headChars: 80, tailChars: 80 })
        prunerA = isoA.get('toolResultPruner')
        prunerB = isoB.get('toolResultPruner')
        await isoA.plugin(BasicCompactionEngine, { ...PRESSURE_BASE, auto: false, thresholdRatio: 0.2 }) // threshold ≈ 6.4K
        await isoB.plugin(BasicCompactionEngine, { ...PRESSURE_BASE, auto: false, thresholdRatio: 0.9 }) // threshold ≈ 28.8K
        // 注意：await ctx.plugin(...) 解析的是 Fiber；preset 的 serviceFor 必须返回服务实例本身。
        engineA = isoA.get('compaction') as BasicCompactionEngine
        engineB = isoB.get('compaction') as BasicCompactionEngine
        ctx.provide('agentPresets', {
          serviceFor(agent: Agent, name: string) {
            if (name !== 'compaction') return undefined
            return bySession.get(String(agent.session.id)) ?? ctx.get('compaction')
          },
        } as never)
      },
    })

    const subA = await makeSubagent(h.ctx, 'sub-a')
    const subB = await makeSubagent(h.ctx, 'sub-b')
    bySession.set(String(subA.session.id), engineA!)
    bySession.set(String(subB.session.id), engineB!)

    const pruneASpy = vi.spyOn(prunerA!, 'pruneSession')
    const pruneBSpy = vi.spyOn(prunerB!, 'pruneSession')

    // 两个子代理跑同体量文本（约 10.8K tokens）：超过 A 的 6.4K 阈值，远低于 B 的 28.8K 阈值。
    const mainA = await h.agent('main-a')
    bySession.set(String(mainA.session.id), engineA!)
    for (let i = 0; i < 6; i++) {
      await h.say(subA, bulk(`A_TEXT_${i} `, 1_800))
      await h.say(subB, bulk(`B_TEXT_${i} `, 1_800))
    }
    for (let i = 0; i < 6; i++) await h.say(mainA, bulk(`MAIN_A_${i} `, 1_800))

    // 子代理 A 使用自己的 preset A 官方引擎：阈值更低 -> 已压；本 preset 的 pruner 收到 A 的 session。
    expect(summaryEvents(subA.session).length).toBeGreaterThanOrEqual(1)
    expect(pruneASpy.mock.calls.some(call => call[0].id === subA.session.id)).toBe(true)

    // 子代理 B 属于 preset B（阈值高）：同体量没有被 A 的引擎误压，也没有调用 B 的 pruner。
    expect(summaryEvents(subB.session)).toHaveLength(0)
    expect(pruneBSpy.mock.calls.some(call => call[0].id === subB.session.id)).toBe(false)

    // 主会话（同属 preset A，历史量也超过 A 阈值）不被子代理引擎压缩、不调用 pruner。
    expect(summaryEvents(mainA.session)).toHaveLength(0)
    expect(pruneASpy.mock.calls.some(call => call[0].id === mainA.session.id)).toBe(false)
  })

  it('connects the owning preset isolated toolResultPruner to prune oversized tool results', async () => {
    let engineA: BasicCompactionEngine | undefined
    let prunerA: ToolResultPruner | undefined
    const h = await mountAcc(Array.from({ length: 300 }, () => (options: GenerateOptions) => {
      if (options.purpose === 'compaction') return textReply('PRUNE_SUMMARY')(options)
      if (options.messages.at(-1)?.role === 'tool') return textReply('tool-done')(options)
      const index = options.messages.filter(message => message.role === 'user').length
      return toolReply(`call-prune-${index}`, 'echo', { text: `OUT_${index}_${'Y'.repeat(5_000)}` })(options)
    }), {
      config: QUIET_ACC,
      contextWindow: WINDOW_32K,
      before: async (ctx) => {
        ctx.tools.register(echo)
        const iso = ctx.isolate('compaction').isolate('toolResultPruner')
        await iso.plugin(ToolResultPruner, { thresholdChars: 300, headChars: 50, tailChars: 50 })
        prunerA = iso.get('toolResultPruner')
        await iso.plugin(BasicCompactionEngine, {
          ...PRESSURE_BASE,
          auto: false,
          thresholdRatio: 0.05,
          retainRatio: 0.02,
        })
        engineA = iso.get('compaction') as BasicCompactionEngine
        ctx.provide('agentPresets', {
          serviceFor(agent: Agent, name: string) {
            return name === 'compaction' && String(agent.session.id) === 'sub-prune' ? engineA : ctx.get('compaction')
          },
        } as never)
      },
    })
    expect(prunerA).toBeDefined()
    expect(engineA).toBeDefined()
    const pruneSpy = vi.spyOn(prunerA!, 'pruneSession')

    const sub = await makeSubagent(h.ctx, 'sub-prune')
    for (let i = 0; i < 6; i++) await h.say(sub, `please call tool round ${i}`)

    expect(pruneSpy.mock.calls.some(call => call[0].id === sub.session.id)).toBe(true)
    // 模型无关裁剪在日志里留下 compaction/prune 事件，证明 preset 隔离的 pruner 真正裁剪了子代理 surface。
    const pruneEvents = sub.session.snapshotEvents().filter(event => event.type === 'compaction/prune')
    expect(pruneEvents.length).toBeGreaterThan(0)
  })

  it('recovers subagent context-window overflow with official compaction and retry, not ACC fallback', async () => {
    const seen: GenerateOptions[] = []
    const summaryRequests: GenerateOptions[] = []
    let overflowSub = false
    let overflowMain = false
    let subId = ''
    let mainId = ''

    const router = (options: GenerateOptions): StreamChunk[] => {
      if (options.purpose === 'compaction') {
        summaryRequests.push(options)
        return textReply('OFFICIAL_OVERFLOW_SUMMARY')(options)
      }
      seen.push(options)
      if (String(options.sessionId) === subId && overflowSub) {
        overflowSub = false
        return overflowChunks()
      }
      if (String(options.sessionId) === mainId && overflowMain) {
        overflowMain = false
        return overflowChunks()
      }
      return textReply('reply-ok')(options)
    }

    const h = await mountAcc(scriptArray(router), {
      config: QUIET_ACC,
      contextWindow: 8_000,
      // thresholdRatio 0.99：压力压缩不触发，本用例只验证溢出恢复分支。
      compaction: { thresholdRatio: 0.99, headroomTokens: 1, retainRatio: 0.02, maxOverflowRetries: 2 },
    })
    const sub = await makeSubagent(h.ctx, 'sub-overflow')
    subId = String(sub.session.id)
    const main = await h.agent('main-overflow')
    mainId = String(main.session.id)

    for (let i = 0; i < 4; i++) {
      await h.say(sub, bulk(`SUB_TURN_${i} `, 300))
      await h.say(main, bulk(`MAIN_TURN_${i} `, 300))
    }
    expect(summaryEvents(sub.session)).toHaveLength(0)
    expect(summaryEvents(main.session)).toHaveLength(0)

    // 子代理溢出：官方引擎压出 checkpoint 并返回 retry，重发后拿到 reply-ok 正常完成本轮。
    overflowSub = true
    await h.say(sub, 'overflow now on subagent')
    expect(summaryEvents(sub.session).length).toBeGreaterThanOrEqual(1)
    expect(checkpointCount(sub.session)).toBeGreaterThanOrEqual(1)
    const subAssistants = sub.session.deriveMessages().filter(message => message.role === 'assistant')
    expect(subAssistants.at(-1)?.content.some(block => block.type === 'text' && block.text === 'reply-ok')).toBe(true)
    expect(runtimeOf(sub.session).fallback).toBe(false)

    // 主会话溢出：官方子代理引擎不介入（main 无 compaction/summary），仍由 ACC 溢出兜底标记接管。
    overflowMain = true
    await h.say(main, 'overflow now on main')
    expect(summaryEvents(main.session)).toHaveLength(0)
    const mainRuntime = runtimeOf(main.session)
    expect(mainRuntime.overflowed || mainRuntime.fallback).toBe(true)
  })

  it('does not attach a second subagent engine when preset official compaction already has auto: true', async () => {
    const seen: GenerateOptions[] = []
    const summaryRequests: GenerateOptions[] = []
    const h = await mountAcc(scriptArray(makeRouterScript(seen, summaryRequests)), {
      config: QUIET_ACC,
      contextWindow: WINDOW_32K,
      compaction: { ...PRESSURE_BASE, auto: true, thresholdRatio: 0.5 }, // threshold ≈ 16K
    })
    // 只有 preset 原生那一台 auto:true 引擎；ACC 不应为子代理再挂第二台。
    const countAutoTrueEngines = (): number => {
      let count = 0
      for (const key of Object.getOwnPropertySymbols(h.ctx.reflect.store)) {
        const impl = h.ctx.reflect.store[key]
        if (impl?.name === 'compaction' && impl.value instanceof BasicCompactionEngine && impl.value.config.auto === true) count += 1
      }
      return count
    }
    expect(countAutoTrueEngines()).toBe(1)
    const sub = await makeSubagent(h.ctx, 'sub-auto-preset')
    // 多轮 2K 已应答文本积累越过 16K 阈值：preset 原生 auto:true 引擎压一次，摘要只跑一次（无重复引擎双压）。
    for (let i = 0; i < 15 && summaryEvents(sub.session).length === 0; i++) {
      await h.say(sub, bulk(`GROW_${i} `, 2_000))
    }
    expect(countAutoTrueEngines()).toBe(1)
    expect(summaryRequests).toHaveLength(1)
    expect(summaryEvents(sub.session)).toHaveLength(1)
  })

  it('attaches to multiple auto:false preset engines without conflicts and cleans everything on ACC dispose', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(TokenMeter)
    ctx.llm.registerAdapter(['acc-test'], new WindowAdapter(scriptArray(textReply('ok')), 8_000))

    const iso1 = ctx.isolate('compaction')
    const iso2 = ctx.isolate('compaction')
    const p1 = await iso1.plugin(BasicCompactionEngine, { auto: false, thresholdRatio: 0.3 })
    const p2 = await iso2.plugin(BasicCompactionEngine, { auto: false, thresholdRatio: 0.4 })
    const rootP = await ctx.plugin(BasicCompactionEngine, { auto: false, thresholdRatio: 0.5 })

    const errorSpy = vi.spyOn(ctx.logger, 'error')
    const accFiber = await ctx.plugin(acc, { ...QUIET_ACC })

    expect(p1.config.auto).toBe(false)
    expect(p2.config.auto).toBe(false)
    expect(rootP.config.auto).toBe(false)
    expect(errorSpy.mock.calls.filter(call => String(call[0]).includes('active-compression: failed to attach'))).toHaveLength(0)

    const countNativeSubEngines = (): number => {
      let count = 0
      for (const key of Object.getOwnPropertySymbols(ctx.reflect.store)) {
        const impl = ctx.reflect.store[key]
        if (impl?.name === 'compaction' && impl.value instanceof BasicCompactionEngine && impl.value.config.auto === true) count += 1
      }
      return count
    }
    expect(countNativeSubEngines()).toBe(3)

    // 卸载 ACC 插件 Fiber 后：所有为子代理挂的官方自动压缩引擎全部销毁、不残留。
    await accFiber.dispose()
    expect(countNativeSubEngines()).toBe(0)
  })
})
