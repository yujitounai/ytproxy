import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { readProxyLog, writeProxyLog } from '../src/main/log-file.js'
import { discardSession, openSessionLog } from '../src/main/session-log.js'
import type { ExchangeDetail } from '../src/shared/types.js'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'webproxy-session-'))
  dirs.push(dir)
  return dir
}

function item(id: number, extra: Partial<ExchangeDetail> = {}): ExchangeDetail {
  return {
    id,
    source: 'proxy',
    method: 'GET',
    url: `https://example.com/${id}`,
    status: id === 1 ? null : 200,
    length: id === 1 ? null : id,
    durationMs: 5,
    protocol: 'HTTP/2',
    error: null,
    requestText: `GET /${id} HTTP/2\n\n`,
    responseText: id === 1 ? '' : 'ok',
    readOnly: false,
    label: '',
    note: '',
    ...extra,
  }
}

describe('session log', () => {
  it('returns the summary of one row, with its color and note kept across updates', () => {
    const session = openSessionLog(join(scratch(), 'session.sqlite3'))
    session.upsert(item(2))
    session.annotate(2, { label: 'red', note: 'メモ' })
    session.upsert(item(2, { status: 500 }))
    expect(session.summary(2)).toEqual(session.summaries()[0])
    expect(session.summary(2)).toMatchObject({ id: 2, status: 500, label: 'red', note: 'メモ' })
    expect(session.summary(99)).toBeNull()
  })

  it('keeps every exchange, newest first, and folds updates into the same row', () => {
    const session = openSessionLog(join(scratch(), 'session.sqlite3'))
    for (let id = 1; id <= 2500; id += 1) session.upsert(item(id))
    session.upsert(item(1, { status: 204, length: 3, responseText: 'done', error: 'late' }))
    const summaries = session.summaries()
    expect(summaries).toHaveLength(2500)
    expect(summaries[0]?.id).toBe(2500)
    expect(summaries.at(-1)).toMatchObject({ id: 1, status: 204, length: 3, error: 'late' })
    session.upsert(item(2501, { source: 'race' }))
    expect(session.summaries().find((entry) => entry.id === 2501)?.source).toBe('race')
    expect(session.get(1)?.responseText).toBe('done')
    expect(session.get(99999)).toBeNull()
    const secret = `${'x'.repeat(4000)}session=abc123${'y'.repeat(4000)}`
    session.upsert(item(7, { responseText: `HTTP/1.1 200 OK\nContent-Type: text/plain\n\n${secret}`, url: 'https://example.com/find' }))
    const hits = session.search('session=abc123')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ id: 7, side: 'response' })
    expect(hits[0]?.at).toBeGreaterThan(4000)
    expect(hits[0]?.snippet).toContain('session=abc123')
    expect(hits[0]?.snippet.length).toBeLessThan(200)
    expect(session.summaries().find((entry) => entry.id === 7)?.contentType).toBe('text/plain')
    expect(session.search('%')).toEqual([])
    session.clear()
    expect(session.summaries()).toEqual([])
    session.close()
  })

  it('keeps a label and a note when the same exchange is updated', async () => {
    const dir = scratch()
    const session = openSessionLog(join(dir, 'session.sqlite3'))
    session.upsert(item(4))
    expect(session.annotate(4, { label: 'green', note: '再送する' })).toMatchObject({ id: 4, label: 'green', note: '再送する' })
    session.upsert(item(4, { status: 204, responseText: 'done' }))
    expect(session.get(4)).toMatchObject({ status: 204, responseText: 'done', label: 'green', note: '再送する' })
    expect(session.summaries().find((entry) => entry.id === 4)?.label).toBe('green')
    expect(session.annotate(4, { label: '' })?.label).toBe('')
    expect(session.get(4)?.note).toBe('再送する')
    expect(session.annotate(4, { note: 'あ'.repeat(2001) })?.note).toHaveLength(2000)
    expect(session.annotate(99, { label: 'red' })).toBeNull()
    const saved = join(dir, 'marked.json')
    await writeProxyLog(saved, session.entries(), '2026-12-17T00:00:00.000Z')
    const [read] = await readProxyLog(saved)
    expect(read).toMatchObject({ id: 4, label: '', note: 'あ'.repeat(2000) })
    session.close()
  })

  it('exports the temp database to JSON and sqlite3 in history order', async () => {
    const dir = scratch()
    const session = openSessionLog(join(dir, 'session.sqlite3'))
    session.upsert(item(4))
    session.upsert(item(9, { source: 'repeater', readOnly: true }))
    const jsonPath = join(dir, 'out.json')
    const sqlitePath = join(dir, 'out.sqlite3')
    await writeProxyLog(jsonPath, session.entries(), '2026-12-01T00:00:00.000Z')
    await writeProxyLog(sqlitePath, session.entries(), '2026-12-01T00:00:00.000Z')
    const saved = JSON.parse(readFileSync(jsonPath, 'utf8')) as { items: ExchangeDetail[] }
    expect(saved.items.map((entry) => entry.id)).toEqual([9, 4])
    expect(saved.items[0]?.readOnly).toBe(true)
    const db = new DatabaseSync(sqlitePath, { readOnly: true })
    const rows = db.prepare('SELECT position, id FROM exchanges ORDER BY position').all() as Array<{ position: number; id: number }>
    db.close()
    expect(rows).toEqual([
      { position: 0, id: 9 },
      { position: 1, id: 4 },
    ])
    discardSession(session)
    expect(existsSync(session.filePath)).toBe(false)
    expect(existsSync(`${session.filePath}-wal`)).toBe(false)
  })

  it('keeps websocket messages with the handshake and drops them on clear', () => {
    const session = openSessionLog(join(scratch(), 'session.sqlite3'))
    session.upsert(item(3, { protocol: 'WebSocket', status: 101, url: 'ws://127.0.0.1/chat' }))
    const first = session.addWebSocket(3, { direction: 'client', kind: 'text', text: 'hello', length: 5, truncated: false })
    const second = session.addWebSocket(3, { direction: 'server', kind: 'text', text: 'echo:hello', length: 10, truncated: false })
    expect(session.webSocketMessages(3).map((entry) => entry.text)).toEqual(['hello', 'echo:hello'])
    expect(first?.id).toBeLessThan(second?.id ?? 0)
    session.clear()
    expect(session.addWebSocket(3, { direction: 'server', kind: 'text', text: 'late', length: 4, truncated: false })).toBeNull()
    expect(session.webSocketMessages(3)).toEqual([])
    expect(session.summaries()).toEqual([])
    session.close()
  })

  it('replaces the whole history and drops websocket frames', () => {
    const session = openSessionLog(join(scratch(), 'session.sqlite3'))
    session.upsert(item(1))
    session.upsert(item(2, { protocol: 'WebSocket', status: 101 }))
    session.addWebSocket(2, { direction: 'client', kind: 'text', text: 'hello', length: 5, truncated: false })
    session.replace([item(9, { source: 'race' })])
    expect(session.count()).toBe(1)
    expect(session.maxId()).toBe(9)
    expect(session.get(1)).toBeNull()
    expect(session.get(9)?.source).toBe('race')
    expect(session.webSocketMessages(2)).toEqual([])
    session.close()
  })
})
