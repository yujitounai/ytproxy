import { PassThrough } from 'node:stream'
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { ByteQueue } from '../src/proxy/queue.js'
import { decodeForDisplay, forwardHead, parseHead, readBody } from '../src/proxy/http.js'

describe('HTTP messages', () => {
  it('keeps header order, case, and duplicates', () => {
    const head = Buffer.from('GET /a HTTP/1.1\r\nHost: example.test\r\nX-Dup: one\r\nX-MiXeD: Keep\r\nX-Dup: two\r\n')
    const parsed = parseHead(head)
    expect(parsed.headers.map((header) => `${header.name}:${header.value}`)).toEqual([
      'Host:example.test',
      'X-Dup:one',
      'X-MiXeD:Keep',
      'X-Dup:two',
    ])
  })

  it('rewrites only an absolute request target', () => {
    const head = Buffer.from('GET http://example.test/a?b=1 HTTP/1.1\r\nHost: example.test\r\nX-Dup: one\r\nX-Dup: two\r\n')
    const forwarded = forwardHead(head).toString('latin1')
    expect(forwarded.startsWith('GET /a?b=1 HTTP/1.1\r\n')).toBe(true)
    expect(forwarded).toContain('X-Dup: one\r\nX-Dup: two')
  })

  it('leaves an origin-form head untouched', () => {
    const head = Buffer.from('GET /a HTTP/1.1\r\nHost: example.test\r\nX-Space:  two\r\n')
    expect(forwardHead(head).equals(head)).toBe(true)
  })

  it('decodes a chunked body', async () => {
    const stream = new PassThrough()
    const queue = new ByteQueue(stream)
    stream.end(Buffer.from('5\r\nhello\r\n0\r\n\r\n'))
    const body = await readBody(queue, { type: 'chunked' }, null, 1000, 1000)
    expect(body.decoded.toString()).toBe('hello')
    expect(body.raw?.toString()).toBe('5\r\nhello\r\n0\r\n\r\n')
  })

  it('decompresses gzip for display', () => {
    const gzip = zlib.gzipSync(Buffer.from('{"ok":true}'))
    const decoded = decodeForDisplay([{ name: 'Content-Encoding', value: 'gzip' }], gzip, false)
    expect(decoded.text).toBe('{"ok":true}')
  })

  it('decompresses zstd for display', () => {
    const compressed = zlib.zstdCompressSync(Buffer.from('{"ok":true}'))
    const decoded = decodeForDisplay([{ name: 'Content-Encoding', value: 'zstd' }], compressed, false)
    expect(decoded.text).toBe('{"ok":true}')
    expect(decoded.note).toBeNull()
  })
})
