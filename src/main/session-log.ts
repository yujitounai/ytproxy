import { chmodSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createIntruderStore, type IntruderStore } from './intruder-store.js'
import { createRepeaterStore, type RepeaterStore } from './repeater-store.js'
import { readTokenSource, type TokenSource } from '../shared/token.js'
import { contentTypeOf, historyLabel, historyNote, historySource, historySummary, type ExchangeDetail, type HistoryHit, type HistoryLabel, type HistorySummary, type WebSocketFrame, type WebSocketKind, type WebSocketLog } from '../shared/types.js'

const columns = 'id, source, method, url, status, length, duration_ms, protocol, error, request_text, response_text, read_only, content_type, label, note'
const SEARCH_LIMIT = 500

export type SessionLog = {
  filePath: string
  upsert(detail: ExchangeDetail): void
  addWebSocket(exchangeId: number, message: WebSocketFrame): WebSocketLog | null
  webSocketMessages(exchangeId: number): WebSocketLog[]
  clear(): void
  replace(items: ExchangeDetail[]): void
  count(): number
  maxId(): number
  summaries(): HistorySummary[]
  summary(id: number): HistorySummary | null
  annotate(id: number, patch: { label?: HistoryLabel | ''; note?: string }): HistorySummary | null
  search(text: string): HistoryHit[]
  get(id: number): ExchangeDetail | null
  entries(): Generator<ExchangeDetail>
  repeater: RepeaterStore
  intruder: IntruderStore
  token: { save(source: TokenSource): void; load(): TokenSource | null }
  settleUnfinished(): void
  copyTo(target: string): void
  reclaim(): void
  close(): void
}

export function openSessionLog(filePath: string): SessionLog {
  const db = new DatabaseSync(filePath)
  try {
    return prepareSession(db, filePath)
  } catch (error) {
    db.close()
    throw error
  }
}

function prepareSession(db: DatabaseSync, filePath: string): SessionLog {
  chmodSync(filePath, 0o600)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS websocket_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      exchange_id INTEGER NOT NULL,
      direction TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      length INTEGER NOT NULL,
      truncated INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS websocket_messages_exchange ON websocket_messages(exchange_id, id);
    CREATE TABLE IF NOT EXISTS exchanges (
      id INTEGER PRIMARY KEY,
      source TEXT NOT NULL,
      method TEXT NOT NULL,
      url TEXT NOT NULL,
      status INTEGER,
      length INTEGER,
      duration_ms INTEGER,
      protocol TEXT NOT NULL,
      error TEXT,
      request_text TEXT NOT NULL,
      response_text TEXT NOT NULL,
      read_only INTEGER NOT NULL,
      content_type TEXT NOT NULL DEFAULT ''
    );
  `)
  ensureExchangeColumns(db)
  const upsert = db.prepare(`
    INSERT INTO exchanges (${columns})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source = excluded.source,
      method = excluded.method,
      url = excluded.url,
      status = excluded.status,
      length = excluded.length,
      duration_ms = excluded.duration_ms,
      protocol = excluded.protocol,
      error = excluded.error,
      request_text = excluded.request_text,
      response_text = excluded.response_text,
      read_only = excluded.read_only,
      content_type = excluded.content_type
  `)
  const summaryOneStmt = db.prepare(`
    SELECT id, source, method, url, status, length, protocol, error, content_type, label, note
    FROM exchanges
    WHERE id = ?
  `)
  const annotateStmt = db.prepare('UPDATE exchanges SET label = ?, note = ? WHERE id = ?')
  const summaryStmt = db.prepare(`
    SELECT id, source, method, url, status, length, protocol, error, content_type, label, note
    FROM exchanges
    ORDER BY id DESC
  `)
  const searchStmt = db.prepare(`
    SELECT id, url, request_text, response_text
    FROM exchanges
    WHERE lower(url) LIKE ? ESCAPE '\\'
       OR lower(method) LIKE ? ESCAPE '\\'
       OR lower(request_text) LIKE ? ESCAPE '\\'
       OR lower(response_text) LIKE ? ESCAPE '\\'
    ORDER BY id DESC
    LIMIT ${SEARCH_LIMIT}
  `)
  const getStmt = db.prepare(`SELECT ${columns} FROM exchanges WHERE id = ?`)
  const insertMessage = db.prepare(`
    INSERT INTO websocket_messages (exchange_id, direction, kind, text, length, truncated)
    SELECT id, ?, ?, ?, ?, ? FROM exchanges WHERE id = ?
  `)
  const listMessages = db.prepare(`
    SELECT id, direction, kind, text, length, truncated
    FROM websocket_messages
    WHERE exchange_id = ?
    ORDER BY id ASC
  `)
  const clearStmt = db.prepare('DELETE FROM exchanges')
  const clearMessages = db.prepare('DELETE FROM websocket_messages')
  const countStmt = db.prepare('SELECT COUNT(*) AS n FROM exchanges')
  const maxStmt = db.prepare('SELECT MAX(id) AS max FROM exchanges')
  const settleStmt = db.prepare('UPDATE exchanges SET error = ? WHERE status IS NULL AND error IS NULL')
  const repeater = createRepeaterStore(db)
  const intruder = createIntruderStore(db)
  db.exec('CREATE TABLE IF NOT EXISTS token_state (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)')
  const putToken = db.prepare('INSERT INTO token_state (id, value) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value')
  const getToken = db.prepare('SELECT value FROM token_state WHERE id = 1')
  let closed = false

  // 消した通信の中身を、ファイルの空き領域や WAL に残さない。読み取り中で待つと画面が止まるので、待たずに諦める。
  function compact(): void {
    try {
      db.exec('PRAGMA busy_timeout = 0; VACUUM; PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // 空き領域は、次の書き込みで使われる。
    } finally {
      db.exec('PRAGMA busy_timeout = 5000')
    }
  }

  return {
    filePath,
    repeater,
    intruder,
    upsert(detail) {
      upsert.run(
        detail.id,
        detail.source,
        detail.method,
        detail.url,
        detail.status,
        detail.length,
        detail.durationMs,
        detail.protocol,
        detail.error,
        detail.requestText,
        detail.responseText,
        detail.readOnly ? 1 : 0,
        contentTypeOf(detail.responseText),
        historyLabel(detail.label),
        historyNote(detail.note),
      )
    },
    summary(id) {
      const row = summaryOneStmt.get(id)
      return row ? toSummary(asRow(row)) : null
    },
    annotate(id, patch) {
      const current = this.get(id)
      if (!current) return null
      const label = patch.label === undefined ? historyLabel(current.label) : historyLabel(patch.label)
      const note = patch.note === undefined ? historyNote(current.note) : historyNote(patch.note)
      annotateStmt.run(label, note, id)
      const next = this.get(id)
      return next ? historySummary(next) : null
    },
    addWebSocket(exchangeId, message) {
      const clean = cleanFrame(message)
      if (!clean) return null
      const result = insertMessage.run(clean.direction, clean.kind, clean.text, clean.length, clean.truncated ? 1 : 0, exchangeId)
      if (!result.changes) return null
      return { id: Number(result.lastInsertRowid), ...clean }
    },
    webSocketMessages(exchangeId) {
      return listMessages.all(exchangeId).map((row) => toWebSocket(asRow(row)))
    },
    clear() {
      clearStmt.run()
      clearMessages.run()
      compact()
    },
    replace(items) {
      db.exec('BEGIN')
      try {
        clearStmt.run()
        clearMessages.run()
        for (const detail of items) this.upsert(detail)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      compact()
    },
    count() {
      return numberOrNull(asRow(countStmt.get()).n) ?? 0
    },
    maxId() {
      return numberOrNull(asRow(maxStmt.get()).max) ?? 0
    },
    summaries() {
      return summaryStmt.all().map((row) => toSummary(asRow(row)))
    },
    search(text) {
      const needle = text.trim().toLowerCase().slice(0, 200)
      if (!needle) return []
      const pattern = `%${needle.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
      return searchStmt.all(pattern, pattern, pattern, pattern).map((row) => toHit(asRow(row), needle))
    },
    get(id) {
      const row = getStmt.get(id)
      return row ? toDetail(asRow(row)) : null
    },
    *entries() {
      const reader = new DatabaseSync(filePath, { readOnly: true })
      try {
        reader.exec('PRAGMA busy_timeout = 5000')
        const stmt = reader.prepare(`SELECT ${columns} FROM exchanges ORDER BY id DESC`)
        for (const row of stmt.iterate()) yield toDetail(asRow(row))
      } finally {
        reader.close()
      }
    },
    token: {
      save: (source) => void putToken.run(JSON.stringify(source)),
      load() {
        const row = getToken.get()
        return row ? readTokenSource(JSON.parse(stringOf(asRow(row).value))) : null
      },
    },
    settleUnfinished() {
      settleStmt.run('応答を記録する前に終了しました')
    },
    reclaim() {
      if (numberOrNull(asRow(db.prepare('PRAGMA freelist_count').get()).freelist_count)) compact()
    },
    copyTo(target) {
      // 先に空のファイルを作り、書いている間もほかのユーザーから読めないようにする。
      writeFileSync(target, '', { flag: 'wx', mode: 0o600 })
      db.prepare('VACUUM INTO ?').run(target)
    },
    close() {
      if (closed) return
      closed = true
      try {
        db.exec('PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        // 失敗しても、消すファイルなら困らない。残すファイルなら、次に開いたときに WAL から戻る。
      }
      db.close()
    },
  }
}

export function discardSession(session: SessionLog): void {
  session.close()
  removeSessionFile(session.filePath)
}

export function removeSessionFile(filePath: string): void {
  rmSync(filePath, { force: true })
  rmSync(`${filePath}-wal`, { force: true })
  rmSync(`${filePath}-shm`, { force: true })
}

function asRow(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function toSummary(row: Record<string, unknown>): HistorySummary {
  return {
    id: numberOrNull(row.id) ?? 0,
    source: historySource(row.source),
    method: stringOf(row.method),
    url: stringOf(row.url),
    status: numberOrNull(row.status),
    length: numberOrNull(row.length),
    protocol: stringOf(row.protocol),
    contentType: stringOf(row.content_type),
    error: row.error === null || row.error === undefined ? null : stringOf(row.error),
    label: historyLabel(row.label),
    note: historyNote(row.note),
  }
}

function toHit(row: Record<string, unknown>, needle: string): HistoryHit {
  const id = numberOrNull(row.id) ?? 0
  const request = stringOf(row.request_text)
  const response = stringOf(row.response_text)
  const url = stringOf(row.url)
  const requestAt = request.toLowerCase().indexOf(needle)
  if (requestAt >= 0) return { id, side: 'request', at: requestAt, snippet: excerpt(request, requestAt, needle.length) }
  const responseAt = response.toLowerCase().indexOf(needle)
  if (responseAt >= 0) return { id, side: 'response', at: responseAt, snippet: excerpt(response, responseAt, needle.length) }
  const urlAt = url.toLowerCase().indexOf(needle)
  return { id, side: 'url', at: Math.max(0, urlAt), snippet: excerpt(url, Math.max(0, urlAt), needle.length) }
}

function excerpt(text: string, at: number, length: number): string {
  const start = Math.max(0, at - 36)
  const end = Math.min(text.length, at + length + 36)
  return text.slice(start, end).replace(/\s+/g, ' ').trim()
}

function ensureExchangeColumns(db: DatabaseSync): void {
  const rows = db.prepare('PRAGMA table_info(exchanges)').all()
  const names = new Set(rows.map((row) => stringOf(asRow(row).name)))
  if (!names.has('content_type')) db.exec(`ALTER TABLE exchanges ADD COLUMN content_type TEXT NOT NULL DEFAULT ''`)
  if (!names.has('label')) db.exec(`ALTER TABLE exchanges ADD COLUMN label TEXT NOT NULL DEFAULT ''`)
  if (!names.has('note')) db.exec(`ALTER TABLE exchanges ADD COLUMN note TEXT NOT NULL DEFAULT ''`)
}

function toDetail(row: Record<string, unknown>): ExchangeDetail {
  const summary = toSummary(row)
  return {
    id: summary.id,
    source: summary.source,
    method: summary.method,
    url: summary.url,
    status: summary.status,
    length: summary.length,
    protocol: summary.protocol,
    error: summary.error,
    durationMs: numberOrNull(row.duration_ms),
    requestText: stringOf(row.request_text),
    responseText: stringOf(row.response_text),
    readOnly: row.read_only === 1 || row.read_only === 1n,
    label: summary.label,
    note: summary.note,
  }
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  return null
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

const SOCKET_KINDS = new Set<WebSocketKind>(['text', 'binary', 'close', 'ping', 'pong'])

function cleanFrame(message: WebSocketFrame): WebSocketFrame | null {
  if (message.direction !== 'client' && message.direction !== 'server') return null
  if (!SOCKET_KINDS.has(message.kind)) return null
  if (typeof message.text !== 'string' || !Number.isFinite(message.length)) return null
  return {
    direction: message.direction,
    kind: message.kind,
    text: message.text.slice(0, 65536),
    length: Math.max(0, Math.floor(message.length)),
    truncated: Boolean(message.truncated) || message.text.length > 65536,
  }
}

function toWebSocket(row: Record<string, unknown>): WebSocketLog {
  const kind = stringOf(row.kind)
  return {
    id: numberOrNull(row.id) ?? 0,
    direction: row.direction === 'server' ? 'server' : 'client',
    kind: isSocketKind(kind) ? kind : 'binary',
    text: stringOf(row.text),
    length: numberOrNull(row.length) ?? 0,
    truncated: row.truncated === 1 || row.truncated === 1n,
  }
}

function isSocketKind(value: string): value is WebSocketKind {
  return SOCKET_KINDS.has(value as WebSocketKind)
}
