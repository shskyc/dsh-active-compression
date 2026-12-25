/**
 * 真实 agent 栈上的端到端行为：提示注入、强制轮守卫、后备压缩、缓存前缀、降级与日志重放。
 */

import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import * as commandCompact from '@deepseek-ai/dsh-command-compact'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { brandString } from '@deepseek-ai/dsh-brand'
import { toolPairingBalancedAfter } from '@deepseek-ai/dsh-compaction'
import { CONTEXT_WINDOW_EXCEEDED_CODE, type GenerateOptions, type Message, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import ApprovalService, { type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { defineTool, type PreToolDecision } from '@deepseek-ai/dsh-tools'
import { resolveConfig, type Config } from '../src/config.ts'
import { FORCED_COMPRESSION_INSTRUCTION, PENDING_STRONG_NOTE } from '../src/hint.ts'
import { ACC_CONTEXT_BUDGET_PROMPT } from '../src/prompt.ts'
import { ACC_COMPRESS_RECORD_TYPE, accCompressDataSchema, type AccCompressData } from '../src/projection.ts'
import { compressContext, decideNotices, freshManifest, runtimeOf, statusText, takeSnapshot, type AccSnapshot } from '../src/runtime.ts'
import {
  ROUTE,
  bulk,
  createSession,
  foldOf,
  mountAcc,
  resultText,
  textReply,
  toolReply,
  writeSystem,
  writeRoute,
  writeTurn,
} from './support.ts'

/**
 * 档位线只由各用例显式改写：`l1` 低到任何历史都激活，`l2` / `l3` 高到不会误入加压与通牒。
 * 实报用量按请求 JSON 估算，与本地计价相差几十 token，线间要留足余量。
 */
const ACTIVE: Config = {
  l1Unit: 'fixed',
  l2Unit: 'fixed',
  l3Unit: 'fixed',
  targetUnit: 'fixed',
  minCompressUnit: 'fixed',
  summaryBudgetMaxUnit: 'fixed',
  tailTokensUnit: 'fixed',
  l1: 0,
  l2: 100_000,
  l3: 200_000,
  target: 100_000,
  minCompress: 1,
  summaryBudgetMax: 8,
  tailTurns: 2,
  tailTokens: 20,
  tailUserMessages: 0,
}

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

/** 记录每次请求的探针；回复一段短文本。 */
function recorder(seen: GenerateOptions[]): (options: GenerateOptions) => StreamChunk[] {
  return (options) => {
    seen.push(options)
    return textReply('ok')(options)
  }
}

/** 让一次模型请求失败：后备压缩的摘要请求由此出错。 */
function failing(): StreamChunk[] {
  throw new Error('summary provider down')
}

/** 每条消息的文本；非文本块记成块类型。 */
function textsOf(messages: readonly Message[]): string[] {
  return messages.map(message => message.content.map(block => block.type === 'text' ? block.text : block.type).join(''))
}

/** 会话里全部提示消息的文本，按 surface 顺序。 */
function hintsOf(session: Session): string[] {
  return textsOf(session.deriveMessages().filter(message => message.role === 'user' && message.source.kind === 'acc-hint'))
}

/** 原始事件日志里曾注入过的全部 ACC 提示（包含压缩后已从 surface 清掉的提示）。 */
function emittedHintsOf(session: Session): string[] {
  return session.snapshotEvents()
    .filter(event => event.type === 'user/message' && event.data.source.kind === 'acc-hint')
    .map(event => event.type === 'user/message' ? event.data.content.map(block => block.type === 'text' ? block.text : '').join('') : '')
}

/** 某次请求携带的工具名。 */
function toolsOf(request: GenerateOptions | undefined): string[] {
  return (request?.tools ?? []).map(tool => tool.name)
}

/** 一次工具调用的结果：调用 id、写给模型的文本，以及出错时的错误码。 */
interface Call {
  callId: string
  text: string
  code: string | undefined
}

/** 会话里全部工具结果，按日志顺序。 */
function callsOf(session: Session): Call[] {
  const calls: Call[] = []
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'tool/result') continue
    calls.push({
      callId: event.data.message.toolCallId,
      text: resultText(event.data.message),
      code: event.data.error?.code,
    })
  }
  return calls
}

/** 会话里全部压缩声明，按日志顺序。 */
function compressionsOf(session: Session): AccCompressData[] {
  const declared: AccCompressData[] = []
  for (const event of session.snapshotEvents()) {
    const record = pluginRecordOf(event)
    if (record?.type === ACC_COMPRESS_RECORD_TYPE) declared.push(accCompressDataSchema.parse(record.data))
  }
  return declared
}

/** `compress_context` 返回的 JSON 里断言用到的字段。 */
const compressResult = z.object({
  ok: z.boolean(),
  method: z.string(),
  forced: z.boolean().optional(),
  compressed: z.object({ blocks: z.number() }),
  kept: z.object({ blocks: z.number() }),
}).loose()

/**
 * 在纯会话上以当前候选为清单做一次普通压缩。
 * @param session - 目标会话。
 * @param config - 插件配置。
 * @param summary - 摘要正文。
 * @returns 本次压缩声明的事件数据。
 */
function foldOnce(session: Session, config: Config, summary: string): AccCompressData {
  const fold = foldOf(session)
  const runtime = runtimeOf(session)
  const snapshot = takeSnapshot(session, fold, resolveConfig(config), null, ROUTE)
  runtime.manifest = freshManifest(snapshot)
  compressContext(session, fold, snapshot, runtime, [], summary, false)
  const declared = compressionsOf(session).at(-1)
  if (declared === undefined) throw new Error('fixture: the compression wrote no declaration')
  return declared
}

/**
 * 按给定配置为一个纯会话取快照。
 * @param session - 目标会话。
 * @param config - 插件配置。
 * @returns 当前快照。
 */
function snapshotOf(session: Session, config: Config): AccSnapshot {
  return takeSnapshot(session, foldOf(session), resolveConfig(config), null, ROUTE)
}

/** 排除提示与工具结果后的消息文本：被压的原文若还在，只可能出现在这里。 */
function bodyTextsOf(session: Session): string[] {
  return textsOf(session.deriveMessages().filter(message => message.role !== 'tool' && message.source.kind !== 'acc-hint'))
}

/** 日志里全部提示消息的文本，按日志顺序；不受 surface 后续替换的影响。 */
function loggedHints(session: Session): string[] {
  const hints: string[] = []
  for (const event of session.snapshotEvents()) {
    if (event.type === 'user/message' && event.data.source.kind === 'acc-hint') hints.push(textsOf([event.data])[0] ?? '')
  }
  return hints
}

describe('the model-driven chain', () => {
  it('folds the candidate window into a summary that later requests keep seeing', async () => {
    const seen: GenerateOptions[] = []
    const h = await mountAcc([
      recorder(seen), recorder(seen),
      toolReply('c1', 'context_status', {}),
      toolReply('c2', 'compress_context', { keep: [], summary: 'SUMMARY_MARKER: turn one folded.' }),
      recorder(seen),
    ], { config: ACTIVE })
    const agent = await h.agent('chain')
    await h.say(agent, bulk('PROMPT_A ', 320))
    await h.say(agent, bulk('PROMPT_B ', 320))
    await h.say(agent, bulk('PROMPT_C ', 320))

    const [status, compress] = callsOf(agent.session)
    expect(status?.code).toBeUndefined()
    expect(status?.text).toContain('tier=L1')
    expect(status?.text).toMatch(/^b\d+ \| \d+ \| /m)
    expect(compressResult.parse(JSON.parse(compress?.text ?? ''))).toMatchObject({ ok: true, method: 'normal', compressed: { blocks: 1 } })

    const texts = textsOf(agent.session.deriveMessages())
    expect(texts[1]).toContain('<acc-summary depth="1" method="normal"')
    expect(texts[1]).toContain('SUMMARY_MARKER')
    expect(bodyTextsOf(agent.session).join('\n')).not.toContain('PROMPT_A')
    expect(bodyTextsOf(agent.session).join('\n')).toContain('PROMPT_B')
    expect(JSON.stringify(seen.at(-1)?.messages)).not.toContain(`PROMPT_A ${'x'.repeat(200)}`)
    expect(compressionsOf(agent.session)).toMatchObject([{ depth: 1, method: 'normal', degradedAppend: false }])
  })

  it('keeps a chosen block verbatim and folds the rest of its entry', async () => {
    // tailTurns=1 时保护区停在 turn 2 的回复块，第一轮的 b3 才留在候选里。
    const h = await mountAcc([
      textReply('REPLY_MARKER'), textReply('r2'),
      toolReply('c1', 'context_status', {}),
      // 第一轮的短号：输入 b1，回复的文本块 b3。
      toolReply('c2', 'compress_context', { keep: ['b3'], summary: 'folded the input, kept the reply.' }),
      textReply('r3'),
    ], { config: Object.assign({}, ACTIVE, { tailTurns: 1 }) })
    const agent = await h.agent('keep')
    await h.say(agent, bulk('PROMPT_A ', 320))
    await h.say(agent, bulk('PROMPT_B ', 320))
    await h.say(agent, 'go')

    const [status, compress] = callsOf(agent.session)
    expect(status?.text).toContain('b3 |')
    expect(compressResult.parse(JSON.parse(compress?.text ?? ''))).toMatchObject({ ok: true, kept: { blocks: 1 }, compressed: { blocks: 2 } })
    const texts = textsOf(agent.session.deriveMessages())
    expect(texts[1]).toContain('folded the input, kept the reply.')
    expect(texts[2]).toBe('REPLY_MARKER')
    expect(bodyTextsOf(agent.session).join('\n')).not.toContain('PROMPT_A')
  })

  it('does not remind on L2 entry and injects the interior milestone once', async () => {
    // 常驻系统提示计入请求 token。用 12K 测试窗口（L2=1000、L3 上限 9600）：
    // 两个分界点约为 3867 与 6733；首轮刚过 L2 入口不提醒，随后跨过第一条只提醒一次，不进入 L3。
    const h = await mountAcc([textReply('r1'), textReply('r2'), textReply('r3'), textReply('r4')], {
      config: Object.assign({}, ACTIVE, { l2: 1, l3: 12_000, milestoneSteps: 2 }),
      contextWindow: 12_000,
    })
    const agent = await h.agent('milestones')
    await h.say(agent, bulk('PROMPT_A ', 3_000))
    await h.say(agent, bulk('PROMPT_B ', 1_000))
    await h.say(agent, 'small')
    await h.say(agent, 'small again')

    const hints = hintsOf(agent.session)
    expect(hints).toHaveLength(1)
    expect(hints[0]).toContain('milestone=1/2')
    expect(hints.join('\n')).not.toContain(FORCED_COMPRESSION_INSTRUCTION)
  })

  it('derives the pending-strong note without injecting anything on its own', () => {
    // 两轮普通压缩各留下一份摘要，合计越过窗口 40000 的 35% 限额（14000 token）；总量始终低于保险线。
    const session = createSession('pending')
    writeSystem(session)
    writeRoute(session, 40_000)
    const config: Config = Object.assign({}, ACTIVE, { tailTurns: 1, tailTokens: 100 })
    const runtime = runtimeOf(session)
    // 压缩总在下一轮里提交：当前轮受保护，候选是它之前的全部轮次。
    writeTurn(session, 1, { prompt: bulk('PROMPT_A ', 24_000), text: 'reply 1' })
    writeTurn(session, 2, { prompt: 'fold', text: 'reply 2' })
    foldOnce(session, config, bulk('S', 7_900))
    writeTurn(session, 3, { prompt: bulk('PROMPT_B ', 21_000), text: 'reply 3' })
    writeTurn(session, 4, { prompt: 'fold', text: 'reply 4' })
    // 第二次压缩之前压缩区只有一份摘要，在限额内；之后越过。
    expect(statusText(snapshotOf(session, config), runtime, false)).toContain('compress=normal')
    foldOnce(session, config, bulk('S', 6_900))
    const after = snapshotOf(session, config)
    const panel = statusText(after, runtime, false)
    expect(panel).toContain('compress=strong')
    expect(panel).toContain(PENDING_STRONG_NOTE)
    // 待强力是纯派生状态：不注入任何提示。
    expect(decideNotices(after, runtime, 5)).toEqual([])
  })
})

describe('escalation', () => {
  /** 四千 token 的历史越过 L3：通牒后的下一轮进入强制；压缩后的残余不会再次越线。 */
  const ESCALATE: Config = Object.assign({}, ACTIVE, { l2: 2, l3: 3 })

  it('escalates from the L3 ultimatum to a forced round where only compress_context runs', async () => {
    let approvals = 0
    const h = await mountAcc([
      textReply('r1'), textReply('r2'), textReply('r3'),
      toolReply('e1', 'echo', { text: 'ping' }),
      toolReply('c1', 'compress_context', { keep: [], summary: 'STRONG_SUMMARY_MARKER' }),
      toolReply('e2', 'echo', { text: 'pong' }),
      textReply('r4'),
    ], {
      config: ESCALATE,
      before: async (ctx) => {
        ctx.tools.register(echo)
        await ctx.plugin(ApprovalService)
        ctx.on('approval/request', () => {
          approvals += 1
          return Promise.resolve<ApprovalOutcome>('allowed-once')
        })
        ctx.on('tools/pre-execute', async (): Promise<PreToolDecision> => ({ kind: 'ask', reason: 'fixture asks for everything' }))
      },
    })
    const agent = await h.agent('forced')
    await h.say(agent, bulk('PROMPT_A ', 4_000))
    await h.say(agent, 'go')
    await h.say(agent, 'still here')
    await h.say(agent, 'now')

    const hints = emittedHintsOf(agent.session)
    // 原始日志中持久化提示：压缩前共 8 条（L3 通牒 2 条 + 3 个强制 step 各 2 条），
    // 强压成功后任务仍在 L2，后续正常回合再注入 2 条非强制提示。
    expect(hints).toHaveLength(10)
    expect(hints[0]).toContain('tier=L3')
    expect(hints[2]).toContain(FORCED_COMPRESSION_INSTRUCTION)
    expect(hints[3]).toMatch(/^\[context-status\] tier=/)
    expect(hints[4]).toContain(FORCED_COMPRESSION_INSTRUCTION)
    expect(hints[6]).toContain(FORCED_COMPRESSION_INSTRUCTION)
    expect(hints[8]).not.toContain(FORCED_COMPRESSION_INSTRUCTION)
    expect(hints[9]).not.toContain(FORCED_COMPRESSION_INSTRUCTION)
    // 压缩前 8 条 hint 全部在强压提交时清掉；surface 只保留压缩完成后新注入的 2 条。
    expect(hintsOf(agent.session)).toEqual(hints.slice(8))
    const [first, compress, second] = callsOf(agent.session)
    expect(first).toMatchObject({ callId: 'e1', code: 'ACC_FORCED_ROUND' })
    expect(first?.text).toContain('Level-3 forced round')
    expect(compressResult.parse(JSON.parse(compress?.text ?? ''))).toMatchObject({ ok: true, method: 'strong', forced: true })
    expect(second).toMatchObject({ callId: 'e2', code: undefined, text: 'pong' })
    // 三次 ask 都被批准；守卫在审批之后生效，强制轮里的第一次调用仍然被拒。
    expect(approvals).toBe(3)
    expect(compressionsOf(agent.session)).toMatchObject([{ method: 'strong', depth: 1 }])
  })

  it('cancels a pending forced round when the context has fallen back below L1', async () => {
    const seen: GenerateOptions[] = []
    const h = await mountAcc([recorder(seen), recorder(seen)], {
      config: Object.assign({}, ACTIVE, { l1: 50 }),
      compaction: { thresholdRatio: 0.99, headroomTokens: 1 },
    })
    const agent = await h.agent('forced-low')
    await h.say(agent, 'hello')
    const runtime = runtimeOf(agent.session)
    Object.assign(runtime, { forced: true, failures: 2, ultimatumShown: true })
    await h.say(agent, 'small again')

    expect(runtime).toMatchObject({ forced: false, failures: 0, ultimatumShown: false, fallback: false })
    expect(hintsOf(agent.session)).toEqual([])
    expect(toolsOf(seen.at(-1))).toEqual(expect.arrayContaining(['context_status', 'compress_context']))
    expect(seen).toHaveLength(2)
  })

  it('hands over to compaction-basic at idle once three forced rounds fail', async () => {
    const seen: GenerateOptions[] = []
    const h = await mountAcc([
      recorder(seen), recorder(seen), recorder(seen), recorder(seen), recorder(seen), recorder(seen),
      textReply('NATIVE_SUMMARY'), recorder(seen),
    ], {
      config: ESCALATE,
      compaction: { thresholdRatio: 0.2, headroomTokens: 1 },
    })
    const agent = await h.agent('fallback')
    await h.say(agent, bulk('PROMPT_A ', 4_000))
    for (const prompt of ['two', 'three', 'four', 'five', 'six']) await h.say(agent, prompt)
    await vi.waitFor(() => {
      expect(agent.session.deriveMessages().some(message => message.source.kind === 'compact-checkpoint')).toBe(true)
    })

    expect(loggedHints(agent.session).filter(text => text.startsWith('[compress-hint] tier=') && text.includes(FORCED_COMPRESSION_INSTRUCTION))).toHaveLength(3)
    // 六次对话请求之后，compaction-basic 的摘要请求走同一个 adapter 的下一条脚本。
    expect(seen).toHaveLength(6)
    // 后备成功后 ACC 继续工作：下一个请求仍带着两个工具。
    await h.say(agent, 'seven')
    expect(toolsOf(seen.at(-1))).toEqual(expect.arrayContaining(['context_status', 'compress_context']))
    expect(seen).toHaveLength(7)
  })

  it('hands over to native compaction after three failures even below L3', async () => {
    let compactionCalls = 0
    const script = (options: GenerateOptions): StreamChunk[] => {
      if (options.purpose === 'compaction') {
        compactionCalls += 1
        return textReply('NATIVE_SUMMARY')(options)
      }
      return textReply('ok')(options)
    }
    const h = await mountAcc(Array.from({ length: 20 }, () => script), {
      config: Object.assign({}, ACTIVE, { l2: 1, l3: 100 }),
      compaction: { thresholdRatio: 0.2, headroomTokens: 1, retainRatio: 0.001 },
      // 列图例、常驻 ACC 提示与归档说明都会抬高压缩后的基础占用；22K 窗口的 20% 压力线留出余量，
      // 同时仍低于压缩前带大段用户输入的请求总量，确保原生兜底确实被触发。
      contextWindow: 22_000,
    })
    const agent = await h.agent('fallback-low')
    await h.say(agent, bulk('PROMPT_A ', 2_000))
    runtimeOf(agent.session).forced = true
    for (const prompt of ['two', 'three', 'four']) await h.say(agent, prompt)

    await vi.waitFor(() => {
      expect(compactionCalls).toBeGreaterThan(0)
      expect(runtimeOf(agent.session).fallback).toBe(false)
    })
  })

  it('keeps fallback armed while native pressure stays below its threshold', async () => {
    const seen: GenerateOptions[] = []
    const h = await mountAcc(Array.from({ length: 12 }, () => recorder(seen)), {
      config: Object.assign({}, ACTIVE, { l2: 1, l3: 1 }),
      compaction: { thresholdRatio: 0.99, headroomTokens: 1, retainRatio: 0.001 },
    })
    const agent = await h.agent('fallback-low-native')
    await h.say(agent, bulk('PROMPT_A ', 1_000))
    runtimeOf(agent.session).forced = true
    for (const prompt of ['two', 'three', 'four']) await h.say(agent, prompt)

    await vi.waitFor(() => { expect(runtimeOf(agent.session).fallback).toBe(true) })
    const hints = hintsOf(agent.session).length
    await h.say(agent, 'still small')
    expect(runtimeOf(agent.session).fallback).toBe(true)
    expect(hintsOf(agent.session)).toHaveLength(hints)
  })

  it('keeps ACC armed while native fallback keeps failing', async () => {
    const seen: GenerateOptions[] = []
    // 对话请求照常回答；后备压缩的摘要请求一律失败。按用途而不是按位置选脚本，两种请求的交错顺序不影响断言。
    const script = (options: GenerateOptions): StreamChunk[] => {
      if (options.purpose === 'compaction') return failing()
      seen.push(options)
      return textReply('ok')(options)
    }
    const h = await mountAcc(Array.from({ length: 40 }, () => script), {
      config: ESCALATE,
      compaction: { thresholdRatio: 0.2, headroomTokens: 1, maxPressureFailures: 5 },
    })
    const warn = vi.spyOn(h.ctx.logger, 'warn')
    const fallbackWarnings = (): string[] => warn.mock.calls
      .map(call => String(call[0]))
      .filter(text => text.includes('active-compression: native fallback failed'))
    const agent = await h.agent('fallback-fail')
    await h.say(agent, bulk('PROMPT_A ', 4_000))
    for (const prompt of ['two', 'three', 'four', 'five', 'six']) await h.say(agent, prompt)
    expect(runtimeOf(agent.session).fallback).toBe(true)

    // ACC 自身不在 3 次失败停手：把底座的 maxPressureFailures 显式设为 5，验证跨过 ACC 的 3 次阈值后继续调引擎。
    for (let round = 0; round < 12 && fallbackWarnings().length < 5; round++) await h.say(agent, `retry ${round}`)
    await vi.waitFor(() => { expect(fallbackWarnings().length).toBeGreaterThanOrEqual(5) })
    expect(runtimeOf(agent.session).fallback).toBe(true)
    expect(toolsOf(seen.at(-1))).toEqual(expect.arrayContaining(['context_status', 'compress_context']))
    // fallback 期间不注入 ACC 提示：压缩权已经交给底座。
    expect(hintsOf(agent.session).filter(text => text.startsWith('[compress-hint] tier=') && text.includes(FORCED_COMPRESSION_INSTRUCTION))).toHaveLength(3)
  })

  it('hands over to native compaction on the next step after a provider overflow without injecting hints', async () => {
    const h = await mountAcc([
      textReply('first ok'),
      () => [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'finish', reason: { kind: 'error', failure: { message: 'prompt is too long', code: CONTEXT_WINDOW_EXCEEDED_CODE } } },
      ],
      textReply('FALLBACK_SUMMARY'),
      textReply('recovered'),
    ], {
      config: ACTIVE,
      compaction: { thresholdRatio: 0.2, headroomTokens: 1, retainRatio: 0.001 },
    })
    const agent = await h.agent('overflow')
    await h.say(agent, bulk('PROMPT_A ', 2_000))
    await h.say(agent, bulk('PROMPT_B ', 2_000))

    expect(hintsOf(agent.session)).toEqual([])
    expect(runtimeOf(agent.session)).toMatchObject({
      forced: false,
      fallback: true,
      overflowed: true,
    })
  })

})

describe('invariants', () => {
  it('keeps everything up to and including the first summary byte-identical across two normal compressions', () => {
    const session = createSession('prefix')
    writeSystem(session)
    for (const turn of [1, 2, 3, 4]) writeTurn(session, turn, { prompt: bulk(`PROMPT_${turn} `, 300), text: `reply ${turn}` })
    const config: Config = Object.assign({}, ACTIVE, { tailTurns: 1 })
    foldOnce(session, config, 'first summary')
    const afterFirst = session.deriveMessages()
    const cut = afterFirst.findIndex(message => message.source.kind === 'acc-summary') + 1

    writeTurn(session, 5, { prompt: bulk('PROMPT_5 ', 300), text: 'reply 5' })
    writeTurn(session, 6, { prompt: bulk('PROMPT_6 ', 300), text: 'reply 6' })
    const second = foldOnce(session, config, 'second summary')

    expect(compressionsOf(session)[0]?.hostSeq).not.toBe(second.hostSeq)
    expect(cut).toBeGreaterThan(1)
    expect(JSON.stringify(session.deriveMessages().slice(0, cut))).toBe(JSON.stringify(afterFirst.slice(0, cut)))
    expect(compressionsOf(session).map(data => data.depth)).toEqual([1, 2])
  })

  it('degrades loudly when the log ends inside a compression write group', async () => {
    const seen: GenerateOptions[] = []
    const h = await mountAcc([recorder(seen), recorder(seen), recorder(seen)], { config: ACTIVE })
    const error = vi.spyOn(h.ctx.logger, 'error')
    const agent = await h.agent('torn')
    await h.say(agent, bulk('PROMPT_A ', 320))
    expect(toolsOf(seen[0])).toEqual(expect.arrayContaining(['context_status', 'compress_context']))
    appendPluginRecord(agent.session, ACC_COMPRESS_RECORD_TYPE, accCompressDataSchema.parse({
      hostSeq: null, voidedRanges: [], stubbedResults: [], rewrites: [], compressedBlockIds: [], keepSeqs: [], method: 'normal', forced: false,
      degradedAppend: true, depth: 1, tokensBefore: 0, tokensAfter: 0, summaryTokens: 0, supersedes: [],
    }))
    await h.say(agent, 'again')
    await h.say(agent, 'once more')

    expect(toolsOf(seen.at(-1))).not.toContain('context_status')
    expect(toolsOf(seen.at(-1))).not.toContain('compress_context')
    expect(hintsOf(agent.session)).toEqual([])
    expect(error).toHaveBeenCalledOnce()
    expect(error.mock.calls[0]?.[0]).toContain('incomplete compression write group')
  })

  it('rebuilds the same view when the durable log is replayed into a fresh session', async () => {
    const h = await mountAcc([
      textReply('r1'), textReply('r2'),
      toolReply('c1', 'context_status', {}),
      toolReply('c2', 'compress_context', { keep: ['b3'], summary: 'FOLDED_INPUT.' }),
      textReply('r3'),
    ], { config: ACTIVE })
    const agent = await h.agent('replay')
    await h.say(agent, bulk('PROMPT_A ', 320))
    await h.say(agent, bulk('PROMPT_B ', 320))
    await h.say(agent, 'fold')

    const replayed = createSession('replay', agent.session.snapshotEvents(), agent.session.header)
    expect(foldOf(replayed)).toEqual(foldOf(agent.session))
    expect(textsOf(replayed.deriveMessages())).toEqual(textsOf(agent.session.deriveMessages()))
    // 重放之后短号继续单调：新写入的轮次在两边得到同一个短号。
    const turn = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    const next = (turn?.type === 'turn/end' ? turn.data.turn : 0) + 1
    // 日志重放会多一个 `session/end-seed` 标记，事件 seq 随之偏移；短号只取决于节点顺序与种类。
    writeTurn(agent.session, next, { prompt: 'after', text: 'replay reply' })
    writeTurn(replayed, next, { prompt: 'after', text: 'replay reply' })
    const numbering = (session: Session): string[] => foldOf(session).nodes.map(node => `${node.role}:${node.base}+${node.count}`)
    expect(numbering(replayed)).toEqual(numbering(agent.session))
  })

  it('fails fast below the activation line', async () => {
    const h = await mountAcc([
      toolReply('c1', 'context_status', {}),
      toolReply('c2', 'compress_context', { keep: [], summary: 'x' }),
    ], { config: { l1Unit: 'fixed', l2Unit: 'fixed', l3Unit: 'fixed', l1: 50, l2: 100_000, l3: 200_000 } })
    const agent = await h.agent('tiny')
    await h.say(agent, 'hello')

    expect(callsOf(agent.session)).toMatchObject([
      { callId: 'c1', code: 'ACC_CONTEXT_TOO_SMALL' },
      { callId: 'c2', code: 'ACC_CONTEXT_TOO_SMALL' },
    ])
  })

  it('puts the ACC context budget into the system prompt only for ACC sessions', async () => {
    const h = await mountAcc([], { config: ACTIVE })
    const agent = await h.agent('budget-prompt')
    const assembly = await h.ctx.systemPrompt.assemble({ agent, scope: agent })
    const sectionText = assembly.sections.find(section => section.name === 'acc:context-budget')?.text
    expect(sectionText).toBe(ACC_CONTEXT_BUDGET_PROMPT)
    expect(sectionText).toContain('CHECKPOINT AND RECOVERY — durable handoff after folded history disappears')
    expect(sectionText).toContain('No confirmed write, no compression; required, not optional.')
    expect(sectionText).toContain('.acc-checkpoints/ACC_CHECKPOINT.<DSH_SESSION_ID>.md')
    expect(sectionText).toContain('On the first L2 notice')
    expect(sectionText).toContain('2,000–4,000 tokens')
    expect(sectionText).toContain('not automatically in the next request')

    const native = await mountAcc([], { config: ACTIVE, compaction: { auto: true } })
    const nativeAgent = await native.agent('budget-native')
    const nativeAssembly = await native.ctx.systemPrompt.assemble({ agent: nativeAgent, scope: nativeAgent })
    expect(nativeAssembly.sections.find(section => section.name === 'acc:context-budget')?.text).toBe('')
  })

  it('stands down when automatic compaction is enabled on the session scope and activates via agentPresets', async () => {
    const nativeSeen: GenerateOptions[] = []
    const nativeHost = await mountAcc([recorder(nativeSeen)], {
      config: ACTIVE,
      compaction: { auto: true },
    })
    const nativeAgent = await nativeHost.agent('native-auto')
    await nativeHost.say(nativeAgent, 'hello')
    expect(toolsOf(nativeSeen[0])).toEqual([])

    // When a custom non-BasicCompactionEngine compaction service is mounted, ACC stands down too.
    const customSeen: GenerateOptions[] = []
    const customHost = await mountAcc([recorder(customSeen)], {
      config: ACTIVE,
      before: async (ctx) => {
        ctx.provide('agentPresets', {
          serviceFor: () => ({ compactNow: async () => null }),
        } as never)
      },
    })
    const customAgent = await customHost.agent('custom-engine')
    await customHost.say(customAgent, 'hello')
    expect(toolsOf(customSeen[0])).toEqual([])

    const seen: GenerateOptions[] = []
    // When agentPresets provides a per-preset auto:false BasicCompactionEngine and typert is present, ACC activates and mounts Remote.
    const presetHost = await mountAcc([recorder(seen), recorder(seen)], {
      config: ACTIVE,
      before: async (ctx) => {
        ctx.provide('typert', { registerService: () => () => {} } as never)
        ctx.provide('agentPresets', {
          serviceFor: (agent: Agent, key: string) => (agent.session.header.agentPreset === 'acc' && key === 'compaction' ? ctx.get('compaction') : undefined),
        } as never)
      },
    })
    const presetAgent = await presetHost.ctx.agents.create({
      sessionId: brandString<SessionId>('via-preset'),
      agentOptions: ROUTE,
      meta: { agentPreset: 'acc' },
    })
    await presetHost.say(presetAgent.agent, 'hello')
    expect(toolsOf(seen[0])).toEqual(expect.arrayContaining(['context_status', 'compress_context']))
  })

  it('re-evaluates the ACC tool set when tools/change fires', async () => {
    const seen: GenerateOptions[] = []
    let compactVisible = false
    const h = await mountAcc([recorder(seen), recorder(seen), recorder(seen)], {
      config: ACTIVE,
      before: async (ctx) => {
        ctx.provide('commands', { find: () => (compactVisible ? {} : undefined) } as never)
      },
    })
    const agent = await h.agent('tools-change')
    await h.say(agent, 'hello')
    expect(toolsOf(seen[0])).toEqual(expect.arrayContaining(['context_status', 'compress_context']))

    compactVisible = true
    h.ctx.emit('tools/change')
    await h.say(agent, 'again')
    expect(toolsOf(seen[1])).not.toContain('context_status')

    compactVisible = false
    h.ctx.emit('tools/change')
    await h.say(agent, 'again')
    expect(toolsOf(seen[2])).toEqual(expect.arrayContaining(['context_status', 'compress_context']))
  })

  it('re-evaluates the ACC tool set immediately when /compact is registered and removed', async () => {
    const h = await mountAcc([], {
      config: ACTIVE,
      before: async (ctx) => {
        await ctx.plugin(CommandRuntime)
      },
    })
    const agent = await h.agent('commands-change')
    const visibleTools = (): string[] => h.ctx.tools.getAll(agent).map(tool => tool.name)
    expect(visibleTools()).toEqual(expect.arrayContaining(['context_status', 'compress_context']))

    const unregister = h.ctx.commands.register({
      name: 'compact',
      description: 'Manual compaction',
      handler: () => ({ kind: 'success' }),
    })
    expect(h.ctx.commands.find(agent, 'compact')).toBeDefined()
    expect(visibleTools()).not.toContain('context_status')
    expect(visibleTools()).not.toContain('compress_context')

    unregister()
    expect(h.ctx.commands.find(agent, 'compact')).toBeUndefined()
    expect(visibleTools()).toEqual(expect.arrayContaining(['context_status', 'compress_context']))
  })

  it('keeps subagents off the ACC surface', async () => {
    const seen: GenerateOptions[] = []
    const h = await mountAcc([toolReply('c1', 'echo', { text: 'ping' }), recorder(seen), recorder(seen)], {
      config: ACTIVE,
      before: async (ctx) => {
        ctx.tools.register(echo)
      },
    })
    const child = await h.ctx.agents.create({
      sessionId: brandString<SessionId>('child'),
      agentOptions: ROUTE,
      meta: { origin: 'subagent' },
    })
    await h.say(child.agent, bulk('PROMPT_A ', 1_000))
    const parent = await h.agent('parent')
    await h.say(parent, 'hello')

    expect(toolsOf(seen[0])).not.toContain('context_status')
    expect(hintsOf(child.agent.session)).toEqual([])
    expect(callsOf(child.agent.session)).toEqual([{ callId: 'c1', text: 'ping', code: undefined }])
    expect(toolsOf(seen[1])).toEqual(expect.arrayContaining(['context_status', 'compress_context']))
  })

  const STUBBED: Config = Object.assign({}, ACTIVE, { l2: 8, l3: 10, tailTurns: 1 })

  it('keeps the native fallback working after a tool pair is stubbed', async () => {
    const seen: GenerateOptions[] = []
    const h = await mountAcc([
      toolReply('c1', 'echo', { text: 'x'.repeat(4_000) }, { reasoning: 'look it up' }),
      textReply('done'),
      recorder(seen), recorder(seen), recorder(seen), recorder(seen), recorder(seen), recorder(seen),
      textReply('NATIVE_SUMMARY'),
    ], {
      config: STUBBED,
      compaction: { thresholdRatio: 0.2, headroomTokens: 1, retainRatio: 0.001 },
      before: async (ctx) => {
        ctx.tools.register(echo)
      },
    })
    const agent = await h.agent('stubbed')
    await h.say(agent, bulk('PROMPT_A ', 4_000))
    await h.say(agent, 'next')
    // 调用方的 reasoning 留下，结果被压：结果换成残桩，调用与结果仍然成对。
    const fold = foldOf(agent.session)
    const snapshot = takeSnapshot(agent.session, fold, resolveConfig(STUBBED), null, ROUTE)
    const runtime = runtimeOf(agent.session)
    runtime.manifest = freshManifest(snapshot)
    const caller = snapshot.view.entries.find(entry => entry.message.role === 'assistant'
      && entry.message.content.some(block => block.type === 'tool-call'))
    if (caller === undefined) throw new Error('fixture: no tool caller')
    const kept = caller.blocks.filter(block => block.ref.part === 'reasoning').map(block => `b${block.number}`)
    expect(kept).toHaveLength(1)
    compressContext(agent.session, fold, snapshot, runtime, kept, 'STUBBED_RESULT.', false)
    expect(compressionsOf(agent.session)[0]?.stubbedResults).toHaveLength(1)
    const tail = agent.session.surface.nodes.at(-1)
    if (tail === undefined) throw new Error('fixture: empty surface')
    expect(toolPairingBalancedAfter(agent.session, tail)).toBe(true)

    // 回到 L3 以上并连续三个强制轮不压缩，交给 compaction-basic；选区终点必须落在平衡边界上。
    await h.say(agent, bulk('PROMPT_B ', 8_000))
    for (const prompt of ['two', 'three', 'four', 'five', 'six']) await h.say(agent, prompt)
    await vi.waitFor(() => {
      expect(agent.session.deriveMessages().some(message => message.source.kind === 'compact-checkpoint')).toBe(true)
    })
  })

  it('activates when /compact is hidden and stands down when /compact is present', async () => {
    const seen: GenerateOptions[] = []
    const clean = await mountAcc([recorder(seen)], {
      config: ACTIVE,
      before: async (ctx) => {
        await ctx.plugin(CommandRuntime)
      },
    })
    const cleanAgent = await clean.agent('no-manual-compact')
    expect(clean.ctx.get('commands')?.list(cleanAgent).map(cmd => cmd.name)).not.toContain('compact')
    await clean.say(cleanAgent, 'hello')
    expect(toolsOf(seen[0])).toEqual(expect.arrayContaining(['context_status', 'compress_context']))

    const standbySeen: GenerateOptions[] = []
    const standby = await mountAcc([recorder(standbySeen)], {
      config: ACTIVE,
      before: async (ctx) => {
        await ctx.plugin(CommandRuntime)
        await ctx.plugin(commandCompact)
      },
    })
    const standbyAgent = await standby.agent('with-manual-compact')
    expect(standby.ctx.get('commands')?.find(standbyAgent, 'compact')).toBeDefined()
    runtimeOf(standbyAgent.session).forced = true
    await standby.say(standbyAgent, 'hello')
    const end = standbyAgent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    const reason = end?.type === 'turn/end' ? end.data.reason : undefined
    expect(reason?.kind).toBe('completed')
    expect(toolsOf(standbySeen[0])).toEqual([])
    expect(hintsOf(standbyAgent.session)).toEqual([])
  })
})
