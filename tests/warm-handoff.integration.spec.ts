import { describe, expect, it } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { WARM_HANDOFF_INSTRUCTION, WARM_HANDOFF_PURPOSE } from '../src/warm-handoff.ts'
import { mountAcc, resultText, textReply, toolReply } from './support.ts'

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('warm integration wait timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('real agent-loop warm handoff hook', () => {
  it('captures the actual main request, runs one marked background call at L2 turn end without writing session events, and exposes only availability', async () => {
    const seen: GenerateOptions[] = []
    const record = (reply: (options: GenerateOptions) => ReturnType<typeof textReply>['prototype'] extends never ? never : any) =>
      (options: GenerateOptions) => {
        seen.push(options)
        return reply(options)
      }
    const mainUsage = () => ({ inputTokens: 1_100, outputTokens: 10 })
    const warmUsage = () => ({ inputTokens: 1_250, outputTokens: 24 })
    const h = await mountAcc([
      record(textReply('Final main answer with verified result.', mainUsage)),
      record(textReply('Prepared warm handoff integration summary.', warmUsage)),
      record(toolReply('status-call', 'context_status', {})),
      record(textReply('Done checking status.')),
    ], {
      config: {
        l1: 0, l2: 0, l3: 100, l1Unit: 'fixed', l2Unit: 'fixed', l3Unit: 'fixed',
        target: 50, targetUnit: 'fixed', minCompress: 1, minCompressUnit: 'fixed',
        warmHandoff: true, workLedger: false, losslessToolArchive: false, ingestExternalize: false,
      },
    })
    const agent = await h.agent('warm-real')
    await h.say(agent, 'Please investigate the current state.')
    await waitFor(() => seen.length >= 2)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(seen).toHaveLength(2)
    const main = seen[0]!
    const warm = seen[1]!
    expect(main.purpose).toBeUndefined()
    expect(warm.purpose).toBe(WARM_HANDOFF_PURPOSE)
    expect(warm.provider).toBe(main.provider)
    expect(warm.model).toBe(main.model)
    expect(warm.system).toBe(main.system)
    expect(warm.tools).toEqual(main.tools)
    expect(warm.signal).not.toBe(main.signal)
    expect(warm.messages.slice(0, main.messages.length)).toEqual(main.messages)
    expect(warm.messages).toHaveLength(main.messages.length + 2)
    expect(warm.messages.at(-2)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'Final main answer with verified result.' }] })
    expect(warm.messages.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'text', text: WARM_HANDOFF_INSTRUCTION }] })
    // 后台调用不经过 agent loop：此时会话只有一个最终主回复。
    expect(agent.session.snapshotEvents().filter(event => event.type === 'assistant/message')).toHaveLength(1)

    await h.say(agent, 'Check status before compressing.')
    const ordinary = seen.filter(options => options.purpose === undefined)
    expect(ordinary).toHaveLength(3)
    const finalRequest = ordinary[2]!
    const toolTexts = finalRequest.messages.filter(message => message.role === 'tool').map(message => resultText(message)).join('\n')
    expect(toolTexts).toContain('Prepared cached handoff: available')
    expect(toolTexts).toContain('usePrepared:true')
    expect(toolTexts).not.toContain('Prepared warm handoff integration summary.')
    // 后台请求不是会话事件；真实 assistant/message 仍只有两轮主回复+一个工具调用。
    expect(agent.session.snapshotEvents().filter(event => event.type === 'assistant/message')).toHaveLength(3)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'assistant/message')
      .some(event => event.data.message.content.some(block => block.type === 'text' && block.text.includes('Prepared warm handoff integration summary.')))).toBe(false)
  })
})
