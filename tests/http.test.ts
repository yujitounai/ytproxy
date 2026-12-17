import { PassThrough } from 'node:stream'
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { ByteQueue } from '../src/proxy/queue.js'
import { decodeForDisplay, dropWebSocketExtensions, forwardHead, parseHead, readBody, requestBodyMode, responseBodyMode } from '../src/proxy/http.js'
import { requestUrl } from '../src/shared/request-url.js'

describe('HTTP messages', () => {
  it('keeps the request query on the copyable URL', () => {
    const base = new URL('http://127.0.0.1:18090/')
    const text = 'GET /?plugin=calendar2&file=CalendarSecret&date=202612 HTTP/1.1\nHost: 127.0.0.1:18090\n\n'
    expect(requestUrl(base, text)).toBe('http://127.0.0.1:18090/?plugin=calendar2&file=CalendarSecret&date=202612')
  })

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

  it('refuses to expand a compression bomb', () => {
    const bomb = zlib.brotliCompressSync(Buffer.alloc(64 * 1024 * 1024))
    const decoded = decodeForDisplay([{ name: 'Content-Encoding', value: 'br' }], bomb, false)
    expect(decoded.text).toBeNull()
    expect(decoded.note).toContain('not decoded')
  })

  it('rejects ambiguous message framing', () => {
    expect(() => requestBodyMode([{ name: 'Transfer-Encoding', value: 'chunked' }, { name: 'Content-Length', value: '3' }])).toThrow()
    expect(() => requestBodyMode([{ name: 'Content-Length', value: '3' }, { name: 'Content-Length', value: '4' }])).toThrow()
    expect(() => requestBodyMode([{ name: 'Transfer-Encoding', value: 'xchunked' }])).toThrow()
    expect(() => parseHead(Buffer.from('POST / HTTP/1.1\r\nTransfer-Encoding : chunked'))).toThrow()
    expect(requestBodyMode([{ name: 'Content-Length', value: '3' }, { name: 'Content-Length', value: '3' }])).toEqual({ type: 'length', length: 3 })
    expect(responseBodyMode([{ name: 'Transfer-Encoding', value: 'gzip, chunked' }], 'GET', 200)).toEqual({ type: 'chunked' })
    expect(responseBodyMode([{ name: 'Transfer-Encoding', value: 'chunked' }, { name: 'Content-Length', value: '3' }], 'GET', 200)).toEqual({ type: 'chunked' })
    expect(() => requestBodyMode([{ name: 'Transfer-Encoding', value: 'chunked, gzip' }])).toThrow(/ambiguous/)
    expect(() => requestBodyMode([{ name: 'Transfer-Encoding', value: ' ' }])).toThrow(/unsupported/)
  })

  it('leaves the rest of an oversized chunked body readable', async () => {
    const stream = new PassThrough()
    const queue = new ByteQueue(stream)
    stream.end(Buffer.from('3\r\nabc\r\n3\r\ndef\r\n0\r\n\r\n'))
    const first = await readBody(queue, { type: 'chunked' }, null, 100, 4)
    expect(first.overflow).toBe(true)
    expect(first.decoded.toString()).toBe('abc')
    const rest = await readBody(queue, { type: 'chunked' }, null, 100, 100)
    expect(rest.overflow).toBe(false)
    expect(rest.decoded.toString()).toBe('def')
  })

  it('reports a socket error instead of a clean end', async () => {
    const stream = new PassThrough()
    const queue = new ByteQueue(stream)
    const pending = queue.readHeaderBlock()
    stream.destroy(new Error('response timeout'))
    await expect(pending).rejects.toThrow('response timeout')
  })
})

describe('websocket extensions', () => {
  it('removes permessage-deflate offers and leaves other headers alone', () => {
    const head = Buffer.from('GET /chat HTTP/1.1\r\nHost: a.test\r\nUpgrade: websocket\r\nSec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\nSec-WebSocket-Key: abc')
    const out = dropWebSocketExtensions(head).toString('latin1')
    expect(out).toBe('GET /chat HTTP/1.1\r\nHost: a.test\r\nUpgrade: websocket\r\nSec-WebSocket-Key: abc')
    const plain = Buffer.from('GET / HTTP/1.1\r\nHost: a.test')
    expect(dropWebSocketExtensions(plain)).toBe(plain)
  })
})
