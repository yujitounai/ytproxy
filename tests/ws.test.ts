import net from 'node:net'
import tls from 'node:tls'
import { constants, createDeflateRaw } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { alpnFromClientHello, readClientHelloRecord } from '../src/proxy/client-hello.js'
import { createFrameParser, WS_TEXT_LIMIT, type RelaySide, relayWebSocket } from '../src/proxy/ws.js'
import type { WebSocketBody } from '../src/shared/types.js'

describe('client hello', () => {
  it('reads the ALPN list a browser offers', async () => {
    let protocols: string[] | null = null
    const server = net.createServer((socket) => {
      void readClientHelloRecord(socket).then((record) => {
        protocols = alpnFromClientHello(record)
        socket.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    const client = tls.connect({
      host: '127.0.0.1',
      port: address.port,
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: false,
    })
    client.on('error', () => {})
    await new Promise<void>((resolve) => client.once('close', () => resolve()))
    await new Promise<void>((resolve) => server.close(() => resolve()))
    expect(protocols).toEqual(['http/1.1'])
  })

  it('gives up when the client closes before sending a hello', async () => {
    const result = await new Promise<string>((resolve) => {
      const server = net.createServer((socket) => {
        readClientHelloRecord(socket).then(
          () => resolve('read'),
          (error: Error) => resolve(error.message),
        )
      })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (!address || typeof address === 'string') return
        const client = net.connect(address.port, '127.0.0.1', () => client.destroy())
        client.on('close', () => setTimeout(() => server.close(), 50))
      })
    })
    expect(result).toBe('client closed before TLS hello')
  })
})

describe('websocket frames', () => {
  it('stops collecting a fragmented message at the display limit', () => {
    const frames = collect()
    const piece = Buffer.alloc(100, 0x61)
    const fragment = (first: number, payload: Buffer) => Buffer.concat([Buffer.from([first, payload.length]), payload])
    frames.parser.push(fragment(0x01, piece))
    for (let count = 0; count < 2000; count += 1) frames.parser.push(fragment(0x00, piece))
    frames.parser.push(fragment(0x80, Buffer.from('end')))
    expect(frames.list).toHaveLength(1)
    expect(frames.list[0]?.text.length).toBe(WS_TEXT_LIMIT)
    expect(frames.list[0]).toMatchObject({ truncated: true, length: 2001 * 100 + 3 })
  })

  it('unmasks a client text frame without changing the bytes that are forwarded', () => {
    const frame = maskedFrame(0x1, Buffer.from('hello'))
    const copy = Buffer.from(frame)
    const frames = collect()
    frames.parser.push(frame.subarray(0, 3))
    frames.parser.push(frame.subarray(3))
    expect(frame.equals(copy)).toBe(true)
    expect(frames.list).toEqual([{ kind: 'text', text: 'hello', length: 5, truncated: false }])
  })

  it('joins continuation frames and still reports a ping that arrives between them', () => {
    const frames = collect()
    frames.parser.push(maskedFrame(0x1, Buffer.from('hel'), false))
    frames.parser.push(maskedFrame(0x9, Buffer.from('ping')))
    frames.parser.push(maskedFrame(0x0, Buffer.from('lo')))
    expect(frames.list.map((item) => item.text)).toEqual(['ping ping', 'hello'])
    expect(frames.list[1]).toMatchObject({ kind: 'text', length: 5, truncated: false })
  })

  it('reads a close code and a frame whose length uses the 16-bit form', () => {
    const frames = collect()
    const payload = Buffer.alloc(200, 0x61)
    frames.parser.push(unmasked(0x1, payload))
    const close = Buffer.alloc(2)
    close.writeUInt16BE(1000)
    frames.parser.push(Buffer.concat([unmasked(0x8, Buffer.concat([close, Buffer.from('bye')]))]))
    expect(frames.list[0]).toMatchObject({ kind: 'text', text: 'a'.repeat(200), length: 200, truncated: false })
    expect(frames.list[1]).toMatchObject({ kind: 'close', text: 'close 1000 bye', length: 5 })
  })

  it('keeps only the display prefix of a large frame', () => {
    const frames = collect()
    const payload = Buffer.alloc(WS_TEXT_LIMIT + 4096, 0x62)
    const frame = unmasked(0x1, payload)
    for (let offset = 0; offset < frame.length; offset += 8 * 1024) frames.parser.push(frame.subarray(offset, offset + 8 * 1024))
    expect(frames.list).toHaveLength(1)
    expect(frames.list[0]).toMatchObject({ kind: 'text', length: payload.length, truncated: true })
    expect(frames.list[0]?.text).toBe('b'.repeat(WS_TEXT_LIMIT))
  })

  it('inflates a permessage-deflate text frame', async () => {
    const payload = await deflateMessage(Buffer.from('hello'))
    const frames = collect()
    frames.parser.push(Buffer.concat([Buffer.from([0xc1, payload.length]), payload]))
    expect(frames.list).toEqual([{ kind: 'text', text: 'hello', length: 5, truncated: false }])
  })

  it('forwards bytes in both directions and stops when one side closes', async () => {
    const client = fakeSide()
    const server = fakeSide()
    const seen: string[] = []
    const done = relayWebSocket(client, server, (direction, frame) => seen.push(`${direction}:${frame.text}`))
    client.emit('data', maskedFrame(0x1, Buffer.from('ping')))
    server.emit('data', unmasked(0x1, Buffer.from('pong')))
    expect(server.written[0]?.equals(maskedFrame(0x1, Buffer.from('ping')))).toBe(true)
    expect(client.written[0]?.subarray(2).toString()).toBe('pong')
    client.emit('close')
    await done
    expect(server.destroyed).toBe(true)
    expect(seen).toEqual(['client:ping', 'server:pong'])
  })
})

function collect(): { parser: ReturnType<typeof createFrameParser>; list: WebSocketBody[] } {
  const list: WebSocketBody[] = []
  return { parser: createFrameParser((frame) => list.push(frame)), list }
}

function deflateMessage(payload: Buffer): Promise<Buffer> {
  const deflate = createDeflateRaw()
  const chunks: Buffer[] = []
  deflate.on('data', (chunk: Buffer) => chunks.push(chunk))
  return new Promise((resolve, reject) => {
    deflate.on('error', reject)
    deflate.write(payload)
    deflate.flush(constants.Z_SYNC_FLUSH, () => {
      const raw = Buffer.concat(chunks)
      const tail = Buffer.from([0x00, 0x00, 0xff, 0xff])
      resolve(raw.subarray(-tail.length).equals(tail) ? raw.subarray(0, raw.length - tail.length) : raw)
    })
  })
}

function maskedFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const mask = Buffer.from([1, 2, 3, 4])
  const masked = Buffer.alloc(payload.length)
  for (let index = 0; index < payload.length; index += 1) masked[index] = payload[index] ^ mask[index % 4]
  const first = (fin ? 0x80 : 0) | opcode
  return Buffer.concat([Buffer.from([first, 0x80 | payload.length]), mask, masked])
}

function unmasked(opcode: number, payload: Buffer): Buffer {
  const first = 0x80 | opcode
  if (payload.length < 126) return Buffer.concat([Buffer.from([first, payload.length]), payload])
  if (payload.length < 65536) {
    const header = Buffer.alloc(4)
    header[0] = first
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
    return Buffer.concat([header, payload])
  }
  const header = Buffer.alloc(10)
  header[0] = first
  header[1] = 127
  header.writeUInt32BE(0, 2)
  header.writeUInt32BE(payload.length, 6)
  return Buffer.concat([header, payload])
}

function fakeSide(): RelaySide & { written: Buffer[]; destroyed: boolean; emit(event: 'data' | 'close', chunk?: Buffer): void } {
  const data: Array<(chunk: Buffer) => void> = []
  const drain: Array<() => void> = []
  const close: Array<() => void> = []
  const side = {
    written: [] as Buffer[],
    destroyed: false,
    write(chunk: Buffer) {
      side.written.push(Buffer.from(chunk))
      return true
    },
    end() {},
    pause() {},
    resume() {},
    destroy() {
      side.destroyed = true
    },
    on(event: 'data' | 'drain' | 'end' | 'close' | 'error', listener: (...args: never[]) => void) {
      if (event === 'data') data.push(listener as (chunk: Buffer) => void)
      if (event === 'drain') drain.push(listener as () => void)
      if (event === 'close') close.push(listener as () => void)
    },
    emit(event: 'data' | 'close', chunk?: Buffer) {
      if (event === 'data' && chunk) for (const listener of data) listener(chunk)
      if (event === 'close') for (const listener of close) listener()
    },
  }
  return side
}
