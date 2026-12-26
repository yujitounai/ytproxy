import { compareTexts, indentJson } from './compare.js'
import { hiddenBody, splitEditorMessage, type HeaderField } from './editor-message.js'

export const DEFAULT_AUTH_HEADERS = 'Cookie, Authorization, X-Api-Key, X-Auth-Token, X-Access-Token'

export type AccessResponse = { status: number | null; responseText: string; error: string | null }

// same: 本文まで同じ。close: ほぼ同じ。unknown: 比べられない。percent は切り捨てなので、違いがあれば 100 にならない。
export type Verdict = { kind: 'same' | 'close' | 'different' | 'unknown'; percent: number | null; reason: string | null }

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~A-Za-z0-9]+$/
// 差し替えると送り先や本文の区切りが変わる。
const FIXED_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'content-encoding', 'connection'])
// 付いたままだと 304 が返り、中身を比べられない。
const CONDITIONAL_HEADERS = ['if-none-match', 'if-modified-since']
const CLOSE_PERCENT = 95

export function parseHeaderNames(text: string): string[] {
  return text.split(/[\s,]+/).filter((name) => HEADER_NAME.test(name) && !FIXED_HEADERS.has(name.toLowerCase()))
}

export function parseUserHeaders(text: string): { ok: true; headers: HeaderField[] } | { ok: false; error: string } {
  const lines = text.split(/\r\n|\r|\n/).filter((line) => line.trim())
  if (lines.length === 0) return { ok: false, error: 'ヘッダを書いてください。Cookie: session=… のように書きます。' }
  const headers: HeaderField[] = []
  for (const line of lines) {
    const colon = line.indexOf(':')
    const name = line.slice(0, Math.max(0, colon)).trim()
    if (!HEADER_NAME.test(name)) return { ok: false, error: `ヘッダの形が正しくありません: ${line.slice(0, 40)}` }
    if (FIXED_HEADERS.has(name.toLowerCase())) return { ok: false, error: `${name} は差し替えられません` }
    headers.push({ name, value: line.slice(colon + 1).trim() })
  }
  return { ok: true, headers }
}

// 元の利用者のものとして外すヘッダ。どれかのユーザーに書いた名前も含めるので、認証なしにも別のユーザーにも元の値は残らない。
export function authHeaderNames(stripText: string, userHeaders: HeaderField[][]): Set<string> {
  return new Set([...parseHeaderNames(stripText), ...userHeaders.flat().map((header) => header.name)].map((name) => name.toLowerCase()))
}

export function authHeadersOf(requestText: string, stripText: string): HeaderField[] {
  const names = authHeaderNames(stripText, [])
  return splitEditorMessage(requestText).headers.filter((header) => names.has(header.name.toLowerCase()))
}

export function isSafeMethod(requestText: string): boolean {
  return /^(?:GET|HEAD|OPTIONS) /.test(requestText)
}

// remove のヘッダを差し替える。中身を比べたり読んだりできるように、304 になる条件も外す。
export function requestAs(requestText: string, remove: Set<string>, add: HeaderField[]): string {
  return replaceHeaders(requestText, remove, add, isSafeMethod(requestText) ? CONDITIONAL_HEADERS : [])
}

// remove のヘッダを外し、その位置に add を入れる。also も外す。ほかの行には触らない。
export function replaceHeaders(requestText: string, remove: Set<string>, add: HeaderField[], also: string[] = []): string {
  const text = requestText.replace(/\r\n?/g, '\n')
  const splitAt = text.indexOf('\n\n')
  const head = splitAt === -1 ? text : text.slice(0, splitAt)
  const rest = splitAt === -1 ? '' : text.slice(splitAt)
  const drop = new Set([...remove, ...also])
  const [startLine = '', ...lines] = head.split('\n')
  const kept = [startLine]
  let insertAt: number | null = null
  let dropping = false
  for (const line of lines) {
    // 折り返した続きの行は、直前のヘッダと一緒に扱う。
    if (!/^[ \t]/.test(line)) {
      const name = line.slice(0, Math.max(0, line.indexOf(':'))).trim().toLowerCase()
      dropping = drop.has(name)
      if (dropping && remove.has(name)) insertAt ??= kept.length
    }
    if (!dropping) kept.push(line)
  }
  if (insertAt === null) {
    insertAt = kept.length
    while (insertAt > 1 && kept[insertAt - 1] === '') insertAt -= 1
  }
  kept.splice(insertAt, 0, ...add.map((header) => `${header.name}: ${header.value}`))
  return kept.join('\n') + rest
}

export function judgeAccess(base: AccessResponse | null, other: AccessResponse): Verdict {
  if (!base) return unknown('比べる元の応答がありません')
  if (base.status === null || base.error) return unknown('元のリクエストの応答がありません')
  if (other.status === null || other.error) return unknown(other.error ?? '応答がありません')
  if (base.status !== other.status) return { kind: 'different', percent: null, reason: 'ステータスが違います' }
  const left = splitEditorMessage(base.responseText)
  const right = splitEditorMessage(other.responseText)
  if (location(left.headers) !== location(right.headers)) return { kind: 'different', percent: null, reason: 'Location が違います' }
  if (hiddenBody(left.bodyText) || hiddenBody(right.bodyText)) return unknown('本文を表示できないので比べられません')
  if (left.bodyText === right.bodyText) return { kind: 'same', percent: 100, reason: null }
  const { similarity, rough } = compareTexts(indentJson(left.bodyText), indentJson(right.bodyText))
  const percent = Math.min(99, Math.floor(similarity * 100))
  return { kind: percent >= CLOSE_PERCENT ? 'close' : 'different', percent, reason: rough ? '違いが多いので、割合は大まかです' : null }
}

function location(headers: HeaderField[]): string {
  return headers.find((header) => header.name.toLowerCase() === 'location')?.value ?? ''
}

function unknown(reason: string): Verdict {
  return { kind: 'unknown', percent: null, reason }
}
