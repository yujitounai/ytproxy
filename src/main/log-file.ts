import { chmodSync, createWriteStream, readFileSync, statSync, type WriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { extname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { requestUrl } from '../shared/request-url.js'
import { historyLabel, historyNote, type ExchangeDetail } from '../shared/types.js'

export const LOG_FILE_LIMIT = 64 * 1024 * 1024

export type ProxyLogDocument = {
  kind: 'webproxy-log'
  version: 1
  savedAt: string
  items: ExchangeDetail[]
}

export function proxyLogFormat(filePath: string): 'json' | 'sqlite' {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.sqlite' || ext === '.sqlite3' || ext === '.db') return 'sqlite'
  return 'json'
}

export async function readProxyLog(filePath: string): Promise<ExchangeDetail[]> {
  return (await readProxyLogData(filePath)).items
}

type LogData = { savedAt: string | null; items: ExchangeDetail[] }

export async function readProxyLogData(filePath: string): Promise<LogData> {
  const stat = statSync(filePath, { throwIfNoEntry: false })
  if (!stat?.isFile()) throw new Error('ログを読めませんでした')
  if (stat.size > LOG_FILE_LIMIT) throw new Error('64 MiB を超えるログは対象外です')
  try {
    return proxyLogFormat(filePath) === 'sqlite' ? await readSqliteLog(filePath) : readJsonLog(filePath)
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('ログの形式が正しくありません')
    if (error instanceof Error && error.message === 'ログの形式が正しくありません') throw error
    throw new Error('ログを読めませんでした')
  }
}

export async function writeProxyLog(filePath: string, items: Iterable<ExchangeDetail>, savedAt: string): Promise<void> {
  if (proxyLogFormat(filePath) === 'sqlite') {
    await writeSqliteLog(filePath, items, savedAt)
    return
  }
  await writeJsonLog(filePath, items, savedAt)
}

async function writeSqliteLog(filePath: string, items: Iterable<ExchangeDetail>, savedAt: string): Promise<void> {
  await rm(filePath, { force: true })
  const { DatabaseSync } = await import('node:sqlite')
  const db: DatabaseSync = new DatabaseSync(filePath)
  chmodSync(filePath, 0o600)
  try {
    db.exec(`
      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE exchanges (
        position INTEGER PRIMARY KEY,
        id INTEGER NOT NULL,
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
        label TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX exchanges_id ON exchanges(id);
      CREATE INDEX exchanges_url ON exchanges(url);
    `)
    const meta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
    meta.run('kind', 'webproxy-log')
    meta.run('version', '1')
    meta.run('saved_at', savedAt)
    const insert = db.prepare(`
      INSERT INTO exchanges (
        position, id, source, method, url, status, length, duration_ms, protocol, error, request_text, response_text, read_only, label, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    db.exec('BEGIN')
    let position = 0
    for (const item of items) {
      insert.run(
        position,
        item.id,
        item.source,
        item.method,
        item.url,
        item.status,
        item.length,
        item.durationMs,
        item.protocol,
        item.error,
        item.requestText,
        item.responseText,
        item.readOnly ? 1 : 0,
        historyLabel(item.label),
        historyNote(item.note),
      )
      position += 1
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // 作成途中で落ちた場合はファイルごと捨てる。
    }
    db.close()
    await rm(filePath, { force: true })
    throw error
  }
  chmodSync(filePath, 0o600)
  for (const suffix of ['-wal', '-shm']) {
    try {
      chmodSync(`${filePath}${suffix}`, 0o600)
    } catch {
      // WAL を使っていないファイルでは存在しない。
    }
  }
  db.close()
}

async function writeJsonLog(filePath: string, items: Iterable<ExchangeDetail>, savedAt: string): Promise<void> {
  const stream = createWriteStream(filePath, { mode: 0o600 })
  try {
    await writeChunk(stream, `{"kind":"webproxy-log","version":1,"savedAt":${JSON.stringify(savedAt)},"items":[`)
    let first = true
    for (const item of items) {
      await writeChunk(stream, `${first ? '' : ','}${JSON.stringify(item)}`)
      first = false
    }
    await writeChunk(stream, ']}\n')
    stream.end()
    await new Promise<void>((resolve, reject) => {
      stream.once('finish', () => resolve())
      stream.once('error', reject)
    })
  } catch (error) {
    stream.destroy()
    await rm(filePath, { force: true })
    throw error
  }
}

function readJsonLog(filePath: string): LogData {
  const text = readFileSync(filePath, 'utf8')
  if (extname(filePath).toLowerCase() !== '.jsonl') return readJsonDocument(text)
  if (text.trim() === '') return { savedAt: null, items: [] }
  try {
    return readJsonDocument(text)
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && error.message === 'ログの形式が正しくありません')) return readJsonLines(text)
    throw error
  }
}

function readJsonDocument(text: string): LogData {
  const parsed = JSON.parse(text) as Partial<ProxyLogDocument>
  if (parsed.kind !== 'webproxy-log' || parsed.version !== 1 || !Array.isArray(parsed.items)) throw new Error('ログの形式が正しくありません')
  return { savedAt: logDate(parsed.savedAt), items: parsed.items.map(logItem) }
}

function readJsonLines(text: string): LogData {
  const lines = text.split(/\r?\n/)
  const complete = text.endsWith('\n')
  // 追記中のファイルは、末尾の 1 行が書きかけのことがある。その行だけ読み飛ばす。
  const last = lines.reduce((at, line, index) => (line.trim() === '' ? at : index), -1)
  const positions = new Map<number, number>()
  const items: ExchangeDetail[] = []
  lines.forEach((line, index) => {
    if (line.trim() === '') return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      if (!complete && index === last && items.length > 0) return
      throw new Error('ログの形式が正しくありません')
    }
    const item = logItem(jsonlItem(parsed))
    // 通信は進行に合わせて何度も書かれる。同じ ID は最後の行を採る。
    const at = positions.get(item.id)
    if (at === undefined) {
      positions.set(item.id, items.length)
      items.push(item)
    } else {
      items[at] = item
    }
  })
  if (items.length === 0) throw new Error('ログの形式が正しくありません')
  return { savedAt: null, items }
}

function jsonlItem(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const data = (value as { data?: unknown }).data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return value
  const row = data as { requestText?: unknown }
  return typeof row.requestText === 'string' ? data : value
}

function logDate(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

async function readSqliteLog(filePath: string): Promise<LogData> {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(filePath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    const metaRows = db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>
    const meta = new Map(metaRows.map((row) => [row.key, row.value]))
    if (meta.get('kind') !== 'webproxy-log' || meta.get('version') !== '1') throw new Error('ログの形式が正しくありません')
    const names = new Set(
      (db.prepare('PRAGMA table_info(exchanges)').all() as Array<{ name?: string }>).map((column) => column.name),
    )
    const marks = names.has('label') && names.has('note') ? ', label, note' : ''
    const rows = db.prepare(`
      SELECT id, source, method, url, status, length, duration_ms, protocol, error, request_text, response_text, read_only${marks}
      FROM exchanges
      ORDER BY position ASC
    `).all()
    return { savedAt: logDate(meta.get('saved_at')), items: rows.map((row) => logItem(sqliteItem(row))) }
  } finally {
    db.close()
  }
}

function sqliteItem(value: unknown): unknown {
  const row = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    id: row.id,
    source: row.source,
    method: row.method,
    url: row.url,
    status: row.status,
    length: row.length,
    durationMs: row.duration_ms,
    protocol: row.protocol,
    error: row.error,
    requestText: row.request_text,
    responseText: row.response_text,
    readOnly: row.read_only === 1,
    label: row.label,
    note: row.note,
  }
}

function logItem(value: unknown): ExchangeDetail {
  if (!value || typeof value !== 'object') throw new Error('ログの形式が正しくありません')
  const row = value as Record<string, unknown>
  const id = row.id
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) throw new Error('ログの形式が正しくありません')
  if (typeof row.method !== 'string' || typeof row.url !== 'string' || typeof row.protocol !== 'string') throw new Error('ログの形式が正しくありません')
  if (typeof row.requestText !== 'string' || typeof row.responseText !== 'string') throw new Error('ログの形式が正しくありません')
  const source = row.source === 'repeater' || row.source === 'intruder' || row.source === 'race' ? row.source : 'proxy'
  let url = row.url
  try {
    url = requestUrl(new URL(row.url), row.requestText)
  } catch {
    url = row.url
  }
  return {
    id,
    source,
    method: row.method,
    url,
    status: optionalInt(row.status),
    length: optionalInt(row.length),
    durationMs: optionalInt(row.durationMs),
    protocol: row.protocol,
    error: row.error === null || row.error === undefined ? null : typeof row.error === 'string' ? row.error : null,
    requestText: row.requestText,
    responseText: row.responseText,
    readOnly: row.readOnly === true,
    label: historyLabel(row.label),
    note: historyNote(row.note),
  }
}

function optionalInt(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error('ログの形式が正しくありません')
  return value
}

function writeChunk(stream: WriteStream, chunk: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => {
      stream.off('drain', done)
      reject(error)
    }
    const done = () => {
      stream.off('error', fail)
      resolve()
    }
    stream.once('error', fail)
    if (stream.write(chunk)) {
      stream.off('error', fail)
      resolve()
      return
    }
    stream.once('drain', done)
  })
}
