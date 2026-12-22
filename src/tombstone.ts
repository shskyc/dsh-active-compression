// @ts-nocheck
// SPDX-License-Identifier: MIT
/**
 * ACC 无损工具结果归档：账本 schema、zstd blob 与墓碑格式与 context-tomb-stone 兼容，
 * 因此已有的 `ctm show <id>` / `ctm list` 可直接读取 ACC 归档的内容。
 *
 * Attribution: independently adapted from context-tomb-stone
 * https://github.com/Lng-ux/context-tomb-stone (MIT).
 * Copyright (c) 2026 Lng-ux
 * Full license text: THIRD_PARTY_NOTICES.md.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { redactLedgerText } from './work-ledger.ts'

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, workspace TEXT, started_at INTEGER, last_seen INTEGER, state TEXT);
CREATE TABLE IF NOT EXISTS blobs (hash TEXT PRIMARY KEY, bytes BLOB, raw_size INTEGER NOT NULL, codec TEXT NOT NULL, refcount INTEGER NOT NULL DEFAULT 1, first_seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, session_id TEXT NOT NULL,
  turn INTEGER, step INTEGER, call_id TEXT, tool TEXT, args_digest TEXT,
  reason TEXT NOT NULL, blob_hash TEXT, facts TEXT, tombstone TEXT, snippet TEXT,
  state TEXT NOT NULL DEFAULT 'kept', last_read INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ledger_session ON ledger(session_id, at);
CREATE INDEX IF NOT EXISTS idx_ledger_call ON ledger(call_id);
CREATE INDEX IF NOT EXISTS idx_ledger_hash ON ledger(blob_hash);
`
const FTS = `
CREATE VIRTUAL TABLE IF NOT EXISTS ledger_fts USING fts5(snippet, tombstone, content='ledger', content_rowid='id', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS ledger_ai AFTER INSERT ON ledger BEGIN
  INSERT INTO ledger_fts(rowid, snippet, tombstone) VALUES (new.id, new.snippet, new.tombstone);
END;
CREATE TRIGGER IF NOT EXISTS ledger_ad AFTER DELETE ON ledger BEGIN
  INSERT INTO ledger_fts(ledger_fts, rowid, snippet, tombstone) VALUES ('delete', old.id, old.snippet, old.tombstone);
END;
`

/** 账本默认位置：优先 CTM_HOME / ACC_TOMBSTONE_HOME；否则与 CTM 共用本地账本。 */
export function tombstoneDbPath() {
  const explicit = process.env.ACC_TOMBSTONE_DB?.trim()
  if (explicit) return explicit
  const home = process.env.CTM_HOME?.trim() || process.env.ACC_TOMBSTONE_HOME?.trim()
  if (home) return path.join(home, 'ledger.sqlite')
  const local = process.env.LOCALAPPDATA?.trim()
  return local
    ? path.join(local, 'context-tomb-stone', 'ledger.sqlite')
    : path.join(os.homedir(), '.local', 'state', 'context-tomb-stone', 'ledger.sqlite')
}

const stores = new Map()
/** 打开（或复用）与 CTM 兼容的 SQLite 账本。 */
export function openTombstoneStore(dbPath = tombstoneDbPath()) {
  const cached = stores.get(dbPath)
  if (cached) return cached
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec(SCHEMA)
  const cols = db.prepare('PRAGMA table_info(ledger)').all().map(c => c.name)
  if (!cols.includes('last_read')) db.exec('ALTER TABLE ledger ADD COLUMN last_read INTEGER')
  let hasFts = true
  try { db.exec(FTS) } catch { hasFts = false }
  const store = { db, hasFts, path: dbPath }
  stores.set(dbPath, store)
  return store
}

/** 关闭并移除缓存的账本句柄（测试与受控关闭时使用）。 */
export function closeTombstoneStore(dbPath = tombstoneDbPath()) {
  const store = stores.get(dbPath)
  if (!store) return
  try { store.db.close() } catch {}
  stores.delete(dbPath)
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 提取适合墓碑的一行关键事实（错误、端口、路径、版本优先）。 */
export function extractFacts(text, limit = 4) {
  const cands = []
  const seen = new Set()
  const lines = String(text).split('\n')
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim()
    if (!t || t.length > 200 || seen.has(t)) continue
    let p = -1
    if (/Traceback|Error\b|ERROR|error:|失败|退出码|exit code|ENOENT|EACCES|Cannot /.test(t)) p = 0
    else if (/\b(port|端口)\b\s*[:=]|127\.0\.0\.1:\d+|\b\d{1,3}(\.\d{1,3}){3}:\d+\b|listening on/i.test(t)) p = 1
    else if (/[A-Za-z]:\\[^\s"']{3,}|\/[\w.-]+\/[\w./-]{3,}/.test(t) && /\d/.test(t)) p = 2
    else if (/\bv?\d+\.\d+\.\d+\b/.test(t) && /\b(node|python|pnpm|npm|version|版)\b/i.test(t)) p = 3
    if (p < 0) continue
    seen.add(t)
    cands.push({ p, i, t })
  }
  cands.sort((a, b) => a.p - b.p || a.i - b.i)
  // 墓碑会进入模型/工具卡片；原始字节仍在 blob，摘要事实采用同一 best-effort 脱敏。
  return cands.slice(0, limit).map(c => redactLedgerText(c.t))
}

/** 与 CTM 相同格式的墓碑文本，含账本 id 和原文哈希前缀。 */
export function tombstoneMarker(id, tool, facts, hash) {
  const briefText = facts.length ? `— 关键：${facts.slice(0, 2).join(' / ')}` : '— 原文在账本'
  const brief = [...briefText].slice(0, 120).join('')
  return `[已归档] #${id} ${tool || 'tool'} ${brief} · sha256:${hash.slice(0, 8)}`
}

function writeOnceTx(store, sessionId, tool, callId, text, now, reason = 'acc-compress') {
  const { db } = store
  const hash = sha256(text)
  let tx = false
  try { db.exec('BEGIN IMMEDIATE'); tx = true } catch { tx = false }
  try {
    const reused = db.prepare("SELECT id, tombstone FROM ledger WHERE session_id = ? AND blob_hash = ? AND state = 'kept' ORDER BY id LIMIT 1").get(sessionId, hash)
    if (reused) {
      const id = Number(reused.id)
      const tomb = typeof reused.tombstone === 'string' && reused.tombstone ? reused.tombstone : tombstoneMarker(id, tool, extractFacts(text), hash)
      if (tomb !== reused.tombstone) db.prepare('UPDATE ledger SET tombstone = ? WHERE id = ?').run(tomb, id)
      if (tx) db.exec('COMMIT')
      return { id, tomb, hash, bytes: Buffer.byteLength(text, 'utf8') }
    }
    const row = db.prepare('SELECT hash FROM blobs WHERE hash = ?').get(hash)
    if (!row) {
      const raw = Buffer.from(text, 'utf8')
      db.prepare('INSERT OR IGNORE INTO blobs(hash, bytes, raw_size, codec, refcount, first_seen) VALUES (?,?,?,?,1,?)').run(hash, zlib.zstdCompressSync(raw), raw.byteLength, 'zstd', now)
    } else {
      db.prepare('UPDATE blobs SET refcount = refcount + 1 WHERE hash = ?').run(hash)
    }
    db.prepare(
      `INSERT INTO ledger(at, session_id, turn, step, call_id, tool, args_digest, reason, blob_hash, facts, snippet, state, last_read)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'kept',?)`,
    ).run(now, sessionId, null, null, callId ?? null, tool ?? 'tool', null, reason, hash, JSON.stringify(extractFacts(text)), text.replace(/\s+/g, ' ').slice(0, 160), null)
    const id = Number(db.prepare('SELECT last_insert_rowid() AS n').get().n)
    const tomb = tombstoneMarker(id, tool, extractFacts(text), hash)
    db.prepare('UPDATE ledger SET tombstone = ? WHERE id = ?').run(tomb, id)
    if (tx) db.exec('COMMIT')
    return { id, tomb, hash, bytes: Buffer.byteLength(text, 'utf8') }
  } catch (error) {
    if (tx) { try { db.exec('ROLLBACK') } catch {} }
    throw error
  }
}

/** 把一段工具原文写入账本并返回墓碑；同会话同内容会复用已有 id。 */
export function archiveToolText(store, { sessionId, tool, callId, text, now = Date.now(), reason = 'acc-compress' }) {
  let lastErr
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return writeOnceTx(store, sessionId, tool, callId, text, now, reason) } catch (error) {
      lastErr = error
      if (!/SQLITE_BUSY|UNIQUE constraint|database is locked/i.test(String(error?.message ?? error))) throw error
    }
  }
  throw lastErr
}

/** 读取账本原文（供工具/诊断与自动化验收使用）。 */
export function readArchivedTool(id, store = openTombstoneStore()) {
  const row = store.db.prepare(`SELECT l.id, l.session_id, l.call_id, l.tool, l.tombstone, l.state, l.at, l.last_read, b.bytes, b.codec, b.raw_size
    FROM ledger l JOIN blobs b ON b.hash = l.blob_hash WHERE l.id = ?`).get(Number(id))
  if (!row || row.state !== 'kept' || !row.bytes) return null
  const text = row.codec === 'zstd' ? zlib.zstdDecompressSync(row.bytes).toString('utf8') : Buffer.from(row.bytes).toString('utf8')
  try {
    store.db.prepare('UPDATE ledger SET last_read = ? WHERE id = ?').run(Date.now(), Number(id))
  } catch {}
  return { id: Number(row.id), sessionId: row.session_id, callId: row.call_id, tool: row.tool, tombstone: row.tombstone, rawSize: Number(row.raw_size), text }
}

/** 列出某会话的归档摘要（不返回原文）。 */
export function listArchivedTools(sessionId, store = openTombstoneStore()) {
  return store.db.prepare(`SELECT id, at, call_id AS callId, tool, raw_size AS rawSize, tombstone FROM ledger
    LEFT JOIN blobs ON ledger.blob_hash = blobs.hash WHERE session_id = ? AND state = 'kept' ORDER BY id`).all(sessionId)
}
