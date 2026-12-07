import zlib from 'node:zlib'
import type { ByteQueue } from './queue.js'

export type HeaderField = { name: string; value: string }

export type BodyMode =
  | { type: 'empty' }
  | { type: 'length'; length: number }
  | { type: 'chunked' }
  | { type: 'close' }

export type BodyResult = {
  decoded: Buffer
  total: number
  truncated: boolean
  raw: Buffer | null
  /** 上限を超えたので、残りはキューに残している。 */
  overflow: boolean
}

export const CAPTURE_LIMIT = 512 * 1024
export const BUFFER_LIMIT = 8 * 1024 * 1024
const TEXT_LIMIT = CAPTURE_LIMIT

export function headerValue(headers: HeaderField[], name: string): string | undefined {
  const found = headers.find((header) => header.name.toLowerCase() === name.toLowerCase())
  return found?.value
}

export function parseHead(head: Buffer): { startLine: string; headers: HeaderField[] } {
  const lines = head.toString('latin1').split('\r\n')
  const startLine = lines[0] ?? ''
  const headers: HeaderField[] = []
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line) continue
    if (line.startsWith(' ') || line.startsWith('\t')) {
      const previous = headers[headers.length - 1]
      if (!previous) throw new Error('invalid header continuation')
      previous.value += ' ' + line.trim()
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0) throw new Error(`invalid header: ${line}`)
    const name = line.slice(0, colon)
    if (/[\s]/.test(name)) throw new Error(`invalid header name: ${name}`)
    let value = line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    headers.push({ name, value })
  }
  return { startLine, headers }
}

export function splitRequestLine(line: string): { method: string; target: string; version: string } {
  const first = line.indexOf(' ')
  const last = line.lastIndexOf(' ')
  if (first <= 0 || last <= first) throw new Error(`bad request line: ${line}`)
  return {
    method: line.slice(0, first),
    target: line.slice(first + 1, last),
    version: line.slice(last + 1).trim(),
  }
}

export function splitStatusLine(line: string): { version: string; status: number; reason: string } {
  const match = /^(\S+)\s+(\d{3})(?:\s(.*))?$/.exec(line)
  if (!match) throw new Error(`bad status line: ${line}`)
  return { version: match[1], status: Number(match[2]), reason: match[3] ?? '' }
}

export function parseConnectAuthority(target: string): { host: string; port: number } {
  if (target.startsWith('[')) {
    const end = target.indexOf(']')
    if (end <= 1) throw new Error('bad connect target')
    const host = target.slice(1, end)
    const port = Number(target.slice(end + 2) || '443')
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('bad connect port')
    return { host, port }
  }
  const index = target.lastIndexOf(':')
  if (index <= 0) return { host: target, port: 443 }
  const host = target.slice(0, index)
  const port = Number(target.slice(index + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('bad connect target')
  return { host, port }
}

export function describeRequest(
  target: string,
  headers: HeaderField[],
  tls: boolean,
  fallbackHost: string,
  fallbackPort: number,
): { host: string; port: number; path: string; url: string } {
  if (target.startsWith('http://') || target.startsWith('https://')) {
    const url = new URL(target)
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
    const path = `${url.pathname}${url.search}` || '/'
    return { host: url.hostname, port, path, url: url.toString() }
  }
  const hostHeader = headerValue(headers, 'host') ?? fallbackHost
  const { host, port } = splitHost(hostHeader, fallbackPort)
  const scheme = tls ? 'https' : 'http'
  const defaultPort = tls ? 443 : 80
  const suffix = port === defaultPort ? '' : `:${port}`
  const path = target || '/'
  return { host, port, path, url: `${scheme}://${host}${suffix}${path}` }
}

function splitHost(value: string, fallbackPort: number): { host: string; port: number } {
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    const host = value.slice(1, end)
    const port = Number(value.slice(end + 2) || fallbackPort)
    return { host, port }
  }
  const index = value.lastIndexOf(':')
  if (index > 0 && /^\d+$/.test(value.slice(index + 1))) {
    return { host: value.slice(0, index), port: Number(value.slice(index + 1)) }
  }
  return { host: value, port: fallbackPort }
}

function allValues(headers: HeaderField[], name: string): string[] {
  return headers.filter((header) => header.name.toLowerCase() === name).map((header) => header.value)
}

// Transfer-Encoding は最後のトークンが chunked のときだけ chunked とみなす。
// chunked が途中にある、複数ヘッダにまたがるなど曖昧なものは拒否する(request smuggling 対策)。
function isChunked(headers: HeaderField[]): boolean {
  const values = allValues(headers, 'transfer-encoding')
  if (values.length === 0) return false
  const tokens = values.flatMap((value) => value.split(',')).map((token) => token.trim().toLowerCase()).filter(Boolean)
  const index = tokens.indexOf('chunked')
  if (index === -1) {
    if (tokens.length > 0 && tokens.every((token) => token === 'identity')) return false
    throw new Error('unsupported transfer-encoding')
  }
  if (index !== tokens.length - 1 || tokens.lastIndexOf('chunked') !== index) throw new Error('ambiguous transfer-encoding')
  return true
}

// Content-Length が複数あるときは、すべて同じ数字のときだけ受け付ける。
function declaredLength(headers: HeaderField[]): number | null {
  const values = allValues(headers, 'content-length').flatMap((value) => value.split(',')).map((value) => value.trim())
  if (values.length === 0) return null
  if (!values.every((value) => /^\d+$/.test(value)) || new Set(values).size !== 1) throw new Error('bad content-length')
  const length = Number(values[0])
  if (!Number.isSafeInteger(length)) throw new Error('bad content-length')
  return length
}

export function requestBodyMode(headers: HeaderField[]): BodyMode {
  const length = declaredLength(headers)
  if (isChunked(headers)) {
    if (length !== null) throw new Error('both transfer-encoding and content-length')
    return { type: 'chunked' }
  }
  if (length !== null) return { type: 'length', length }
  return { type: 'empty' }
}

export function responseBodyMode(headers: HeaderField[], method: string, status: number): BodyMode {
  if (method.toUpperCase() === 'HEAD' || status === 204 || status === 304 || (status >= 100 && status < 200)) {
    return { type: 'empty' }
  }
  // 検査では曖昧な応答自体を見たいので、併存していても Transfer-Encoding を優先して残す。
  if (isChunked(headers)) return { type: 'chunked' }
  const length = declaredLength(headers)
  if (length !== null) return { type: 'length', length }
  return { type: 'close' }
}

// permessage-deflate を交渉させない。圧縮されたフレームは文脈を引き継ぐので、1 件ずつでは読めない。
// 検査用なので、中身が見えることを優先して拡張の申し出は外して送る。
export function dropWebSocketExtensions(head: Buffer): Buffer {
  const parsed = parseHead(head)
  const headers = parsed.headers.filter((header) => header.name.toLowerCase() !== 'sec-websocket-extensions')
  if (headers.length === parsed.headers.length) return head
  return Buffer.from(serializeHead(parsed.startLine, headers), 'latin1')
}

export function forwardHead(head: Buffer): Buffer {
  const parsed = parseHead(head)
  const request = splitRequestLine(parsed.startLine)
  let path = request.target
  let changed = false
  if (path.startsWith('http://') || path.startsWith('https://')) {
    const url = new URL(path)
    path = `${url.pathname}${url.search}` || '/'
    changed = true
  }
  const headers = parsed.headers.filter((header) => {
    const name = header.name.toLowerCase()
    if (name === 'proxy-connection' || name === 'proxy-authorization') {
      changed = true
      return false
    }
    if (name === 'expect' && header.value.toLowerCase().includes('100-continue')) {
      changed = true
      return false
    }
    return true
  })
  if (!changed) return head
  return Buffer.from(serializeHead(`${request.method} ${path} ${request.version}`, headers), 'latin1')
}

export function serializeHead(startLine: string, headers: HeaderField[]): string {
  return [startLine, ...headers.map((header) => `${header.name}: ${header.value}`)].join('\r\n')
}

export function wantsClose(headers: HeaderField[], version: string): boolean {
  const connection = headerValue(headers, 'connection')?.toLowerCase() ?? ''
  if (connection.split(',').some((token) => token.trim() === 'close')) return true
  if (version.endsWith('1.0') && !connection.includes('keep-alive')) return true
  return false
}

export async function readBody(
  queue: ByteQueue,
  mode: BodyMode,
  onRaw: ((chunk: Buffer) => void) | null,
  captureLimit: number,
  hardLimit: number,
): Promise<BodyResult> {
  if (mode.type === 'empty') return { decoded: Buffer.alloc(0), total: 0, truncated: false, raw: onRaw ? null : Buffer.alloc(0), overflow: false }
  if (mode.type === 'length') return readLength(queue, mode.length, onRaw, captureLimit, hardLimit)
  if (mode.type === 'chunked') return readChunked(queue, onRaw, captureLimit, hardLimit)
  return readUntilClose(queue, onRaw, captureLimit, hardLimit)
}

async function readLength(
  queue: ByteQueue,
  length: number,
  onRaw: ((chunk: Buffer) => void) | null,
  captureLimit: number,
  hardLimit: number,
): Promise<BodyResult> {
  if (length > hardLimit) throw new Error('body too large')
  const rawChunks: Buffer[] = []
  const captured: Buffer[] = []
  let remaining = length
  let stored = 0
  while (remaining > 0) {
    const chunk = await queue.readExact(Math.min(remaining, 64 * 1024))
    onRaw?.(chunk)
    if (!onRaw) rawChunks.push(chunk)
    if (stored < captureLimit) {
      const slice = chunk.subarray(0, captureLimit - stored)
      captured.push(Buffer.from(slice))
      stored += slice.length
    }
    remaining -= chunk.length
  }
  return {
    decoded: Buffer.concat(captured),
    total: length,
    truncated: length > stored,
    raw: onRaw ? null : Buffer.concat(rawChunks),
    overflow: false,
  }
}

async function readChunked(
  queue: ByteQueue,
  onRaw: ((chunk: Buffer) => void) | null,
  captureLimit: number,
  hardLimit: number,
): Promise<BodyResult> {
  const rawChunks: Buffer[] = []
  const captured: Buffer[] = []
  let total = 0
  let stored = 0
  const emit = (chunk: Buffer) => {
    onRaw?.(chunk)
    if (!onRaw) rawChunks.push(chunk)
  }
  const finish = (overflow: boolean): BodyResult => ({
    decoded: Buffer.concat(captured),
    total,
    truncated: overflow || total > stored,
    raw: onRaw ? null : Buffer.concat(rawChunks),
    overflow,
  })
  for (;;) {
    const line = await queue.readLine()
    const size = Number.parseInt(line.toString('latin1').split(';')[0]?.trim() || '', 16)
    if (!Number.isFinite(size) || size < 0) throw new Error('bad chunk size')
    if (size !== 0 && total + size > hardLimit) {
      queue.unread(Buffer.concat([line, Buffer.from('\r\n')]))
      return finish(true)
    }
    emit(Buffer.concat([line, Buffer.from('\r\n')]))
    if (size === 0) {
      for (;;) {
        const trailer = await queue.readLine()
        emit(Buffer.concat([trailer, Buffer.from('\r\n')]))
        if (trailer.length === 0) break
      }
      break
    }
    const data = await queue.readExact(size)
    const crlf = await queue.readExact(2)
    emit(data)
    emit(crlf)
    total += size
    if (stored < captureLimit) {
      const slice = data.subarray(0, captureLimit - stored)
      captured.push(Buffer.from(slice))
      stored += slice.length
    }
  }
  return finish(false)
}

async function readUntilClose(
  queue: ByteQueue,
  onRaw: ((chunk: Buffer) => void) | null,
  captureLimit: number,
  hardLimit: number,
): Promise<BodyResult> {
  const rawChunks: Buffer[] = []
  const captured: Buffer[] = []
  let total = 0
  let stored = 0
  for (;;) {
    const chunk = await queue.readSome(64 * 1024)
    if (!chunk) break
    if (total + chunk.length > hardLimit) {
      queue.unread(chunk)
      return {
        decoded: Buffer.concat(captured),
        total,
        truncated: true,
        raw: onRaw ? null : Buffer.concat(rawChunks),
        overflow: true,
      }
    }
    onRaw?.(chunk)
    if (!onRaw) rawChunks.push(chunk)
    total += chunk.length
    if (stored < captureLimit) {
      const slice = chunk.subarray(0, captureLimit - stored)
      captured.push(Buffer.from(slice))
      stored += slice.length
    }
  }
  return {
    decoded: Buffer.concat(captured),
    total,
    truncated: total > stored,
    raw: onRaw ? null : Buffer.concat(rawChunks),
    overflow: false,
  }
}

export function isUtf8Text(body: Buffer): boolean {
  if (body.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(body)
    return true
  } catch {
    return false
  }
}

export function decodeForDisplay(headers: HeaderField[], body: Buffer, truncated: boolean): { text: string | null; note: string | null } {
  if (truncated) return { text: null, note: `[body truncated — ${body.length} bytes captured. Forward sends the original body]` }
  let decoded = body
  const encoding = headerValue(headers, 'content-encoding')?.trim().toLowerCase()
  if (encoding && encoding !== 'identity') {
    // 圧縮爆弾対策: 展開後のサイズに上限を設け、超えたら展開しない。
    const limit = { maxOutputLength: TEXT_LIMIT }
    try {
      if (encoding === 'gzip' || encoding === 'x-gzip') decoded = zlib.gunzipSync(body, limit)
      else if (encoding === 'deflate') decoded = inflateEither(body, limit)
      else if (encoding === 'br') decoded = zlib.brotliDecompressSync(body, limit)
      else if (encoding === 'zstd') decoded = zlib.zstdDecompressSync(body, limit)
      else return { text: null, note: `[unsupported content-encoding: ${encoding}]` }
    } catch (error) {
      if (error instanceof RangeError || (error as { code?: string } | null)?.code === 'ERR_BUFFER_TOO_LARGE') {
        return { text: null, note: `[${encoding} body expands beyond ${TEXT_LIMIT} bytes and was not decoded]` }
      }
      return { text: null, note: `[failed to decode ${encoding} body]` }
    }
  }
  if (decoded.length > TEXT_LIMIT) {
    return { text: null, note: `[body is ${decoded.length} bytes and was not loaded into the editor]` }
  }
  if (!isUtf8Text(decoded)) return { text: null, note: `[binary body, ${decoded.length} bytes]` }
  return { text: decoded.toString('utf8'), note: null }
}

function inflateEither(body: Buffer, options: zlib.ZlibOptions): Buffer {
  try {
    return zlib.inflateSync(body, options)
  } catch (error) {
    if (error instanceof RangeError || (error as { code?: string } | null)?.code === 'ERR_BUFFER_TOO_LARGE') throw error
    return zlib.inflateRawSync(body, options)
  }
}

export function formatMessage(startLine: string, headers: HeaderField[], bodyText: string | null, note: string | null): { text: string; readOnly: boolean } {
  const lines = [startLine, ...headers.map((header) => `${header.name}: ${header.value}`)]
  if (note) return { text: `${lines.join('\n')}\n\n${note}`, readOnly: true }
  if (!bodyText) return { text: `${lines.join('\n')}\n\n`, readOnly: false }
  return { text: `${lines.join('\n')}\n\n${bodyText}`, readOnly: false }
}

export function parseEditorMessage(text: string): { startLine: string; headers: HeaderField[]; body: Buffer } {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const splitAt = normalized.indexOf('\n\n')
  const head = splitAt === -1 ? normalized : normalized.slice(0, splitAt)
  const bodyText = splitAt === -1 ? '' : normalized.slice(splitAt + 2)
  const lines = head.split('\n')
  const startLine = lines[0] ?? ''
  const headers: HeaderField[] = []
  for (const line of lines.slice(1)) {
    if (!line) continue
    if (line.startsWith(' ') || line.startsWith('\t')) {
      const previous = headers[headers.length - 1]
      if (previous) previous.value += ' ' + line.trim()
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim()
    let value = line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (name) headers.push({ name, value })
  }
  return { startLine, headers, body: Buffer.from(bodyText, 'utf8') }
}

export function messageFromEditor(text: string, kind: 'request' | 'response'): Buffer {
  const message = parseEditorMessage(text)
  const headers = message.headers.filter((header) => {
    const name = header.name.toLowerCase()
    return name !== 'content-length' && name !== 'transfer-encoding' && name !== 'content-encoding'
  })
  headers.push({ name: 'Content-Length', value: String(message.body.length) })
  const startLine = message.startLine.trim()
  if (!startLine) throw new Error(kind === 'request' ? 'missing request line' : 'missing status line')
  return Buffer.concat([
    Buffer.from(`${serializeHead(startLine, headers)}\r\n\r\n`, 'latin1'),
    message.body,
  ])
}

export function editorToHttp2Headers(
  text: string,
  kind: 'request' | 'response',
  scheme: 'http' | 'https',
): Record<string, string | string[]> {
  const message = parseEditorMessage(text)
  if (kind === 'response') {
    const status = splitStatusLine(message.startLine)
    return fieldsToHttp2({ ':status': String(status.status) }, message.headers, message.body, false)
  }
  const request = splitRequestLine(message.startLine)
  let authority = ''
  const headers = message.headers.filter((header) => {
    if (header.name.toLowerCase() === 'host') {
      authority = header.value
      return false
    }
    return true
  })
  if (!authority) throw new Error('Host header is required')
  return fieldsToHttp2(
    {
      ':method': request.method,
      ':path': request.target || '/',
      ':scheme': scheme,
      ':authority': authority,
    },
    headers,
    message.body,
    true,
  )
}

function fieldsToHttp2(
  base: Record<string, string>,
  headers: HeaderField[],
  body: Buffer,
  isRequest: boolean,
): Record<string, string | string[]> {
  const grouped = new Map<string, string[]>()
  for (const header of headers) {
    const name = header.name.toLowerCase()
    if (['connection', 'transfer-encoding', 'keep-alive', 'proxy-connection', 'upgrade', 'content-length', 'content-encoding'].includes(name)) {
      continue
    }
    const values = grouped.get(name) ?? []
    values.push(header.value)
    grouped.set(name, values)
  }
  const result: Record<string, string | string[]> = { ...base }
  for (const [name, values] of grouped) result[name] = values.length === 1 ? values[0] : values
  if (isRequest && body.length > 0) result['content-length'] = String(body.length)
  if (!isRequest) result['content-length'] = String(body.length)
  return result
}

// 本文の置換をかけてよい種類か。SSE やバイナリは溜めずに素通しする。
export function isRewritableContentType(contentType: string | undefined): boolean {
  if (!contentType) return true
  const value = contentType.toLowerCase()
  if (value.includes('event-stream')) return false
  return value.startsWith('text/') || /json|xml|javascript|ecmascript|x-www-form-urlencoded|html/.test(value)
}

export function expectsContinue(headers: HeaderField[]): boolean {
  return (headerValue(headers, 'expect') ?? '').toLowerCase().includes('100-continue')
}

export function reasonPhrase(status: number): string {
  const phrases: Record<number, string> = {
    200: 'OK',
    201: 'Created',
    204: 'No Content',
    301: 'Moved Permanently',
    302: 'Found',
    304: 'Not Modified',
    400: 'Bad Request',
    401: 'Unauthorized',
    403: 'Forbidden',
    404: 'Not Found',
    500: 'Internal Server Error',
    502: 'Bad Gateway',
  }
  return phrases[status] ?? ''
}

export function writeSimpleResponse(status: number, reason: string, message: string): Buffer {
  const body = Buffer.from(message)
  const head = `HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`
  return Buffer.concat([Buffer.from(head), body])
}
