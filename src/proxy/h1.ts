import type { Socket } from 'node:net'
import type { ExchangeDetail, InterceptItem, InterceptSettings } from '../shared/types.js'
import { ByteQueue } from './queue.js'
import {
  BUFFER_LIMIT,
  CAPTURE_LIMIT,
  decodeForDisplay,
  describeRequest,
  expectsContinue,
  formatMessage,
  forwardHead,
  headerValue,
  messageFromEditor,
  parseHead,
  readBody,
  reasonPhrase,
  requestBodyMode,
  responseBodyMode,
  splitRequestLine,
  splitStatusLine,
  wantsClose,
  writeSimpleResponse,
  type BodyMode,
  type HeaderField,
} from './http.js'

export type CloseWatch = {
  destroyed?: boolean
  closed?: boolean
  on(event: 'close', listener: () => void): unknown
  off(event: 'close', listener: () => void): unknown
}

export type ProxyHooks = {
  settings: () => InterceptSettings
  nextId: () => number
  emit: (detail: ExchangeDetail) => void
  hold: (item: InterceptItem, watch?: CloseWatch) => Promise<{ action: 'forward' | 'drop'; text?: string }>
}

type Upstream = {
  host: string
  port: number
  socket: Socket
  queue: ByteQueue
}

export async function servePlain(
  client: Socket,
  clientQueue: ByteQueue,
  firstHead: Buffer,
  openUpstream: (host: string, port: number) => Promise<Socket>,
  hooks: ProxyHooks,
): Promise<void> {
  const link: { current: Upstream | null } = { current: null }
  let pending: Buffer | null = firstHead
  let handedOff = false
  try {
    while (!client.destroyed) {
      const head = pending ?? (await clientQueue.readHeaderBlock())
      pending = null
      const outcome = await handleRequest({
        client,
        clientQueue,
        head,
        tls: false,
        fallbackHost: '',
        fallbackPort: 80,
        hooks,
        ensureUpstream: async (host, port) => {
          const current = link.current
          if (current && current.host === host && current.port === port && !current.socket.destroyed) return current
          current?.socket.destroy()
          current?.queue.detach()
          const socket = await openUpstream(host, port)
          socket.setNoDelay(true)
          socket.on('error', () => {})
          const next = { host, port, socket, queue: new ByteQueue(socket) }
          link.current = next
          return next
        },
      })
      if (outcome === 'tunnel' && link.current) {
        handedOff = true
        tunnel(client, link.current.socket, clientQueue, link.current.queue)
        return
      }
      if (outcome === 'close') break
    }
  } catch (error) {
    if (!isQuiet(error)) console.error('[webproxy]', error)
    if (!client.destroyed && client.writable) {
      client.end(writeSimpleResponse(502, 'Bad Gateway', error instanceof Error ? error.message : 'proxy error'))
    }
  } finally {
    if (!handedOff) {
      clientQueue.detach()
      link.current?.socket.end()
      if (!client.destroyed) client.end()
    }
  }
}

export async function serveTunnel(
  client: Socket,
  clientQueue: ByteQueue,
  upstream: Socket,
  upstreamQueue: ByteQueue,
  host: string,
  port: number,
  hooks: ProxyHooks,
): Promise<void> {
  let handedOff = false
  try {
    while (!client.destroyed && !upstream.destroyed) {
      const head = await clientQueue.readHeaderBlock()
      const outcome = await handleRequest({
        client,
        clientQueue,
        head,
        tls: true,
        fallbackHost: host,
        fallbackPort: port,
        hooks,
        ensureUpstream: async () => ({ host, port, socket: upstream, queue: upstreamQueue }),
      })
      if (outcome === 'tunnel') {
        handedOff = true
        tunnel(client, upstream, clientQueue, upstreamQueue)
        return
      }
      if (outcome === 'close') break
    }
  } catch (error) {
    if (!isQuiet(error)) console.error('[webproxy]', error)
  } finally {
    if (!handedOff) {
      clientQueue.detach()
      upstreamQueue.detach()
      upstream.end()
      if (!client.destroyed) client.end()
    }
  }
}

async function handleRequest(input: {
  client: Socket
  clientQueue: ByteQueue
  head: Buffer
  tls: boolean
  fallbackHost: string
  fallbackPort: number
  hooks: ProxyHooks
  ensureUpstream: (host: string, port: number) => Promise<Upstream>
}): Promise<'continue' | 'close' | 'tunnel'> {
  const parsed = parseHead(input.head)
  const requestLine = splitRequestLine(parsed.startLine)
  if (requestLine.method.toUpperCase() === 'CONNECT') {
    input.client.end(writeSimpleResponse(400, 'Bad Request', 'CONNECT is only accepted as the first request'))
    return 'close'
  }
  const target = describeRequest(requestLine.target, parsed.headers, input.tls, input.fallbackHost, input.fallbackPort)
  if (expectsContinue(parsed.headers)) input.client.write('HTTP/1.1 100 Continue\r\n\r\n')
  const mode = requestBodyMode(parsed.headers)
  const started = Date.now()
  const id = input.hooks.nextId()
  const headToSend = Buffer.concat([forwardHead(input.head), Buffer.from('\r\n\r\n')])
  const interceptRequest = input.hooks.settings().requests && !isLarge(mode)
  let requestText = ''
  let requestReadOnly = false

  const emitBase = (patch: Partial<ExchangeDetail>): void => {
    input.hooks.emit({
      id,
      source: 'proxy',
      method: requestLine.method,
      url: target.url,
      status: null,
      length: null,
      durationMs: null,
      protocol: protocolLabel(requestLine.version),
      error: null,
      requestText,
      responseText: '',
      readOnly: requestReadOnly,
      ...patch,
    })
  }

  if (interceptRequest) {
    const body = await readBody(input.clientQueue, mode, null, CAPTURE_LIMIT, BUFFER_LIMIT)
    const formatted = present(requestLine, target.path, parsed.headers, body.decoded, body.truncated || body.overflow)
    requestText = formatted.text
    requestReadOnly = formatted.readOnly || body.overflow
    emitBase({})
    const upstream = await input.ensureUpstream(target.host, target.port)
    if (body.overflow) {
      // 8MB を超える本文は止めずに、読んだ分から先をそのまま上流へ流す。
      const flow = bindBackpressure(upstream.socket, input.client)
      try {
        flow.write(Buffer.concat([headToSend, body.raw ?? Buffer.alloc(0)]))
        await readBody(input.clientQueue, mode, flow.write, CAPTURE_LIMIT, Number.POSITIVE_INFINITY)
      } finally {
        flow.stop()
      }
      return finishResponse(input, upstream, requestLine.method, parsed.headers, requestLine.version, id, target.url, requestText, started)
    }
    const decision = await input.hooks.hold(
      {
        id,
        direction: 'request',
        method: requestLine.method,
        url: target.url,
        protocol: protocolLabel(requestLine.version),
        text: requestText,
        readOnly: requestReadOnly,
      },
      input.client,
    )
    if (decision.action === 'drop') {
      input.client.destroy()
      return 'close'
    }
    const bytes =
      requestReadOnly || decision.text === undefined || decision.text === requestText
        ? Buffer.concat([headToSend, body.raw ?? Buffer.alloc(0)])
        : messageFromEditor(decision.text, 'request')
    if (decision.text && decision.text !== requestText) requestText = decision.text
    upstream.socket.write(bytes)
    return finishResponse(input, upstream, requestLine.method, parsed.headers, requestLine.version, id, target.url, requestText, started)
  }

  const upstream = await input.ensureUpstream(target.host, target.port)
  const flow = bindBackpressure(upstream.socket, input.client)
  let body: Awaited<ReturnType<typeof readBody>>
  try {
    flow.write(headToSend)
    body = await readBody(input.clientQueue, mode, flow.write, CAPTURE_LIMIT, Number.POSITIVE_INFINITY)
  } finally {
    flow.stop()
  }
  const formatted = present(requestLine, target.path, parsed.headers, body.decoded, body.truncated)
  requestText = formatted.text
  requestReadOnly = formatted.readOnly
  emitBase({})
  return finishResponse(input, upstream, requestLine.method, parsed.headers, requestLine.version, id, target.url, requestText, started)
}

async function finishResponse(
  input: {
    client: Socket
    hooks: ProxyHooks
  },
  upstream: Upstream,
  method: string,
  requestHeaders: HeaderField[],
  requestVersion: string,
  id: number,
  url: string,
  requestText: string,
  started: number,
): Promise<'continue' | 'close' | 'tunnel'> {
  for (;;) {
    const head = await upstream.queue.readHeaderBlock()
    const parsed = parseHead(head)
    const status = splitStatusLine(parsed.startLine)
    if (status.status >= 100 && status.status < 200 && status.status !== 101) {
      input.client.write(Buffer.concat([head, Buffer.from('\r\n\r\n')]))
      continue
    }
    const mode = responseBodyMode(parsed.headers, method, status.status)
    if (status.status === 101) {
      input.client.write(Buffer.concat([head, Buffer.from('\r\n\r\n')]))
      const formatted = presentStatus(status, parsed.headers, Buffer.alloc(0), false)
      input.hooks.emit(done(id, url, method, requestText, formatted.text, status.status, 0, started, protocolLabel(requestVersion), formatted.readOnly, null))
      return 'tunnel'
    }
    const intercept = input.hooks.settings().responses && !isLarge(mode)
    if (!intercept) {
      const flow = bindBackpressure(input.client, upstream.socket)
      let body: Awaited<ReturnType<typeof readBody>>
      try {
        flow.write(Buffer.concat([head, Buffer.from('\r\n\r\n')]))
        body = await readBody(upstream.queue, mode, flow.write, CAPTURE_LIMIT, Number.POSITIVE_INFINITY)
      } finally {
        flow.stop()
      }
      const formatted = presentStatus(status, parsed.headers, body.decoded, body.truncated)
      input.hooks.emit(done(id, url, method, requestText, formatted.text, status.status, body.total, started, protocolLabel(requestVersion), formatted.readOnly, null))
      return closeDecision(requestHeaders, requestVersion, parsed.headers, status.version)
    }
    const body = await readBody(upstream.queue, mode, null, CAPTURE_LIMIT, BUFFER_LIMIT)
    if (body.overflow) {
      const formatted = presentStatus(status, parsed.headers, body.decoded, true)
      const flow = bindBackpressure(input.client, upstream.socket)
      let restTotal = 0
      try {
        flow.write(Buffer.concat([head, Buffer.from('\r\n\r\n'), body.raw ?? Buffer.alloc(0)]))
        const rest = await readBody(upstream.queue, mode, flow.write, CAPTURE_LIMIT, Number.POSITIVE_INFINITY)
        restTotal = rest.total
      } finally {
        flow.stop()
      }
      input.hooks.emit(done(id, url, method, requestText, formatted.text, status.status, body.total + restTotal, started, protocolLabel(requestVersion), true, null))
      return closeDecision(requestHeaders, requestVersion, parsed.headers, status.version)
    }
    const formatted = presentStatus(status, parsed.headers, body.decoded, body.truncated)
    const decision = await input.hooks.hold(
      {
        id,
        direction: 'response',
        method,
        url,
        protocol: protocolLabel(requestVersion),
        text: formatted.text,
        readOnly: formatted.readOnly,
      },
      input.client,
    )
    if (decision.action === 'drop') {
      input.client.destroy()
      upstream.socket.destroy()
      return 'close'
    }
    const bytes =
      formatted.readOnly || decision.text === undefined || decision.text === formatted.text
        ? Buffer.concat([head, Buffer.from('\r\n\r\n'), body.raw ?? Buffer.alloc(0)])
        : messageFromEditor(decision.text, 'response')
    input.client.write(bytes)
    input.hooks.emit(
      done(
        id,
        url,
        method,
        requestText,
        decision.text && decision.text !== formatted.text ? decision.text : formatted.text,
        status.status,
        body.total,
        started,
        protocolLabel(requestVersion),
        formatted.readOnly,
        null,
      ),
    )
    return closeDecision(requestHeaders, requestVersion, parsed.headers, status.version)
  }
}

function present(
  requestLine: { method: string; version: string },
  path: string,
  headers: HeaderField[],
  body: Buffer,
  truncated: boolean,
): { text: string; readOnly: boolean } {
  const decoded = decodeForDisplay(headers, body, truncated)
  return formatMessage(`${requestLine.method} ${path} ${requestLine.version}`, headers, decoded.text, decoded.note)
}

function presentStatus(
  status: { version: string; status: number; reason: string },
  headers: HeaderField[],
  body: Buffer,
  truncated: boolean,
): { text: string; readOnly: boolean } {
  const decoded = decodeForDisplay(headers, body, truncated)
  const reason = status.reason || reasonPhrase(status.status)
  return formatMessage(`${status.version} ${status.status} ${reason}`.trim(), headers, decoded.text, decoded.note)
}

function done(
  id: number,
  url: string,
  method: string,
  requestText: string,
  responseText: string,
  status: number,
  length: number,
  started: number,
  protocol: string,
  readOnly: boolean,
  error: string | null,
): ExchangeDetail {
  return {
    id,
    source: 'proxy',
    method,
    url,
    status,
    length,
    durationMs: Date.now() - started,
    protocol,
    error,
    requestText,
    responseText,
    readOnly,
  }
}

function closeDecision(requestHeaders: HeaderField[], requestVersion: string, responseHeaders: HeaderField[], responseVersion: string): 'close' | 'continue' {
  if (wantsClose(requestHeaders, requestVersion) || wantsClose(responseHeaders, responseVersion)) return 'close'
  return 'continue'
}

function protocolLabel(version: string): string {
  if (version.toUpperCase().includes('2')) return 'HTTP/2'
  return version.toUpperCase().startsWith('HTTP/') ? version.toUpperCase() : `HTTP/${version}`
}

function isLarge(mode: BodyMode): boolean {
  return mode.type === 'length' && mode.length > BUFFER_LIMIT
}

function tunnel(client: Socket, upstream: Socket, clientQueue: ByteQueue, upstreamQueue: ByteQueue): void {
  const clientRest = clientQueue.detach()
  const upstreamRest = upstreamQueue.detach()
  if (clientRest.length) upstream.write(clientRest)
  if (upstreamRest.length) client.write(upstreamRest)
  client.pipe(upstream)
  upstream.pipe(client)
  client.on('error', () => upstream.destroy())
  upstream.on('error', () => client.destroy())
  client.on('close', () => upstream.destroy())
  upstream.on('close', () => client.destroy())
}

function bindBackpressure(destination: Socket, source: Socket): { write: (chunk: Buffer) => void; stop: () => void } {
  let paused = false
  const onDrain = () => {
    paused = false
    if (!source.destroyed) source.resume()
  }
  destination.on('drain', onDrain)
  const stop = () => {
    destination.off('drain', onDrain)
    if (paused && !source.destroyed) source.resume()
    paused = false
  }
  return {
    write(chunk) {
      if (!destination.write(chunk)) {
        paused = true
        source.pause()
      }
    },
    stop,
  }
}

function isQuiet(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message
  return (
    message === 'unexpected EOF' ||
    message === 'line too long' ||
    message === 'aborted' ||
    message === 'socket hang up' ||
    message.includes('ECONNRESET') ||
    message.includes('EPIPE') ||
    message.includes('ECONNABORTED')
  )
}

export function requestMethod(headersOrText: string): string {
  const line = headersOrText.split('\n', 1)[0] ?? 'GET / HTTP/1.1'
  return splitRequestLine(line.trim()).method
}

export { headerValue }
