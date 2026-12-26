import { describe, expect, it, vi } from 'vitest'
import { createTokenSender } from '../src/main/token-send.js'
import { createTokenStore } from '../src/renderer/token-store.js'
import { EMPTY_TOKEN, extractToken, findTokenNames, insertToken, placeToken, readTokenSource, TOKEN_MARK, tokenRequest, type TokenSource } from '../src/shared/token.js'
import type { RepeatResult, RepeatSource } from '../src/shared/types.js'

const page = (body: string, head = 'Content-Type: text/html') => `HTTP/1.1 200 OK\n${head}\n\n${body}`
const byName = (text: string, pattern: string) => extractToken(text, { kind: 'name', pattern })
const byRegex = (text: string, pattern: string) => extractToken(text, { kind: 'regex', pattern })
const source = (extra: Partial<TokenSource> = {}): TokenSource => ({ ...EMPTY_TOKEN, url: 'https://a.test/form', requestText: 'GET /form HTTP/1.1\nHost: a.test\nCookie: sid=old\nIf-None-Match: "1"\n\n', pattern: 'csrf', ...extra })
const target = (requestText: string, url = 'https://a.test/save') => ({ url, requestText })

describe('extractToken', () => {
  it('finds a value by the name of the field', () => {
    expect(byName(page('<input value="other" name="x"><INPUT type=hidden value=\'a&#x2B;b&amp;c\' name="csrf">'), 'csrf')).toEqual({ ok: true, value: 'a+b&c' })
    expect(byName(page('<meta name="csrf-token" content="m1">'), 'csrf-token')).toEqual({ ok: true, value: 'm1' })
    expect(byName(page('{"a":{"csrfToken":"x\\/y\\u002b\\"z"}}', 'Content-Type: application/json'), 'csrfToken')).toEqual({ ok: true, value: 'x/y+"z' })
    expect(byName(page("<script>window.csrf = 'js1'</script>"), 'csrf')).toEqual({ ok: true, value: 'js1' })
    expect(byName(page('<form data-csrf="d&#61;1">'), 'data-csrf')).toEqual({ ok: true, value: 'd=1' })
    expect(byName(page('', 'X-CSRF-Token: h1'), 'x-csrf-token')).toEqual({ ok: true, value: 'h1' })
    expect(byName(page('', 'Set-Cookie: XSRF-TOKEN=c%3D1; Path=/'), 'XSRF-TOKEN')).toEqual({ ok: true, value: 'c=1' })
    expect(byName(page('<input name="my_csrf" value="no">'), 'csrf').ok).toBe(false)
  })

  it('finds a value with a regular expression', () => {
    expect(byRegex(page('<i id="t">a&amp;b</i>'), 'id="t">([^<]+)')).toEqual({ ok: true, value: 'a&b' })
    expect(byRegex(page('x', 'X-T: a&amp;b\nContent-Type: text/html'), '^X-T: (.+)$')).toEqual({ ok: true, value: 'a&amp;b' })
  })

  it('does not use a value that could add a header, or a body it cannot see', () => {
    expect(byName(page('{"csrf":"a\\r\\nX-Evil: 1"}', 'Content-Type: application/json'), 'csrf').ok).toBe(false)
    expect(byName(page(`<input name="csrf" value="${'a'.repeat(9000)}">`), 'csrf').ok).toBe(false)
    expect(byName(page('[binary body, 12 bytes]'), 'csrf')).toEqual({ ok: false, error: '取得元の本文を文字として読めません' })
  })

  it('lists likely names first and stays quick on hostile text', () => {
    expect(findTokenNames(page('{"access_token":"t","user":"u"}<input name="_csrf" value="1"><input name="csrf_empty" value="">'))).toEqual(['_csrf', 'access_token'])
    for (const text of ['<input '.repeat(70_000), 'token'.repeat(100_000), `<input ${'a'.repeat(500_000)}>`, `"token":"${'\\a'.repeat(250_000)}`, `token${' '.repeat(500_000)}`]) {
      const started = Date.now()
      findTokenNames(page(text))
      byName(page(text), 'token')
      expect(Date.now() - started).toBeLessThan(1000)
    }
  })
})

describe('token requests', () => {
  const token = 'a+b/$&"='

  it('encodes the value for the place it goes to', () => {
    const put = (text: string) => insertToken(source(), target(text), token, page(''))
    expect(put(`POST /?t=${TOKEN_MARK} HTTP/1.1\nX-T: ${TOKEN_MARK}\nContent-Type: application/x-www-form-urlencoded\n\nt=${TOKEN_MARK}&u=1`)).toBe(
      `POST /?t=a%2Bb%2F%24%26%22%3D HTTP/1.1\nX-T: ${token}\nContent-Type: application/x-www-form-urlencoded\n\nt=a%2Bb%2F%24%26%22%3D&u=1`,
    )
    expect(put(`POST / HTTP/1.1\nContent-Type: application/json\n\n{"t":"${TOKEN_MARK}"}`)).toContain('{"t":"a+b/$&\\"="}')
    expect(put(`POST / HTTP/1.1\nContent-Type: multipart/form-data; boundary=x\n\n${TOKEN_MARK}`)).toContain(`\n\n${token}`)
  })

  it('fetches as the same user and takes over new cookies, only on the same origin', () => {
    const text = 'POST /save HTTP/1.1\nHost: a.test\nIf-None-Match: "2"\nCookie: sid=new; gone=1\n\n'
    expect(tokenRequest(source(), target(text))).toBe('GET /form HTTP/1.1\nHost: a.test\nCookie: sid=new; gone=1\n\n')
    const answer = page('', 'Set-Cookie: sid=next; HttpOnly\nSet-Cookie: csrf=c; Path=/\nSet-Cookie: gone=; Max-Age=0')
    expect(insertToken(source(), target(text), 't', answer)).toBe('POST /save HTTP/1.1\nHost: a.test\nIf-None-Match: "2"\nCookie: sid=next; csrf=c\n\n')
    for (const [from, to] of [[source({ cookies: false }), target(text)], [source(), target(text, 'https://b.test/')], [source(), target(text, 'http://a.test/')]] as const) {
      expect(tokenRequest(from, to)).toContain('Cookie: sid=old')
      expect(insertToken(from, to, 't', answer)).toBe(text)
    }
  })

  it('puts the mark in place of the old value', () => {
    const form = 'POST /?csrf=q HTTP/1.1\nCookie: csrf=keep\nX-CSRF-Token: h\n\nuser%5Bcsrf%5D=1&csrf=§b§&a=1'
    expect(placeToken(form, null, 'csrf')?.text).toBe(`POST /?csrf=${TOKEN_MARK} HTTP/1.1\nCookie: csrf=keep\nX-CSRF-Token: h\n\nuser%5Bcsrf%5D=1&csrf=${TOKEN_MARK}&a=1`)
    expect(placeToken('POST / HTTP/1.1\n\na=1&_token=x\n', null, 'csrf-token')?.text).toBe(`POST / HTTP/1.1\n\na=1&_token=${TOKEN_MARK}\n`)
    expect(placeToken('POST / HTTP/1.1\n\n{"a":"1","csrf":"x\\"y"}', null, 'csrf')?.text).toBe(`POST / HTTP/1.1\n\n{"a":"1","csrf":"${TOKEN_MARK}"}`)
    expect(placeToken('POST / HTTP/1.1\n\n--b\nContent-Disposition: form-data; name="csrf"\n\nold\n--b--', null, 'csrf')?.text).toContain(`"csrf"\n\n${TOKEN_MARK}\n--b--`)
    expect(placeToken('GET /abc HTTP/1.1\n', { start: 5, end: 8 }, '')?.text).toBe(`GET /${TOKEN_MARK} HTTP/1.1\n`)
    expect(placeToken('GET /abc HTTP/1.1\n', { start: 5, end: 5 }, 'csrf')).toBeNull()
  })

  it('reads stored settings', () => {
    expect(readTokenSource({ url: 'u', requestText: 'r', pattern: 'p', kind: 'x' })).toEqual({ url: 'u', requestText: 'r', pattern: 'p', kind: 'name', cookies: true, candidates: [] })
    expect(readTokenSource({ url: 1 })).toBeNull()
  })
})

describe('createTokenSender', () => {
  const post = { ...target(`POST /save HTTP/1.1\nHost: a.test\n\ncsrf=${TOKEN_MARK}`), source: 'intruder' as const }
  function setup(answer: (input: { url: string; source: RepeatSource }) => string, inScope = (_url: string) => true) {
    const log: string[] = []
    const sender = createTokenSender({
      inScope,
      send: async (input): Promise<RepeatResult> => {
        log.push(`${input.source} ${input.requestText.split('\n').at(-1)}`)
        await new Promise((resolve) => setTimeout(resolve, 5))
        return { ok: true, protocol: 'HTTP/1.1', status: 200, responseText: answer(input), error: null, durationMs: 1 }
      },
    })
    return { log, sender }
  }

  it('fetches and sends one pair at a time', async () => {
    let issued = 0
    const { log, sender } = setup(() => page(`<input name=csrf value=t${(issued += 1)}>`))
    const results = await Promise.all([sender.send(post, source()), sender.send(post, source())])
    expect(log).toEqual(['token ', 'intruder csrf=t1', 'token ', 'intruder csrf=t3'])
    expect(results[0]).toMatchObject({ ok: true, token: 't1', sentText: expect.stringContaining('csrf=t1') })
  })

  it('does not send without a token, and goes on with the next one', async () => {
    const { log, sender } = setup(() => page('login'))
    expect(await sender.send(post, source())).toMatchObject({ ok: false, tokenFailed: true, error: expect.stringContaining('送っていません') })
    expect(await sender.send(post, null)).toMatchObject({ tokenFailed: true })
    expect((await sender.send(post, source({ kind: 'regex', pattern: '(' }))).error).toContain('正規表現')
    expect(log).toEqual(['token '])
  })

  it('stops a slow regular expression', async () => {
    const { sender } = setup(() => page(`${'a'.repeat(40)}!`))
    expect((await sender.send(post, source({ kind: 'regex', pattern: '(a+)+$' }))).error).toContain('時間')
  })

  it('keeps an attack inside the scope, but not Repeater', async () => {
    const { log, sender } = setup(() => page('<input name=csrf value=t>'), (url) => url.endsWith('/save'))
    expect((await sender.send(post, source())).error).toContain('Scope')
    expect(log).toEqual([])
    expect((await sender.send({ ...post, source: 'repeater' }, source())).ok).toBe(true)
  })

  it('keeps a test fetch inside the scope for Intruder, with or without a name', async () => {
    const { log, sender } = setup(() => page('<input name=csrf value=t>'), (url) => url.endsWith('/save'))
    for (const pattern of ['csrf', '']) expect(await sender.test(post, source({ pattern }))).toMatchObject({ ok: false, error: expect.stringContaining('Scope') })
    expect(log).toEqual([])
    expect(await sender.test({ ...post, source: 'repeater' }, source())).toMatchObject({ ok: true, value: 't' })
    // 送るのは取得元だけなので、送り先が Scope の外でも試せる。
    const reversed = setup(() => page('<input name=csrf value=t>'), (url) => url.endsWith('/form'))
    expect((await reversed.sender.test(post, source())).ok).toBe(true)
  })
})

describe('createTokenStore', () => {
  function setup() {
    const saved: TokenSource[] = []
    let finish!: (stored: TokenSource | null) => void
    let fail!: (cause: Error) => void
    const load = new Promise<TokenSource | null>((resolve, reject) => {
      finish = resolve
      fail = reject
    })
    return { saved, finish, fail, store: createTokenStore({ load: () => load, save: (value) => void saved.push(value) }) }
  }

  it('makes a send wait for the stored settings', async () => {
    const { saved, finish, store } = setup()
    let read: TokenSource | null = null
    const reading = store.read().then((value) => (read = value))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(read).toBeNull()
    expect(store.snapshot().ready).toBe(false)
    finish(source())
    expect(await reading).toEqual(source())
    expect(store.snapshot()).toEqual({ source: source(), ready: true })
    expect(saved).toEqual([])
  })

  it('puts early changes on top of the stored settings', async () => {
    const { saved, finish, store } = setup()
    store.change({ pattern: 'early' })
    expect(saved).toEqual([])
    finish(source({ cookies: false }))
    const merged = source({ cookies: false, pattern: 'early' })
    expect(await store.read()).toEqual(merged)
    expect(saved).toEqual([merged])
    store.change({ url: 'https://a.test/1' })
    store.change({ pattern: 'late' })
    expect(saved.at(-1)).toEqual({ ...merged, url: 'https://a.test/1', pattern: 'late' })
  })

  it('goes on when the settings cannot be loaded', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { fail, store } = setup()
    fail(new Error('broken'))
    expect(await store.read()).toEqual(EMPTY_TOKEN)
    expect(store.snapshot().ready).toBe(true)
    log.mockRestore()
  })
})
