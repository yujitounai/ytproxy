import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { run } from '../src/cli/index.js'
import { createRegexGuard } from '../src/proxy/regex-guard.js'
import { startProxy } from '../src/proxy/server.js'
import { applyMatchReplace, type MatchReplaceRule } from '../src/shared/match-replace.js'
import type { SlowRule } from '../src/shared/regex-runner.js'
import type { ScopeSettings } from '../src/shared/scope.js'
import type { ProxyEvent } from '../src/shared/types.js'

const NESTED = '(a+)+$'
const TRAP = `${'a'.repeat(60)}!`
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

const replaceRule = (match: string, replace: string): MatchReplaceRule => ({ enabled: true, direction: 'request', part: 'header', match, replace })
const pathScope = (...paths: string[]): ScopeSettings => ({ enabled: true, rules: paths.map((path) => ({ enabled: true, host: '', path })) })

function setup() {
  const slow: SlowRule[] = []
  return { slow, guard: createRegexGuard((rule) => slow.push(rule), 50) }
}

describe('regex guard', () => {
  it('stops only the slow replace rule, once, and keeps the others working', () => {
    const { slow, guard } = setup()
    const rules = [replaceRule('GET', 'POST'), replaceRule(NESTED, 'x'), replaceRule('(X-Id): 1', '$1: 2')]
    const text = `GET / HTTP/1.1\nX-Id: 1\nX-Trap: ${TRAP}`
    const wanted = `POST / HTTP/1.1\nX-Id: 2\nX-Trap: ${TRAP}`
    expect(applyMatchReplace(text, 'request', rules, true, guard).text).toBe(wanted)
    const started = performance.now()
    for (let count = 0; count < 20; count += 1) expect(applyMatchReplace(text, 'request', rules, true, guard).text).toBe(wanted)
    expect(performance.now() - started).toBeLessThan(50)
    expect(slow).toEqual([{ kind: 'replace', pattern: NESTED }])
  })

  it('treats a slow scope rule as no match, but still honours another rule', () => {
    const { slow, guard } = setup()
    expect(guard.inScope(`https://example.com/${TRAP}`, pathScope(NESTED))).toBe(false)
    expect(guard.inScope(`https://example.com/${TRAP}`, pathScope(NESTED, '^/a'))).toBe(true)
    expect(slow).toEqual([{ kind: 'scope', pattern: NESTED }])
    // 止めたあとは、速く一致する URL でも使わない。
    expect(guard.inScope('https://example.com/aaa', pathScope(NESTED))).toBe(false)
    guard.reset()
    expect(guard.inScope('https://example.com/aaa', pathScope(NESTED))).toBe(true)
  })

  it('judges many URLs in order, with and without a slow rule', () => {
    const { slow, guard } = setup()
    const urls = Array.from({ length: 1200 }, (_, index) => `https://example.com/${index % 2 ? 'app' : 'other'}/${index}`)
    const wanted = urls.map((_, index) => index % 2 === 1)
    expect(guard.scopeVerdicts(urls, pathScope('^/app'))).toEqual(wanted)
    urls[600] = `https://example.com/${TRAP}`
    expect(guard.scopeVerdicts(urls, pathScope(NESTED, '^/app'))).toEqual(wanted)
    expect(slow).toHaveLength(1)
  })

  it('passes other errors through', () => {
    const { guard } = setup()
    const broken = { [Symbol.replace]: () => { throw new Error('broken') } } as unknown as RegExp
    expect(() => guard.replace(broken, 'a', 'b', { kind: 'replace', pattern: '' })).toThrow('broken')
  })
})

describe('slow rules in use', () => {
  async function origin() {
    const seen: string[] = []
    const server = http.createServer((request, response) => {
      seen.push(`${request.url} ${request.headers['x-id']}`)
      response.end('pong')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise((resolve) => server.close(resolve)))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('port')
    return { seen, port: address.port }
  }

  it('keeps relaying after a slow rule, reports it, and refuses an Intruder send it cannot judge', async () => {
    const { seen, port } = await origin()
    const proxy = await startProxy({ port: 0 })
    cleanups.push(() => proxy.close())
    const events: ProxyEvent[] = []
    proxy.on((event) => events.push(event))
    const tools = { scope: pathScope(NESTED), rules: [replaceRule(NESTED, 'x'), replaceRule('X-Id: 1', 'X-Id: 2')] }
    proxy.setTools(tools)
    const get = () =>
      new Promise<number>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port: proxy.port, path: `http://127.0.0.1:${port}/p`, agent: false, headers: { host: `127.0.0.1:${port}`, 'X-Id': '1', 'X-Trap': TRAP } }, (response) => {
            response.resume()
            response.on('end', () => resolve(response.statusCode ?? 0))
          })
          .on('error', reject)
      })
    expect(await get()).toBe(200)
    proxy.setTools(structuredClone(tools))
    const started = performance.now()
    expect(await get()).toBe(200)
    expect(performance.now() - started).toBeLessThan(250)
    expect(seen).toEqual(['/p 2', '/p 2'])

    const url = `http://127.0.0.1:${port}/${TRAP}`
    const sent = await proxy.repeat({ url, requestText: `GET /${TRAP} HTTP/1.1\nHost: 127.0.0.1\n\n`, source: 'intruder' })
    expect(sent).toMatchObject({ ok: false, error: expect.stringContaining('Scope') })
    expect(seen).toHaveLength(2)
    expect(events.filter((event) => event.type === 'rule-stopped')).toEqual([
      { type: 'rule-stopped', rule: { kind: 'replace', pattern: NESTED } },
      { type: 'rule-stopped', rule: { kind: 'scope', pattern: NESTED } },
    ])
  })

  it('does not send from the CLI when the scope cannot be judged', async () => {
    const { seen, port } = await origin()
    const dir = mkdtempSync(join(tmpdir(), 'ytproxy-guard-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const at = (name: string) => join(dir, name)
    writeFileSync(at('request.txt'), 'GET / HTTP/1.1\nHost: 127.0.0.1\n\n')
    writeFileSync(at('scope.json'), JSON.stringify(pathScope(NESTED)))
    const result = await run(['send', '--url', `http://127.0.0.1:${port}/${TRAP}`, '--request', at('request.txt'), '--log', at('log.json'), '--scope', at('scope.json')], '0')
    expect(result).toMatchObject({ exit: 1, body: { error: { code: 'SCOPE_TIMEOUT' } } })
    expect(seen).toEqual([])
    expect(existsSync(at('log.json'))).toBe(false)
  })
})
