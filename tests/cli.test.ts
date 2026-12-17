import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { run } from '../src/cli/index.js'
import { writeProxyLog } from '../src/main/log-file.js'
import type { ExchangeDetail } from '../src/shared/types.js'

const dirs: string[] = []
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'ytproxy-cli-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const row: ExchangeDetail = {
  id: 7, method: 'GET', source: 'proxy', protocol: 'HTTP/2', url: 'https://example.invalid/PRIVATE',
  status: 200, length: 25, durationMs: 30, readOnly: true, error: null,
  requestText: 'Cookie: PRIVATE', responseText: 'PRIVATE',
}
const savedAt = '2026-12-17T00:00:00.000Z'
const cli = (...args: string[]) => run(args, '0.5.0')

describe.each(['json', 'sqlite3'])('offline CLI %s', ext => {
  it('reads metadata, pages and counts without changing the file or exposing raw text', async () => {
    const file = join(scratch(), 'test log.' + ext)
    await writeProxyLog(file, [row, { ...row, id: 9, status: null, method: 'POST', error: 'PRIVATE' }], savedAt)
    const before = readFileSync(file)
    const log = (...args: string[]) => cli('log', ...args, '--file', file, '--json')
    expect(await log('info')).toMatchObject({ exit: 0, body: { data: { savedAt, total: 2 } } })
    expect((await log('list', '--limit', '1', '--fields', 'id')).body).toEqual({
      ok: true, data: [{ id: 7 }], meta: { total: 2, offset: 0, limit: 1, hasMore: true },
    })
    expect(await log('list', '--offset', '1')).toMatchObject({ body: { data: [{ id: 9 }], meta: { hasMore: false } } })
    expect(await log('stats', '--method', 'get', '--status', '200')).toMatchObject({ body: { data: { total: 1, byStatus: { 200: 1 } } } })
    expect(JSON.stringify(await log('list'))).not.toContain('PRIVATE')
    const result = await log('show', '9')
    expect(result).toMatchObject({ exit: 0, body: { data: { id: 9, failed: true, error: 'PRIVATE', responseText: 'PRIVATE' } } })
    expect(result.body.data && 'requestText' in result.body.data ? result.body.data.requestText : '').toContain('Cookie: PRIVATE')
    expect(await log('show', '7')).toMatchObject({ body: { data: { label: '', note: '' } } })
    expect(await log('show', '1')).toMatchObject({ exit: 3, body: { error: { code: 'LOG_NOT_FOUND' } } })
    expect(readFileSync(file)).toEqual(before)
  })
})

it('rejects invalid arguments and reports missing or broken files', async () => {
  const file = join(scratch(), 'missing.json')
  for (const option of [['--limit', '501'], ['--offset', '-1'], ['--fields', 'requestText'], ['--bad']]) {
    expect((await cli('log', 'list', '--file', file, ...option)).exit).toBe(2)
  }
  expect((await cli('log', 'info', '--file', file)).exit).toBe(3)
  writeFileSync(file, 'PRIVATE')
  expect(await cli('log', 'info', '--file', file)).toMatchObject({ exit: 1, body: { error: { code: 'LOG_READ_FAILED' } } })
  await writeProxyLog(file, [row, row], savedAt)
  expect(await cli('log', 'list', '--file', file)).toMatchObject({ exit: 1, body: { error: { code: 'INVALID_ID' } } })
})

it('sends one request inside scope and appends the exchange, including the cookie', async () => {
  const hits: string[] = []
  const server = http.createServer((request, response) => {
    hits.push(request.headers.cookie ?? '')
    response.end('ok')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('port')
  const dir = scratch()
  const request = join(dir, 'request.txt')
  const scope = join(dir, 'scope.json')
  const log = join(dir, 'agent.json')
  writeFileSync(request, 'GET /echo HTTP/1.1\nHost: 127.0.0.1\nCookie: session=abc\n\n')
  writeFileSync(scope, JSON.stringify({ enabled: true, rules: [{ enabled: true, host: '127\\.0\\.0\\.1', path: '' }] }))
  try {
    const sent = await cli('send', '--url', `http://127.0.0.1:${address.port}/echo`, '--request', request, '--log', log, '--scope', scope)
    expect(sent.exit).toBe(0)
    expect(sent.body).toMatchObject({ ok: true, data: { id: 1, status: 200, responseText: expect.stringContaining('ok') } })
    expect(hits).toEqual(['session=abc'])
    const again = await cli('send', '--url', `http://127.0.0.1:${address.port}/echo`, '--request', request, '--log', log, '--scope', scope)
    expect(again).toMatchObject({ exit: 0, body: { data: { id: 2 } } })
    const closed = http.createServer()
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', () => resolve()))
    const closedAddress = closed.address()
    if (!closedAddress || typeof closedAddress === 'string') throw new Error('port')
    await new Promise<void>((resolve, reject) => closed.close((error) => (error ? reject(error) : resolve())))
    const failed = await cli('send', '--url', `http://127.0.0.1:${closedAddress.port}/echo`, '--request', request, '--log', log, '--scope', scope)
    expect(failed).toMatchObject({ exit: 1, body: { ok: false, error: { code: 'SEND_FAILED' }, data: { id: 3 } } })
    const shown = await cli('log', 'show', '1', '--file', log)
    expect(shown).toMatchObject({ exit: 0, body: { data: { requestText: expect.stringContaining('session=abc') } } })
    const blocked = join(dir, 'blocked.json')
    writeFileSync(blocked, JSON.stringify({ enabled: true, rules: [{ enabled: true, host: 'example\\.invalid', path: '' }] }))
    const before = hits.length
    const refused = await cli('send', '--url', `http://127.0.0.1:${address.port}/echo`, '--request', request, '--log', log, '--scope', blocked)
    expect(refused).toMatchObject({ exit: 1, body: { error: { code: 'OUT_OF_SCOPE' } } })
    expect(hits).toHaveLength(before)
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
})
