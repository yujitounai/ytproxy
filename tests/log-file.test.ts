import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { proxyLogFormat, readProxyLog, writeProxyLog } from '../src/main/log-file.js'
import type { ExchangeDetail } from '../src/shared/types.js'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'webproxy-log-'))
  dirs.push(dir)
  return dir
}

function sample(): ExchangeDetail {
  return {
    id: 7,
    source: 'proxy',
    method: 'GET',
    url: 'https://example.com/a?q=1',
    status: null,
    length: null,
    durationMs: null,
    protocol: 'HTTP/2',
    error: null,
    requestText: 'GET /a?q=1 HTTP/2\nHost: example.com\n\n',
    responseText: '',
    readOnly: true,
    label: '',
    note: '',
  }
}

describe('proxy log file', () => {
  it('treats sqlite extensions as sqlite and everything else as json', () => {
    expect(proxyLogFormat('/tmp/a.json')).toBe('json')
    expect(proxyLogFormat('/tmp/a.SQLITE3')).toBe('sqlite')
    expect(proxyLogFormat('/tmp/a.sqlite')).toBe('sqlite')
    expect(proxyLogFormat('/tmp/a.db')).toBe('sqlite')
    expect(proxyLogFormat('/tmp/a')).toBe('json')
  })

  it('writes the in-memory history as JSON', async () => {
    const file = join(scratch(), 'log.json')
    const item = sample()
    await writeProxyLog(file, [item], '2026-12-01T00:00:00.000Z')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      kind: 'webproxy-log',
      version: 1,
      savedAt: '2026-12-01T00:00:00.000Z',
      items: [item],
    })
  })

  it('writes a sqlite3 database that keeps history order and nulls', async () => {
    const file = join(scratch(), 'log.sqlite3')
    const older = { ...sample(), id: 3, url: 'https://example.com/older', status: 200, length: 12, durationMs: 40, error: 'x', readOnly: false }
    await writeProxyLog(file, [sample(), older], '2026-12-01T00:00:00.000Z')
    const db = new DatabaseSync(file)
    const meta = db.prepare('SELECT key, value FROM meta ORDER BY key').all() as Array<{ key: string; value: string }>
    const rows = db.prepare('SELECT position, id, url, status, length, duration_ms, error, read_only, request_text FROM exchanges ORDER BY position').all() as Array<{
      position: number
      id: number
      url: string
      status: number | null
      length: number | null
      duration_ms: number | null
      error: string | null
      read_only: number
      request_text: string
    }>
    db.close()
    expect(meta).toEqual([
      { key: 'kind', value: 'webproxy-log' },
      { key: 'saved_at', value: '2026-12-01T00:00:00.000Z' },
      { key: 'version', value: '1' },
    ])
    expect(rows.map((row) => [row.position, row.id, row.url, row.status, row.read_only])).toEqual([
      [0, 7, 'https://example.com/a?q=1', null, 1],
      [1, 3, 'https://example.com/older', 200, 0],
    ])
    expect(rows[0]?.request_text).toContain('GET /a?q=1 HTTP/2')
    expect(rows[1]?.length).toBe(12)
    expect(rows[1]?.duration_ms).toBe(40)
    expect(rows[1]?.error).toBe('x')
  })

  it('replaces an existing sqlite file', async () => {
    const file = join(scratch(), 'log.sqlite3')
    await writeProxyLog(file, [sample()], '2026-12-01T00:00:00.000Z')
    await writeProxyLog(file, [], '2026-12-01T01:00:00.000Z')
    const db = new DatabaseSync(file)
    const count = db.prepare('SELECT COUNT(*) AS n FROM exchanges').get() as { n: number }
    const saved = db.prepare("SELECT value FROM meta WHERE key = 'saved_at'").get() as { value: string }
    db.close()
    expect(count.n).toBe(0)
    expect(saved.value).toBe('2026-12-01T01:00:00.000Z')
  })

  it('reads a saved JSON or sqlite log back into exchanges', async () => {
    const older = {
      ...sample(),
      id: 3,
      source: 'access' as const,
      url: 'https://example.com/older',
      requestText: 'GET /older HTTP/1.1\nHost: example.com\n\n',
      status: 200,
      length: 12,
      durationMs: 40,
      error: 'x',
      responseText: 'HTTP/1.1 200 OK\n\n',
      readOnly: false,
    }
    const json = join(scratch(), 'log.json')
    const sqlite = join(scratch(), 'log.sqlite3')
    await writeProxyLog(json, [sample(), older], '2026-12-01T00:00:00.000Z')
    await writeProxyLog(sqlite, [sample(), older], '2026-12-01T00:00:00.000Z')
    await expect(readProxyLog(json)).resolves.toEqual([sample(), older])
    await expect(readProxyLog(sqlite)).resolves.toEqual([sample(), older])
  })

  it('restores a query string that was only on the request line', async () => {
    const file = join(scratch(), 'calendar.json')
    const item = {
      ...sample(),
      url: 'http://127.0.0.1:18090/',
      protocol: 'HTTP/1.1',
      requestText: 'GET /?plugin=calendar2&file=CalendarSecret&date=202612 HTTP/1.1\nHost: 127.0.0.1:18090\n\n',
    }
    await writeProxyLog(file, [item], '2026-12-17T04:11:30.992Z')
    const [read] = await readProxyLog(file)
    expect(read?.url).toBe('http://127.0.0.1:18090/?plugin=calendar2&file=CalendarSecret&date=202612')
  })

  it('reads a JSON Lines log and a JSON document saved with a jsonl name', async () => {
    const dir = scratch()
    const lines = join(dir, 'agent.jsonl')
    const document = join(dir, 'saved.jsonl')
    const first = sample()
    const second = { ...sample(), id: 8, url: 'https://example.com/next', requestText: 'GET /next HTTP/1.1\nHost: example.com\n\n' }
    writeFileSync(lines, `${JSON.stringify(first)}\n${JSON.stringify({ ok: true, data: second })}\n`)
    await writeProxyLog(document, [first], '2026-12-17T00:00:00.000Z')
    await expect(readProxyLog(lines)).resolves.toEqual([first, second])
    await expect(readProxyLog(document)).resolves.toEqual([first])
  })

  it('keeps a color and a note, and reads a log saved before they existed', async () => {
    const marked = join(scratch(), 'marked.json')
    const item = { ...sample(), label: 'red' as const, note: '要確認' }
    await writeProxyLog(marked, [item], '2026-12-17T00:00:00.000Z')
    await expect(readProxyLog(marked)).resolves.toEqual([item])

    const legacy = join(scratch(), 'legacy.json')
    const { label: _label, note: _note, ...old } = sample()
    writeFileSync(legacy, JSON.stringify({ kind: 'webproxy-log', version: 1, savedAt: '2026-12-17T00:00:00.000Z', items: [{ ...old, label: 'pink' }] }))
    const [fromJson] = await readProxyLog(legacy)
    expect(fromJson).toMatchObject({ id: 7, label: '', note: '' })

    const sqlite = join(scratch(), 'legacy.sqlite3')
    const db = new DatabaseSync(sqlite)
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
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
    `)
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('kind', 'webproxy-log')
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('version', '1')
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('saved_at', '2026-12-17T00:00:00.000Z')
    db.prepare(`
      INSERT INTO exchanges (
        position, id, source, method, url, status, length, duration_ms, protocol, error, request_text, response_text, read_only
      ) VALUES (0, 7, 'proxy', 'GET', 'https://example.com/a?q=1', NULL, NULL, NULL, 'HTTP/2', NULL, 'GET /a?q=1 HTTP/2\nHost: example.com\n\n', '', 1)
    `).run()
    db.close()
    const [fromSqlite] = await readProxyLog(sqlite)
    expect(fromSqlite).toMatchObject({ id: 7, label: '', note: '' })
  })

  it('rejects a file that is not a proxy log', async () => {
    const dir = scratch()
    const json = join(dir, 'nope.json')
    const sqlite = join(dir, 'empty.sqlite3')
    writeFileSync(json, JSON.stringify({ kind: 'webproxy-log', version: 2, items: [] }))
    new DatabaseSync(sqlite).close()
    await expect(readProxyLog(json)).rejects.toThrow('ログの形式が正しくありません')
    await expect(readProxyLog(sqlite)).rejects.toThrow('ログを読めませんでした')
    await expect(readProxyLog(join(dir, 'missing.json'))).rejects.toThrow('ログを読めませんでした')
  })
})
