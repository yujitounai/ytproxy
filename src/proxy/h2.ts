import http2, { type ClientHttp2Stream, type IncomingHttpHeaders, type OutgoingHttpHeaders, type ServerHttp2Stream } from 'node:http2'
import type { TLSSocket } from 'node:tls'
import { applyMatchReplace, rulesFor, type RewriteResult } from '../shared/match-replace.js'
import type { ExchangeDetail } from '../shared/types.js'
import { relayWebSocket } from './ws.js'
import {
  BUFFER_LIMIT,
  CAPTURE_LIMIT,
  decodeForDisplay,
  editorToHttp2Headers,
  formatMessage,
  isRewritableContentType,
  parseEditorMessage,
  reasonPhrase,
  type HeaderField,
} from './http.js'
import type { ProxyHooks } from './h1.js'

const SETTINGS_WAIT_MS = 5000

export function serveHttp2(clientSocket: TLSSocket, upstreamSocket: TLSSocket, host: string, port: number, hooks: ProxyHooks): Promise<void> {
  const origin = `https://${host.includes(':') ? `[${host}]` : host}:${port}`
  const upstream = http2.connect(origin, {
    createConnection: () => upstreamSocket,
    settings: { enablePush: false },
  })
  upstream.on('error', () => {})
  let server: ReturnType<typeof http2.createServer> | null = null
  // connect の時点では SETTINGS_ENABLE_CONNECT_PROTOCOL がまだ反映されていない。
  // SETTINGS を返さない上流でクライアントを待たせ続けないよう、時間で切り上げる。
  const settingsReady = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, SETTINGS_WAIT_MS)
    upstream.once('remoteSettings', () => {
      clearTimeout(timer)
      resolve()
    })
  })
  const startServer = () => {
    if (server) return
    // 上流が extended CONNECT を告知したときだけ、ブラウザにも告知する。
    // 告知しない相手へブラウザが WebSocket を乗せるのを防ぐ。
    const settings: http2.Settings = { enablePush: false }
    if (upstream.remoteSettings.enableConnectProtocol) settings.enableConnectProtocol = true
    server = http2.createServer({ settings })
    server.on('error', () => {})
    server.on('stream', (stream, headers) => {
      void handleStream(stream, headers, upstream, host, port, hooks).catch((error: unknown) => {
        if (stream.closed || stream.destroyed || stream.headersSent) {
          stream.destroy()
          return
        }
        try {
          stream.respond({ ':status': 502, 'content-type': 'text/plain; charset=utf-8' })
          stream.end(error instanceof Error ? error.message : 'proxy error')
        } catch {
          stream.destroy()
        }
      })
    })
    server.emit('connection', clientSocket)
    // A server TLSSocket keeps secureConnecting set and never emits the client
    // event secureConnect. Node's HTTP/2 session waits for that event, so the
    // preface sits unread unless we release it here.
    const connecting = clientSocket as TLSSocket & { secureConnecting?: boolean }
    if (connecting.secureConnecting) connecting.emit('secureConnect')
  }
  void settingsReady.then(startServer)

  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      if (!upstream.closed) upstream.close()
      server?.close()
      resolve()
    }
    clientSocket.on('close', finish)
    upstreamSocket.on('close', finish)
    upstream.on('error', () => {
      if (!server) clientSocket.destroy()
    })
  })
}

async function handleStream(
  clientStream: ServerHttp2Stream,
  headers: IncomingHttpHeaders,
  upstream: ReturnType<typeof http2.connect>,
  host: string,
  port: number,
  hooks: ProxyHooks,
): Promise<void> {
  const method = String(headers[':method'] ?? 'GET')
  const pathValue = String(headers[':path'] ?? '/')
  const authority = String(headers[':authority'] ?? host)
  const scheme = headers[':scheme'] === 'http' ? 'http' : 'https'
  const url = `${scheme}://${authority}${pathValue.startsWith('/') ? pathValue : `/${pathValue}`}`
  const id = hooks.nextId()
  const started = Date.now()
  if (method.toUpperCase() === 'CONNECT' && String(headers[':protocol'] ?? '').toLowerCase() === 'websocket') {
    await proxyWebSocket(clientStream, headers, upstream, hooks, id, started)
    return
  }
  const declared = Number(headers['content-length'] ?? 0)
  const largeRequest = Number.isFinite(declared) && declared > BUFFER_LIMIT
  const holdRequest = hooks.settings().requests && !largeRequest && hooks.inScope(url)
  const rewriteRequest = rulesFor(hooks.rules(), 'request').length > 0
  // 応答を全部溜めるのは、止める場合と、本文を書き換えるルールがある場合だけ。ヘッダだけのルールはストリームのまま当てる。
  const bufferResponse = (hooks.settings().responses && hooks.inScope(url)) || rulesFor(hooks.rules(), 'response').some((rule) => rule.part === 'body')

  if (holdRequest || rewriteRequest) {
    const limited = await readLimited(clientStream, BUFFER_LIMIT)
    if (limited.overflow) {
      const presented = presentRequest(headers, limited.body, true)
      const rewrite = applyMatchReplace(presented.text, 'request', hooks.rules(), false)
      emit(hooks, id, method, url, null, null, started, rewrite.text, '', true, null)
      const baseHeaders = sanitizeRequest(headers, host, port)
      // 本文の残りはストリームで送るので、元の content-length を保つ。
      const req = upstream.request(rewrite.headerChanged ? headerOnlyHttp2(rewrite.text, 'request', scheme, null, baseHeaders) : baseHeaders)
      const response = collectResponse(req, bufferResponse ? BUFFER_LIMIT : Number.POSITIVE_INFINITY)
      const write = (chunk: Buffer) => {
        if (!req.write(chunk)) clientStream.pause()
      }
      clientStream.on('aborted', () => req.close(http2.constants.NGHTTP2_CANCEL))
      clientStream.on('error', () => req.close(http2.constants.NGHTTP2_CANCEL))
      let sent = false
      const finish = () => {
        if (sent) return
        sent = true
        req.end()
      }
      clientStream.on('data', (chunk: Buffer) => write(chunk))
      req.on('drain', () => clientStream.resume())
      clientStream.on('end', finish)
      const accepted = req.write(limited.body)
      if (clientStream.readableEnded || clientStream.closed) finish()
      else if (accepted) clientStream.resume()
      await deliver(clientStream, req, response, hooks, id, method, url, rewrite.text, started, undefined, bufferResponse)
      return
    }
    const body = limited.body
    const presented = presentRequest(headers, body, false)
    const rewrite = applyMatchReplace(presented.text, 'request', hooks.rules(), !presented.readOnly)
    emit(hooks, id, method, url, null, null, started, rewrite.text, '', presented.readOnly, null)
    const baseHeaders = sanitizeRequest(headers, host, port)
    let outgoingHeaders = rewrittenHeaders(rewrite, 'request', scheme, body, baseHeaders)
    let outgoingBody = rewrite.bodyChanged ? parseEditorMessage(rewrite.text).body : body
    let requestText = rewrite.text
    if (holdRequest) {
      const decision = await hooks.hold(
        {
          id,
          direction: 'request',
          method,
          url,
          protocol: 'HTTP/2',
          text: requestText,
          readOnly: presented.readOnly,
        },
        clientStream,
      )
      if (decision.action === 'drop') {
        if (!clientStream.closed) clientStream.close(http2.constants.NGHTTP2_CANCEL)
        return
      }
      if (!presented.readOnly && decision.text !== undefined && decision.text !== requestText) {
        requestText = decision.text
        outgoingHeaders = editorToHttp2Headers(decision.text, 'request', scheme)
        outgoingBody = parseEditorMessage(decision.text).body
      }
    }
    const req = upstream.request(outgoingHeaders)
    const response = collectResponse(req, bufferResponse ? BUFFER_LIMIT : Number.POSITIVE_INFINITY)
    endBody(req, outgoingBody)
    await deliver(clientStream, req, response, hooks, id, method, url, requestText, started, undefined, bufferResponse)
    return
  }

  const requestCapture: Buffer[] = []
  let requestTotal = 0
  const req = upstream.request(sanitizeRequest(headers, host, port))
  const response = collectResponse(req, bufferResponse ? BUFFER_LIMIT : Number.POSITIVE_INFINITY)
  clientStream.on('aborted', () => req.close(http2.constants.NGHTTP2_CANCEL))
  clientStream.on('error', () => req.close(http2.constants.NGHTTP2_CANCEL))
  clientStream.on('data', (chunk: Buffer) => {
    requestTotal += chunk.length
    pushCapture(requestCapture, chunk)
    const ok = req.write(chunk)
    if (!ok) clientStream.pause()
  })
  req.on('drain', () => clientStream.resume())
  clientStream.on('end', () => req.end())
  const initial = presentRequest(headers, Buffer.alloc(0), false)
  emit(hooks, id, method, url, null, null, started, initial.text, '', initial.readOnly, null)
  await deliver(clientStream, req, response, hooks, id, method, url, initial.text, started, () =>
    presentRequest(headers, Buffer.concat(requestCapture), requestTotal > Buffer.concat(requestCapture).length).text,
  bufferResponse)
}

async function deliver(
  clientStream: ServerHttp2Stream,
  req: ClientHttp2Stream,
  response: ResponseCollector,
  hooks: ProxyHooks,
  id: number,
  method: string,
  url: string,
  requestText: string,
  started: number,
  requestTextAfter: (() => string) | undefined,
  bufferResponse: boolean,
): Promise<void> {
  const headers = await response.headers()
  const requestNow = () => requestTextAfter?.() ?? requestText
  const holdResponse = hooks.settings().responses && hooks.inScope(url)
  const contentType = headers['content-type']
  if (bufferResponse && (holdResponse || isRewritableContentType(Array.isArray(contentType) ? contentType[0] : contentType))) {
    await response.finished()
    if (response.overflow()) {
      const presented = presentResponse(headers, response.captured(), true)
      const rewrite = applyMatchReplace(presented.text, 'response', hooks.rules(), false)
      const baseHeaders = sanitizeResponse(headers)
      const outgoing = rewrite.headerChanged ? headerOnlyHttp2(rewrite.text, 'response', 'https', null, baseHeaders) : baseHeaders
      writeResponse(clientStream, outgoing, null, response, req)
      await response.streamEnded()
      if (!clientStream.writableEnded) clientStream.end()
      emit(hooks, id, method, url, Number(headers[':status'] ?? 0), response.total(), started, requestNow(), rewrite.text, true, null)
      return
    }
    const body = response.bufferedBody()
    const presented = presentResponse(headers, body, false)
    const rewrite = applyMatchReplace(presented.text, 'response', hooks.rules(), !presented.readOnly)
    const baseHeaders = sanitizeResponse(headers)
    let outgoingHeaders = rewrittenHeaders(rewrite, 'response', 'https', body, baseHeaders)
    let outgoingBody = rewrite.bodyChanged ? parseEditorMessage(rewrite.text).body : body
    let responseText = rewrite.text
    if (holdResponse) {
      emit(hooks, id, method, url, null, null, started, requestNow(), responseText, presented.readOnly, null)
      const decision = await hooks.hold(
        {
          id,
          direction: 'response',
          method,
          url,
          protocol: 'HTTP/2',
          text: responseText,
          readOnly: presented.readOnly,
        },
        clientStream,
      )
      if (decision.action === 'drop') {
        if (!clientStream.closed) clientStream.close(http2.constants.NGHTTP2_CANCEL)
        req.close(http2.constants.NGHTTP2_CANCEL)
        return
      }
      if (!presented.readOnly && decision.text !== undefined && decision.text !== responseText) {
        responseText = decision.text
        outgoingHeaders = editorToHttp2Headers(decision.text, 'response', 'https')
        outgoingBody = parseEditorMessage(decision.text).body
      }
    }
    writeResponse(clientStream, outgoingHeaders, outgoingBody, {})
    emit(hooks, id, method, url, Number(outgoingHeaders[':status'] ?? 0), outgoingBody.length, started, requestNow(), responseText, presented.readOnly, null)
    return
  }

  const baseHeaders = sanitizeResponse(headers)
  const hasRules = rulesFor(hooks.rules(), 'response').length > 0
  let outgoing: OutgoingHttpHeaders = baseHeaders
  if (hasRules) {
    const headOnly = applyMatchReplace(presentResponse(headers, Buffer.alloc(0), false).text, 'response', hooks.rules(), false)
    if (headOnly.headerChanged) outgoing = headerOnlyHttp2(headOnly.text, 'response', 'https', null, baseHeaders)
  }
  writeResponse(clientStream, outgoing, null, response, req)
  // finished() は溜め込みの上限で解決する。本文を流しているときは、上流が終わるまで閉じない。
  await response.streamEnded()
  if (!clientStream.writableEnded) clientStream.end()
  const body = response.captured()
  const presented = presentResponse(headers, body, response.total() > body.length)
  const shown = hasRules ? applyMatchReplace(presented.text, 'response', hooks.rules(), false).text : presented.text
  emit(
    hooks,
    id,
    method,
    url,
    Number(headers[':status'] ?? 0),
    response.total(),
    started,
    requestNow(),
    shown,
    presented.readOnly,
    null,
  )
}

function rewrittenHeaders(
  rewrite: RewriteResult,
  kind: 'request' | 'response',
  scheme: 'http' | 'https',
  originalBody: Buffer,
  fallback: OutgoingHttpHeaders,
): OutgoingHttpHeaders {
  if (!rewrite.changed) return fallback
  if (rewrite.bodyChanged) return editorToHttp2Headers(rewrite.text, kind, scheme)
  return headerOnlyHttp2(rewrite.text, kind, scheme, originalBody, fallback)
}

function headerOnlyHttp2(
  text: string,
  kind: 'request' | 'response',
  scheme: 'http' | 'https',
  originalBody: Buffer | null,
  fallback: OutgoingHttpHeaders,
): OutgoingHttpHeaders {
  try {
    const next = editorToHttp2Headers(text, kind, scheme)
    const message = parseEditorMessage(text)
    const encoding = message.headers.find((header) => header.name.toLowerCase() === 'content-encoding')
    if (encoding) next['content-encoding'] = encoding.value
    // originalBody が null のときは本文を書き換えず、元の content-length をそのまま使う。
    if (originalBody === null) {
      if (fallback['content-length'] !== undefined) next['content-length'] = String(fallback['content-length'])
      else delete next['content-length']
    } else if (originalBody.length > 0) next['content-length'] = String(originalBody.length)
    else delete next['content-length']
    return next
  } catch {
    return fallback
  }
}

function endBody(stream: { end: (chunk?: Buffer) => void }, body: Buffer): void {
  if (body.length === 0) stream.end()
  else stream.end(body)
}

function writeResponse(
  clientStream: ServerHttp2Stream,
  headers: OutgoingHttpHeaders,
  body: Buffer | null,
  responseOrTrailers: ResponseCollector | OutgoingHttpHeaders,
  req?: ClientHttp2Stream,
): void {
  if (headers[':status'] === undefined) headers[':status'] = 200
  else headers[':status'] = Number(headers[':status'])
  clientStream.respond(headers, { waitForTrailers: true })
  clientStream.on('wantTrailers', () => {
    const trailers = Buffer.isBuffer(body) ? (responseOrTrailers as OutgoingHttpHeaders) : sanitizeResponse((responseOrTrailers as ResponseCollector).trailers())
    try {
      clientStream.sendTrailers(trailers)
    } catch {
      clientStream.close()
    }
  })
  if (body) {
    endBody(clientStream, body)
    return
  }
  const response = responseOrTrailers as ResponseCollector
  response.pipe((chunk) => {
    const ok = clientStream.write(chunk)
    if (!ok) req?.pause()
  })
  clientStream.on('drain', () => req?.resume())
}

type ResponseCollector = ReturnType<typeof collectResponse>

function collectResponse(req: ClientHttp2Stream, max: number) {
  let headers: IncomingHttpHeaders | null = null
  const capturedChunks: Buffer[] = []
  const buffered: Buffer[] = []
  let total = 0
  let trailers: IncomingHttpHeaders = {}
  let streaming: ((chunk: Buffer) => void) | null = null
  let ended = false
  let overflow = false
  let failed: Error | null = null
  let headerWait: ((headers: IncomingHttpHeaders) => void) | null = null
  let headerReject: ((error: Error) => void) | null = null
  let endWait: (() => void) | null = null
  let streamWait: (() => void) | null = null

  const fail = (error: Error) => {
    if (failed) return
    failed = error
    headerReject?.(error)
    headerWait = null
    headerReject = null
    endWait?.()
    endWait = null
    streamWait?.()
    streamWait = null
  }
  req.on('response', (value) => {
    headers = value
    headerWait?.(value)
    headerWait = null
    headerReject = null
  })
  req.on('data', (chunk: Buffer) => {
    total += chunk.length
    if (!overflow && total > max) {
      // 上限を超えた応答はキャンセルせず、傍受を諦めて残りを流す。
      overflow = true
      endWait?.()
      endWait = null
    }
    pushCapture(capturedChunks, chunk)
    if (streaming) streaming(chunk)
    else buffered.push(Buffer.from(chunk))
  })
  req.on('trailers', (value) => {
    trailers = value
  })
  req.on('end', () => {
    ended = true
    endWait?.()
    endWait = null
    streamWait?.()
    streamWait = null
  })
  req.on('error', (error) => fail(error instanceof Error ? error : new Error('upstream error')))

  return {
    headers(): Promise<IncomingHttpHeaders> {
      if (headers) return Promise.resolve(headers)
      if (failed) return Promise.reject(failed)
      return new Promise((resolve, reject) => {
        headerWait = resolve
        headerReject = reject
      })
    },
    pipe(write: (chunk: Buffer) => void): void {
      streaming = write
      for (const chunk of buffered) write(chunk)
      buffered.length = 0
    },
    bufferedBody(): Buffer {
      return Buffer.concat(buffered)
    },
    captured(): Buffer {
      return Buffer.concat(capturedChunks)
    },
    total(): number {
      return total
    },
    trailers(): IncomingHttpHeaders {
      return trailers
    },
    finished(): Promise<void> {
      if (failed) return Promise.reject(failed)
      if (ended || overflow) return Promise.resolve()
      return new Promise((resolve, reject) => {
        endWait = () => (failed ? reject(failed) : resolve())
      })
    },
    streamEnded(): Promise<void> {
      if (failed) return Promise.reject(failed)
      if (ended) return Promise.resolve()
      return new Promise((resolve, reject) => {
        streamWait = () => (failed ? reject(failed) : resolve())
      })
    },
    overflow(): boolean {
      return overflow
    },
  }
}

async function proxyWebSocket(
  clientStream: ServerHttp2Stream,
  headers: IncomingHttpHeaders,
  upstream: ReturnType<typeof http2.connect>,
  hooks: ProxyHooks,
  id: number,
  started: number,
): Promise<void> {
  const pathValue = String(headers[':path'] ?? '/')
  const path = pathValue.startsWith('/') ? pathValue : `/${pathValue}`
  const scheme = headers[':scheme'] === 'http' ? 'http' : 'https'
  const authority = String(headers[':authority'] ?? '')
  const url = `${scheme === 'http' ? 'ws' : 'wss'}://${authority}${path}`
  await whenReady(upstream)
  const req = upstream.request(websocketHeaders(headers))
  req.on('error', () => {})
  clientStream.on('error', () => {})
  let responseHeaders: IncomingHttpHeaders
  try {
    responseHeaders = await websocketResponse(req, clientStream)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'websocket handshake failed'
    const presented = presentRequest(headers, Buffer.alloc(0), false)
    emit(hooks, id, 'GET', url, null, null, started, presented.text, '', false, message, 'WebSocket')
    throw error
  }
  const status = Number(responseHeaders[':status'] ?? 502)
  const outgoing = sanitizeResponse(responseHeaders)
  outgoing[':status'] = status
  if (!clientStream.closed && !clientStream.destroyed) clientStream.respond(outgoing)
  const requestText = formatMessage(`GET ${path} HTTP/2`, handshakeFields(headers), '', null).text
  const responseText = formatMessage(`HTTP/2 ${status} ${reasonPhrase(status)}`.trim(), fieldsFrom(responseHeaders), '', null).text
  emit(hooks, id, 'GET', url, status, 0, started, requestText, responseText, false, null, 'WebSocket')
  if (status !== 200) {
    clientStream.end()
    req.close()
    return
  }
  await relayWebSocket(clientStream, req, (direction, frame) => {
    try {
      hooks.socketMessage(id, { direction, ...frame })
    } catch (error) {
      console.error('[webproxy]', error)
    }
  })
}

function websocketHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {
    ':method': 'CONNECT',
    ':protocol': 'websocket',
    ':scheme': headers[':scheme'] === 'http' ? 'http' : 'https',
    ':path': String(headers[':path'] ?? '/'),
    ':authority': String(headers[':authority'] ?? ''),
  }
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name.startsWith(':')) continue
    const lower = name.toLowerCase()
    if (['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'content-length', 'sec-websocket-extensions'].includes(lower)) continue
    out[name] = value
  }
  return out
}

function handshakeFields(headers: IncomingHttpHeaders): HeaderField[] {
  const fields = fieldsFrom(headers).filter((field) => field.name.toLowerCase() !== 'sec-websocket-extensions')
  if (headers[':authority'] && !fields.some((field) => field.name.toLowerCase() === 'host')) {
    fields.unshift({ name: 'Host', value: String(headers[':authority']) })
  }
  return fields
}

function whenReady(session: ReturnType<typeof http2.connect>): Promise<void> {
  if (!session.connecting) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => {
      session.off('connect', done)
      reject(error)
    }
    const done = () => {
      session.off('error', fail)
      resolve()
    }
    session.once('connect', done)
    session.once('error', fail)
  })
}

function websocketResponse(req: ClientHttp2Stream, clientStream: ServerHttp2Stream): Promise<IncomingHttpHeaders> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error, headers?: IncomingHttpHeaders) => {
      req.off('response', onResponse)
      req.off('error', onError)
      clientStream.off('error', onError)
      clientStream.off('close', onClose)
      if (error) reject(error)
      else if (headers) resolve(headers)
    }
    const onResponse = (headers: IncomingHttpHeaders) => finish(undefined, headers)
    const onError = (error: Error) => finish(error)
    const onClose = () => finish(new Error('websocket handshake closed'))
    req.on('response', onResponse)
    req.on('error', onError)
    clientStream.on('error', onError)
    clientStream.on('close', onClose)
  })
}

function emit(
  hooks: ProxyHooks,
  id: number,
  method: string,
  url: string,
  status: number | null,
  length: number | null,
  started: number,
  requestText: string,
  responseText: string,
  readOnly: boolean,
  error: string | null,
  protocol = 'HTTP/2',
): void {
  const detail: ExchangeDetail = {
    id,
    source: 'proxy',
    method,
    url,
    status,
    length,
    durationMs: status === null ? null : Date.now() - started,
    protocol,
    error,
    requestText,
    responseText,
    readOnly,
  }
  hooks.emit(detail)
}

function presentRequest(headers: IncomingHttpHeaders, body: Buffer, truncated: boolean): { text: string; readOnly: boolean } {
  const method = String(headers[':method'] ?? 'GET')
  const pathValue = String(headers[':path'] ?? '/')
  const fields = fieldsFrom(headers).filter((field) => field.name.toLowerCase() !== 'sec-websocket-extensions')
  if (headers[':authority'] && !fields.some((field) => field.name.toLowerCase() === 'host')) {
    fields.unshift({ name: 'Host', value: String(headers[':authority']) })
  }
  const decoded = decodeForDisplay(fields, body, truncated)
  return formatMessage(`${method} ${pathValue} HTTP/2`, fields, decoded.text, decoded.note)
}

function presentResponse(headers: IncomingHttpHeaders, body: Buffer, truncated: boolean): { text: string; readOnly: boolean } {
  const status = Number(headers[':status'] ?? 0)
  const decoded = decodeForDisplay(fieldsFrom(headers), body, truncated)
  return formatMessage(`HTTP/2 ${status} ${reasonPhrase(status)}`.trim(), fieldsFrom(headers), decoded.text, decoded.note)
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

function sanitizeRequest(headers: IncomingHttpHeaders, host: string, port: number): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection'].includes(lower)) continue
    out[name] = value
  }
  if (!out[':authority']) out[':authority'] = port === 443 ? host : `${host}:${port}`
  if (!out[':scheme']) out[':scheme'] = 'https'
  if (!out[':method']) out[':method'] = 'GET'
  if (!out[':path']) out[':path'] = '/'
  return out
}

function sanitizeResponse(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection'].includes(lower)) continue
    out[name] = value
  }
  return out
}

function pushCapture(chunks: Buffer[], chunk: Buffer): void {
  const stored = chunks.reduce((sum, item) => sum + item.length, 0)
  if (stored >= CAPTURE_LIMIT) return
  chunks.push(Buffer.from(chunk.subarray(0, CAPTURE_LIMIT - stored)))
}

function readLimited(stream: ServerHttp2Stream, max: number): Promise<{ body: Buffer; overflow: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    const cleanup = () => {
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
      stream.off('aborted', onAbort)
    }
    const onData = (chunk: Buffer) => {
      total += chunk.length
      if (total > max) {
        stream.pause()
        chunks.push(chunk)
        cleanup()
        resolve({ body: Buffer.concat(chunks), overflow: true })
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      cleanup()
      resolve({ body: Buffer.concat(chunks), overflow: false })
    }
    // クライアントが途中で中断した本文は完全な本文として転送しない。
    const onAbort = () => {
      cleanup()
      reject(new Error('aborted'))
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
    stream.on('aborted', onAbort)
  })
}
