import type { ExchangeDetail, PassiveFinding } from '../../shared/types.js'
import { findingHost } from './group.js'

type HeaderHit = Omit<PassiveFinding, 'id'>

// HTML の応答に無いと、クリックジャッキングや型の取り違えに使われやすいヘッダ。
const DOCUMENT_TYPES = new Set(['text/html', 'application/xhtml+xml'])

export function scanHeaders(detail: ExchangeDetail): HeaderHit[] {
  if (detail.protocol === 'WebSocket') return []
  const hits: HeaderHit[] = []
  const host = findingHost(detail.url)
  const https = isHttps(detail.url)
  const request = headerBlock(detail.requestText)
  const response = headerBlock(detail.responseText)
  const status = statusCode(response.start)
  if (!https) {
    evidence(hits, detail, 'request', request.headers, 'authorization', '平文の Authorization', `${host}|cleartext-authorization`)
    evidence(hits, detail, 'request', request.headers, 'cookie', '平文の Cookie', `${host}|cleartext-cookie`)
  }
  if (status === 101 || status === null) return hits
  for (const cookie of response.headers.filter((header) => header.name.toLowerCase() === 'set-cookie')) {
    cookieIssues(hits, detail, host, https, cookie.value)
  }
  versionHeader(hits, detail, host, response.headers, 'server', 'Server ヘッダにバージョン')
  presentHeader(hits, detail, host, response.headers, 'x-powered-by', 'X-Powered-By')
  presentHeader(hits, detail, host, response.headers, 'x-aspnet-version', 'X-AspNet-Version')
  presentHeader(hits, detail, host, response.headers, 'x-aspnetmvc-version', 'X-AspNetMvc-Version')
  corsIssues(hits, detail, host, response.headers)
  if (response.headers.some((header) => header.name.toLowerCase() === 'set-cookie') && !cacheNoStore(response.headers)) {
    push(hits, detail, 'response', 'Set-Cookie がある応答がキャッシュされうる', 'Cache-Control: no-store がありません', response.start, `${host}|cookie-cache`)
  }
  if (status < 200 || status >= 300 || !DOCUMENT_TYPES.has(mediaType(response.headers))) return hits
  documentIssues(hits, detail, host, https, response)
  return hits
}

function documentIssues(hits: HeaderHit[], detail: ExchangeDetail, host: string, https: boolean, response: { start: string; headers: Header[] }): void {
  const hsts = values(response.headers, 'strict-transport-security')
  if (https && hsts.length === 0) {
    push(hits, detail, 'response', 'Strict-Transport-Security がない', 'Strict-Transport-Security がありません', response.start, `${host}|hsts-missing`)
  }
  if (hsts.some((value) => !/max-age\s*=\s*[1-9]\d*/i.test(value))) {
    push(hits, detail, 'response', 'HSTS の max-age が無効', hsts[0] ?? 'Strict-Transport-Security', response.start, `${host}|hsts-max-age`)
  }
  const nosniff = values(response.headers, 'x-content-type-options').some((value) => value.toLowerCase() === 'nosniff')
  if (!nosniff) {
    push(hits, detail, 'response', 'X-Content-Type-Options: nosniff がない', 'X-Content-Type-Options: nosniff がありません', response.start, `${host}|nosniff`)
  }
  if (!frameProtected(response.headers)) {
    push(hits, detail, 'response', 'クリックジャッキング対策がない', 'X-Frame-Options も frame-ancestors もありません', response.start, `${host}|clickjacking`)
  }
  if (values(response.headers, 'content-security-policy').length === 0) {
    push(hits, detail, 'response', 'Content-Security-Policy がない', 'Content-Security-Policy がありません', response.start, `${host}|csp`)
  }
  const referrer = values(response.headers, 'referrer-policy')
  if (referrer.length === 0) {
    push(hits, detail, 'response', 'Referrer-Policy がない', 'Referrer-Policy がありません', response.start, `${host}|referrer-missing`)
  } else if (referrer.some((value) => /(?:^|,)\s*(?:unsafe-url|no-referrer-when-downgrade)\s*(?:,|$)/i.test(value))) {
    push(hits, detail, 'response', 'Referrer-Policy が弱い', referrer.join(', '), response.start, `${host}|referrer-weak`)
  }
}

function cookieIssues(hits: HeaderHit[], detail: ExchangeDetail, host: string, https: boolean, value: string): void {
  const name = cookieName(value)
  const secure = hasAttr(value, 'secure')
  const httpOnly = hasAttr(value, 'httponly')
  const sameSite = attrValue(value, 'samesite')
  if (https && !secure) push(hits, detail, 'response', 'Secure のない Cookie', value, value, `${host}|cookie-secure|${name}`)
  if (!httpOnly) push(hits, detail, 'response', 'HttpOnly のない Cookie', value, value, `${host}|cookie-httponly|${name}`)
  if (sameSite === 'none' && !secure) push(hits, detail, 'response', 'SameSite=None で Secure のない Cookie', value, value, `${host}|cookie-samesite|${name}`)
}

function corsIssues(hits: HeaderHit[], detail: ExchangeDetail, host: string, headers: Header[]): void {
  const origin = values(headers, 'access-control-allow-origin')
  const credentials = values(headers, 'access-control-allow-credentials').some((value) => value.toLowerCase() === 'true')
  if (origin.some((value) => value.trim() === '*') && credentials) {
    push(hits, detail, 'response', 'CORS が任意オリジンに資格情報を許可', 'Access-Control-Allow-Origin: *', 'Access-Control-Allow-Credentials: true', `${host}|cors-star-credentials`)
  }
  if (origin.some((value) => value.trim().toLowerCase() === 'null')) {
    push(hits, detail, 'response', 'CORS が null オリジンを許可', 'Access-Control-Allow-Origin: null', 'Access-Control-Allow-Origin: null', `${host}|cors-null`)
  }
}

function evidence(hits: HeaderHit[], detail: ExchangeDetail, side: 'request' | 'response', headers: Header[], name: string, title: string, dedupeKey: string): void {
  const header = headers.find((item) => item.name.toLowerCase() === name)
  if (!header) return
  const line = `${header.name}: ${header.value}`
  push(hits, detail, side, title, line, line, dedupeKey)
}

function versionHeader(hits: HeaderHit[], detail: ExchangeDetail, host: string, headers: Header[], name: string, title: string): void {
  const header = headers.find((item) => item.name.toLowerCase() === name)
  if (!header || !/[A-Za-z][A-Za-z0-9._-]*\/\d/.test(header.value)) return
  const line = `${header.name}: ${header.value}`
  push(hits, detail, 'response', title, line, line, `${host}|${name}|${header.value}`)
}

function presentHeader(hits: HeaderHit[], detail: ExchangeDetail, host: string, headers: Header[], name: string, title: string): void {
  const header = headers.find((item) => item.name.toLowerCase() === name)
  if (!header || !header.value.trim()) return
  const line = `${header.name}: ${header.value}`
  push(hits, detail, 'response', title, line, line, `${host}|${name}|${header.value}`)
}

function frameProtected(headers: Header[]): boolean {
  if (values(headers, 'x-frame-options').some((value) => /^(?:deny|sameorigin)$/i.test(value.trim()))) return true
  return values(headers, 'content-security-policy').some((value) => {
    const ancestors = /(?:^|;)\s*frame-ancestors\s+([^;]+)/i.exec(value)?.[1]?.trim()
    return Boolean(ancestors && ancestors !== '*')
  })
}

function cacheNoStore(headers: Header[]): boolean {
  return values(headers, 'cache-control').some((value) => /(?:^|,)\s*no-store\s*(?:,|$)/i.test(value))
}

function push(hits: HeaderHit[], detail: ExchangeDetail, side: 'request' | 'response', name: string, match: string, snippet: string, dedupeKey: string): void {
  hits.push({
    exchangeId: detail.id,
    url: detail.url,
    method: detail.method,
    side,
    name,
    match: match.slice(0, 180),
    snippet: snippet.replace(/\s+/g, ' ').slice(0, 240),
    dedupeKey,
  })
}

type Header = { name: string; value: string }

function headerBlock(text: string): { start: string; headers: Header[] } {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const splitAt = normalized.indexOf('\n\n')
  const head = splitAt === -1 ? normalized : normalized.slice(0, splitAt)
  const lines = head.split('\n')
  const headers: Header[] = []
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    headers.push({ name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() })
  }
  return { start: lines[0] ?? '', headers }
}

function values(headers: Header[], name: string): string[] {
  return headers.filter((header) => header.name.toLowerCase() === name).map((header) => header.value)
}

function mediaType(headers: Header[]): string {
  return (values(headers, 'content-type')[0] ?? '').split(';')[0].trim().toLowerCase()
}

function statusCode(start: string): number | null {
  const match = /^HTTP\/\d+(?:\.\d+)?\s+(\d{3})\b/i.exec(start.trim())
  return match ? Number(match[1]) : null
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:'
  } catch {
    return false
  }
}

function cookieName(value: string): string {
  const name = value.split('=')[0]?.split(';')[0]?.trim()
  return name || '(無名)'
}

function hasAttr(value: string, attr: string): boolean {
  return value
    .split(';')
    .slice(1)
    .some((part) => {
      const token = part.trim().toLowerCase()
      return token === attr || token.startsWith(`${attr}=`)
    })
}

function attrValue(value: string, attr: string): string {
  const part = value
    .split(';')
    .slice(1)
    .map((item) => item.trim())
    .find((item) => item.toLowerCase().startsWith(`${attr}=`))
  return part?.slice(part.indexOf('=') + 1).trim().toLowerCase() ?? ''
}
