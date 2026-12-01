import { chmodSync, createWriteStream, type WriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { extname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ExchangeDetail } from '../shared/types.js'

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
        read_only INTEGER NOT NULL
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
        position, id, source, method, url, status, length, duration_ms, protocol, error, request_text, response_text, read_only
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
