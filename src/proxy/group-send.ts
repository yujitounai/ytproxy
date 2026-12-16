import http2, { type IncomingHttpHeaders } from 'node:http2'
import net from 'node:net'
import tls from 'node:tls'
import { prepareGroup, type GroupPlanItem, type SendGroupItem, type SendGroupMode, type SendGroupResponse, type SendGroupResult } from '../shared/group-send.js'
import type { ExchangeDetail, ProxyEvent } from '../shared/types.js'
import {
  BUFFER_LIMIT,
  CAPTURE_LIMIT,
  decodeForDisplay,
  editorToHttp2Headers,
  formatMessage,
  parseEditorMessage,
  parseHead,
  readBody,
  reasonPhrase,
  responseBodyMode,
  serializeHead,
  splitStatusLine,
  type HeaderField,
} from './http.js'
import { ByteQueue } from './queue.js'

const IDLE_MS = 30_000

type Context = {
  rejectUnauthorized: boolean
  nextId: () => number
  emit: (event: ProxyEvent) => void
}

// 最後の 1 バイトだけ後から送れるように分ける。空の配列は分けない。
export function splitTail(bytes: Buffer): { head: Buffer; tail: Buffer } {
  if (bytes.length <= 1) return { head: Buffer.alloc(0), tail: bytes }
  return { head: bytes.subarray(0, -1), tail: bytes.subarray(-1) }
}

export async function sendGroup(input: { mode: SendGroupMode; items: SendGroupItem[] }, context: Context): Promise<SendGroupResponse> {
  const prepared = prepareGroup(input.items, input.mode)
  if (!prepared.ok) return { ok: false, error: prepared.error, results: [] }
  try {
    const results =
      input.mode === 'single'
        ? await sendSingle(prepared.items, context)
        : input.mode === 'single-packet'
          ? await sendSinglePacket(prepared.items, context)
          : await sendSeparate(prepared.items, context)
    return { ok: true, error: null, results }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'group send failed'
    return {
      ok: false,
      error: message,
      results: prepared.items.map(() => failed(message)),
    }
  }
}

async function sendSeparate(items: GroupPlanItem[], context: Context): Promise<SendGroupResult[]> {
  return Promise.all(items.map((item) => sendOne(item, context)))
}

async function sendSingle(items: GroupPlanItem[], context: Context): Promise<SendGroupResult[]> {
  const first = items[0]
  if (!first) return []
  if (first.wire === 'h2') return sendHttp2Sequential(items, context)
  const socket = await open(first, context.rejectUnauthorized)
  const queue = new ByteQueue(socket)
  const results: SendGroupResult[] = []
  try {
    for (const item of items) {
      const started = Date.now()
      try {
        await writeAll(socket, wireOf(item, true))
        const outcome = await readHttp1(queue, item.method)
        results.push(record(context, item, outcome, started, null))
      } catch (error) {
        const message = error instanceof Error ? error.message : 'group send failed'
        results.push(record(context, item, null, started, message))
        while (results.length < items.length) results.push(failed(message))
        break
      }
    }
    return results
  } finally {
    queue.detach()
    socket.end()
  }
}

async function sendSinglePacket(items: GroupPlanItem[], context: Context): Promise<SendGroupResult[]> {
  const first = items[0]
  if (!first) return []
  if (first.wire === 'h2') return sendHttp2Packet(items, context)
  const sockets = await openAll(items, context.rejectUnauthorized)
  try {
    const wires = items.map((item) => splitTail(wireOf(item, false)))
    await Promise.all(sockets.map((socket, index) => writeAll(socket, wires[index]?.head ?? Buffer.alloc(0))))
    await new Promise<void>((resolve) => setImmediate(resolve))
    const queues = sockets.map((socket) => new ByteQueue(socket))
    for (const [index, socket] of sockets.entries()) socket.write(wires[index]?.tail ?? Buffer.alloc(0))
    return await Promise.all(
      items.map(async (item, index) => {
        const started = Date.now()
        const queue = queues[index]
        if (!queue) return record(context, item, null, started, '応答がありません')
        try {
          return record(context, item, await readHttp1(queue, item.method), started, null)
        } catch (error) {
          return record(context, item, null, started, error instanceof Error ? error.message : 'group send failed')
        } finally {
          queue.detach()
        }
      }),
    )
  } finally {
    for (const socket of sockets) socket.end()
  }
}

async function sendHttp2Sequential(items: GroupPlanItem[], context: Context): Promise<SendGroupResult[]> {
  const first = items[0]
  if (!first) return []
  const socket = await openTls(first.host, first.port, context.rejectUnauthorized, ['h2'])
  if (socket.alpnProtocol !== 'h2') {
    socket.destroy()
    throw new Error('相手は HTTP/2 を話しません')
  }
  const client = http2.connect(originOf(first), { createConnection: () => socket })
  client.on('error', () => {})
  const results: SendGroupResult[] = []
  try {
    await settingsReady(client)
    for (const item of items) {
      const started = Date.now()
      try {
        const outcome = await oneHttp2(client, item)
        results.push(record(context, item, outcome, started, null))
      } catch (error) {
        const message = error instanceof Error ? error.message : 'group send failed'
        results.push(record(context, item, null, started, message))
        while (results.length < items.length) results.push(failed(message))
        break
      }
    }
    return results
  } finally {
    client.close()
    socket.end()
  }
}

async function sendHttp2Packet(items: GroupPlanItem[], context: Context): Promise<SendGroupResult[]> {
  const first = items[0]
  if (!first) return []
  const socket = await openTls(first.host, first.port, context.rejectUnauthorized, ['h2'])
  if (socket.alpnProtocol !== 'h2') {
    socket.destroy()
    throw new Error('相手は HTTP/2 を話しません')
  }
  const client = http2.connect(originOf(first), { createConnection: () => socket })
  client.on('error', () => {})
  try {
    await settingsReady(client)
    const pending = items.map((item) => {
      const message = parseEditorMessage(item.requestText)
      const headers = editorToHttp2Headers(item.requestText, 'request', 'https')
      const req = client.request(headers, { endStream: false })
      const parts = splitTail(message.body)
      if (parts.head.length > 0) req.write(parts.head)
      return { item, req, tail: parts.tail, reading: readHttp2(req) }
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const transport = client.socket
    if (transport && 'cork' in transport) transport.cork()
    for (const entry of pending) entry.req.end(entry.tail)
    if (transport && 'uncork' in transport) transport.uncork()
    return await Promise.all(
      pending.map(async (entry) => {
        const started = Date.now()
        try {
          return record(context, entry.item, await entry.reading, started, null)
        } catch (error) {
          return record(context, entry.item, null, started, error instanceof Error ? error.message : 'group send failed')
        }
      }),
    )
  } finally {
    client.close()
    socket.end()
  }
}

type Outcome = { protocol: string; status: number; responseText: string; length: number }

async function sendOne(item: GroupPlanItem, context: Context): Promise<SendGroupResult> {
  const started = Date.now()
  let socket: net.Socket | tls.TLSSocket | null = null
  try {
    if (item.wire === 'h2') {
      const tlsSocket = await openTls(item.host, item.port, context.rejectUnauthorized, ['h2'])
      socket = tlsSocket
      if (tlsSocket.alpnProtocol !== 'h2') throw new Error('相手は HTTP/2 を話しません')
      const client = http2.connect(originOf(item), { createConnection: () => tlsSocket })
      client.on('error', () => {})
      try {
        await settingsReady(client)
        return record(context, item, await oneHttp2(client, item), started, null)
      } finally {
        client.close()
      }
    }
    socket = await open(item, context.rejectUnauthorized)
    const queue = new ByteQueue(socket)
    try {
      await writeAll(socket, wireOf(item, false))
      return record(context, item, await readHttp1(queue, item.method), started, null)
    } finally {
      queue.detach()
    }
  } catch (error) {
    return record(context, item, null, started, error instanceof Error ? error.message : 'group send failed')
  } finally {
    socket?.end()
  }
}

async function oneHttp2(client: http2.ClientHttp2Session, item: GroupPlanItem): Promise<Outcome> {
  const headers = editorToHttp2Headers(item.requestText, 'request', 'https')
  const body = parseEditorMessage(item.requestText).body
  const req = client.request(headers)
  const pending = readHttp2(req)
  if (body.length === 0) req.end()
  else req.end(body)
  return pending
}

function record(context: Context, item: GroupPlanItem, outcome: Outcome | null, started: number, error: string | null): SendGroupResult {
  const id = context.nextId()
  const durationMs = Date.now() - started
  context.emit({
    type: 'exchange',
    detail: {
      id,
      source: 'race',
      method: item.method,
      url: item.url,
      status: outcome?.status ?? null,
      length: outcome?.length ?? null,
      durationMs,
      protocol: outcome?.protocol ?? '',
      error,
      requestText: item.requestText,
      responseText: outcome?.responseText ?? '',
      readOnly: false,
    } satisfies ExchangeDetail,
  })
  if (!outcome || error) return { ...failed(error ?? '応答がありません'), durationMs }
  return { ok: true, status: outcome.status, length: outcome.length, durationMs, protocol: outcome.protocol, responseText: outcome.responseText, error: null }
}

function failed(message: string): SendGroupResult {
  return { ok: false, status: null, length: null, durationMs: 0, protocol: '', responseText: '', error: message }
}

function wireOf(item: GroupPlanItem, dropClose: boolean): Buffer {
  const message = parseEditorMessage(item.requestText)
  const headers = message.headers.filter((header) => {
    const name = header.name.toLowerCase()
    if (name === 'content-length' || name === 'transfer-encoding' || name === 'content-encoding') return false
    if (dropClose && name === 'connection' && header.value.toLowerCase().includes('close')) return false
    return true
  })
  headers.push({ name: 'Content-Length', value: String(message.body.length) })
  const startLine = message.startLine.trim()
  if (!startLine) throw new Error('missing request line')
  return Buffer.concat([Buffer.from(`${serializeHead(startLine, headers)}\r\n\r\n`, 'latin1'), message.body])
}

function originOf(item: GroupPlanItem): string {
  const host = item.host.includes(':') ? `[${item.host}]` : item.host
  return `https://${host}:${item.port}`
}

async function openAll(items: GroupPlanItem[], rejectUnauthorized: boolean): Promise<Array<net.Socket | tls.TLSSocket>> {
  const sockets: Array<net.Socket | tls.TLSSocket> = []
  try {
    await Promise.all(
      items.map(async (item, index) => {
        sockets[index] = await open(item, rejectUnauthorized)
      }),
    )
  } catch (error) {
    for (const socket of sockets) socket?.destroy()
    throw error
  }
  return sockets
}

function open(item: GroupPlanItem, rejectUnauthorized: boolean): Promise<net.Socket | tls.TLSSocket> {
  if (!item.secure) return openTcp(item.host, item.port)
  return openTls(item.host, item.port, rejectUnauthorized, item.wire === 'h2' ? ['h2'] : ['http/1.1'])
}

function openTcp(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    socket.setNoDelay(true)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`upstream timeout ${host}:${port}`))
    }, 15000)
    socket.once('connect', () => {
      clearTimeout(timer)
      arm(socket)
      resolve(socket)
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function openTls(host: string, port: number, rejectUnauthorized: boolean, alpn: string[]): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const options: tls.ConnectionOptions = { host, port, ALPNProtocols: alpn, rejectUnauthorized }
    if (!net.isIP(host)) options.servername = host
    const socket = tls.connect(options)
    socket.setNoDelay(true)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`upstream TLS timeout ${host}:${port}`))
    }, 15000)
    socket.once('secureConnect', () => {
      clearTimeout(timer)
      arm(socket)
      resolve(socket)
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function arm(socket: net.Socket): void {
  socket.setTimeout(IDLE_MS, () => socket.destroy(new Error('response timeout')))
  if (socket.listenerCount('error') === 0) socket.on('error', () => {})
}

function writeAll(socket: net.Socket, chunk: Buffer): Promise<void> {
  if (chunk.length === 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      socket.off('error', onError)
      if (error) reject(error)
      else resolve()
    }
    const onError = (error: Error) => finish(error)
    socket.once('error', onError)
    socket.write(chunk, () => finish())
  })
}

async function readHttp1(queue: ByteQueue, method: string): Promise<Outcome> {
  for (;;) {
    const head = await queue.readHeaderBlock()
    const parsed = parseHead(head)
    const status = splitStatusLine(parsed.startLine)
    if (status.status >= 100 && status.status < 200) continue
    const mode = responseBodyMode(parsed.headers, method, status.status)
    const body = await readBody(queue, mode, null, CAPTURE_LIMIT, BUFFER_LIMIT)
    // 上限を超えた chunked は、残りが接続に残る。次の応答として読まないよう、ここで打ち切る(HTTP/2 と同じ扱い)。
    if (body.overflow) throw new Error('body too large')
    const decoded = decodeForDisplay(parsed.headers, body.decoded, body.truncated)
    const formatted = formatMessage(
      `${status.version} ${status.status} ${status.reason || reasonPhrase(status.status)}`.trim(),
      parsed.headers,
      decoded.text,
      decoded.note,
    )
    return { protocol: status.version || 'HTTP/1.1', status: status.status, responseText: formatted.text, length: body.total }
  }
}

function readHttp2(req: http2.ClientHttp2Stream): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let headers: IncomingHttpHeaders | null = null
    let total = 0
    req.on('response', (value) => {
      headers = value
    })
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > BUFFER_LIMIT) {
        reject(new Error('body too large'))
        req.close(http2.constants.NGHTTP2_CANCEL)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!headers) {
        reject(new Error('missing response headers'))
        return
      }
      const status = Number(headers[':status'] ?? 0)
      const fields = fieldsFrom(headers)
      const body = Buffer.concat(chunks)
      const decoded = decodeForDisplay(fields, body, false)
      const formatted = formatMessage(`HTTP/2 ${status} ${reasonPhrase(status)}`.trim(), fields, decoded.text, decoded.note)
      resolve({ protocol: 'HTTP/2', status, responseText: formatted.text, length: body.length })
    })
    req.on('error', reject)
  })
}

function fieldsFrom(headers: IncomingHttpHeaders): HeaderField[] {
  const fields: HeaderField[] = []
  for (const [name, value] of Object.entries(headers)) {
    if (name.startsWith(':') || value === undefined) continue
    const values = Array.isArray(value) ? value : [value]
    for (const item of values) fields.push({ name, value: String(item) })
  }
  return fields
}

function settingsReady(client: http2.ClientHttp2Session): Promise<void> {
  if (!client.connecting && !client.closed && !client.destroyed) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>
    const done = () => {
      clearTimeout(timer)
      client.off('connect', done)
      client.off('remoteSettings', done)
      resolve()
    }
    timer = setTimeout(done, 5000)
    client.once('connect', done)
    client.once('remoteSettings', done)
    client.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}
