import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { curlCommand } from '../src/shared/curl.js'

const make = (requestText: string, url = 'https://example.com/', insecure = false) => {
  const made = curlCommand({ url, requestText, insecure })
  if (!made.ok) throw new Error(made.error)
  return made
}
// curl の代わりに引数をそのまま出し、シェルがどう読むかを調べる。
const args = (command: string, shell = 'bash') =>
  execFileSync(shell, ['-c', `curl() { printf '%s\\0' "$@"; }\n${command}`], { encoding: 'utf8' }).split('\0').slice(0, -1)

describe('copy as curl', () => {
  it('keeps the method, headers and body, and adds nothing of its own', () => {
    const { command } = make('POST /login?a=1 HTTP/1.1\nHost: example.com\nContent-Type: application/json\nContent-Length: 999\nAccept-Encoding: gzip, deflate, br;q=0.5\nX-Empty: \n\n{"q":"it\'s $HOME `id` !!\\n"}\n')
    expect(args(command)).toEqual([
      '--http1.1', '--include', '--header', 'Content-Type: application/json', '--compressed', '--header', 'X-Empty;',
      '--header', 'User-Agent:', '--header', 'Accept:', '--data-raw', '{"q":"it\'s $HOME `id` !!\\n"}\n', 'https://example.com/login?a=1',
    ])
  })

  it('does not put control characters on the command line', () => {
    const body = "a\x1b[201~\nid\x00'\\!\u0085あ\tz"
    const { command } = make(`POST / HTTP/1.1\nHost: example.com\nContent-Type: a\n\n${body.replace('\x00', '')}`)
    // eslint-disable-next-line no-control-regex
    expect(command.replaceAll('\n', '')).not.toMatch(/[\x00-\x1f\x7f-\x9f]/)
    expect(args(command)).toContain(body.replace('\x00', ''))
  })

  it('handles HEAD, other methods, versions and an unverified certificate', () => {
    expect(args(make('HEAD / HTTP/1.1\nHost: example.com\nUser-Agent: a\nAccept: b').command)).toEqual(['--http1.1', '--head', '--header', 'User-Agent: a', '--header', 'Accept: b', 'https://example.com/'])
    const h2 = args(make('DELETE /x HTTP/2\nHost: other.test\nConnection: close\nUser-Agent: a\nAccept: b', 'https://example.com/', true).command)
    expect(h2).toEqual(['--insecure', '--http2', '--include', '--request', 'DELETE', '--header', 'Host: other.test', '--header', 'User-Agent: a', '--header', 'Accept: b', 'https://example.com/x'])
    expect(args(make('PUT / HTTP/1.1\nHost: a.test\nUser-Agent: a\nAccept: b', 'http://a.test/', true).command)).toEqual([
      '--include', '--request', 'PUT', '--header', 'User-Agent: a', '--header', 'Accept: b', '--header', 'Content-Type:', '--data-raw', '', 'http://a.test/',
    ])
  })

  it('sends the target as written', () => {
    const target = (line: string) => args(make(`GET ${line} HTTP/1.1\nHost: example.com`).command)
    expect(target('/a/../b?x[]={1}')).toEqual(expect.arrayContaining(['--globoff', '--path-as-is', 'https://example.com/a/../b?x[]={1}']))
    expect(target('/a b#c')).toEqual(expect.arrayContaining(['--request-target', '/a b#c', 'https://example.com/']))
    expect(args(make('GET /chat HTTP/1.1\nHost: example.com', 'wss://example.com/chat').command).at(-1)).toBe('https://example.com/chat')
  })

  it('says so when the body was not text, and rejects a broken request line', () => {
    const made = make('POST / HTTP/1.1\nHost: example.com\n\n[binary body, 12 bytes]')
    expect(made.bodyMissing).toBe(true)
    expect(args(made.command)).toEqual(expect.arrayContaining(['--data-binary', '@body.bin']))
    expect(curlCommand({ url: 'https://example.com/', requestText: 'hello', insecure: false }).ok).toBe(false)
  })
})
