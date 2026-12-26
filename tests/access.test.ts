import { describe, expect, it } from 'vitest'
import { authHeaderNames, authHeadersOf, DEFAULT_AUTH_HEADERS, judgeAccess, parseUserHeaders, requestAs } from '../src/shared/access.js'

const REQUEST = 'GET /orders/5 HTTP/1.1\nHost: a.test\ncookie: sid=A\nAuthorization: Bearer A\n  folded\nX-Csrf: tokenA\nIf-None-Match: "1"\nAccept: */*\n\nbody: Cookie: keep'
const answer = (status: number, body: string, head = '') => ({ status, responseText: `HTTP/1.1 ${status} X\nDate: ${Math.random()}\n${head}\n${body}`, error: null })

describe('access requests', () => {
  it('leaves nothing of the first user behind', () => {
    const user = parseUserHeaders('Cookie: sid=B\r\nX-CSRF: tokenB\n')
    if (!user.ok) throw new Error(user.error)
    const names = authHeaderNames(DEFAULT_AUTH_HEADERS, [user.headers])
    expect(requestAs(REQUEST, names, user.headers)).toBe('GET /orders/5 HTTP/1.1\nHost: a.test\nCookie: sid=B\nX-CSRF: tokenB\nAccept: */*\n\nbody: Cookie: keep')
    expect(requestAs(REQUEST, names, [])).toBe('GET /orders/5 HTTP/1.1\nHost: a.test\nAccept: */*\n\nbody: Cookie: keep')
  })

  it('adds headers to a request that had none, and keeps conditions on other methods', () => {
    const add = [{ name: 'Cookie', value: 'sid=B' }]
    expect(requestAs('GET / HTTP/1.1\nHost: a.test\n', new Set(['cookie']), add)).toBe('GET / HTTP/1.1\nHost: a.test\nCookie: sid=B\n')
    expect(requestAs('PUT / HTTP/1.1\nHost: a.test\nIf-None-Match: *\n\nx', new Set(['cookie']), [])).toContain('If-None-Match: *')
  })

  it('reads the headers of a user', () => {
    expect(authHeadersOf(REQUEST, DEFAULT_AUTH_HEADERS)).toEqual([{ name: 'cookie', value: 'sid=A' }, { name: 'Authorization', value: 'Bearer A folded' }])
    expect(parseUserHeaders('sid=B').ok).toBe(false)
    expect(parseUserHeaders('Host: b.test').ok).toBe(false)
    expect(parseUserHeaders(' \n').ok).toBe(false)
  })
})

describe('judgeAccess', () => {
  it('compares the status, the destination and the body', () => {
    const page = Array.from({ length: 50 }, (_, index) => `<li>order ${index}</li>`).join('\n')
    expect(judgeAccess(answer(200, page), answer(200, page))).toMatchObject({ kind: 'same', percent: 100 })
    const close = judgeAccess(answer(200, `${page}\ntoken aaaa`), answer(200, `${page}\ntoken bbbb`))
    expect(close.kind).toBe('close')
    expect(close.percent).toBeLessThan(100)
    expect(judgeAccess(answer(200, page), answer(200, 'ログインしてください')).kind).toBe('different')
    expect(judgeAccess(answer(200, page), answer(403, page)).kind).toBe('different')
    expect(judgeAccess(answer(302, '', 'Location: /home\n'), answer(302, '', 'Location: /login\n')).kind).toBe('different')
  })

  it('does not call a body it cannot see the same', () => {
    expect(judgeAccess(answer(200, '[binary body, 12 bytes]'), answer(200, '[binary body, 12 bytes]')).kind).toBe('unknown')
    expect(judgeAccess(null, answer(200, 'a')).kind).toBe('unknown')
    expect(judgeAccess(answer(200, 'a'), { status: null, responseText: '', error: 'ECONNRESET' })).toMatchObject({ kind: 'unknown', reason: 'ECONNRESET' })
  })
})
