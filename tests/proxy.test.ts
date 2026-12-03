import http from 'node:http'
import http2 from 'node:http2'
import net from 'node:net'
import tls from 'node:tls'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { createCertificateAuthority, issueHostCertificate } from '../src/proxy/certs.js'
import { BUFFER_LIMIT } from '../src/proxy/http.js'
import { startProxy, type ProxyController } from '../src/proxy/server.js'
import type { InterceptItem } from '../src/shared/types.js'

const ca = createCertificateAuthority()
const open: Array<{ close(): Promise<void> | void }> = []

afterEach(async () => {
  while (open.length) await open.pop()?.close()
})

describe('proxy', () => {
  it('preserves header order when forwarding absolute-form HTTP/1.1', async () => {
    const seen = await rawServer()
    const proxy = await listen()
    const response = await sendRaw(
      proxy.port,
      `GET http://127.0.0.1:${seen.port}/x HTTP/1.1\r\nHost: 127.0.0.1:${seen.port}\r\nX-Dup: one\r\nX-MiXeD: Keep\r\nX-Dup: two\r\n\r\n`,
    )
    expect(response).toContain('200')
    expect(seen.bytes.toString('latin1')).toBe(
      `GET /x HTTP/1.1\r\nHost: 127.0.0.1:${seen.port}\r\nX-Dup: one\r\nX-MiXeD: Keep\r\nX-Dup: two\r\n\r\n`,
    )
  })

  it('forwards an origin-form TLS request without rewriting headers', async () => {
    const upstream = await tlsServer()
    const proxy = await listen()
    const socket = await connectTunnel(proxy.port, upstream.port, ['http/1.1'])
    const request = `GET /hdr HTTP/1.1\r\nHost: 127.0.0.1:${upstream.port}\r\nX-Dup: one\r\nX-Dup: two\r\nX-Space:  two\r\n\r\n`
    socket.write(request)
    const response = await readHttp(socket)
    socket.end()
    expect(response.startsWith('HTTP/1.1 200')).toBe(true)
    expect(upstream.bytes.toString('latin1')).toBe(request)
  })

  it('speaks HTTP/2 when the origin selects it', async () => {
    const upstream = await h2Server()
    const proxy = await listen()
    const seen: Array<{ protocol: string; status: number | null }> = []
    proxy.on((event) => {
      if (event.type === 'exchange' && event.detail.status !== null) {
        seen.push({ protocol: event.detail.protocol, status: event.detail.status })
      }
    })
    const socket = await connectTunnel(proxy.port, upstream.port, ['h2'])
    expect(socket.alpnProtocol).toBe('h2')
    const client = http2.connect(`https://127.0.0.1:${upstream.port}`, { createConnection: () => socket })
    const req = client.request({
      ':method': 'GET',
      ':path': '/hello',
      ':scheme': 'https',
      ':authority': `127.0.0.1:${upstream.port}`,
      'x-test': 'yes',
    })
    req.end()
    const body = await readH2(req)
    client.close()
    expect(body).toBe('hello-h2')
    expect(upstream.path).toBe('/hello')
    expect(upstream.header).toBe('yes')
    await waitFor(() => seen.some((item) => item.protocol === 'HTTP/2' && item.status === 200))
  })

  it('holds a request until it is edited and forwarded', async () => {
    const seen = await rawServer()
    const proxy = await listen()
    proxy.setIntercept({ requests: true, responses: false })
    const pending = nextIntercept(proxy)
    const responsePromise = sendRaw(
      proxy.port,
      `GET http://127.0.0.1:${seen.port}/x HTTP/1.1\r\nHost: 127.0.0.1:${seen.port}\r\nX-Edit: before\r\n\r\n`,
    )
    const item = await pending
    expect(seen.bytes.length).toBe(0)
    expect(item.text).toContain('X-Edit: before')
    proxy.decide(item.id, 'request', 'forward', item.text.replace('X-Edit: before', 'X-Edit: after'))
    expect(await responsePromise).toContain('200')
    expect(seen.bytes.toString('latin1')).toContain('X-Edit: after')
    expect(seen.bytes.toString('latin1')).not.toContain('X-Edit: before')
  })

  it('drops a request before it reaches the origin', async () => {
    const seen = await rawServer()
    const proxy = await listen()
    proxy.setIntercept({ requests: true, responses: false })
    const pending = nextIntercept(proxy)
    const socket = net.connect(proxy.port, '127.0.0.1')
    await once(socket, 'connect')
    socket.write(`GET http://127.0.0.1:${seen.port}/x HTTP/1.1\r\nHost: 127.0.0.1:${seen.port}\r\n\r\n`)
    const item = await pending
    proxy.decide(item.id, 'request', 'drop')
    await once(socket, 'close')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(seen.bytes.length).toBe(0)
  })

  it('forwards the held requests and stops intercepting', async () => {
    const seen: string[] = []
    const server = net.createServer((socket) => {
      const chunks: Buffer[] = []
      socket.on('data', (chunk) => {
        chunks.push(chunk)
        const all = Buffer.concat(chunks)
        const end = all.indexOf(Buffer.from('\r\n\r\n'))
        if (end === -1) return
        seen.push(all.subarray(0, end + 4).toString('latin1'))
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok')
      })
    })
    await listenServer(server)
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    open.push({ close: () => new Promise((resolve) => server.close(() => resolve())) })
    const proxy = await listen()
    proxy.setIntercept({ requests: true, responses: false })
    const items: InterceptItem[] = []
    proxy.on((event) => {
      if (event.type === 'intercept') items.push(event.item)
    })
    const first = sendRaw(
      proxy.port,
      `GET http://127.0.0.1:${address.port}/one HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\nX-One: a\r\n\r\n`,
    )
    const second = sendRaw(
      proxy.port,
      `GET http://127.0.0.1:${address.port}/two HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\nX-Two: c\r\n\r\n`,
    )
    await waitFor(() => items.length >= 2)
    expect(seen).toHaveLength(0)
    const edited = items.find((item) => item.text.includes('X-One: a'))
    expect(edited).toBeTruthy()
    proxy.release([{ id: edited!.id, direction: 'request', text: edited!.text.replace('X-One: a', 'X-One: b') }])
    expect(await first).toContain('200')
    expect(await second).toContain('200')
    expect(seen.some((request) => request.includes('X-One: b') && !request.includes('X-One: a'))).toBe(true)
    expect(seen.some((request) => request.includes('X-Two: c'))).toBe(true)
    const third = await sendRaw(
      proxy.port,
      `GET http://127.0.0.1:${address.port}/three HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\nX-Three: d\r\n\r\n`,
    )
    expect(third).toContain('200')
    expect(items).toHaveLength(2)
    expect(seen.some((request) => request.includes('X-Three: d'))).toBe(true)
  })

  it('replays a request from Repeater', async () => {
    const server = http.createServer((_req, res) => {
      res.setHeader('content-type', 'text/plain')
      res.end('pong')
    })
    await listenServer(server)
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    open.push({ close: () => new Promise((resolve) => server.close(() => resolve())) })
    const proxy = await listen()
    const result = await proxy.repeat({
      url: `http://127.0.0.1:${address.port}/`,
      requestText: `GET / HTTP/1.1\nHost: 127.0.0.1:${address.port}\n\n`,
    })
    expect(result.ok).toBe(true)
    expect(result.responseText).toContain('pong')
  })

  it('sends HTTP/1.1 when the Repeater request line says so, even if the origin supports HTTP/2', async () => {
    const issued = issueHostCertificate(ca, '127.0.0.1')
    const seen: string[] = []
    const server = http2.createSecureServer({ key: issued.keyPem, cert: issued.certPem, allowHTTP1: true })
    server.on('request', (req, res) => {
      seen.push(req.httpVersion)
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(req.httpVersion)
    })
    await listenServer(server)
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    open.push({ close: () => new Promise((resolve) => server.close(() => resolve())) })
    const proxy = await listen()
    const url = `https://127.0.0.1:${address.port}/switch`
    const h2 = await proxy.repeat({
      url,
      requestText: `GET /switch HTTP/2\nHost: 127.0.0.1:${address.port}\n\n`,
    })
    expect(h2.ok).toBe(true)
    expect(h2.protocol).toBe('HTTP/2')
    expect(h2.responseText).toContain('HTTP/2 200')
    const h1 = await proxy.repeat({
      url,
      requestText: `GET /switch HTTP/1.1\nHost: 127.0.0.1:${address.port}\n\n`,
    })
    expect(h1.ok).toBe(true)
    expect(h1.responseText.startsWith('HTTP/1.1')).toBe(true)
    expect(h1.protocol).toBe('HTTP/1.1')
    expect(seen).toEqual(['2.0', '1.1'])
    const cleartext = await proxy.repeat({
      url: 'http://127.0.0.1:9/x',
      requestText: 'GET /x HTTP/2\nHost: 127.0.0.1\n\n',
    })
    expect(cleartext.ok).toBe(false)
    expect(cleartext.error).toContain('平文')
  })

  it('returns an error instead of throwing for a malformed Repeater request line', async () => {
    const proxy = await listen()
    const result = await proxy.repeat({ url: 'http://127.0.0.1:9/', requestText: 'GARBAGE\nHost: x\n\n' })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('bad request line')
  })

  it('rewrites a request header before forwarding and leaves the body untouched', async () => {
    const seen = await rawServer()
    const proxy = await listen()
    proxy.setTools({
      scope: { enabled: false, rules: [] },
      rules: [{ enabled: true, direction: 'request', part: 'header', match: 'User-Agent: curl', replace: 'User-Agent: ytProxy' }],
    })
    const response = await sendRaw(
      proxy.port,
      `GET http://127.0.0.1:${seen.port}/x HTTP/1.1\r\nHost: 127.0.0.1:${seen.port}\r\nUser-Agent: curl\r\n\r\n`,
    )
    expect(response).toContain('200')
    expect(seen.bytes.toString('latin1')).toContain('User-Agent: ytProxy')
    expect(seen.bytes.toString('latin1')).not.toContain('User-Agent: curl')
  })

  it('streams a response while applying a header rule, even if a body rule exists', async () => {
    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on('error', () => {})
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nX-A: one\r\n\r\n5\r\nhello\r\n')
      })
    })
    await listenServer(server)
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    open.push({
      close: () =>
        new Promise((resolve) => {
          server.close(() => resolve())
          for (const socket of sockets) socket.destroy()
        }),
    })
    const proxy = await listen()
    proxy.setTools({
      scope: { enabled: false, rules: [] },
      rules: [
        { enabled: true, direction: 'response', part: 'header', match: 'X-A: one', replace: 'X-A: two' },
        { enabled: true, direction: 'response', part: 'body', match: 'hello', replace: 'bye' },
      ],
    })
    const client = net.connect(proxy.port, '127.0.0.1')
    client.write(`GET http://127.0.0.1:${address.port}/s HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\n\r\n`)
    let received = ''
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`stream was buffered: ${received}`)), 3000)
      client.on('data', (chunk) => {
        received += chunk.toString('latin1')
        if (received.includes('hello')) {
          clearTimeout(timer)
          resolve()
        }
      })
    })
    client.destroy()
    expect(received).toContain('X-A: two')
    expect(received).toContain('hello')
  })

  it('streams a non-text HTTP/2 response past the buffer limit when a body rule exists', async () => {
    const issued = issueHostCertificate(ca, '127.0.0.1')
    const marker = Buffer.from('ENDMARK!!')
    const total = BUFFER_LIMIT + 256 * 1024
    const server = http2.createSecureServer({ key: issued.keyPem, cert: issued.certPem })
    server.on('stream', (stream) => {
      stream.on('error', () => {})
      stream.respond({ ':status': 200, 'content-type': 'application/octet-stream', 'x-a': 'one' })
      const chunk = Buffer.alloc(64 * 1024, 7)
      let sent = 0
      const writeMore = () => {
        while (sent < total - marker.length) {
          const size = Math.min(chunk.length, total - marker.length - sent)
          const piece = size === chunk.length ? chunk : chunk.subarray(0, size)
          sent += size
          if (!stream.write(piece)) {
            stream.once('drain', writeMore)
            return
          }
        }
        stream.end(marker)
      }
      writeMore()
    })
    await listenServer(server)
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    open.push({ close: () => new Promise((resolve) => server.close(() => resolve())) })
    const proxy = await listen()
    proxy.setTools({
      scope: { enabled: false, rules: [] },
      rules: [
        { enabled: true, direction: 'response', part: 'header', match: 'x-a: one', replace: 'x-a: two' },
        { enabled: true, direction: 'response', part: 'body', match: 'hello', replace: 'bye' },
      ],
    })
    const socket = await connectTunnel(proxy.port, address.port, ['h2'])
    const client = http2.connect(`https://127.0.0.1:${address.port}`, { createConnection: () => socket })
    const req = client.request({
      ':method': 'GET',
      ':path': '/bin',
      ':scheme': 'https',
      ':authority': `127.0.0.1:${address.port}`,
    })
    const chunks: Buffer[] = []
    let headers: http2.IncomingHttpHeaders | undefined
    const done = new Promise<void>((resolve, reject) => {
      req.on('response', (value) => {
        headers = value
      })
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => resolve())
      req.on('error', reject)
    })
    req.end()
    await done
    client.close()
    const body = Buffer.concat(chunks)
    expect(String(headers?.['x-a'])).toBe('two')
    expect(body.length).toBe(total)
    expect(body.subarray(-marker.length).equals(marker)).toBe(true)
  }, 20000)

  it('does not intercept a request outside the enabled scope', async () => {
    const seen = await rawServer()
    const proxy = await listen()
    proxy.setIntercept({ requests: true, responses: false })
    proxy.setTools({
      scope: { enabled: true, rules: [{ enabled: true, host: '^example\\.com$', path: '' }] },
      rules: [],
    })
    let held = false
    proxy.on((event) => {
      if (event.type === 'intercept') held = true
    })
    const response = await sendRaw(
      proxy.port,
      `GET http://127.0.0.1:${seen.port}/x HTTP/1.1\r\nHost: 127.0.0.1:${seen.port}\r\n\r\n`,
    )
    expect(response).toContain('200')
    expect(held).toBe(false)
    expect(seen.bytes.length).toBeGreaterThan(0)
  })

  it('refuses an Intruder send outside the scope and still allows Repeater', async () => {
    const server = http.createServer((_req, res) => {
      res.end('pong')
    })
    await listenServer(server)
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    open.push({ close: () => new Promise((resolve) => server.close(() => resolve())) })
    const proxy = await listen()
    proxy.setTools({
      scope: { enabled: true, rules: [{ enabled: true, host: '^example\\.com$', path: '' }] },
      rules: [],
    })
    const blocked = await proxy.repeat({
      url: `http://127.0.0.1:${address.port}/`,
      requestText: `GET / HTTP/1.1\nHost: 127.0.0.1:${address.port}\n\n`,
      source: 'intruder',
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain('Scope')
    const repeated = await proxy.repeat({
      url: `http://127.0.0.1:${address.port}/`,
      requestText: `GET / HTTP/1.1\nHost: 127.0.0.1:${address.port}\n\n`,
      source: 'repeater',
    })
    expect(repeated.ok).toBe(true)
    expect(repeated.responseText).toContain('pong')
  })

  it('forwards a response that carries both transfer-encoding and content-length', async () => {
    const server = net.createServer((socket) => {
      socket.once('data', () => {
        socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 3\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n')
      })
    })
    await listenServer(server)
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    open.push({ close: () => new Promise((resolve) => server.close(() => resolve())) })
    const proxy = await listen()
    const response = await sendRaw(
      proxy.port,
      `GET http://127.0.0.1:${address.port}/ HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\n\r\n`,
    )
    expect(response.startsWith('HTTP/1.1 200')).toBe(true)
    expect(response).toContain('Transfer-Encoding: chunked')
    expect(response).toContain('Content-Length: 3')
    expect(response).toContain('hello')
  })

  it('keeps ids increasing when the listener is recreated', async () => {
    const first = await startProxy({ port: 0, ca })
    first.setIntercept({ requests: false, responses: false })
    const result = await first.repeat({ url: 'http://127.0.0.1:9/', requestText: 'GET / HTTP/1.1\nHost: x\n\n' })
    expect(result.ok).toBe(false)
    const carried = first.nextId()
    await first.close()
    const second = await startProxy({ port: 0, ca, startId: carried })
    open.push(second)
    expect(second.nextId()).toBe(carried)
    expect(carried).toBeGreaterThan(1)
  })
})

async function listen(): Promise<ProxyController> {
  const proxy = await startProxy({ port: 0, rejectUnauthorized: false, ca })
  open.push(proxy)
  return proxy
}

async function rawServer(): Promise<{ port: number; bytes: Buffer }> {
  const state = { port: 0, bytes: Buffer.alloc(0) }
  const server = net.createServer((socket) => {
    const chunks: Buffer[] = []
    socket.on('data', (chunk) => {
      chunks.push(chunk)
      const all = Buffer.concat(chunks)
      if (!all.includes(Buffer.from('\r\n\r\n'))) return
      state.bytes = all.subarray(0, all.indexOf(Buffer.from('\r\n\r\n')) + 4)
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok')
    })
  })
  await listenServer(server)
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  state.port = address.port
  open.push({ close: () => new Promise((resolve) => server.close(() => resolve())) })
  return state
}

async function tlsServer(): Promise<{ port: number; bytes: Buffer }> {
  const issued = issueHostCertificate(ca, '127.0.0.1')
  const state = { port: 0, bytes: Buffer.alloc(0) }
  const server = tls.createServer({ key: issued.keyPem, cert: issued.certPem }, (socket) => {
    const chunks: Buffer[] = []
    socket.on('data', (chunk) => {
      chunks.push(chunk)
      const all = Buffer.concat(chunks)
      if (!all.includes(Buffer.from('\r\n\r\n'))) return
      state.bytes = all.subarray(0, all.indexOf(Buffer.from('\r\n\r\n')) + 4)
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok')
    })
  })
  await listenServer(server)
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  state.port = address.port
  open.push({ close: () => new Promise((resolve) => server.close(() => resolve())) })
  return state
}

async function h2Server(): Promise<{ port: number; path?: string; header?: string }> {
  const issued = issueHostCertificate(ca, '127.0.0.1')
  const state: { port: number; path?: string; header?: string } = { port: 0 }
  const server = http2.createSecureServer({ key: issued.keyPem, cert: issued.certPem })
  server.on('stream', (stream, headers) => {
    state.path = String(headers[':path'] ?? '')
    state.header = String(headers['x-test'] ?? '')
    stream.respond({ ':status': 200, 'content-type': 'text/plain' })
    stream.end('hello-h2')
  })
  await listenServer(server)
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  state.port = address.port
  open.push({ close: () => new Promise((resolve) => server.close(() => resolve())) })
  return state
}

function listenServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
}

async function sendRaw(port: number, payload: string): Promise<string> {
  const socket = net.connect(port, '127.0.0.1')
  await once(socket, 'connect')
  socket.write(payload)
  const response = await readHttp(socket)
  socket.end()
  return response
}

async function connectTunnel(proxyPort: number, targetPort: number, alpn: string[]): Promise<tls.TLSSocket> {
  const socket = net.connect(proxyPort, '127.0.0.1')
  await once(socket, 'connect')
  socket.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`)
  await readHeaders(socket)
  const tlsSocket = tls.connect({
    socket,
    ALPNProtocols: alpn,
    rejectUnauthorized: false,
  })
  await once(tlsSocket, 'secureConnect')
  return tlsSocket
}

function readHeaders(socket: net.Socket): Promise<void> {
  const chunks: Buffer[] = []
  return new Promise((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      chunks.push(chunk)
      const all = Buffer.concat(chunks)
      const index = all.indexOf(Buffer.from('\r\n\r\n'))
      if (index === -1) return
      socket.off('data', onData)
      const rest = all.subarray(index + 4)
      if (rest.length) socket.unshift(rest)
      resolve()
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

function readHttp(socket: net.Socket): Promise<string> {
  const chunks: Buffer[] = []
  return new Promise((resolve, reject) => {
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')))
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')))
    socket.once('error', reject)
  })
}

function readH2(req: http2.ClientHttp2Stream): Promise<string> {
  const chunks: Buffer[] = []
  return new Promise((resolve, reject) => {
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString()))
    req.on('error', reject)
  })
}

function nextIntercept(proxy: ProxyController): Promise<InterceptItem> {
  return new Promise((resolve) => {
    const stop = proxy.on((event) => {
      if (event.type !== 'intercept') return
      stop()
      resolve(event.item)
    })
  })
}

function waitFor(predicate: () => boolean): Promise<void> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resolve()
      } else if (Date.now() - started > 2000) {
        clearInterval(timer)
        reject(new Error('timed out waiting for exchange'))
      }
    }, 20)
  })
}
