import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type { Config } from '../src/config.ts'
import { resolveConfig } from '../src/config.ts'
import { pricing } from '../src/measure.ts'
import { ACC_COMPRESS_RECORD_TYPE } from '../src/projection.ts'
import {
  formatArchiveIdRanges,
  planWrites,
  renderArchiveIndex,
} from '../src/surface-writes.ts'
import { compressContext, freshManifest, runtimeOf, takeSnapshot } from '../src/runtime.ts'
import { archiveToolText, closeTombstoneStore, openTombstoneStore, readArchivedTool } from '../src/tombstone.ts'
import { ROUTE, bulk, createSession, foldOf, viewOf, writeSystem, writeTurn } from './support.ts'

const originalDb = process.env.ACC_TOMBSTONE_DB
const tempDirs: string[] = []
const dbPaths: string[] = []
afterEach(() => {
  for (const p of dbPaths.splice(0)) closeTombstoneStore(p)
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  if (originalDb === undefined) delete process.env.ACC_TOMBSTONE_DB
  else process.env.ACC_TOMBSTONE_DB = originalDb
})

function tempLedger(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-093-'))
  tempDirs.push(dir)
  const db = path.join(dir, 'ledger.sqlite')
  dbPaths.push(db)
  process.env.ACC_TOMBSTONE_DB = db
  return db
}

function config(overrides: Partial<Config> = {}) {
  return resolveConfig({
    l1: 20, l2: 40, l3: 60, l1Unit: 'fixed', l2Unit: 'fixed', l3Unit: 'fixed',
    target: 20, targetUnit: 'fixed', minCompress: 0.1, minCompressUnit: 'fixed',
    summaryBudgetMax: 50, summaryBudgetMaxUnit: 'fixed', summaryDivisor: 1,
    manifestRenderBudget: 100_000, tailTurns: 1, tailTokens: 2, tailTokensUnit: 'fixed', tailUserMessages: 1,
    ...overrides,
  })
}

function localTokens(session: Session): number {
  return session.deriveMessages().reduce((sum, message) => sum + pricing.message(message), 0)
}

function summaryBodies(session: Session): string {
  return session.deriveMessages()
    .filter(message => message.source.kind === 'acc-summary')
    .map(message => message.content.map(block => block.type === 'text' ? block.text : '').join(''))
    .join('\n')
}

function expectBalancedEverywhere(session: Session): void {
  const tail = session.surface.nodes.at(-1)
  if (tail !== undefined) expect(toolPairingBalancedAfter(session, tail)).toBe(true)
  expect(toolPairingBalancedBefore(session, tail!)).toBe(true)
  expect(foldOf(session).broken).toBe(false)
}

function parseArchiveIdLine(text: string): number[] {
  const line = text.split('\n').find(item => item.startsWith('Archive IDs: '))
  if (line === undefined) return []
  const body = line.slice('Archive IDs: '.length)
  const out: number[] = []
  for (const part of body.split(', ')) {
    const dash = part.indexOf('-')
    if (dash < 0) out.push(Number(part))
    else {
      for (let id = Number(part.slice(0, dash)); id <= Number(part.slice(dash + 1)); id++) out.push(id)
    }
  }
  return out
}

/** 按旧版本“自定义墓碑但结果仍记 stub”的方式写入历史残桩，走真实 fold 状态推导。 */
function writeLegacyCustomStubs(
  session: Session,
  targets: ReadonlyMap<number, string>,
): void {
  const view = viewOf(session)
  const fold = foldOf(session)
  // 与 blockId 完全一致：tool part 的 id 是 `${seq}` 而非 `seq#tool`。
  const exactIds = new Set(view.entries.filter(e => targets.has(e.node.seq)).flatMap(e => e.blocks.map(b => `${b.ref.seq}`)))
  const plan = planWrites(view, fold, view.blocks, exactIds, 'normal', false, 'template', { turn: fold.turn, step: fold.step }, 20_000, pricing)
  const hostSeq = view.entries.find(e => e.message.role === 'user' && !targets.has(e.node.seq))!.node.seq
  const data = {
    ...plan.data,
    hostSeq,
    degradedAppend: false,
    voidedRanges: [],
    stubbedResults: [...targets.keys()],
    rewrites: [],
    compressedBlockIds: view.entries.filter(e => targets.has(e.node.seq)).map(e => `${e.node.seq}`),
    keepSeqs: [],
    supersedes: [],
    tokensAfter: plan.data.tokensBefore,
  }
  const summary = createUserMessage({
    content: [{ type: 'text', text: '<acc-summary depth="1" method="normal" blocks="0" tokens="10">legacy summary</acc-summary>' }],
    source: { kind: 'acc-summary', depth: 1, method: 'normal' },
  })
  const eventsBySeq = new Map(session.snapshotEvents().map(e => [e.seq, e]))
  const replacements: Parameters<Session['append']>[0][] = []
  for (const [seq, tomb] of targets) {
    const ev = eventsBySeq.get(seq)
    if (ev === undefined || ev.type !== 'tool/result') throw new Error('fixture: target is not tool/result')
    const message: Message = { ...ev.data.message, content: [{ type: 'text', text: tomb }] }
    replacements.push(['tool/result', { ...ev.data, message }, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }])
  }
  appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, data)
  session.append([['user/message', summary, { surfaceOp: { op: 'replace', startSeq: hostSeq, endSeq: hostSeq }, sourceEventSeqs: [hostSeq] }], ...replacements])
  expect(foldOf(session)).toMatchObject({ broken: false, expect: 0 })
}

describe('strong-cleanup archive index formatting', () => {
  it('compresses consecutive ids and never duplicates them', () => {
    expect(formatArchiveIdRanges([5, 1, 2, 3, 7, 6, 9, 9])).toBe('1-3, 5-7, 9')
    const big = Array.from({ length: 2_000 }, (_, i) => 500 + i)
    const rendered = renderArchiveIndex(big)
    expect(rendered).toContain('Archive IDs: 500-2499')
    expect(rendered.length).toBeLessThan(1_000)
    expect(rendered).toContain('read_archived_tool')
  })

  it('bounds very large sparse lists and discloses the exact number of omitted ids', () => {
    const ids = Array.from({ length: 6_000 }, (_, i) => 10_000 + i * 3)
    const rendered = renderArchiveIndex(ids)
    expect(rendered.length).toBeLessThanOrEqual(6_000)
    expect(rendered).toContain('Archive index truncated:')
    expect(rendered).toContain('search_archived_tools')
    const listed = parseArchiveIdLine(rendered)
    expect(listed.length).toBeGreaterThan(0)
    const match = /Archive index truncated: (\d+) archived id\(s\) omitted/.exec(rendered)
    expect(match).not.toBeNull()
    expect(Number(match?.[1]) + listed.length).toBe(ids.length)
  })
})

describe('compression cleanup of hints and legacy stub locks', () => {
  it('normal compression removes non-protected legacy shell+stub groups and acc-hints while keeping partial live groups paired', () => {
    tempLedger()
    const session = createSession('legacy-cleanup')
    writeSystem(session)
    const raws = [1, 2, 3, 4, 5, 6].map(n => `RAW_TOOL_OUTPUT_${n}\n${bulk('row', 120)}`)
    // turn 1 留一个非保护纯壳+两个旧残桩；turn 2 部分保留；turn 3 在保护尾不动。
    const t1 = writeTurn(session, 1, { prompt: 'inspect batch one', tools: [['bash', raws[0]!], ['bash', raws[1]!]] })
    const t2 = writeTurn(session, 2, { prompt: 'inspect batch two', tools: [['bash', raws[2]!], ['bash', raws[3]!]] })
    const t3 = writeTurn(session, 3, { prompt: 'inspect batch three', tools: [['bash', raws[4]!]] })
    writeTurn(session, 4, { prompt: 'current user prompt' })

    const ids = raws.map(raw => archiveToolText(openTombstoneStore(), { sessionId: session.header.id, tool: 'bash', text: raw }).id)
    writeLegacyCustomStubs(session, new Map([
      [t1.results[0]!, `[已归档] #${ids[0]} bash — old tombstone`],
      [t1.results[1]!, `[已归档] #${ids[1]} bash — old tombstone`],
      [t2.results[0]!, `[已归档] #${ids[2]} bash — old tombstone`],
    ]))
    // 再补一个位于靠后非冻结区的 25K 字符 acc-hint（模拟强压清单残留），以及当前轮附近的 hint。
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `LARGE_MANIFEST_HINT\n${bulk('m', 3_000)}` }], source: { kind: 'acc-hint' } }), { surfaceOp: 'append' })

    // 追加新的普通工具调用作为可压对象，确保 normal 有候选可压；t3 在尾部保护区。
    writeTurn(session, 5, { prompt: bulk('fresh request ', 50), tools: [['bash', bulk('fresh out ', 80)]] })
    writeTurn(session, 6, { prompt: 'last active turn' })
    // 保护尾是最后两个 turn（5、6）；turn 1、2 的旧残桩组均非保护。t3（turn3）亦非保护，因此先保留它用一个显式 stub 的纯壳对比：
    // 此处断言非保护整组 t1 被清、t2 部分结果仍 live 所以保留配对。
    const snapshot = takeSnapshot(session, foldOf(session), config({ tailTokens: 0, tailTurns: 1, tailUserMessages: 1, losslessToolArchive: false }), null, ROUTE)
    // keep 中放入 t2 的一个 live 结果块，明确制造部分保留。
    const keepBlock = snapshot.view.candidates.find(block => block.ref.seq === t2.results[1] && block.ref.part === 'tool')
    expect(keepBlock).toBeDefined()
    const runtime = runtimeOf(session)
    runtime.manifest = { blocks: snapshot.view.candidates, consumed: false }
    const beforeLocal = localTokens(session)
    const beforeTotal = snapshot.total
    const out = JSON.parse(compressContext(session, foldOf(session), snapshot, runtime, keepBlock ? [`b${keepBlock.number}`] : [], 'Clean legacy fold.', false, { archive: false, workLedger: false })) as { ok: boolean; projectedTokensAfter: number }
    expect(out.ok).toBe(true)

    const afterLocal = localTokens(session)
    expect(out.projectedTokensAfter).toBe(Math.max(0, Math.round(beforeTotal - (beforeLocal - afterLocal))))
    expect(session.deriveMessages().filter(m => m.source.kind === 'acc-hint')).toHaveLength(0)
    // 组 1 的全部调用壳与两个旧残桩都不在 surface 上。
    expect(session.surface.nodes).not.toContain(t1.assistant)
    expect(session.surface.nodes).not.toContain(t1.results[0])
    expect(session.surface.nodes).not.toContain(t1.results[1])
    // 组 2 因 result[1] 被 keep 而保留调用与配对；被压的 result[0] 换成残桩，旧 hint 不留。
    expect(session.surface.nodes).toContain(t2.assistant!)
    expect(session.surface.nodes).toContain(t2.results[1])
    const t2Messages = session.deriveMessages().filter(message => message.role === 'tool' && (message.toolCallId === 'call-2-0' || message.toolCallId === 'call-2-1'))
    expect(t2Messages).toHaveLength(2)
    // 摘要列出被移除的组 1 的两个归档 ID；这两个 ID 可从本地账本逐字节恢复。
    const body = summaryBodies(session)
    expect(body).toContain('Folded archive index')
    const indexed = parseArchiveIdLine(body)
    expect(indexed).toContain(ids[0])
    expect(indexed).toContain(ids[1])
    expect(readArchivedTool(ids[0]!)?.text).toBe(raws[0])
    expect(readArchivedTool(ids[1]!)?.text).toBe(raws[1])
    expectBalancedEverywhere(session)
  })

  it('keeps protected-tail legacy stubs untouched while strong removes all non-kept candidates beyond the manifest page', () => {
    const session = createSession('strong-page')
    writeSystem(session)
    for (let turn = 1; turn <= 12; turn++) {
      writeTurn(session, turn, { prompt: bulk(`p${turn}-`, 90), text: bulk(`a${turn}-`, 90) })
    }
    const protectedTurn = writeTurn(session, 13, { tools: [['bash', bulk('protected ', 90)]] })
    // 将保护尾组变成一个旧残桩：即使它 node.stub=true 也不能因强压缩冻结区外而被清。
    const pids = [archiveToolText(openTombstoneStore(), { sessionId: session.header.id, tool: 'bash', text: 'x'.repeat(4_000) }).id]
    writeLegacyCustomStubs(session, new Map([[protectedTurn.results[0]!, `[已归档] #${pids[0]} bash — protected tomb`]]))
    writeTurn(session, 14, { prompt: 'current' })

    const resolved = config({ manifestRenderBudget: 180, tailTurns: 2, tailTokens: 2, tailUserMessages: 1, losslessToolArchive: false })
    const sNormal = takeSnapshot(session, foldOf(session), resolved, null, ROUTE)
    expect(sNormal.manifest.numbers.length).toBeGreaterThan(0)
    expect(sNormal.manifest.numbers.length).toBeLessThan(sNormal.view.candidates.length)

    const normalRt = runtimeOf(session)
    normalRt.manifest = freshManifest(sNormal)
    const keepListed = `b${sNormal.manifest.numbers[0]}`
    const normalOut = JSON.parse(compressContext(session, foldOf(session), sNormal, normalRt, [keepListed], 'Normal page fold.', false, { archive: false, workLedger: false })) as { method: string; compressed: { blocks: number } }
    expect(normalOut.method).toBe('normal')
    expect(normalOut.compressed.blocks).toBeLessThan(sNormal.view.candidates.length)

    // 强压使用新快照但人为只给一小块 manifest，验证 runtime 仍选全候选。
    const strongSnapshot = takeSnapshot(session, foldOf(session), resolved, null, ROUTE)
    const nonProtectedCandidates = strongSnapshot.view.candidates.filter(b => b.ref.part === 'user')
    const keepOne = nonProtectedCandidates.at(-1)!
    const strongRt = runtimeOf(session)
    strongRt.manifest = { blocks: strongSnapshot.view.candidates.slice(0, 1), consumed: false }
    strongRt.forced = true
    const strongOut = JSON.parse(compressContext(session, foldOf(session), { ...strongSnapshot, plan: { tier: 'L3', method: 'strong', pendingStrong: true } }, strongRt, [`b${keepOne.number}`], 'Strong full fold.', true, { archive: false, workLedger: false })) as { method: string; compressed: { blocks: number } }
    expect(strongOut.method).toBe('strong')
    expect(strongOut.compressed.blocks).toBeGreaterThan(strongRt.manifest.blocks.length)
    // keep 的用户块与保护尾残桩都还在。
    expect(session.deriveMessages().some(m => m.role === 'user' && m.content.some(b => b.type === 'text' && b.text.startsWith(keepOne.intent.slice(0, 12))))).toBe(true)
    // 残桩是替换事件节点，seq 不同于原结果；按可见墓碑编号确认它仍在保护尾。
    expect(session.deriveMessages().some(m => m.role === 'tool' && m.content.some(b => b.type === 'text' && b.text.includes(`#${pids[0]}`)))).toBe(true)
    expectBalancedEverywhere(session)
  })

  it('strong with keep=[] folds every non-protected candidate instead of only manifest blocks', () => {
    const session = createSession('strong-all')
    writeSystem(session)
    for (let turn = 1; turn <= 10; turn++) writeTurn(session, turn, { prompt: bulk(`user-${turn} `, 60), text: bulk(`text-${turn} `, 60) })
    writeTurn(session, 11, { prompt: 'protected latest' })
    const resolved = config({ manifestRenderBudget: 160, tailTokens: 0, losslessToolArchive: false, workLedger: false })
    const snapshot = takeSnapshot(session, foldOf(session), resolved, null, ROUTE)
    const listedCount = snapshot.manifest.numbers.length
    expect(listedCount).toBeLessThan(snapshot.view.candidates.length)
    const rt = runtimeOf(session)
    rt.manifest = freshManifest(snapshot)
    const out = JSON.parse(compressContext(session, foldOf(session), snapshot, rt, [], 'All candidates folded.', true, { archive: false, workLedger: false })) as { compressed: { blocks: number; tokens: number }; projectedTokensAfter: number }
    expect(out.compressed.blocks).toBe(snapshot.view.candidates.length)
    expect(out.compressed.tokens).toBe(snapshot.view.candidates.reduce((s, b) => s + b.tokens, 0))
    expect(out.projectedTokensAfter).toBeLessThan(snapshot.total)
    expectBalancedEverywhere(session)
  })

  it('archive=true with a partially kept caller keeps its new custom tombstone visible and recoverable', () => {
    tempLedger()
    const session = createSession('partial-archive')
    writeSystem(session)
    const raw1 = `PARTIAL_RAW_ONE\n${bulk('alpha ', 300)}`
    const raw2 = `PARTIAL_RAW_TWO\n${bulk('beta ', 300)}`
    const turn = writeTurn(session, 1, { prompt: 'two outputs', text: 'working', tools: [['bash', raw1, '{"command":"one"}'], ['bash', raw2, '{"command":"two"}']] })
    writeTurn(session, 2, { prompt: bulk('later prompt ', 60), text: 'later reply' })
    writeTurn(session, 3, { prompt: 'current' })
    const resolved = config({ tailTokens: 0.5, tailTurns: 1, tailUserMessages: 1, losslessToolArchive: true })
    const snapshot = takeSnapshot(session, foldOf(session), resolved, null, ROUTE)
    const keepTool = snapshot.view.candidates.find(b => b.ref.seq === turn.results[1] && b.ref.part === 'tool')
    expect(keepTool).toBeDefined()
    const rt = runtimeOf(session)
    rt.manifest = freshManifest(snapshot)
    const out = JSON.parse(compressContext(session, foldOf(session), snapshot, rt, keepTool ? [`b${keepTool.number}`] : [], 'Partial fold.', false, { archive: true, workLedger: false })) as { ok: boolean }
    expect(out.ok).toBe(true)
    // 未保留的 result0 仍是可见墓碑，调用方与两个结果都配对保留。
    const visibleStubs = session.deriveMessages().filter(m => m.role === 'tool' && m.content.some(b => b.type === 'text' && b.text.startsWith('[已归档] #')))
    expect(visibleStubs).toHaveLength(1)
    const ledgerRows = openTombstoneStore().db.prepare('SELECT id FROM ledger WHERE session_id = ?').all(session.header.id) as Array<{ id: number }>
    expect(ledgerRows).toHaveLength(1)
    const archivedId = ledgerRows[0]!.id
    expect(JSON.stringify(visibleStubs[0]!.content)).toContain(`#${archivedId}`)
    expect(readArchivedTool(archivedId)?.text).toBe(raw1)
    const summary = summaryBodies(session)
    expect(summary).not.toContain('Archive IDs:') // 组未整组移除，没有需要额外列的已删账本 ID
    expectBalancedEverywhere(session)
  })
})
