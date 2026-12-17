import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { run } from '../src/cli/index.js'
import { LOG_FILE_LIMIT, readProxyLog } from '../src/main/log-file.js'
import { deliverRequest } from '../src/proxy/server.js'

vi.mock('../src/proxy/server.js', () => ({ deliverRequest: vi.fn() }))
const mock = vi.mocked(deliverRequest)
const detail = {
  id: 0, source: 'repeater' as const, method: 'GET', protocol: 'HTTP/1.1', status: 200,
  url: 'http://example.invalid/', length: 2, durationMs: 1, error: null, readOnly: false,
  requestText: '', responseText: 'ok',
}
let dir: string
function fixture(ext = 'json') {
  dir = mkdtempSync(join(tmpdir(), 'yt-integrity-'))
  const log = join(dir, 'record.' + ext)
  const request = join(dir, 'request.txt')
  const scope = join(dir, 'scope.json')
  writeFileSync(request, 'test')
  writeFileSync(scope, JSON.stringify({ enabled: true, rules: [{ enabled: true, host: 'example.invalid', path: '' }] }))
  const invoke = (path = log, url = detail.url) => run(['send', '--url', url, '--request', request, '--scope', scope, '--log', path], 'test')
  return { invoke, log, scope }
}
afterEach(() => {
  mock.mockReset()
  rmSync(dir, { recursive: true, force: true })
})

it.each(['json', 'sqlite'])('refuses simultaneous writes before side effects (%s)', async ext => {
  const { invoke, log } = fixture(ext)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  mock.mockImplementation(async () => { await gate; return detail })
  const first = invoke()
  await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(1))
  const second = await invoke()
  release()
  expect(second).toMatchObject({ exit: 1, body: { error: { code: 'LOG_BUSY' } } })
  expect((await first).exit).toBe(0)
  expect(mock).toHaveBeenCalledTimes(1)
  expect((await invoke()).exit).toBe(0)
  expect((await readProxyLog(log)).map(item => item.id)).toEqual([1, 2])
  expect(existsSync(log + '.lock')).toBe(false)
})

it('distinguishes preflight failures, bad arguments and failed commits', async () => {
  const { invoke, log, scope } = fixture()
  expect(await invoke(join(dir, 'missing', 'x'))).toMatchObject({ exit: 1, body: { error: { code: 'LOG_WRITE_FAILED' } } })
  expect(await invoke(log, 'bad')).toMatchObject({ exit: 2, body: { error: { code: 'INVALID_URL' } } })
  expect(mock).not.toHaveBeenCalled()
  mock.mockImplementationOnce(async () => { mkdirSync(log); return detail })
  expect(await invoke()).toMatchObject({ exit: 1, body: {
    error: { code: 'LOG_WRITE_FAILED' }, data: { persisted: false, id: null, status: 200, responseText: 'ok' },
  } })
  expect(existsSync(log + '.lock')).toBe(false)
  writeFileSync(scope, '{')
  expect(await invoke()).toMatchObject({ exit: 2, body: { error: { code: 'INVALID_SCOPE' } } })
})

it('rejects oversized files before parsing them', async () => {
  const { log } = fixture()
  writeFileSync(log, '')
  truncateSync(log, LOG_FILE_LIMIT + 1)
  await expect(readProxyLog(log)).rejects.toThrow('64 MiB')
})
