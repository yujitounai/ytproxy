import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { openLogAppender } from '../src/core/log-append.js'
import { readProxyLog } from '../src/main/log-file.js'
import type { ExchangeDetail } from '../src/shared/types.js'

const dirs: string[] = []
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'ytproxy-append-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function item(id: number, patch: Partial<ExchangeDetail> = {}): ExchangeDetail {
  return {
    id, source: 'proxy', method: 'GET', url: `https://example.com/${id}`, status: 200, length: 2, durationMs: 1, protocol: 'HTTP/1.1',
    error: null, requestText: `GET /${id} HTTP/1.1\nHost: example.com\n\n`, responseText: 'HTTP/1.1 200 OK\n\nok', readOnly: false, ...patch,
  }
}

it.each(['jsonl', 'sqlite3'])('adds rows one by one and keeps the last update of an id in a %s log', async (ext) => {
  const file = join(scratch(), `log.${ext}`)
  const log = await openLogAppender(file, [item(1)])
  expect(await log.append(item(2, { status: null, responseText: '' }))).toBe('ok')
  expect(await log.append(item(3))).toBe('ok')
  expect(await log.append(item(2, { status: 404 }))).toBe('ok')
  // 追記の途中でも、ほかのプロセスから読める。
  expect((await readProxyLog(file)).map((row) => [row.id, row.status])).toEqual([[1, 200], [2, 404], [3, 200]])
  await log.close()
  expect((await readProxyLog(file)).map((row) => row.id)).toEqual([1, 2, 3])
})

it('rewrites a document saved under a .jsonl name into lines, then appends', async () => {
  const file = join(scratch(), 'saved.jsonl')
  writeFileSync(file, JSON.stringify({ kind: 'webproxy-log', version: 1, savedAt: '2026-12-17T00:00:00.000Z', items: [item(1)] }))
  const log = await openLogAppender(file, await readProxyLog(file))
  await log.append(item(2))
  await log.close()
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  expect(lines).toHaveLength(2)
  expect(JSON.parse(lines[0] ?? '').id).toBe(1)
})

it('ignores a half-written last line while another process reads', async () => {
  const file = join(scratch(), 'partial.jsonl')
  const text = JSON.stringify(item(2))
  writeFileSync(file, `${JSON.stringify(item(1))}\n${text.slice(0, text.length - 5)}`)
  expect((await readProxyLog(file)).map((row) => row.id)).toEqual([1])
})

it.each(['jsonl', 'sqlite3'])('stops adding when the %s log would pass the size limit', async (ext) => {
  const file = join(scratch(), `small.${ext}`)
  const log = await openLogAppender(file, [], 100_000)
  const big = 'x'.repeat(20_000)
  const results: string[] = []
  for (let id = 1; id <= 6; id += 1) results.push(await log.append(item(id, { responseText: big })))
  await log.close()
  expect(results[0]).toBe('ok')
  expect(results.at(-1)).toBe('full')
  expect((await readProxyLog(file)).length).toBe(results.filter((value) => value === 'ok').length)
})
