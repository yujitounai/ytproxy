import http2, { type IncomingHttpHeaders } from 'node:http2'
import net from 'node:net'
import tls from 'node:tls'
import { applyMatchReplace, type MatchReplaceRule } from '../shared/match-replace.js'
import { requestUrl } from '../shared/request-url.js'
import type { ScopeSettings } from '../shared/scope.js'
import { needsScope, repeatSource, type ExchangeDetail, type InterceptItem, type InterceptSettings, type ProxyEvent, type RepeatResult, type RepeatSource } from '../shared/types.js'
import { hostSecureContext, type CertificateAuthority, createCertificateAuthority } from './certs.js'
import { createHistoryGeneration } from './history-generation.js'
import { serveHttp2 } from './h2.js'
import {
  decodeForDisplay,
  editorToHttp2Headers,
  formatMessage,
  messageFromEditor,
  parseConnectAuthority,
  parseEditorMessage,
  parseHead,
  CAPTURE_LIMIT,
  BUFFER_LIMIT,
  readBody,
  reasonPhrase,
  responseBodyMode,
  splitRequestLine,
  splitStatusLine,
  writeSimpleResponse,
} from './http.js'
import { certificateResponse } from './cert-page.js'
import { alpnFromClientHello, readClientHelloRecord } from './client-hello.js'
import { requestMethod, servePlain, serveTunnel, type ProxyHooks } from './h1.js'
import { sendGroup as runSendGroup } from './group-send.js'
import type { SendGroupItem, SendGroupMode, SendGroupResponse } from '../shared/group-send.js'
import { ByteQueue } from './queue.js'
import { createRegexGuard } from './regex-guard.js'

const REPEAT_IDLE_MS = 30_000
const FIRST_HEAD_TIMEOUT_MS = 30_000
const CONTEXT_CACHE_LIMIT = 256

export type ProxyController = {
  port: number
  /** 次に払い出される ID。待受を作り直したときに ID を引き継ぐために使う。 */
  nextId(): number
  advanceId(atLeast: number): void
  retireHistory(generation: number): void
  caCertPem: string
  setIntercept(settings: InterceptSettings): void
  setTools(tools: { scope: ScopeSettings; rules: MatchReplaceRule[] }): void
  decide(id: number, direction: 'request' | 'response', action: 'forward' | 'drop', text?: string): void
  release(overrides?: Array<{ id: number; direction: 'request' | 'response'; text?: string }>): string[]
  repeat(input: { url: string; requestText: string; source?: RepeatSource }): Promise<RepeatResult>
  sendGroup(input: { mode: SendGroupMode; items: SendGroupItem[] }): Promise<SendGroupResponse>
  on(listener: (event: ProxyEvent) => void): () => void
  close(): Promise<void>
}

export async function startProxy(options: {
  host?: string
  port?: number
  rejectUnauthorized?: boolean
  ca?: CertificateAuthority
  startId?: number
  historyGeneration?: number
} = {}): Promise<ProxyController> {
  const ca = options.ca ?? createCertificateAuthority()
  const host = options.host ?? '127.0.0.1'
  const rejectUnauthorized = options.rejectUnauthorized !== false
  const contexts = new Map<string, tls.SecureContext>()
  const listeners = new Set<(event: ProxyEvent) => void>()
  const holders = new Map<string, (decision: { action: 'forward' | 'drop'; text?: string }) => void>()
  const sockets = new Set<net.Socket>()
  let next = Math.max(1, Math.floor(options.startId ?? 1))
  const history = createHistoryGeneration(options.historyGeneration ?? 1)
  const allocateId = () => {
    const id = next++
    history.note(id)
    return id
  }
  let intercept: InterceptSettings = { requests: false, responses: false }
  let scope: ScopeSettings = { enabled: false, rules: [] }
  let rules: MatchReplaceRule[] = []
  let closed = false
  const wsCounts = new Map<number, number>()
  const WS_MESSAGE_LIMIT = 1000
  const WS_COUNT_KEEP = 2000

  const emit = (event: ProxyEvent) => {
    const stamped = stampHistory(event, history)
    for (const listener of listeners) listener(stamped)
  }
  const regex = createRegexGuard((rule) => emit({ type: 'rule-stopped', rule }))
  const hooks = (): ProxyHooks => ({
    settings: () => intercept,
    inScope: (url) => regex.inScope(url, scope),
    rules: () => rules,
    rewrite: (text, direction, editBody) => applyMatchReplace(text, direction, rules, editBody, regex),
    nextId: allocateId,
    emit: (detail) => emit({ type: 'exchange', detail }),
    socketMessage(exchangeId, message) {
      const count = wsCounts.get(exchangeId) ?? 0
      if (count > WS_MESSAGE_LIMIT) return
      // 古い接続の数え直しを残さない。
      wsCounts.delete(exchangeId)
      wsCounts.set(exchangeId, count + 1)
      while (wsCounts.size > WS_COUNT_KEEP) {
        const oldest = wsCounts.keys().next().value
        if (oldest === undefined) break
        wsCounts.delete(oldest)
      }
      if (count === WS_MESSAGE_LIMIT) {
        emit({
          type: 'websocket',
          exchangeId,
          message: { direction: message.direction, kind: 'text', text: `[${WS_MESSAGE_LIMIT} 件を超えたので、これ以降は記録しません]`, length: 0, truncated: true },
        })
        return
      }
      emit({ type: 'websocket', exchangeId, message })
    },
    hold: (item, watch) => {
      const armed = item.direction === 'request' ? intercept.requests : intercept.responses
      if (!armed) return Promise.resolve({ action: 'forward' as const })
      if (watch?.destroyed || watch?.closed) return Promise.resolve({ action: 'drop' as const })
      emit({ type: 'intercept', item })
      const key = `${item.id}:${item.direction}`
      return new Promise((resolve) => {
        let settled = false
        const finish = (decision: { action: 'forward' | 'drop'; text?: string }) => {
          if (settled) return
          settled = true
          watch?.off('close', onClose)
          holders.delete(key)
          resolve(decision)
        }
        const onClose = () => {
          finish({ action: 'drop' })
          emit({ type: 'intercept-cancel', id: item.id, direction: item.direction })
        }
        watch?.on('close', onClose)
        holders.set(key, finish)
      })
    },
  })
  const contextFor = (name: string) => {
    const key = name.toLowerCase()
    const cached = contexts.get(key)
    if (cached) return cached
    const created = hostSecureContext(ca, name)
    contexts.set(key, created)
    if (contexts.size > CONTEXT_CACHE_LIMIT) {
      const oldest = contexts.keys().next().value
      if (oldest !== undefined) contexts.delete(oldest)
    }
    return created
  }

  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    void accept(socket).catch((error: unknown) => {
      console.error('[webproxy]', error)
      if (!socket.destroyed) socket.destroy()
    })
  })
  server.maxConnections = 400

  async function accept(socket: net.Socket): Promise<void> {
    socket.setNoDelay(true)
    socket.on('error', () => {})
    const queue = new ByteQueue(socket)
    let head: Buffer
    // 最初のリクエストが届かないまま居座る接続(スローロリス)を切る。
    const firstHeadTimer = setTimeout(() => socket.destroy(), FIRST_HEAD_TIMEOUT_MS)
    try {
      head = await queue.readHeaderBlock()
      clearTimeout(firstHeadTimer)
    } catch {
      clearTimeout(firstHeadTimer)
      queue.detach()
      socket.destroy()
      return
    }
    let method = ''
    try {
      method = splitRequestLine(parseHead(head).startLine).method.toUpperCase()
    } catch (error) {
      queue.detach()
      const message = error instanceof Error ? error.message : 'bad request'
      socket.end(writeSimpleResponse(400, 'Bad Request', message))
      return
    }
    if (method === 'CONNECT') {
      const extra = queue.detach()
      if (extra.length) socket.unshift(extra)
      await handleConnect(socket, head)
      return
    }
    const local = certificateResponse(head, ca.certPem)
    if (local) {
      queue.detach()
      socket.end(local)
      return
    }
    await servePlain(socket, queue, head, (targetHost, targetPort) => openTcp(targetHost, targetPort), hooks())
  }

  async function handleConnect(socket: net.Socket, head: Buffer): Promise<void> {
    const parsed = parseHead(head)
    const request = splitRequestLine(parsed.startLine)
    let target: { host: string; port: number }
    try {
      target = parseConnectAuthority(request.target)
    } catch (error) {
      socket.end(writeSimpleResponse(400, 'Bad Request', error instanceof Error ? error.message : 'bad connect target'))
      return
    }
    const id = allocateId()
    const started = Date.now()
    const url = `https://${target.host}${target.port === 443 ? '' : `:${target.port}`}/`
    let upstream: tls.TLSSocket
    try {
      upstream = await openTls(target.host, target.port, rejectUnauthorized)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'upstream TLS failed'
      socket.end(writeSimpleResponse(502, 'Bad Gateway', message))
      emit({
        type: 'exchange',
        detail: exchangeError(id, 'CONNECT', url, message, started),
      })
      return
    }
    let selected = upstream.alpnProtocol === 'h2' ? 'h2' : 'http/1.1'
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    upstream.on('error', () => {})
    let clientTls: tls.TLSSocket
    let stage = 'client TLS failed'
    try {
      // ブラウザは、相手が HTTP/2 の WebSocket に対応していないと http/1.1 だけを提示して接続し直す。
      // そのときは上流も HTTP/1.1 で開き直し、プロトコルを変換しない。
      stage = 'client hello failed'
      const hello = await readClientHelloRecord(socket)
      const offered = alpnFromClientHello(hello)
      if (offered && offered.length > 0 && !offered.includes(selected) && offered.includes('http/1.1') && selected === 'h2') {
        stage = 'upstream reconnect failed'
        upstream.destroy()
        upstream = await openTls(target.host, target.port, rejectUnauthorized, ['http/1.1'])
        upstream.on('error', () => {})
        selected = 'http/1.1'
      }
      stage = 'client TLS failed'
      if (hello.length) socket.unshift(hello)
      clientTls = await acceptTls(socket, contextFor(target.host), selected)
    } catch (error) {
      // どの段階で失敗しても、両側の接続を閉じて枠を空ける。
      upstream.destroy()
      socket.destroy()
      const detail = error instanceof Error ? error.message : ''
      emit({ type: 'exchange', detail: exchangeError(id, 'CONNECT', url, detail ? `${stage}: ${detail}` : stage, started) })
      return
    }
    if (clientTls.alpnProtocol === 'h2') await serveHttp2(clientTls, upstream, target.host, target.port, hooks())
    else await serveTunnel(clientTls, new ByteQueue(clientTls), upstream, new ByteQueue(upstream), target.host, target.port, hooks())
  }

  const port = await listen(server, host, options.port ?? 8080)
  server.on('error', (error) => console.error('[webproxy]', error))

  return {
    port,
    nextId: () => next,
    advanceId(atLeast) {
      if (Number.isInteger(atLeast) && atLeast > next) next = atLeast
    },
    retireHistory(generation) {
      history.retire(generation)
    },
    caCertPem: ca.certPem,
    setIntercept(settings) {
      intercept = { ...settings }
    },
    setTools(tools) {
      if (JSON.stringify([scope, rules]) !== JSON.stringify([tools.scope, tools.rules])) regex.reset()
      scope = tools.scope
      rules = tools.rules
    },
    decide(id, direction, action, text) {
      const resolve = holders.get(`${id}:${direction}`)
      if (!resolve) return
      holders.delete(`${id}:${direction}`)
      resolve({ action, text })
    },
    release(overrides = []) {
      intercept = { requests: false, responses: false }
      const pending = [...holders.entries()]
      holders.clear()
      for (const [key, resolve] of pending) {
        const override = overrides.find((item) => `${item.id}:${item.direction}` === key)
        resolve({ action: 'forward', text: override?.text })
      }
      return pending.map(([key]) => key)
    },
    repeat(input) {
      if (needsScope(repeatSource(input.source)) && !regex.inScope(input.url, scope)) {
        return Promise.resolve({
          ok: false,
          protocol: '',
          status: null,
          responseText: '',
          error: 'Scope の外なので送りません',
          durationMs: 0,
        })
      }
      return repeatRequest(input, { rejectUnauthorized, nextId: allocateId, emit })
    },
    sendGroup(input) {
      return runSendGroup(input, { rejectUnauthorized, nextId: allocateId, emit })
    },
    on(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async close() {
      if (closed) return
      closed = true
      for (const resolve of holders.values()) resolve({ action: 'drop' })
      holders.clear()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    },
  }
}

export async function deliverRequest(input: {
  url: string
  requestText: string
  rejectUnauthorized?: boolean
}): Promise<ExchangeDetail> {
  let detail: ExchangeDetail | undefined
  await repeatRequest(
    { url: input.url, requestText: input.requestText, source: 'repeater' },
    {
      rejectUnauthorized: input.rejectUnauthorized !== false,
      nextId: () => 0,
      emit(event) {
        if (event.type === 'exchange') detail = event.detail
      },
    },
  )
  if (!detail) throw new Error('応答を記録できませんでした')
  return detail
}

async function repeatRequest(
  input: { url: string; requestText: string; source?: RepeatSource },
  context: { rejectUnauthorized: boolean; nextId: () => number; emit: (event: ProxyEvent) => void },
): Promise<RepeatResult> {
  const started = Date.now()
  const id = context.nextId()
  let target: URL
  try {
    target = new URL(input.url)
  } catch {
    return { ok: false, protocol: '', status: null, responseText: '', error: 'URL が不正です', durationMs: 0 }
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return { ok: false, protocol: '', status: null, responseText: '', error: 'http と https だけ送れます', durationMs: 0 }
  }
  const source = repeatSource(input.source)
  if (typeof input.requestText !== 'string') {
    return { ok: false, protocol: '', status: null, responseText: '', error: 'リクエストが不正です', durationMs: 0 }
  }
  let wire: 'h1' | 'h2'
  try {
    wire = repeatWireVersion(input.requestText)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'リクエスト行が不正です'
    context.emit({ type: 'exchange', detail: exchangeError(id, '', requestUrl(target, input.requestText), message, started, source, input.requestText) })
    return { ok: false, protocol: '', status: null, responseText: '', error: message, durationMs: Date.now() - started }
  }
  const secure = target.protocol === 'https:'
  const port = Number(target.port || (secure ? 443 : 80))
  const host = target.hostname
  if (!secure && wire === 'h2') {
    const message = '平文では HTTP/2 を送れません'
    context.emit({ type: 'exchange', detail: exchangeError(id, requestMethod(input.requestText), requestUrl(target, input.requestText), message, started, source, input.requestText) })
    return { ok: false, protocol: '', status: null, responseText: '', error: message, durationMs: Date.now() - started }
  }
  try {
    const outcome = secure
      ? await repeatSecure(host, port, input.requestText, context.rejectUnauthorized, wire)
      : await repeatPlain(host, port, input.requestText)
    context.emit({
      type: 'exchange',
      detail: {
        id,
        source,
        method: requestMethod(input.requestText),
        url: requestUrl(target, input.requestText),
        status: outcome.status,
        length: outcome.length,
        durationMs: Date.now() - started,
        protocol: outcome.protocol,
        error: null,
        requestText: input.requestText,
        responseText: outcome.responseText,
        readOnly: false,
      },
    })
    return {
      ok: true,
      protocol: outcome.protocol,
      status: outcome.status,
      responseText: outcome.responseText,
      error: null,
      durationMs: Date.now() - started,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'repeat failed'
    context.emit({
      type: 'exchange',
      detail: exchangeError(id, requestMethod(input.requestText), requestUrl(target, input.requestText), message, started, source, input.requestText),
    })
    return { ok: false, protocol: '', status: null, responseText: '', error: message, durationMs: Date.now() - started }
  }
}

async function repeatPlain(host: string, port: number, requestText: string) {
  const socket = await openTcp(host, port)
  socket.setTimeout(REPEAT_IDLE_MS, () => socket.destroy(new Error('response timeout')))
  socket.write(messageFromEditor(requestText, 'request'))
  const queue = new ByteQueue(socket)
  try {
    return await readBufferedResponse(queue, requestMethod(requestText), 'HTTP/1.1')
  } finally {
    queue.detach()
    socket.end()
  }
}

async function repeatSecure(host: string, port: number, requestText: string, rejectUnauthorized: boolean, wire: 'h1' | 'h2') {
  // リクエスト行の版を優先する。相手が h2 に対応していても、HTTP/1.1 と書いてあれば 1.1 で送る。
  const socket = await openTls(host, port, rejectUnauthorized, wire === 'h2' ? ['h2'] : ['http/1.1'])
  socket.setTimeout(REPEAT_IDLE_MS, () => socket.destroy(new Error('response timeout')))
  try {
    if (wire === 'h2') {
      if (socket.alpnProtocol !== 'h2') throw new Error('相手は HTTP/2 を話しません')
      return await repeatHttp2(socket, host, port, requestText)
    }
    socket.write(messageFromEditor(requestText, 'request'))
    const queue = new ByteQueue(socket)
    try {
      return await readBufferedResponse(queue, requestMethod(requestText), 'HTTP/1.1')
    } finally {
      queue.detach()
    }
  } finally {
    socket.end()
  }
}

async function repeatHttp2(socket: tls.TLSSocket, host: string, port: number, requestText: string) {
  const client = http2.connect(`https://${host.includes(':') ? `[${host}]` : host}:${port}`, {
    createConnection: () => socket,
  })
  client.on('error', () => {})
  try {
    const headers = editorToHttp2Headers(requestText, 'request', 'https')
    const body = parseEditorMessage(requestText).body
    const req = client.request(headers)
    const pending = readHttp2Response(req)
    if (body.length === 0) req.end()
    else req.end(body)
    const result = await pending
    const status = Number(result.headers[':status'] ?? 0)
    const fields = fieldsFrom(result.headers)
    const decoded = decodeForDisplay(fields, result.body, false)
    const formatted = formatMessage(`HTTP/2 ${status} ${reasonPhrase(status)}`.trim(), fields, decoded.text, decoded.note)
    return { protocol: 'HTTP/2', status, responseText: formatted.text, length: result.body.length }
  } finally {
    client.close()
  }
}

function readHttp2Response(req: http2.ClientHttp2Stream): Promise<{ headers: IncomingHttpHeaders; body: Buffer }> {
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
      if (!headers) reject(new Error('missing response headers'))
      else resolve({ headers, body: Buffer.concat(chunks) })
    })
    req.on('error', reject)
  })
}

async function readBufferedResponse(queue: ByteQueue, method: string, protocol: string) {
  for (;;) {
    const head = await queue.readHeaderBlock()
    const parsed = parseHead(head)
    const status = splitStatusLine(parsed.startLine)
    if (status.status >= 100 && status.status < 200) continue
    const mode = responseBodyMode(parsed.headers, method, status.status)
    const body = await readBody(queue, mode, null, CAPTURE_LIMIT, BUFFER_LIMIT)
    const decoded = decodeForDisplay(parsed.headers, body.decoded, body.truncated)
    const formatted = formatMessage(
      `${status.version} ${status.status} ${status.reason || reasonPhrase(status.status)}`.trim(),
      parsed.headers,
      decoded.text,
      decoded.note,
    )
    return { protocol: status.version || protocol, status: status.status, responseText: formatted.text, length: body.total }
  }
}

function fieldsFrom(headers: IncomingHttpHeaders) {
  const fields: Array<{ name: string; value: string }> = []
  for (const [name, value] of Object.entries(headers)) {
    if (name.startsWith(':') || value === undefined) continue
    const values = Array.isArray(value) ? value : [value]
    for (const item of values) fields.push({ name, value: String(item) })
  }
  return fields
}

function stampHistory(event: ProxyEvent, history: ReturnType<typeof createHistoryGeneration>): ProxyEvent {
  if (event.type === 'exchange') return { ...event, generation: history.of(event.detail.id) }
  if (event.type === 'websocket') return { ...event, generation: history.of(event.exchangeId) }
  return event
}

function exchangeError(
  id: number,
  method: string,
  url: string,
  message: string,
  started: number,
  source: ExchangeDetail['source'] = 'proxy',
  requestText = '',
): ExchangeDetail {
  return {
    id,
    source,
    method,
    url,
    status: null,
    length: null,
    durationMs: Date.now() - started,
    protocol: '',
    error: message,
    requestText,
    responseText: '',
    readOnly: true,
  }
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
      resolve(socket)
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function repeatWireVersion(requestText: string): 'h1' | 'h2' {
  const version = splitRequestLine((requestText.split('\n', 1)[0] ?? '').trim()).version.toUpperCase()
  if (version === 'HTTP/2' || version === 'HTTP/2.0') return 'h2'
  if (version === 'HTTP/1.1' || version === 'HTTP/1.0') return 'h1'
  throw new Error('HTTP/1.0、HTTP/1.1、HTTP/2 だけ送れます')
}

function openTls(host: string, port: number, rejectUnauthorized: boolean, alpn: string[] = ['h2', 'http/1.1']): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const options: tls.ConnectionOptions = {
      host,
      port,
      ALPNProtocols: alpn,
      rejectUnauthorized,
    }
    if (!net.isIP(host)) options.servername = host
    const socket = tls.connect(options)
    socket.setNoDelay(true)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`upstream TLS timeout ${host}:${port}`))
    }, 15000)
    socket.once('secureConnect', () => {
      clearTimeout(timer)
      socket.setTimeout(0)
      resolve(socket)
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function acceptTls(socket: net.Socket, secureContext: tls.SecureContext, alpn: string): Promise<tls.TLSSocket> {
  const tlsSocket = new tls.TLSSocket(socket, {
    isServer: true,
    secureContext,
    ALPNProtocols: [alpn],
  })
  tlsSocket.setNoDelay(true)
  tlsSocket.on('error', () => {})
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      tlsSocket.destroy()
      reject(new Error('client TLS timeout'))
    }, 15000)
    tlsSocket.once('secure', () => {
      clearTimeout(timer)
      resolve(tlsSocket)
    })
    tlsSocket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function listen(server: net.Server, host: string, preferred: number): Promise<number> {
  if (preferred === 0) return tryPorts(server, host, [0])
  const ports: number[] = []
  for (let port = preferred; ports.length < 11 && port <= 65535; port += 1) ports.push(port)
  return tryPorts(server, host, ports)
}

async function tryPorts(server: net.Server, host: string, ports: number[]): Promise<number> {
  let lastError: unknown
  for (const port of ports) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          server.off('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, host)
      })
      const address = server.address()
      return address && typeof address === 'object' ? address.port : port
    } catch (error) {
      lastError = error
      const code = typeof error === 'object' && error && 'code' in error ? error.code : ''
      if (code !== 'EADDRINUSE') throw error
    }
  }
  throw lastError instanceof Error ? lastError : new Error('no free port')
}
