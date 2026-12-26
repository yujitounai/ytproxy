import { describe, expect, it } from 'vitest'
import { autoSteps, convert, convertAll, toBytes, toText, type DecoderKind } from '../src/shared/decoder.js'

const run = (kind: DecoderKind, text: string) => {
  const result = convert(kind, toBytes(text))
  return result.ok ? toText(result.bytes) : result.error
}
const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

describe('decoder', () => {
  it('decodes each format, leaving broken parts as they are', () => {
    expect(run('url-decode', '%E3%81%82+%zz%2')).toBe('あ+%zz%2')
    expect(run('form-decode', 'a+b%2Bc')).toBe('a b+c')
    expect(run('base64-decode', ' 44GC\n8J-YgA ')).toBe('あ😀')
    expect(run('base64-decode', 'a')).toContain('Base64')
    expect(run('html-decode', '&lt;&#x3042;&#39&Tab;&unknown;&#x110000;&constructor;')).toBe("<あ'\t&unknown;&#x110000;&constructor;")
    expect(run('hex-decode', '0x41 42:43,\\x44')).toBe('ABCD')
    expect(run('hex-decode', '414')).toContain('Hex')
    expect(run('escape-decode', '\\u3042\\x41\\u{1f600}\\ud83d\\ude00\\n\\\\n')).toBe('あA😀😀\n\\n')
  })

  it('round-trips every encoding, including binary', () => {
    const all = Uint8Array.from({ length: 256 }, (_, index) => index)
    for (const [encode, decode] of [['url-encode', 'url-decode'], ['url-encode-all', 'url-decode'], ['base64-encode', 'base64-decode'], ['base64url-encode', 'base64-decode'], ['hex-encode', 'hex-decode']] as const) {
      const encoded = convert(encode, all)
      expect(encoded.ok && convert(decode, encoded.bytes)).toEqual({ ok: true, bytes: all })
    }
    const text = `<a href="x">'&\\ あ😀\n`
    for (const [encode, decode] of [['html-encode', 'html-decode'], ['escape-encode', 'escape-decode']] as const) expect(run(decode, run(encode, text)!)).toBe(text)
    expect(run('url-encode', "a-b/'あ")).toBe('a-b%2F%27%E3%81%82')
    expect(convert('html-encode', all).ok).toBe(false)
  })

  it('shows a JWT without claiming that it was verified', () => {
    const token = `${base64url({ alg: 'none' })}.${base64url({ sub: 'あ', exp: 1700000000 })}.`
    const shown = run('jwt-decode', `Bearer ${token}`)
    expect(shown).toContain('"sub": "あ"')
    expect(shown).toContain('exp: 2023-11-14T22:13:20.000Z')
    expect(shown).toContain('検証していません')
    expect(run('jwt-decode', 'a.b.c')).toContain('JWT')
    expect(autoSteps(toBytes(token))).toEqual(['jwt-decode'])
  })

  it('peels nested encodings and leaves ordinary words alone', () => {
    const nested = encodeURIComponent(Buffer.from('&lt;script&gt;').toString('base64'))
    const steps = autoSteps(toBytes(nested.replace('=', '%3D')))
    expect(steps).toEqual(['url-decode', 'base64-decode', 'html-decode'])
    expect(convertAll(nested, steps).at(-1)).toEqual({ ok: true, bytes: toBytes('<script>') })
    expect(autoSteps(toBytes('68656c6c6f'))).toEqual(['hex-decode'])
    for (const word of ['password', 'username', 'test1234', '12345678', 'administrator', 'hello world', '']) expect(autoSteps(toBytes(word))).toEqual([])
  })

  it('stops at the first step that fails', () => {
    expect(convertAll('zz', ['hex-decode', 'url-decode'])).toEqual([{ ok: false, error: expect.stringContaining('Hex') }])
  })
})
