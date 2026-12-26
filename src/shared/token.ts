import { replaceHeaders, requestAs } from './access.js'
import { convert, toBytes, toText, type DecoderKind } from './decoder.js'
import { hiddenBody, splitEditorMessage, type HeaderField } from './editor-message.js'

// リクエストのこの部分に、送る直前に取り直したトークンを入れる。テンプレートの記法を試す文字列とは重ならない名前にする。
export const TOKEN_MARK = '{{csrf-token}}'

// pattern は、kind が name なら項目の名前、regex なら正規表現。candidates は、応答で見つけた名前の候補。
export type TokenSource = { url: string; requestText: string; kind: 'name' | 'regex'; pattern: string; cookies: boolean; candidates: string[] }

export type TokenTest = { ok: true; value: string; candidates: string[] } | { ok: false; error: string; candidates: string[] }

export type Extracted = { ok: true; value: string } | { ok: false; error: string }

export const EMPTY_TOKEN: TokenSource = { url: '', requestText: '', kind: 'name', pattern: '', cookies: true, candidates: [] }

const VALUE_LIMIT = 8192
const CANDIDATE_LIMIT = 10
const LIKELY = /csrf|xsrf|authenticity|requestverification/i
const POSSIBLE = /csrf|xsrf|authenticity|requestverification|token|nonce/i
// リクエスト側で、名前だけからトークンと分かるもの。
const TOKEN_PARAM = /csrf|xsrf|authenticity_token|requestverificationtoken|^_token$/i

export function readTokenSource(value: unknown): TokenSource | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  if (typeof row.url !== 'string' || typeof row.requestText !== 'string' || typeof row.pattern !== 'string') return null
  return {
    url: row.url,
    requestText: row.requestText,
    kind: row.kind === 'regex' ? 'regex' : 'name',
    pattern: row.pattern,
    cookies: row.cookies !== false,
    candidates: Array.isArray(row.candidates) ? row.candidates.filter((name) => typeof name === 'string').slice(0, CANDIDATE_LIMIT) : [],
  }
}

// 足りないものがあれば、その説明を返す。
export function tokenProblem(source: TokenSource | null): string | null {
  if (!source?.url.trim() || !source.requestText.trim()) return 'トークンの取得元がありません。CSRF token で設定してください'
  if (!source.pattern.trim()) return 'トークンの名前か正規表現がありません。CSRF token で設定してください'
  if (source.requestText.includes(TOKEN_MARK)) return `取得元のリクエストに ${TOKEN_MARK} は使えません`
  if (source.kind === 'regex') {
    try {
      new RegExp(source.pattern, 'm')
    } catch {
      return 'トークンの正規表現が正しくありません'
    }
  }
  return null
}

export function extractToken(responseText: string, source: Pick<TokenSource, 'kind' | 'pattern'>): Extracted {
  const { headers, bodyText } = splitEditorMessage(responseText)
  const value = source.kind === 'regex' ? byRegex(responseText.replace(/\r\n?/g, '\n'), headers, source.pattern) : byName(headers, bodyText, source.pattern.trim())
  if (!value) return { ok: false, error: hiddenBody(bodyText) ? '取得元の本文を文字として読めません' : '取得元の応答にトークンが見つかりません' }
  if (value.length > VALUE_LIMIT) return { ok: false, error: `見つかった値が長すぎます (${value.length} 文字)` }
  // 応答の値で、送るリクエストにヘッダを足されないようにする。
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(value)) return { ok: false, error: '見つかった値に改行などの制御文字があるので使いません' }
  return { ok: true, value }
}

export function findTokenNames(responseText: string): string[] {
  const { headers, bodyText } = splitEditorMessage(responseText)
  const names = [
    ...tagFields(bodyText).map((field) => field.name),
    // 長い単語を何度も読み直さないように、名前の長さを限る。
    ...[...bodyText.matchAll(/(?<![\w$-])["']?([\w$-]{1,100})["']?\s*[:=]\s*["'](?=[^"'\s])/g)].map((match) => match[1]!),
    ...headers.filter((header) => header.name.toLowerCase() !== 'set-cookie').map((header) => header.name),
    ...setCookies(headers).map((cookie) => cookie.name),
  ]
  const found = [...new Set(names)].filter((name) => POSSIBLE.test(name) && byName(headers, bodyText, name))
  return [...found.filter((name) => LIKELY.test(name)), ...found.filter((name) => !LIKELY.test(name))].slice(0, CANDIDATE_LIMIT)
}

// 取得元へ送るリクエスト。同じオリジンなら、これから送るリクエストと同じ利用者として取りに行く。
export function tokenRequest(source: TokenSource, target: { url: string; requestText: string }): string {
  if (!sharesCookies(source, target.url)) return requestAs(source.requestText, new Set(), [])
  const cookies = cookieText(splitEditorMessage(target.requestText).headers)
  return requestAs(source.requestText, new Set(['cookie']), cookies ? [{ name: 'Cookie', value: cookies }] : [])
}

export function insertToken(source: TokenSource, target: { url: string; requestText: string }, token: string, responseText: string): string {
  const text = target.requestText.replace(/\r\n?/g, '\n')
  const filled = fill(text, token)
  return sharesCookies(source, target.url) ? withCookies(filled, setCookies(splitEditorMessage(responseText).headers)) : filled
}

// 選んだ部分か、トークンらしい項目の値を、差し込む位置にする。
export function placeToken(requestText: string, selection: { start: number; end: number } | null, name: string): { text: string; names: string[] } | null {
  if (selection && selection.end > selection.start) {
    return { text: requestText.slice(0, selection.start) + TOKEN_MARK + requestText.slice(selection.end), names: ['選んだ部分'] }
  }
  const fields = requestFields(requestText)
  const exact = fields.filter((field) => name && field.name.toLowerCase() === name.toLowerCase())
  const chosen = exact.length > 0 ? exact : fields.filter((field) => TOKEN_PARAM.test(field.name))
  if (chosen.length === 0) return null
  let text = requestText
  for (const field of [...chosen].sort((a, b) => b.start - a.start)) text = text.slice(0, field.start) + TOKEN_MARK + text.slice(field.end)
  return { text, names: [...new Set(chosen.map((field) => field.name))] }
}

type Cookie = { name: string; value: string; expired: boolean }

function byRegex(text: string, headers: HeaderField[], pattern: string): string | null {
  const found = new RegExp(pattern, 'm').exec(text)
  if (!found) return null
  const value = found.length > 1 ? (found[1] ?? '') : found[0]
  const bodyAt = text.indexOf('\n\n')
  if (bodyAt < 0 || found.index < bodyAt) return value
  const type = headers.find((header) => header.name.toLowerCase() === 'content-type')?.value ?? ''
  return /html|xml/i.test(type) ? decoded('html-decode', value) : /json|javascript/i.test(type) ? decoded('escape-decode', value) : value
}

function byName(headers: HeaderField[], body: string, name: string): string | null {
  if (!name) return null
  const field = tagFields(body).find((item) => item.name === name && item.value)
  if (field) return field.value
  // JSON、スクリプトの代入、data-csrf="…" のような属性。
  const string = `"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"|'([^'\\\\]*(?:\\\\.[^'\\\\]*)*)'`
  const assigned = new RegExp(`(?<![\\w$-])["']?${name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}["']?\\s*([:=])\\s*(?:${string})`, 'g')
  for (const match of body.matchAll(assigned)) {
    const value = match[2] ?? match[3]
    if (value) return match[1] === '=' ? decoded('html-decode', decoded('escape-decode', value)) : decoded('escape-decode', value)
  }
  const header = headers.find((item) => item.name.toLowerCase() === name.toLowerCase() && item.name.toLowerCase() !== 'set-cookie')
  if (header?.value.trim()) return header.value.trim()
  // Cookie の値をヘッダや本文へ写すサイトは、% を戻した値を使う。
  const cookie = setCookies(headers).find((item) => item.name === name && !item.expired)
  return cookie?.value ? decoded('url-decode', cookie.value) : null
}

function tagFields(body: string): { name: string; value: string }[] {
  const fields: { name: string; value: string }[] = []
  for (const [tag] of body.matchAll(/<(?:input|meta)\b[^<>]*>/gi)) {
    const attributes = new Map<string, string>()
    for (const match of tag.matchAll(/(?<![\w:.-])([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      const key = match[1]!.toLowerCase()
      if (!attributes.has(key)) attributes.set(key, decoded('html-decode', match[2] ?? match[3] ?? match[4] ?? ''))
    }
    const name = attributes.get('name')
    if (name) fields.push({ name, value: attributes.get(/^<meta/i.test(tag) ? 'content' : 'value') ?? '' })
  }
  return fields
}

function decoded(kind: DecoderKind, value: string): string {
  const result = convert(kind, toBytes(value))
  return (result.ok ? toText(result.bytes) : null) ?? value
}

// 入れる場所の形式に合わせて、値が途中で切れたり別の意味になったりしないようにする。
function fill(text: string, token: string): string {
  const urlEncoded = decoded('url-encode', token)
  const splitAt = text.indexOf('\n\n')
  const head = splitAt < 0 ? text : text.slice(0, splitAt)
  const body = splitAt < 0 ? '' : text.slice(splitAt)
  const lineEnd = head.indexOf('\n')
  const startLine = lineEnd < 0 ? head : head.slice(0, lineEnd)
  const type = splitEditorMessage(text).headers.find((header) => header.name.toLowerCase() === 'content-type')?.value ?? ''
  const forBody = /x-www-form-urlencoded/i.test(type) ? urlEncoded : /json/i.test(type) ? JSON.stringify(token).slice(1, -1) : token
  const put = (part: string, value: string) => part.replaceAll(TOKEN_MARK, () => value)
  return put(startLine, urlEncoded) + put(head.slice(startLine.length), token) + put(body, forBody)
}

function sharesCookies(source: TokenSource, targetUrl: string): boolean {
  if (!source.cookies) return false
  try {
    return new URL(source.url).origin === new URL(targetUrl).origin
  } catch {
    return false
  }
}

function cookieText(headers: HeaderField[]): string {
  return headers
    .filter((header) => header.name.toLowerCase() === 'cookie')
    .map((header) => header.value.trim())
    .filter(Boolean)
    .join('; ')
}

function setCookies(headers: HeaderField[]): Cookie[] {
  return headers.flatMap((header): Cookie[] => {
    if (header.name.toLowerCase() !== 'set-cookie') return []
    const [pair = '', ...attributes] = header.value.split(';')
    const equals = pair.indexOf('=')
    if (equals <= 0) return []
    const attribute = (name: string) => attributes.map((item) => item.trim()).find((item) => item.toLowerCase().startsWith(`${name}=`))?.slice(name.length + 1)
    const age = attribute('max-age')
    const expired = age !== undefined ? Number(age) <= 0 : Date.parse(attribute('expires') ?? '') <= Date.now()
    return [{ name: pair.slice(0, equals).trim(), value: pair.slice(equals + 1).trim(), expired }]
  })
}

function withCookies(requestText: string, changes: Cookie[]): string {
  if (changes.length === 0) return requestText
  const before = cookieText(splitEditorMessage(requestText).headers)
  let pairs = before.split(';').map((pair) => pair.trim()).filter(Boolean)
  for (const { name, value, expired } of changes) {
    const at = pairs.findIndex((pair) => pair.split('=', 1)[0] === name)
    if (expired) pairs = pairs.filter((pair) => pair.split('=', 1)[0] !== name)
    else if (at >= 0) pairs[at] = `${name}=${value}`
    else pairs.push(`${name}=${value}`)
  }
  const after = pairs.join('; ')
  return after === before ? requestText : replaceHeaders(requestText, new Set(['cookie']), after ? [{ name: 'Cookie', value: after }] : [])
}

type Field = { name: string; start: number; end: number }

// リクエストの中で値を持つ項目。Cookie は Set-Cookie に合わせて直すので、ここには入れない。
function requestFields(text: string): Field[] {
  const fields: Field[] = []
  const pairs = (from: number, to: number) => {
    let at = from
    for (const pair of text.slice(from, to).split('&')) {
      const equals = pair.indexOf('=')
      if (equals > 0) fields.push({ name: decoded('form-decode', pair.slice(0, equals)), start: at + equals + 1, end: at + pair.trimEnd().length })
      at += pair.length + 1
    }
  }
  const blank = /\r?\n\r?\n/.exec(text)
  const headEnd = blank?.index ?? text.length
  const [startLine = ''] = text.split('\n', 1)
  const query = startLine.indexOf('?')
  if (query >= 0) pairs(query + 1, Math.max(query + 1, startLine.lastIndexOf(' ')))
  for (const match of text.slice(0, headEnd).matchAll(/\n([^\s:]+):[ \t]*([^\r\n]*)/g)) {
    const end = match.index + match[0].length
    if (match[1]!.toLowerCase() !== 'cookie') fields.push({ name: match[1]!, start: end - match[2]!.length, end })
  }
  if (!blank) return fields
  const bodyAt = headEnd + blank[0].length
  const body = text.slice(bodyAt)
  if (/^\s*[[{]/.test(body)) {
    for (const match of body.matchAll(/"([^"\\\n]{1,100})"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g)) {
      const end = bodyAt + match.index + match[0].length - 1
      fields.push({ name: match[1]!, start: end - match[2]!.length, end })
    }
  } else if (body.startsWith('--')) {
    for (const match of body.matchAll(/;[ \t]*name="([^"\r\n]*)"[^\n]*\n(?:[^\r\n]+\r?\n)*\r?\n([^\r\n]*)/g)) {
      const end = bodyAt + match.index + match[0].length
      fields.push({ name: match[1]!, start: end - match[2]!.length, end })
    }
  } else pairs(bodyAt, text.length)
  return fields
}
