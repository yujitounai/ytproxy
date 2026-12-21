import { randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { open, rename, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { LOG_FILE_LIMIT, proxyLogFormat, writeProxyLog } from '../main/log-file.js'
import { historyLabel, historyNote, type ExchangeDetail } from '../shared/types.js'
import { LogError } from './log-summary.js'

export type LogAppender = {
  // 通信を 1 件足す。同じ ID は後の行(後の更新)が勝つ。上限を超えるときは足さずに 'full' を返す。
  append(detail: ExchangeDetail): Promise<'ok' | 'full'>
  close(): Promise<void>
}

export function appendableLog(filePath: string): 'jsonl' | 'sqlite' {
  if (proxyLogFormat(filePath) === 'sqlite') return 'sqlite'
  if (extname(filePath).toLowerCase() === '.jsonl') return 'jsonl'
  throw new LogError('UNSUPPORTED_LOG', 'listen のログは .jsonl か .sqlite3(.sqlite、.db)にしてください')
}

// 通信のたびにファイル全体を書き直さず、1 件ずつ足す。
export async function openLogAppender(
  filePath: string,
  existing: ExchangeDetail[],
  limit = LOG_FILE_LIMIT,
): Promise<LogAppender> {
  return appendableLog(filePath) === 'sqlite' ? openSqlite(filePath, existing, limit) : openJsonLines(filePath, existing, limit)
}

async function openJsonLines(filePath: string, existing: ExchangeDetail[], limit: number): Promise<LogAppender> {
  // Save log と同じ JSON で保存されていても、ここで 1 行 1 件に揃えてから足す。
  const ext = extname(filePath)
  const tmp = join(dirname(filePath), `.${basename(filePath, ext)}.${process.pid}.${randomBytes(4).toString('hex')}${ext}`)
  try {
    await writeFile(tmp, existing.map((item) => `${JSON.stringify(item)}\n`).join(''), { mode: 0o600 })
    await rename(tmp, filePath)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
  const handle: FileHandle = await open(filePath, 'a')
  let bytes = statSync(filePath).size
  return {
    async append(detail) {
      const line = `${JSON.stringify(detail)}\n`
      const size = Buffer.byteLength(line)
      if (bytes + size > limit) return 'full'
      await handle.appendFile(line)
      bytes += size
      return 'ok'
    },
    close: () => handle.close(),
  }
}

async function openSqlite(filePath: string, existing: ExchangeDetail[], limit: number): Promise<LogAppender> {
  if (!statSync(filePath, { throwIfNoEntry: false })?.size) await writeProxyLog(filePath, existing, new Date().toISOString())
  const { DatabaseSync } = await import('node:sqlite')
  const db: DatabaseSync = new DatabaseSync(filePath)
  let update: StatementSync
  let insert: StatementSync
  let touch: StatementSync
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    const names = new Set((db.prepare('PRAGMA table_info(exchanges)').all() as Array<{ name?: string }>).map((column) => column.name))
    if (!names.has('label')) db.exec(`ALTER TABLE exchanges ADD COLUMN label TEXT NOT NULL DEFAULT ''`)
    if (!names.has('note')) db.exec(`ALTER TABLE exchanges ADD COLUMN note TEXT NOT NULL DEFAULT ''`)
    update = db.prepare(`
      UPDATE exchanges SET source = ?, method = ?, url = ?, status = ?, length = ?, duration_ms = ?, protocol = ?, error = ?,
        request_text = ?, response_text = ?, read_only = ?
      WHERE id = ?
    `)
    insert = db.prepare(`
      INSERT INTO exchanges (
        position, id, source, method, url, status, length, duration_ms, protocol, error, request_text, response_text, read_only, label, note
      ) VALUES ((SELECT COALESCE(MAX(position), -1) + 1 FROM exchanges), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    touch = db.prepare(`INSERT INTO meta (key, value) VALUES ('saved_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
  } catch (error) {
    db.close()
    throw error
  }
  return {
    async append(detail) {
      const rowBytes = Buffer.byteLength(detail.requestText) + Buffer.byteLength(detail.responseText) + Buffer.byteLength(detail.url) + 256
      if (statSync(filePath).size + rowBytes > limit) return 'full'
      const fields = [
        detail.source, detail.method, detail.url, detail.status, detail.length, detail.durationMs, detail.protocol, detail.error,
        detail.requestText, detail.responseText, detail.readOnly ? 1 : 0,
      ] as const
      const changed = update.run(...fields, detail.id).changes
      if (Number(changed) === 0) insert.run(detail.id, ...fields, historyLabel(detail.label), historyNote(detail.note))
      return 'ok'
    },
    async close() {
      try {
        touch.run(new Date().toISOString())
      } finally {
        db.close()
      }
    },
  }
}
