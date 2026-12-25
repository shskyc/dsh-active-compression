import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createToolResultMessage, createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import { toolPairingBalancedAfter } from '@deepseek-ai/dsh-compaction'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type { Session } from '@deepseek-ai/dsh-session'
import { pairToolEntries, type AccEntry } from '../src/blocks.ts'
import { ACC_COMPRESS_RECORD_TYPE } from '../src/projection.ts'
import { pricing } from '../src/measure.ts'
import { blockId, planWrites, type AccWritePlan } from '../src/surface-writes.ts'
import { bulk, createSession, foldOf, viewOf, writeSystem, writeTurn } from './support.ts'

function commit(session: Session, result: AccWritePlan): void {
  appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, result.data)
  session.append(result.inputs)
}

function expectPaired(session: Session): void {
  const tail = session.surface.nodes.at(-1)
  expect(tail).toBeDefined()
  expect(toolPairingBalancedAfter(session, tail!)).toBe(true)
  expect(foldOf(session)).toMatchObject({ broken: false, expect: 0 })
}

describe('FIFO tool pairing with duplicate toolCallId (Batch 2-B)', () => {
  it('pairToolEntries binds duplicate callIds in FIFO order without Map overwrite', () => {
    const s = createSession('pair-fifo')
    writeSystem(s)
    const shared = brandString<ToolCallId>('shared-id')
    const pushTurn = (turn: number, label: string) => {
      s.append('turn/start', { turn }); s.append('step/start', { turn, step: 1 })
      s.append('assistant/message', {
        turn, step: 1, stream: [],
        message: createAssistantMessage({ content: [{ type: 'tool-call', id: shared, name: 'bash', arguments: '{}' }], source: { kind: 'model', provider: 'p', model: 'm' } }),
      }, { surfaceOp: 'append' })
      s.append('tool/result', {
        turn, step: 1,
        message: createToolResultMessage({ callId: shared, content: [{ type: 'text', text: label }], isError: false }),
      }, { surfaceOp: 'append' })
      s.append('step/end', { turn, step: 1 }); s.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    pushTurn(1, 'FIRST_OUT')
    pushTurn(2, 'SECOND_OUT')
    const entries: AccEntry[] = viewOf(s).entries
    const pairing = pairToolEntries(entries)
    const callers = entries.filter(e => e.message.role === 'assistant')
    const firstToolBlock = callers[0]!.message.content.find(b => b.type === 'tool-call')!
    const secondToolBlock = callers[1]!.message.content.find(b => b.type === 'tool-call')!
    if (firstToolBlock.type !== 'tool-call' || secondToolBlock.type !== 'tool-call') throw new Error('fixture')
    expect(pairing.resultForCall.get(firstToolBlock)?.message).toBeDefined()
    const r1 = pairing.resultForCall.get(firstToolBlock)!
    const r2 = pairing.resultForCall.get(secondToolBlock)!
    expect(JSON.stringify(r1.message.content)).toContain('FIRST_OUT')
    expect(JSON.stringify(r2.message.content)).toContain('SECOND_OUT')
    expect(pairing.callForResultSeq.get(r1.node.seq)?.caller.node.seq).toBe(callers[0]!.node.seq)
  })

  it('planWrites only removes the targeted duplicate-id caller group and leaves no orphan live result', () => {
    const s = createSession('dup-real-plan')
    writeSystem(s)
    const shared = brandString<ToolCallId>('dup-call')
    const pushTurn = (turn: number, label: string) => {
      s.append('turn/start', { turn })
      s.append('user/message', createUserMessage({ content: [{ type: 'text', text: `prompt turn ${turn}` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      s.append('step/start', { turn, step: 1 })
      s.append('assistant/message', {
        turn, step: 1, stream: [],
        message: createAssistantMessage({ content: [{ type: 'tool-call', id: shared, name: 'bash', arguments: '{}' }], source: { kind: 'model', provider: 'p', model: 'm' } }),
      }, { surfaceOp: 'append' })
      s.append('tool/result', {
        turn, step: 1,
        message: createToolResultMessage({ callId: shared, content: [{ type: 'text', text: label }], isError: false }),
      }, { surfaceOp: 'append' })
      s.append('step/end', { turn, step: 1 }); s.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    pushTurn(1, 'OUT_A_UNIQUE')
    pushTurn(2, 'OUT_B_UNIQUE')
    s.append('turn/start', { turn: 3 }); s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'current' }], source: { kind: 'user' } }), { surfaceOp: 'append' }); s.append('step/start', { turn: 3, step: 1 }); s.append('step/end', { turn: 3, step: 1 }); s.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

    const view = viewOf(s)
    // 只压 turn 2 的块（turn 2 的 user、assistant、tool 所在节点）：用 entry.blocks 精确收集 turn 2。
    const turn2Entries = view.entries.filter(e => e.node.turn === 2)
    const targets = new Set(turn2Entries.flatMap(e => e.blocks.map(b => blockId(b.ref.seq, b.ref.part))))
    expect(targets.size).toBeGreaterThan(0)
    const plan = planWrites(view, foldOf(s), view.blocks, targets, 'normal', false, 'summary', { turn: foldOf(s).turn, step: foldOf(s).step }, 10_000, pricing)
    commit(s, plan)

    const afterText = s.deriveMessages().map(m => m.content.map(b => b.type === 'text' ? b.text : '').join('')).join('\n')
    expect(afterText).toContain('OUT_A_UNIQUE') // turn 1 的 live 结果没有被误删成孤儿
    expect(afterText).not.toContain('OUT_B_UNIQUE') // turn 2 的调用与结果被整组移除
    expectPaired(s)
  })
})

describe('normal left-side KV prefix protection (Batch 2-A)', () => {
  it('normal keeps an old pre-kept hint in place instead of placing the summary before kept blocks; strong still clears it', () => {
    const s = createSession('prefix-normal')
    writeSystem(s)
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'STALE_OLD_HINT' }], source: { kind: 'acc-hint' } }), { surfaceOp: 'append' })
    const hintSeq = s.surface.nodes.at(-1)!
    const kept = writeTurn(s, 1, { prompt: 'KEEP_THIS_USER_PROMPT_EXACT', text: 'keep reply text' })
    const targeted = writeTurn(s, 2, { prompt: 'target prompt later', text: bulk('target text to fold ', 100) })
    writeTurn(s, 3, { prompt: 'protected current turn' })
    const t1PromptSeq = kept.user!
    const t2Seq = targeted.user!

    const view = viewOf(s)
    const t2BlockIds = view.entries.filter(e => e.node.seq === t2Seq || (e.message.role === 'assistant' && e.node.turn === 2)).flatMap(e => e.blocks.map(b => blockId(b.ref.seq, b.ref.part)))
    const plan = planWrites(view, foldOf(s), view.blocks, new Set(t2BlockIds), 'normal', false, 'summary', { turn: foldOf(s).turn, step: foldOf(s).step }, 10_000, pricing)
    // 摘要宿主仍是 turn 2 的首个被移除节点，绝不前移到保留的 turn 1 或旧 hint 之前。
    expect(plan.data.hostSeq).not.toBeNull()
    expect(plan.data.hostSeq!).toBeGreaterThan(t1PromptSeq)
    expect(plan.data.hostSeq!).toBeGreaterThan(hintSeq)
    expect(plan.data.hostSeq!).toBeLessThanOrEqual(t2Seq)
    expect(plan.data.voidedRanges.some(r => r.startSeq <= t1PromptSeq && r.endSeq >= t1PromptSeq)).toBe(false)

    commit(s, plan)
    // 保留的 turn 1 提示与旧 hint 仍在，且旧 hint 与 turn 1 保留在摘要之前（左侧前缀不被截断）。
    const derived = s.deriveMessages()
    const textsInOrder = derived.map(m => m.content.map(b => b.type === 'text' ? b.text : '').join(''))
    const hintPos = textsInOrder.findIndex(t => t.includes('STALE_OLD_HINT'))
    const keptPos = textsInOrder.findIndex(t => t.includes('KEEP_THIS_USER_PROMPT_EXACT'))
    const summaryPos = derived.findIndex(m => m.source.kind === 'acc-summary')
    expect(hintPos).toBeGreaterThanOrEqual(0)
    expect(keptPos).toBeGreaterThan(hintPos)
    expect(summaryPos).toBeGreaterThan(keptPos)
    expectPaired(s)

    // 后续 strong 依然按 0.9.4 语义清掉旧 hint。
    const strongView = viewOf(s)
    const strongTargets = new Set(strongView.candidates.map(b => blockId(b.ref.seq, b.ref.part)))
    const strongPlan = planWrites(strongView, foldOf(s), strongView.candidates, strongTargets, 'strong', true, 'strong summary', { turn: foldOf(s).turn, step: foldOf(s).step }, 20_000, pricing)
    commit(s, strongPlan)
    expect(s.deriveMessages().some(m => m.source.kind === 'acc-hint')).toBe(false)
    expectPaired(s)
  })
})
