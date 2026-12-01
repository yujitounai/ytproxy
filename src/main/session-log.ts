import { chmodSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { ExchangeDetail, HistorySummary } from '../shared/types.js'

const columns = 'id, source, method, url, status, length, duration_ms, protocol, error, request_text, response_text, read_only'

export type SessionLog = {
  filePath: string
  upsert(detail: ExchangeDetail): void
  clear(): void
  summaries(): HistorySummary[]
  get(id: number): ExchangeDetail | null
  entries(): Generator<ExchangeDetail>
  close(): void
}

export function openSessionLog(filePath: string): SessionLog {
  const db = new DatabaseSync(filePath)
  chmodSync(filePath, 0o600)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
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
      read_only INTEGER NOT NULL
    );
  `)
  const upsert = db.prepare(`
    INSERT INTO exchanges (${columns})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      read_only = excluded.read_only
  `)
  const summaryStmt = db.prepare(`
    SELECT id, source, method, url, status, length, protocol, error
    FROM exchanges
    ORDER BY id DESC
  `)
  const getStmt = db.prepare(`SELECT ${columns} FROM exchanges WHERE id = ?`)
  const clearStmt = db.prepare('DELETE FROM exchanges')
  let closed = false

  return {
    filePath,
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
      )
    },
    clear() {
      clearStmt.run()
    },
    summaries() {
      return summaryStmt.all().map((row) => toSummary(asRow(row)))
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
    close() {
      if (closed) return
      closed = true
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        // 閉じる前のチェックポイントに失敗しても、呼び出し側がファイルを消す。
      }
      db.close()
    },
  }
}

export function discardSession(session: SessionLog): void {
  const filePath = session.filePath
  session.close()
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
    source: row.source === 'repeater' || row.source === 'intruder' ? row.source : 'proxy',
    method: stringOf(row.method),
    url: stringOf(row.url),
    status: numberOrNull(row.status),
    length: numberOrNull(row.length),
    protocol: stringOf(row.protocol),
    error: row.error === null || row.error === undefined ? null : stringOf(row.error),
  }
}

function toDetail(row: Record<string, unknown>): ExchangeDetail {
  return {
    ...toSummary(row),
    durationMs: numberOrNull(row.duration_ms),
    requestText: stringOf(row.request_text),
    responseText: stringOf(row.response_text),
    readOnly: row.read_only === 1 || row.read_only === 1n,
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
