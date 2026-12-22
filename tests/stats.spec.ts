import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionSeq, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { ACC_COMPRESS_RECORD_TYPE, type AccCompressData } from '../src/projection.ts'
import { collectAccStats, extractSessionAccRows, extractSessionCacheStats, summarizeAccRows } from '../src/stats.ts'

function headerOf(id: string, agentPreset?: string): SessionHeader {
  return {
    id: brandString<SessionId>(id),
    version: 4,
    cwd: '/tmp',
    createdAt: 1_000,
    ...(agentPreset === undefined ? {} : { agentPreset }),
  } as SessionHeader
}

function compressEvent(seq: number, time: number, overrides: Partial<AccCompressData> = {}): SessionEvent {
  return {
    type: ACC_COMPRESS_RECORD_TYPE,
    seq: SessionSeq(seq),
    time,
    ignorable: true,
    data: {
      hostSeq: SessionSeq(1),
      voidedRanges: [],
      stubbedResults: [],
      rewrites: [],
      compressedBlockIds: ['1', '2'],
      keepSeqs: [SessionSeq(3)],
      method: 'normal',
      forced: false,
      degradedAppend: false,
      depth: 1,
      tokensBefore: 10_000,
      tokensAfter: 3_500,
      summaryTokens: 400,
      supersedes: [],
      ...overrides,
    },
  } as SessionEvent
}

interface AssistantOptions {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  tools?: ReadonlyArray<{ id: string; name: string; args?: Record<string, unknown> }>
}

function assistantEvent(seq: number, options: AssistantOptions = {}): SessionEvent {
  return {
    type: 'assistant/message',
    seq: SessionSeq(seq),
    time: 1_000 + seq,
    data: {
      turn: 1,
      step: 1,
      usage: {
        inputTokens: options.input ?? 0,
        outputTokens: options.output ?? 0,
        ...(options.cacheRead === undefined ? {} : { cacheReadTokens: options.cacheRead }),
        ...(options.cacheWrite === undefined ? {} : { cacheWriteTokens: options.cacheWrite }),
      },
      message: {
        role: 'assistant',
        content: (options.tools ?? []).map(tool => ({
          type: 'tool-call',
          id: tool.id,
          name: tool.name,
          arguments: JSON.stringify(tool.args ?? {}),
        })),
        source: { kind: 'assistant', provider: 'acc-test', model: 'acc-mock' },
      },
    },
  } as never
}

function callEvent(seq: number, callId: string, name: string): SessionEvent {
  return {
    type: 'tool/call',
    seq: SessionSeq(seq),
    time: 1_000 + seq,
    data: { turn: 1, step: 1, callId, name, arguments: '{}' },
  } as never
}

function ptcStartEvent(seq: number, rootCallId: string, subCallId: string, name: string): SessionEvent {
  return {
    type: 'tool/ptc-dispatch-start',
    seq: SessionSeq(seq),
    time: 1_000 + seq,
    data: { rootCallId, parentCallId: rootCallId, subCallId, name, arguments: {} },
  } as never
}

function resultEvent(seq: number, callId: string): SessionEvent {
  return {
    type: 'tool/result',
    seq: SessionSeq(seq),
    time: 1_000 + seq,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [],
      },
    },
  } as never
}

describe('acc stats collection', () => {
  it('extracts and summarizes existing acc/compress event metrics', () => {
    const header = headerOf('s1')
    const events: SessionEvent[] = [
      {
        type: 'request/header',
        seq: SessionSeq(0),
        time: 100,
        data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }, reason: 'initial' } as never,
      },
      { type: 'session/title', seq: SessionSeq(1), time: 110, data: { title: 'Refactor ACC' } } as never,
      { type: 'session/title', seq: SessionSeq(1), time: 111, data: { title: '' } } as never,
      { type: 'agent-preset/selected', seq: SessionSeq(2), time: 120, data: { agentPreset: 'standard' } },
      { type: 'model/selection', seq: SessionSeq(3), time: 130, data: null } as never,
      { type: 'model/selection', seq: SessionSeq(3), time: 130, data: { model: 'deepseek-reasoner' } } as never,
      { type: 'model/selection', seq: SessionSeq(4), time: 135, data: { model: '' } } as never,
      compressEvent(5, 200),
      {
        type: 'request/header',
        seq: SessionSeq(6),
        time: 250,
        data: { header: { config: { provider: 'deepseek', model: '' } }, reason: 'initial' } as never,
      },
      compressEvent(7, 300, {
        method: 'strong',
        forced: true,
        degradedAppend: true,
        depth: 2,
        tokensBefore: 2_000,
        tokensAfter: 2_500,
        summaryTokens: 600,
        supersedes: [SessionSeq(5)],
      }),
    ]

    const rows = extractSessionAccRows(header, events)
    expect(rows).toEqual([
      {
        id: 's1:5',
        sessionId: 's1',
        sessionTitle: 'Refactor ACC',
        agentPreset: 'standard',
        model: 'deepseek-reasoner',
        timestamp: 200,
        seq: 5,
        method: 'normal',
        forced: false,
        degradedAppend: false,
        depth: 1,
        compressedCount: 2,
        keptCount: 1,
        tokensBefore: 10_000,
        tokensAfter: 3_500,
        savedTokens: 6_500,
        avoidedTokens: 0,
        requestsAfter: 0,
        decisionAnchorSeq: null,
        decisionTurn: null,
        decisionStep: null,
        firstAfterSeq: null,
        firstAfterCacheHit: null,
        intervalWeightedCacheHit: null,
        promptDropTokens: null,
        prefixRetention: null,
        pageFaults: 0,
        statusTokens: null,
        hints: null,
        extraInput: 0,
        extraOutput: 0,
        extraCacheRead: 0,
        extraCacheWrite: 0,
        summaryTokens: 400,
        supersedesCount: 0,
      },
      {
        id: 's1:7',
        sessionId: 's1',
        sessionTitle: 'Refactor ACC',
        agentPreset: 'standard',
        model: 'deepseek-reasoner',
        timestamp: 300,
        seq: 7,
        method: 'strong',
        forced: true,
        degradedAppend: true,
        depth: 2,
        compressedCount: 2,
        keptCount: 1,
        tokensBefore: 2_000,
        tokensAfter: 2_500,
        savedTokens: 0,
        avoidedTokens: 0,
        requestsAfter: 0,
        decisionAnchorSeq: null,
        decisionTurn: null,
        decisionStep: null,
        firstAfterSeq: null,
        firstAfterCacheHit: null,
        intervalWeightedCacheHit: null,
        promptDropTokens: null,
        prefixRetention: null,
        pageFaults: 0,
        statusTokens: null,
        hints: null,
        extraInput: 0,
        extraOutput: 0,
        extraCacheRead: 0,
        extraCacheWrite: 0,
        summaryTokens: 600,
        supersedesCount: 1,
      },
    ])

    expect(summarizeAccRows(rows)).toEqual({
      totalCompressions: 2,
      strongCompressions: 1,
      forcedCompressions: 1,
      totalSavedTokens: 6_500,
      totalAvoidedTokens: 0,
      totalCompressedBlocks: 4,
      averageSummaryTokens: 500,
      totalExtraInput: 0,
      totalExtraOutput: 0,
      totalExtraCacheRead: 0,
      totalExtraCacheWrite: 0,
      totalPageFaults: 0,
      averageRequestsAfter: 0,
    })
    expect(summarizeAccRows([])).toEqual({
      totalCompressions: 0,
      strongCompressions: 0,
      forcedCompressions: 0,
      totalSavedTokens: 0,
      totalAvoidedTokens: 0,
      totalCompressedBlocks: 0,
      averageSummaryTokens: 0,
      totalExtraInput: 0,
      totalExtraOutput: 0,
      totalExtraCacheRead: 0,
      totalExtraCacheWrite: 0,
      totalPageFaults: 0,
      averageRequestsAfter: 0,
    })
  })

  it('attributes compression calls, later requests, and prefix retention from usage samples', () => {
    const header = headerOf('attribution')
    const events: SessionEvent[] = [
      assistantEvent(1, { input: 100, output: 10 }),
      assistantEvent(2, { input: 200, output: 10, cacheRead: 800, tools: [{ id: 'status', name: 'context_status' }] }),
      resultEvent(3, 'status'),
      assistantEvent(4, { input: 300, output: 10, cacheRead: 1_200, tools: [{ id: 'compress', name: 'compress_context' }] }),
      compressEvent(5, 500, { statusTokens: 120, hints: 2 }),
      assistantEvent(6, { input: 400, output: 10, cacheRead: 600 }),
      assistantEvent(7, { input: 500, output: 10, cacheRead: 1_500 }),
      assistantEvent(8, { input: 600, output: 10, cacheRead: 2_400 }),
    ]

    const [row] = extractSessionAccRows(header, events)
    expect(row).toMatchObject({
      model: 'acc-mock',
      savedTokens: 6_500,
      avoidedTokens: 19_500,
      requestsAfter: 3,
      promptDropTokens: 500,
      prefixRetention: 1,
      pageFaults: 0,
      statusTokens: 120,
      hints: 2,
      extraInput: 900,
      extraOutput: 30,
      extraCacheRead: 2_600,
      extraCacheWrite: 0,
    })
  })

  it('attributes PTC-dispatched compression calls to the request that launched them', () => {
    const header = headerOf('ptc')
    const events: SessionEvent[] = [
      assistantEvent(1, { input: 100, output: 10, tools: [{ id: 'root-1', name: 'run_code' }] }),
      callEvent(2, 'root-1', 'run_code'),
      ptcStartEvent(3, 'root-1', 'root-1:ptc:1', 'context_status'),
      assistantEvent(4, { input: 1_000, output: 10, tools: [{ id: 'root-2', name: 'run_code' }] }),
      callEvent(5, 'root-2', 'run_code'),
      ptcStartEvent(6, 'root-2', 'root-2:ptc:1', 'compress_context'),
      compressEvent(7, 700, { tokensBefore: 2_000, tokensAfter: 1_000, statusTokens: 90, hints: 1 }),
      assistantEvent(8, { input: 500, output: 10 }),
    ]

    const [row] = extractSessionAccRows(header, events)
    expect(row).toMatchObject({
      avoidedTokens: 1_000,
      requestsAfter: 1,
      promptDropTokens: 500,
      statusTokens: 90,
      hints: 1,
      extraInput: 1_600,
      extraOutput: 30,
      extraCacheRead: 0,
      extraCacheWrite: 0,
    })
  })

  it('keeps attribution adjacent, stops avoidedTokens at the next rewrite, and reports overall cache separately', () => {
    const header = headerOf('audit')
    const events: SessionEvent[] = [
      assistantEvent(1, { input: 1_000, output: 10, tools: [{ id: 'compress-old', name: 'compress_context' }] }),
      compressEvent(2, 2_000, { tokensBefore: 10_000, tokensAfter: 3_500 }),
      assistantEvent(3, { input: 1_000, output: 10, cacheRead: 1_000 }),
      compressEvent(4, 4_000, {
        tokensBefore: 2_000, tokensAfter: 1_000, summaryTokens: 100,
        decision: { turn: 2, step: 1, anchorSeq: SessionSeq(3) },
      }),
      assistantEvent(5, { input: 500, output: 10, cacheRead: 1_000 }),
      compressEvent(7, 7_000, { tokensBefore: 2_000, tokensAfter: 1_500 }),
      assistantEvent(8, { input: 600, output: 10, cacheRead: 1_000 }),
    ]
    const rows = extractSessionAccRows(header, events)
    expect(rows[0]).toMatchObject({ requestsAfter: 1, avoidedTokens: 6_500 })
    expect(rows[1]).toMatchObject({
      method: 'normal',
      decisionAnchorSeq: 3,
      decisionTurn: 2,
      decisionStep: 1,
      firstAfterSeq: 5,
      firstAfterCacheHit: 0.5,
      intervalWeightedCacheHit: 1_000 / 1_500,
      promptDropTokens: null,
      extraInput: 0,
      extraOutput: 0,
      extraCacheRead: 0,
      requestsAfter: 1,
      avoidedTokens: 1_000,
    })
    expect(rows[2]).toMatchObject({ promptDropTokens: null, extraInput: 0 })
    expect(extractSessionCacheStats(events)).toEqual({
      requests: 4,
      promptTokens: 6_100,
      inputTokens: 3_100,
      cacheReadTokens: 3_000,
      cacheWriteTokens: 0,
      outputTokens: 40,
      weightedHitRate: 3_000 / 6_100,
      meanRequestHitRate: (0 + 0.5 + 1_000 / 1_500 + 1_000 / 1_600) / 4,
      adjacentReuseRate: (1 + 0.5 + 1_000 / 1_500) / 3,
      adjacentPairs: 3,
      accBoundaryRequests: 3,
      accBoundaryUncachedInput: 2_100,
    })
  })

  it('treats an explicit decision.anchorSeq:null as unavailable instead of borrowing an older compress call', () => {
    const header = headerOf('explicit-null-anchor')
    const events: SessionEvent[] = [
      assistantEvent(1, {
        input: 3_000, output: 10,
        tools: [{ id: 'old-compress', name: 'compress_context' }],
      }),
      compressEvent(2, 2_000, { tokensBefore: 10_000, tokensAfter: 3_500 }),
      compressEvent(3, 3_000, {
        tokensBefore: 5_000, tokensAfter: 2_000, summaryTokens: 100,
        decision: { turn: 2, step: 1, anchorSeq: null },
      }),
      assistantEvent(4, { input: 1_000, output: 10, cacheRead: 500 }),
    ]
    const rows = extractSessionAccRows(header, events)
    expect(rows[1]).toMatchObject({
      seq: 3,
      decisionAnchorSeq: null,
      decisionTurn: 2,
      decisionStep: 1,
      firstAfterSeq: 4,
      firstAfterCacheHit: 500 / 3_000,
      intervalWeightedCacheHit: 500 / 1_500,
      promptDropTokens: null,
      extraInput: 0,
      extraOutput: 0,
      extraCacheRead: 0,
      extraCacheWrite: 0,
      requestsAfter: 1,
    })
  })

  it('counts a page fault only when a folded read is not edited before it is read again', () => {
    const header = headerOf('page-faults')
    const events: SessionEvent[] = [
      assistantEvent(1, {
        input: 10,
        tools: [
          { id: 'read-a', name: 'read', args: { file_path: '/a.ts' } },
          { id: 'read-b', name: 'read', args: { file_path: '/b.ts' } },
        ],
      }),
      resultEvent(2, 'read-a'),
      resultEvent(3, 'read-b'),
      assistantEvent(4, { input: 10, tools: [{ id: 'compress', name: 'compress_context' }] }),
      compressEvent(5, 500, {
        tokensBefore: 1_000,
        tokensAfter: 500,
        voidedRanges: [{ startSeq: SessionSeq(1), endSeq: SessionSeq(3) }],
      }),
      assistantEvent(6, { input: 10, tools: [{ id: 'read-a-2', name: 'read', args: { file_path: '/a.ts' } }] }),
      assistantEvent(7, { input: 10, tools: [{ id: 'read-b-2', name: 'read', args: { file_path: '/b.ts' } }] }),
      assistantEvent(8, { input: 10, tools: [{ id: 'write-a', name: 'write', args: { file_path: '/a.ts' } }] }),
      assistantEvent(9, { input: 10, tools: [{ id: 'read-a-3', name: 'read', args: { file_path: '/a.ts' } }] }),
    ]

    const [row] = extractSessionAccRows(header, events)
    expect(row?.pageFaults).toBe(2)
  })

  it('merges live and persisted sessions, skips corrupt logs, and sorts newest first', async () => {
    const ctx = new Context()
    const warn = vi.fn()
    ctx.logger.warn = warn

    const liveHeader = headerOf('live-only', 'standard')
    const sharedHeader = headerOf('shared')
    const diskHeader = headerOf('disk-only')
    const tieHeader = headerOf('tie')
    const corruptStrHeader = headerOf('corrupt-str')
    const corruptErrHeader = headerOf('corrupt-err')

    ctx.provide('sessions', {
      list: () => [
        { id: liveHeader.id, header: liveHeader, snapshotEvents: () => [compressEvent(1, 500)] },
        { id: sharedHeader.id, header: sharedHeader, snapshotEvents: () => [compressEvent(2, 900)] },
        { id: tieHeader.id, header: tieHeader, snapshotEvents: () => [compressEvent(1, 600), compressEvent(3, 600)] },
      ],
    } as never)

    const abortState: { controller?: AbortController } = {}
    ctx.provide('sessionPersistence', {
      list: async () => [
        { header: sharedHeader, revision: 'r1' },
        { header: diskHeader, revision: 'r2' },
        { header: corruptStrHeader, revision: 'r3' },
        { header: corruptErrHeader, revision: 'r4' },
      ],
      open: async (id: SessionId) => {
        if (id === corruptStrHeader.id) {
          if (abortState.controller !== undefined) {
            abortState.controller.abort(new Error('aborted during open'))
          }
          throw 'non-error-failure'
        }
        if (id === corruptErrHeader.id) throw new Error('corrupt jsonl')
        return {
          header: diskHeader,
          read: async () => ({ events: [compressEvent(1, 700), { type: 'session/title', seq: SessionSeq(2), time: 710, data: null } as never] }),
          [Symbol.asyncDispose]: async () => {},
        }
      },
    } as never)

    const noSignal = await collectAccStats(ctx)
    expect(noSignal.rows).toHaveLength(5)
    const result = await collectAccStats(ctx, new AbortController().signal)
    expect(result.rows.map(row => row.id)).toEqual(['shared:2', 'disk-only:1', 'tie:3', 'tie:1', 'live-only:1'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('non-error-failure'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('corrupt jsonl'))

    // Re-throws when signal aborts during persistence.open().
    abortState.controller = new AbortController()
    await expect(collectAccStats(ctx, abortState.controller.signal)).rejects.toThrow('non-error-failure')
  })
})
