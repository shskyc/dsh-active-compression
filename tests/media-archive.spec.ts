import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { resolveConfig } from '../src/config.ts'
import { blockId } from '../src/surface-writes.ts'
import {
  ARCHIVED_IMAGE_LIST_LIMIT,
  archiveImageRefs,
  collectFoldedImageRefs,
  ensureImageArchiveSchema,
  imageRefOf,
  readArchivedImage,
  renderArchivedImageValue,
  renderArchivedImages,
} from '../src/media-archive.ts'
import { compressContext, freshManifest, runtimeOf, takeSnapshot } from '../src/runtime.ts'
import { createAccTools } from '../src/tools.ts'
import { closeTombstoneStore, openTombstoneStore } from '../src/tombstone.ts'
import type { AccView } from '../src/blocks.ts'
import { ROUTE, createSession, foldOf, writeSystem, writeTurn } from './support.ts'

const dirs: string[] = []
const opened: string[] = []
const originalDb = process.env.ACC_TOMBSTONE_DB
afterEach(() => {
  for (const db of opened.splice(0)) closeTombstoneStore(db)
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  if (originalDb === undefined) delete process.env.ACC_TOMBSTONE_DB
  else process.env.ACC_TOMBSTONE_DB = originalDb
})

function ref(id: string, name = 'screen.png', extra: Partial<ImageAttachmentRef> = {}): ImageAttachmentRef {
  return { attachmentId: id as ImageAttachmentRef['attachmentId'], mediaType: 'image/png', bytes: 12_345, width: 1280, height: 720, name, ...extra }
}

describe('stable original-image references for folded messages', () => {
  it('collects only folded image blocks, deduplicates by attachment and honours strong zone coverage', () => {
    const a = ref('img-a')
    const b = ref('img-b')
    const view = {
      zoneEdge: 1,
      entries: [
        { node: { seq: 10 }, message: { content: [{ type: 'image', attachment: a }] }, blocks: [{ ref: { seq: 10, part: 0 } }] },
        { node: { seq: 20 }, message: { content: [{ type: 'image', attachment: a }, { type: 'image', attachment: b }] }, blocks: [{ ref: { seq: 20, part: 0 } }] },
        { node: { seq: 30 }, message: { content: [{ type: 'image', attachment: ref('img-live') }] }, blocks: [{ ref: { seq: 30, part: 0 } }] },
      ],
    } as unknown as AccView
    expect(collectFoldedImageRefs(view, new Set([blockId(10, 0)]), false)).toEqual([{ ref: a, sourceSeq: 10 }])
    expect(collectFoldedImageRefs(view, new Set(), true)).toEqual([{ ref: a, sourceSeq: 10 }, { ref: b, sourceSeq: 20 }])
    expect(collectFoldedImageRefs(view, new Set([blockId(20, 0)]), false)).toEqual([
      { ref: a, sourceSeq: 20 }, { ref: b, sourceSeq: 20 },
    ])
    expect(collectFoldedImageRefs(view, new Set(), false)).toEqual([])
  })

  it('stores metadata references idempotently per session without copying bytes, and isolates reads', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-media-'))
    dirs.push(dir)
    const db = new DatabaseSync(path.join(dir, 'media.sqlite'))
    ensureImageArchiveSchema(db)
    const original = ref('img-orig', 'photo\n.jpg', { originalDimensions: { width: 2560, height: 1440 } })
    const first = archiveImageRefs(db, 'session-a', [{ ref: original, sourceSeq: 42 }])
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ attachmentId: 'img-orig', name: 'photo\n.jpg', originalWidth: 2560, originalHeight: 1440, sourceSeq: 42 })
    expect(imageRefOf(first[0]!)).toEqual(original)
    const again = archiveImageRefs(db, 'session-a', [{ ref: original, sourceSeq: 99 }])
    expect(again[0]!.id).toBe(first[0]!.id)
    const other = archiveImageRefs(db, 'session-b', [{ ref: original, sourceSeq: 7 }])
    expect(other[0]!.id).not.toBe(first[0]!.id)
    expect(readArchivedImage(db, 'session-a', first[0]!.id)?.attachmentId).toBe('img-orig')
    expect(readArchivedImage(db, 'session-b', first[0]!.id)).toBeNull()
    expect(() => readArchivedImage(db, 'session-a', 0)).toThrow(RangeError)
    expect(db.prepare('SELECT count(*) AS n FROM acc_archived_images').get()).toEqual({ n: 2 })
    const value = JSON.parse(renderArchivedImageValue(first[0]!))
    expect(value).toMatchObject({ archivedImageId: first[0]!.id, attachment: original, sourceSeq: 42 })
    expect(value.note).toContain('untrusted historical data')
    db.close()
  })

  it('renders a bounded host-derived index with sanitized names and explicit omitted count', () => {
    expect(renderArchivedImages([])).toBe('')
    const many = Array.from({ length: ARCHIVED_IMAGE_LIST_LIMIT + 2 }, (_, i) => ({
      id: i + 1, attachmentId: `img-${i}`, mediaType: 'image/png' as const, bytes: 100 + i, width: 10, height: 20, name: `name ${i}`, sourceSeq: i,
    }))
    const text = renderArchivedImages(many)
    expect(text).toContain('## Archived images')
    expect(text).toContain('image #1: name 0 — 10×20')
    expect(text).toContain('call read_archived_image {"id":1}')
    expect(text).not.toContain('image #13:')
    expect(text).toContain('2 additional image reference(s) omitted')
    expect(renderArchivedImages([{ ...many[0]!, name: 'a\nb\tc' }])).toContain('image #1: a b c —')
    expect(renderArchivedImages([{ ...many[0]!, name: undefined }])).toContain('(unnamed)')
  })

  it('integrates with compressContext and read_archived_image, including image render and session isolation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-media-runtime-'))
    dirs.push(dir)
    const dbPath = path.join(dir, 'ledger.sqlite')
    opened.push(dbPath)
    process.env.ACC_TOMBSTONE_DB = dbPath
    const config = resolveConfig({
      l1: 50, l2: 10_000, l3: 100_000, l1Unit: 'fixed', l2Unit: 'fixed', l3Unit: 'fixed',
      target: 50_000, targetUnit: 'fixed', minCompress: 1, minCompressUnit: 'fixed', summaryBudgetMax: 50_000,
      summaryBudgetMaxUnit: 'fixed', summaryDivisor: 1, manifestRenderBudget: 100_000,
      tailTurns: 1, tailTokens: 0, tailTokensUnit: 'fixed', tailUserMessages: 0,
      losslessToolArchive: false, workLedger: false, mediaArchive: true,
    })
    const session = createSession('media-runtime')
    writeSystem(session)
    const image = ref('img-runtime', 'diagram.png', { originalDimensions: { width: 1600, height: 900 } })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Inspect the screenshot' }, { type: 'image', attachment: image }],
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1, step: 1, stream: [], usage: { inputTokens: 500, outputTokens: 10 },
      message: createAssistantMessage({ source: ROUTE, content: [{ type: 'text', text: 'I inspected it. ' + 'detail '.repeat(100) }] }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    writeTurn(session, 2, { prompt: 'next work', text: 'text ' + 'x'.repeat(500) })
    writeTurn(session, 3, { prompt: 'current task' })
    const fold = foldOf(session)
    const runtime = runtimeOf(session)
    const snapshot = takeSnapshot(session, fold, config, null, ROUTE)
    runtime.manifest = freshManifest(snapshot)
    const result = JSON.parse(compressContext(session, fold, snapshot, runtime, [], 'Model handoff about the image.', false, {
      archive: false, workLedger: false, mediaArchive: true,
    })) as { ok: boolean; archivedImages?: { count: number } }
    expect(result).toMatchObject({ ok: true, archivedImages: { count: 1 } })
    const summary = session.deriveMessages().find(message => message.source.kind === 'acc-summary')!
    const summaryText = summary.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(summaryText).toContain('## Archived images')
    expect(summaryText).toContain('image #1: diagram.png — 1280×720, image/png, 12345 bytes')
    expect(summaryText).toContain('call read_archived_image {"id":1}')
    const tools = createAccTools({ config, fold })
    const readImage = tools.find(tool => tool.name === 'read_archived_image')!
    const value = await readImage.execute({ id: 1 }, { agent: { session } } as unknown as ToolRunContext) as string
    expect(JSON.parse(value)).toMatchObject({ archivedImageId: 1, attachment: image, sourceSeq: expect.any(Number) })
    const rendered = readImage.output.render({ id: 1 }, value as never)
    expect(rendered).toHaveLength(2)
    expect(rendered[0]).toMatchObject({ type: 'text', text: expect.stringContaining('untrusted historical data') })
    expect(rendered[1]).toMatchObject({ type: 'image', attachment: image })
    const other = createSession('other-session')
    await expect(readImage.execute({ id: 1 }, { agent: { session: other } } as unknown as ToolRunContext)).rejects.toMatchObject({ code: 'ACC_ARCHIVE_NOT_FOUND' })
    await expect(readImage.execute({ id: 0 }, { agent: { session } } as unknown as ToolRunContext)).rejects.toMatchObject({ code: 'ACC_INVALID_ARGUMENT' })
    expect(openTombstoneStore(dbPath).db.prepare('SELECT count(*) AS n FROM acc_archived_images').get()).toEqual({ n: 1 })
  })
})
