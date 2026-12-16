import http from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { sendGroup, splitTail } from '../src/proxy/group-send.js'
import { prepareGroup, type SendGroupMode } from '../src/shared/group-send.js'
import type { ProxyEvent } from '../src/shared/types.js'

const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  while (closers.length) await closers.pop()?.()
})

describe('prepareGroup', () => {
  const one = { url: 'https://example.com/a', requestText: 'GET /a HTTP/1.1\nHost: example.com\n\n' }

  it('accepts separate requests to different hosts', () => {
    const prepared = prepareGroup(
      [one, { url: 'http://other.test/b', requestText: 'GET /b HTTP/1.1\nHost: other.test\n\n' }],
      'separate',
    )
    expect(prepared.ok).toBe(true)
  })

  it('rejects an empty group, too many rows, plain HTTP/2, and mixed single-connection targets', () => {
    expect(prepareGroup([], 'separate').ok).toBe(false)
    const tooMany = Array.from({ length: 21 }, () => one)
    expect(prepareGroup(tooMany, 'separate')).toMatchObject({ ok: false })
    expect(prepareGroup([{ url: 'http://example.com/', requestText: 'GET / HTTP/2\nHost: example.com\n\n' }], 'separate')).toMatchObject({
      ok: false,
    })
    const mixed = prepareGroup(
      [one, { url: 'https://other.test/b', requestText: 'GET /b HTTP/1.1\nHost: other.test\n\n' }],
      'single',
    )
    expect(mixed.ok).toBe(false)
    const mixedVersion = prepareGroup(
      [one, { url: 'https://example.com/b', requestText: 'GET /b HTTP/2\nHost: example.com\n\n' }],
      'single-packet',
    )
    expect(mixedVersion.ok).toBe(false)
  })
})

describe('splitTail', () => {
  it('keeps the last byte for the final write', () => {
    expect(splitTail(Buffer.from('abc'))).toEqual({ head: Buffer.from('ab'), tail: Buffer.from('c') })
    expect(splitTail(Buffer.from('z'))).toEqual({ head: Buffer.alloc(0), tail: Buffer.from('z') })
    expect(splitTail(Buffer.alloc(0))).toEqual({ head: Buffer.alloc(0), tail: Buffer.alloc(0) })
  })
})

describe('sendGroup', () => {
  it('sends separate connections together and one connection in order', async () => {
    const gate = await holdServer()
    const items = [gate.item('one'), gate.item('two')]
    const separate = await run('separate', items)
    expect(separate.ok).toBe(true)
    expect(separate.results.map((result) => result.status)).toEqual([200, 200])
    expect(gate.maxInFlight).toBe(2)
    expect(gate.connections).toBe(2)
    expect(separate.events.every((event) => event.type === 'exchange' && event.detail.source === 'race')).toBe(true)

    gate.reset()
    const single = await run('single', [gate.item('one', true), gate.item('two', true)])
    expect(single.results.map((result) => result.status)).toEqual([200, 200])
    expect(single.results.map((result) => result.responseText)).toEqual([expect.stringContaining('one'), expect.stringContaining('two')])
    expect(gate.maxInFlight).toBe(1)
    expect(gate.connections).toBe(1)
  })

  it('opens one connection per request for a single-packet attack and returns both responses', async () => {
    const gate = await holdServer()
    const result = await run('single-packet', [gate.item('one'), gate.item('two')])
    expect(result.ok).toBe(true)
    expect(result.results.map((item) => item.status)).toEqual([200, 200])
    expect(gate.connections).toBe(2)
  })

  it('stops a single connection when a chunked response is over the limit instead of reading the rest as the next response', async () => {
    const server = http.createServer((_req, res) => {
      res.write(Buffer.alloc(1024 * 1024, 0x61))
      for (let count = 0; count < 9; count += 1) res.write(Buffer.alloc(1024 * 1024, 0x61))
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    const item = { url: `http://127.0.0.1:${address.port}/`, requestText: `GET / HTTP/1.1\nHost: 127.0.0.1:${address.port}\n\n` }
    const result = await run('single', [item, item])
    expect(result.results.map((entry) => entry.ok)).toEqual([false, false])
    expect(result.results[0]?.error).toBe('body too large')
  })
})

async function run(mode: SendGroupMode, items: { url: string; requestText: string }[]) {
  let id = 0
  const events: ProxyEvent[] = []
  const response = await sendGroup(
    { mode, items },
    {
      rejectUnauthorized: true,
      nextId: () => ++id,
      emit: (event) => events.push(event),
    },
  )
  return { ...response, events }
}

function holdServer(): Promise<{
  item: (body: string, close?: boolean) => { url: string; requestText: string }
  maxInFlight: number
  connections: number
  reset: () => void
}> {
  let current = 0
  let maxInFlight = 0
  let connections = 0
  const server = http.createServer((req, res) => {
    current += 1
    maxInFlight = Math.max(maxInFlight, current)
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      setTimeout(() => {
        current -= 1
        res.end(Buffer.concat(chunks))
      }, 150)
    })
  })
  server.on('connection', () => {
    connections += 1
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new Error('no port'))
        return
      }
      closers.push(
        () =>
          new Promise((done, fail) => {
            server.close((error) => (error ? fail(error) : done()))
          }),
      )
      resolve({
        item: (body, close = false) => ({
          url: `http://127.0.0.1:${address.port}/${body}`,
          requestText: `POST /${body} HTTP/1.1\nHost: 127.0.0.1:${address.port}\n${close ? 'Connection: close\n' : ''}\n${body}`,
        }),
        get maxInFlight() {
          return maxInFlight
        },
        get connections() {
          return connections
        },
        reset: () => {
          current = 0
          maxInFlight = 0
          connections = 0
        },
      })
    })
  })
}
