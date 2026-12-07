import { describe, expect, it } from 'vitest'
import { findingHost, groupFindingsByHost } from '../src/features/passive-scan/group.js'
import { scanExchange } from '../src/features/passive-scan/scan.js'
import { createPassiveWatch } from '../src/features/passive-scan/watch.js'
import type { ExchangeDetail, PassiveFinding } from '../src/shared/types.js'

function finding(id: number, url: string): PassiveFinding {
  return { id, exchangeId: id, url, method: 'GET', side: 'response', name: 'AWS アクセスキー', match: 'AKIAIOSFODNN7EXAMPLE', snippet: 'key' }
}

const aws = 'AKIAIOSFODNN7EXAMPLE'

function detail(id: number, requestText = '', responseText = ''): ExchangeDetail {
  return {
    id,
    source: 'proxy',
    method: 'GET',
    url: `https://app.example/${id}`,
    status: 200,
    length: responseText.length,
    durationMs: 1,
    protocol: 'HTTP/1.1',
    error: null,
    requestText,
    responseText,
    readOnly: false,
  }
}

describe('passive scan', () => {
  it('finds known key shapes in the stored request and response text', () => {
    const hits = scanExchange(
      detail(
        4,
        `GET / HTTP/1.1\nAuthorization: Bearer ${aws}\n\n`,
        'HTTP/1.1 200 OK\n\n-----BEGIN OPENSSH PRIVATE KEY-----\n192.168.1.20\n"Credentials"\n',
      ),
    )
    expect(hits.map((hit) => `${hit.side}:${hit.name}`)).toEqual(['request:AWS アクセスキー', 'response:秘密鍵'])
    expect(hits[0]?.match).toBe(aws)
    expect(hits[1]?.snippet).toContain('PRIVATE KEY')
  })

  it('finds Stripe live and restricted keys', () => {
    const body = (prefix: string) => `${prefix}_live_${'a1B2c3D4'.repeat(3)}`
    const hits = scanExchange(detail(6, '', `${body('sk')} ${body('rk')}`))
    expect(hits.filter((hit) => hit.name === 'Stripe API キー')).toHaveLength(2)
  })

  it('does not record a private address or the word Credentials', () => {
    const hits = scanExchange(detail(1, '', 'HTTP/1.1 200 OK\n\n192.168.0.1 "Credentials" 4gtoken'))
    expect(hits).toEqual([])
  })

  it('stays quiet until the scan is turned on, then reads history and later traffic', async () => {
    const published: Array<[number, PassiveFinding[]]> = []
    let enabled = false
    const stored = [detail(2, '', `token ${aws}`), detail(1, '', 'hello')]
    const watch = createPassiveWatch({
      enabled: () => enabled,
      entries: function* () {
        yield* stored
      },
      publish: (exchangeId, findings) => published.push([exchangeId, findings]),
    })
    watch.observe(detail(9, '', aws))
    await flush(2)
    expect(published).toEqual([])
    enabled = true
    watch.setEnabled(true)
    await flush(stored.length + 1)
    expect(published.map(([id]) => id)).toEqual([2, 1])
    expect(watch.list().map((item) => item.exchangeId)).toEqual([2])
    watch.observe(detail(2, '', 'gone'))
    await flush(2)
    expect(watch.list()).toEqual([])
    expect(published.at(-1)).toEqual([2, []])
  })

  it('reports common header problems and skips a page that already sets them', () => {
    const bare = scanExchange(
      detail(7, 'GET / HTTP/1.1\nHost: app.example\n\n', 'HTTP/1.1 200 OK\nContent-Type: text/html\n\n<html>'),
    )
    expect(bare.map((hit) => hit.name)).toEqual([
      'Strict-Transport-Security がない',
      'X-Content-Type-Options: nosniff がない',
      'クリックジャッキング対策がない',
      'Content-Security-Policy がない',
      'Referrer-Policy がない',
    ])
    const safe = [
      'HTTP/1.1 200 OK',
      'Content-Type: text/html; charset=utf-8',
      'Strict-Transport-Security: max-age=31536000; includeSubDomains',
      'X-Content-Type-Options: nosniff',
      'X-Frame-Options: SAMEORIGIN',
      "Content-Security-Policy: default-src 'self'; frame-ancestors 'none'",
      'Referrer-Policy: strict-origin-when-cross-origin',
      'Cache-Control: no-store',
      'Set-Cookie: sid=abc; Path=/; Secure; HttpOnly; SameSite=Lax',
      '',
      '<html>',
    ].join('\n')
    expect(scanExchange(detail(8, 'GET / HTTP/1.1\nHost: app.example\n\n', safe)).map((hit) => hit.name)).toEqual([])
    const leaky = scanExchange(
      detail(
        9,
        'GET / HTTP/1.1\nHost: app.example\nCookie: a=b\nAuthorization: Bearer secret\n\n',
        'HTTP/1.1 200 OK\nContent-Type: application/json\nServer: nginx/1.25.3\nX-Powered-By: Express\nAccess-Control-Allow-Origin: *\nAccess-Control-Allow-Credentials: true\nSet-Cookie: sid=abc; SameSite=None\n\n{}',
      ),
    )
    expect(leaky.map((hit) => hit.name)).toEqual([
      'Secure のない Cookie',
      'HttpOnly のない Cookie',
      'SameSite=None で Secure のない Cookie',
      'Server ヘッダにバージョン',
      'X-Powered-By',
      'CORS が任意オリジンに資格情報を許可',
      'Set-Cookie がある応答がキャッシュされうる',
    ])
    const clear = scanExchange({
      ...detail(10, 'GET / HTTP/1.1\nCookie: a=b\nAuthorization: Bearer secret\n\n', 'HTTP/1.1 200 OK\n\nok'),
      url: 'http://app.example/login',
    })
    expect(clear.map((hit) => hit.name)).toEqual(['平文の Authorization', '平文の Cookie'])
  })

  it('keeps one copy of a header issue per host, on the newest exchange', async () => {
    let enabled = true
    const watch = createPassiveWatch({
      enabled: () => enabled,
      entries: () => undefined,
      publish: () => {},
    })
    const page = (id: number, url = `https://app.example/${id}`) => ({
      ...detail(id, 'GET / HTTP/1.1\nHost: app.example\n\n', 'HTTP/1.1 200 OK\nContent-Type: text/html\n\n<html>'),
      url,
    })
    enabled = true
    watch.observe(page(1))
    watch.observe(page(4))
    watch.observe(page(3, 'https://app.example:8443/'))
    await flush(2)
    const hsts = watch.list().filter((item) => item.name === 'Strict-Transport-Security がない')
    expect(hsts.map((item) => item.exchangeId).sort()).toEqual([3, 4])
  })

  it('skips an exchange that has no response yet and scans it once it finishes', async () => {
    const watch = createPassiveWatch({ enabled: () => true, entries: () => undefined, publish: () => {} })
    watch.observe({ ...detail(5, '', ''), status: null, responseText: `token ${aws}` })
    await flush(2)
    expect(watch.list()).toEqual([])
    watch.observe(detail(5, '', `token ${aws}`))
    await flush(2)
    expect(watch.list().map((item) => item.exchangeId)).toEqual([5])
  })

  it('groups findings by host and keeps a non-default port', () => {
    expect(findingHost('https://api.example:8443/v1')).toBe('api.example:8443')
    expect(findingHost('https://api.example/v1')).toBe('api.example')
    expect(findingHost('not a url')).toBe('ホスト不明')
    const groups = groupFindingsByHost([
      finding(1, 'https://b.example/a'),
      finding(2, 'https://a.example/z'),
      finding(3, 'https://b.example/b'),
    ])
    expect(groups.map((group) => group.host)).toEqual(['a.example', 'b.example'])
    expect(groups[1]?.findings.map((item) => item.id)).toEqual([1, 3])
  })

  it('stops a history pass when the scan is turned off', async () => {
    let enabled = true
    let reads = 0
    const watch = createPassiveWatch({
      enabled: () => enabled,
      entries: function* () {
        for (let id = 1; id <= 20; id += 1) {
          reads += 1
          yield detail(id, '', aws)
        }
      },
      publish: () => {},
    })
    watch.setEnabled(true)
    await flush(1)
    enabled = false
    watch.setEnabled(false)
    await flush(5)
    expect(reads).toBeLessThan(20)
  })
})

function flush(times: number): Promise<void> {
  let pending = Promise.resolve()
  for (let count = 0; count < times; count += 1) pending = pending.then(() => new Promise((resolve) => setImmediate(resolve)))
  return pending
}
