import type { Socket } from 'node:net'
import { applyMatchReplace, rulesFor, type MatchReplaceRule, type RewriteResult } from '../shared/match-replace.js'
import type { ExchangeDetail, InterceptItem, InterceptSettings, WebSocketFrame } from '../shared/types.js'
import { ByteQueue } from './queue.js'
import { relayWebSocket } from './ws.js'
import {
  BUFFER_LIMIT,
  CAPTURE_LIMIT,
  decodeForDisplay,
  describeRequest,
  expectsContinue,
  formatMessage,
  dropWebSocketExtensions,
  forwardHead,
  headerValue,
  isRewritableContentType,
  messageFromEditor,
  parseEditorMessage,
  parseHead,
  serializeHead,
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
  inScope: (url: string) => boolean
  rules: () => MatchReplaceRule[]
  nextId: () => number
  emit: (detail: ExchangeDetail) => void
  hold: (item: InterceptItem, watch?: CloseWatch) => Promise<{ action: 'forward' | 'drop'; text?: string }>
  socketMessage: (exchangeId: number, message: WebSocketFrame) => void
}

export type RequestOutcome = 'continue' | 'close' | 'tunnel' | { type: 'websocket'; id: number }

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
      if (isWebSocketOutcome(outcome)) {
        handedOff = true
        if (link.current) await takeOverWebSocket(client, link.current.socket, clientQueue, link.current.queue, hooks, outcome.id)
        else if (!client.destroyed) client.destroy()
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
      if (isWebSocketOutcome(outcome)) {
        handedOff = true
        await takeOverWebSocket(client, upstream, clientQueue, upstreamQueue, hooks, outcome.id)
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
}): Promise<RequestOutcome> {
  const head = dropWebSocketExtensions(input.head)
  const parsed = parseHead(head)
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
  const headToSend = Buffer.concat([forwardHead(head), Buffer.from('\r\n\r\n')])
  const large = isLarge(mode)
  const holdRequest = shouldHold(input.hooks, 'request', target.url, large)
  const rewriteRequest = activeRules(input.hooks, 'request')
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

  if (!holdRequest && !rewriteRequest) {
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

  if (large) {
    const upstream = await input.ensureUpstream(target.host, target.port)
    const formatted = present(requestLine, target.path, parsed.headers, Buffer.alloc(0), true)
    const rewrite = applyMatchReplace(formatted.text, 'request', input.hooks.rules(), false)
    requestText = rewrite.text
    requestReadOnly = true
    emitBase({})
    const flow = bindBackpressure(upstream.socket, input.client)
    try {
      flow.write(rewrite.headerChanged ? headFromEditor(rewrite.text) : headToSend)
      await readBody(input.clientQueue, mode, flow.write, CAPTURE_LIMIT, Number.POSITIVE_INFINITY)
    } finally {
      flow.stop()
    }
    return finishResponse(input, upstream, requestLine.method, parsed.headers, requestLine.version, id, target.url, requestText, started)
  }

  const body = await readBody(input.clientQueue, mode, null, CAPTURE_LIMIT, BUFFER_LIMIT)
  const formatted = present(requestLine, target.path, parsed.headers, body.decoded, body.truncated || body.overflow)
  const rewrite = applyMatchReplace(formatted.text, 'request', input.hooks.rules(), !formatted.readOnly && !body.overflow)
  requestText = rewrite.text
  requestReadOnly = formatted.readOnly || body.overflow
  emitBase({})
  const upstream = await input.ensureUpstream(target.host, target.port)
  const original = Buffer.concat([headToSend, body.raw ?? Buffer.alloc(0)])
  if (body.overflow || !holdRequest) {
    const flow = bindBackpressure(upstream.socket, input.client)
    try {
      flow.write(bytesAfterRewrite(rewrite, body.raw, original, 'request'))
      if (body.overflow) await readBody(input.clientQueue, mode, flow.write, CAPTURE_LIMIT, Number.POSITIVE_INFINITY)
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
      ? bytesAfterRewrite(rewrite, body.raw, original, 'request')
      : messageFromEditor(decision.text, 'request')
  if (decision.text && decision.text !== requestText) requestText = decision.text
  upstream.socket.write(bytes)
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
): Promise<RequestOutcome> {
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
      const websocket = isWebSocketUpgrade(parsed.headers)
      const formatted = presentStatus(status, parsed.headers, Buffer.alloc(0), false)
      const recordedUrl = websocket ? asWebSocketUrl(url) : url
      input.hooks.emit(
        done(id, recordedUrl, method, requestText, formatted.text, status.status, 0, started, websocket ? 'WebSocket' : protocolLabel(requestVersion), formatted.readOnly, null),
      )
      // WebSocket 以外の 101 (h2c など) は、今までどおりバイト列をそのまま通す。
      if (websocket) return { type: 'websocket', id }
      return 'tunnel'
    }
    const large = isLarge(mode)
    const holdResponse = shouldHold(input.hooks, 'response', url, large)
    const responseRules = rulesFor(input.hooks.rules(), 'response')
    // 本文を書き換えるルールがあるときだけ、応答を溜める。ヘッダだけのルールはストリームのまま当てる。
    const bodyRule = responseRules.some((rule) => rule.part === 'body') && isRewritableContentType(headerValue(parsed.headers, 'content-type'))
    const rawHead = Buffer.concat([head, Buffer.from('\r\n\r\n')])
    if (!holdResponse && !bodyRule) {
      const headRewrite =
        responseRules.length > 0
          ? applyMatchReplace(presentStatus(status, parsed.headers, Buffer.alloc(0), false).text, 'response', input.hooks.rules(), false)
          : null
      const flow = bindBackpressure(input.client, upstream.socket)
      let body: Awaited<ReturnType<typeof readBody>>
      try {
        flow.write(headRewrite?.headerChanged ? headFromEditor(headRewrite.text) : rawHead)
        body = await readBody(upstream.queue, mode, flow.write, CAPTURE_LIMIT, Number.POSITIVE_INFINITY)
      } finally {
        flow.stop()
      }
      const formatted = presentStatus(status, parsed.headers, body.decoded, body.truncated)
      const shown = headRewrite ? applyMatchReplace(formatted.text, 'response', input.hooks.rules(), false).text : formatted.text
      input.hooks.emit(done(id, url, method, requestText, shown, status.status, body.total, started, protocolLabel(requestVersion), formatted.readOnly, null))
      return closeDecision(requestHeaders, requestVersion, parsed.headers, status.version)
    }
    if (large) {
      const formatted = presentStatus(status, parsed.headers, Buffer.alloc(0), true)
      const rewrite = applyMatchReplace(formatted.text, 'response', input.hooks.rules(), false)
      const flow = bindBackpressure(input.client, upstream.socket)
      let body: Awaited<ReturnType<typeof readBody>>
      try {
        flow.write(rewrite.headerChanged ? headFromEditor(rewrite.text) : rawHead)
        body = await readBody(upstream.queue, mode, flow.write, CAPTURE_LIMIT, Number.POSITIVE_INFINITY)
      } finally {
        flow.stop()
      }
      input.hooks.emit(done(id, url, method, requestText, rewrite.text, status.status, body.total, started, protocolLabel(requestVersion), true, null))
      return closeDecision(requestHeaders, requestVersion, parsed.headers, status.version)
    }
    const body = await readBody(upstream.queue, mode, null, CAPTURE_LIMIT, BUFFER_LIMIT)
    const formatted = presentStatus(status, parsed.headers, body.decoded, body.truncated || body.overflow)
    const rewrite = applyMatchReplace(formatted.text, 'response', input.hooks.rules(), !formatted.readOnly && !body.overflow)
    const original = Buffer.concat([rawHead, body.raw ?? Buffer.alloc(0)])
    if (body.overflow || !holdResponse) {
      const flow = bindBackpressure(input.client, upstream.socket)
      let restTotal = 0
      try {
        flow.write(bytesAfterRewrite(rewrite, body.raw, original, 'response'))
        if (body.overflow) {
          const rest = await readBody(upstream.queue, mode, flow.write, CAPTURE_LIMIT, Number.POSITIVE_INFINITY)
          restTotal = rest.total
        }
      } finally {
        flow.stop()
      }
      input.hooks.emit(done(id, url, method, requestText, rewrite.text, status.status, body.total + restTotal, started, protocolLabel(requestVersion), formatted.readOnly || body.overflow, null))
      return closeDecision(requestHeaders, requestVersion, parsed.headers, status.version)
    }
    const decision = await input.hooks.hold(
      {
        id,
        direction: 'response',
        method,
        url,
        protocol: protocolLabel(requestVersion),
        text: rewrite.text,
        readOnly: formatted.readOnly,
      },
      input.client,
    )
    if (decision.action === 'drop') {
      input.client.destroy()
      upstream.socket.destroy()
      return 'close'
    }
    const responseText = decision.text && decision.text !== rewrite.text ? decision.text : rewrite.text
    const bytes =
      formatted.readOnly || decision.text === undefined || decision.text === rewrite.text
        ? bytesAfterRewrite(rewrite, body.raw, original, 'response')
        : messageFromEditor(decision.text, 'response')
    input.client.write(bytes)
    input.hooks.emit(done(id, url, method, requestText, responseText, status.status, body.total, started, protocolLabel(requestVersion), formatted.readOnly, null))
    return closeDecision(requestHeaders, requestVersion, parsed.headers, status.version)
  }
}

function shouldHold(hooks: ProxyHooks, direction: 'request' | 'response', url: string, large: boolean): boolean {
  if (large) return false
  const armed = direction === 'request' ? hooks.settings().requests : hooks.settings().responses
  return armed && hooks.inScope(url)
}

function activeRules(hooks: ProxyHooks, direction: 'request' | 'response'): boolean {
  return rulesFor(hooks.rules(), direction).length > 0
}

function headFromEditor(text: string): Buffer {
  const message = parseEditorMessage(text)
  const headers = message.headers.filter((header) => {
    const name = header.name.toLowerCase()
    if (name === 'proxy-connection' || name === 'proxy-authorization') return false
    if (name === 'expect' && header.value.toLowerCase().includes('100-continue')) return false
    return true
  })
  return Buffer.from(`${serializeHead(message.startLine, headers)}\r\n\r\n`, 'latin1')
}

function bytesAfterRewrite(rewrite: RewriteResult, rawBody: Buffer | null, original: Buffer, kind: 'request' | 'response'): Buffer {
  if (!rewrite.changed) return original
  if (rewrite.bodyChanged) return messageFromEditor(rewrite.text, kind)
  return Buffer.concat([headFromEditor(rewrite.text), rawBody ?? Buffer.alloc(0)])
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

function isWebSocketOutcome(outcome: RequestOutcome): outcome is { type: 'websocket'; id: number } {
  return typeof outcome === 'object' && outcome.type === 'websocket'
}

function isWebSocketUpgrade(responseHeaders: HeaderField[]): boolean {
  return (headerValue(responseHeaders, 'upgrade') ?? '').toLowerCase().includes('websocket')
}

function asWebSocketUrl(url: string): string {
  if (url.startsWith('https://')) return `wss://${url.slice('https://'.length)}`
  if (url.startsWith('http://')) return `ws://${url.slice('http://'.length)}`
  return url
}

async function takeOverWebSocket(
  client: Socket,
  upstream: Socket,
  clientQueue: ByteQueue,
  upstreamQueue: ByteQueue,
  hooks: ProxyHooks,
  id: number,
): Promise<void> {
  try {
    await relayWebSocket(
      client,
      upstream,
      (direction, frame) => {
        try {
          hooks.socketMessage(id, { direction, ...frame })
        } catch (error) {
          console.error('[webproxy]', error)
        }
      },
      { client: clientQueue.detach(), server: upstreamQueue.detach() },
    )
  } finally {
    if (!upstream.destroyed) upstream.destroy()
    if (!client.destroyed) client.destroy()
  }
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
