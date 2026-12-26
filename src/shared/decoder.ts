export type DecoderKind =
  | 'url-decode' | 'form-decode' | 'base64-decode' | 'html-decode' | 'hex-decode' | 'escape-decode' | 'jwt-decode'
  | 'url-encode' | 'url-encode-all' | 'base64-encode' | 'base64url-encode' | 'html-encode' | 'hex-encode' | 'escape-encode'

export type Decoded = { ok: true; bytes: Uint8Array } | { ok: false; error: string }

export const DECODE_LABELS = {
  'url-decode': 'URL',
  'form-decode': 'URL (+ を空白に)',
  'base64-decode': 'Base64',
  'html-decode': 'HTML',
  'hex-decode': 'Hex',
  'escape-decode': '\\u と \\x',
  'jwt-decode': 'JWT',
} satisfies Partial<Record<DecoderKind, string>>

export const ENCODE_LABELS = {
  'url-encode': 'URL',
  'url-encode-all': 'URL (全文字)',
  'base64-encode': 'Base64',
  'base64url-encode': 'Base64url',
  'html-encode': 'HTML',
  'hex-encode': 'Hex',
  'escape-encode': '\\u',
} satisfies Partial<Record<DecoderKind, string>>

// 自動で重ねる回数の上限。
const AUTO_LIMIT = 10
const encoder = new TextEncoder()

export function toBytes(text: string): Uint8Array {
  return encoder.encode(text)
}

// 文字として読めないバイト列なら null。
export function toText(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

export function convert(kind: DecoderKind, bytes: Uint8Array): Decoded {
  try {
    const result = CONVERTERS[kind](bytes)
    return { ok: true, bytes: typeof result === 'string' ? toBytes(result) : result }
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : '変換できません' }
  }
}

// steps を順にかけた結果。失敗したら、その先は出さない。
export function convertAll(input: string, steps: DecoderKind[]): Decoded[] {
  const results: Decoded[] = []
  let bytes = toBytes(input)
  for (const step of steps) {
    const result = convert(step, bytes)
    results.push(result)
    if (!result.ok) break
    bytes = result.bytes
  }
  return results
}

// 形から見分けられる符号化を、外側から順に選ぶ。
export function autoSteps(bytes: Uint8Array): DecoderKind[] {
  const steps: DecoderKind[] = []
  let current = bytes
  while (steps.length < AUTO_LIMIT) {
    const text = toText(current)?.trim()
    const kind = text ? guess(text) : null
    if (!kind) break
    const result = convert(kind, current)
    if (!result.ok) break
    steps.push(kind)
    if (kind === 'jwt-decode') break
    current = result.bytes
  }
  return steps
}

function guess(text: string): DecoderKind | null {
  if (/^(?:Bearer\s+)?eyJ[\w-]*\.[\w-]+\.[\w-]*$/i.test(text) && convert('jwt-decode', toBytes(text)).ok) return 'jwt-decode'
  if (/%[\da-f]{2}/i.test(text)) return 'url-decode'
  if (/\\u[\da-f]{4}|\\u\{[\da-f]+\}|\\x[\da-f]{2}/i.test(text)) return 'escape-decode'
  if (decodeHtml(text) !== text) return 'html-decode'
  // 普通の単語や数字も Hex や Base64 の形をしている。読める文字になるときだけ選ぶ。
  if (/^(?:[\da-f]{2}){4,}$/i.test(text) && readable('hex-decode', text)) return 'hex-decode'
  if (/^[\w+/-]{8,}={0,2}$/.test(text) && readable('base64-decode', text)) return 'base64-decode'
  return null
}

function readable(kind: DecoderKind, text: string): boolean {
  const result = convert(kind, toBytes(text))
  const decoded = result.ok ? toText(result.bytes) : null
  // eslint-disable-next-line no-control-regex
  return Boolean(decoded) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(decoded!)
}

const CONVERTERS: Record<DecoderKind, (bytes: Uint8Array) => Uint8Array | string> = {
  'url-decode': (bytes) => decodePercent(bytes, false),
  'form-decode': (bytes) => decodePercent(bytes, true),
  'base64-decode': (bytes) => decodeBase64(requireText(bytes)),
  'html-decode': (bytes) => decodeHtml(requireText(bytes)),
  'hex-decode': (bytes) => decodeHex(requireText(bytes)),
  'escape-decode': (bytes) => decodeEscapes(requireText(bytes)),
  'jwt-decode': (bytes) => decodeJwt(requireText(bytes)),
  'url-encode': (bytes) => mapBytes(bytes, (byte) => (/[\w.~-]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : percent(byte))),
  'url-encode-all': (bytes) => mapBytes(bytes, percent),
  'base64-encode': encodeBase64,
  'base64url-encode': (bytes) => encodeBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''),
  'html-encode': (bytes) => requireText(bytes).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`),
  'hex-encode': (bytes) => mapBytes(bytes, hex),
  // eslint-disable-next-line no-control-regex
  'escape-encode': (bytes) => requireText(bytes).replace(/[^\x20-\x7e]|\\/g, (char) => (char === '\\' ? '\\\\' : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)),
}

function requireText(bytes: Uint8Array): string {
  const text = toText(bytes)
  if (text === null) throw new Error('バイナリなので、文字としては変換できません')
  return text
}

function hex(byte: number): string {
  return byte.toString(16).padStart(2, '0')
}

function percent(byte: number): string {
  return `%${hex(byte).toUpperCase()}`
}

function mapBytes(bytes: Uint8Array, change: (byte: number) => string): string {
  const parts: string[] = []
  for (const byte of bytes) parts.push(change(byte))
  return parts.join('')
}

// 壊れた % はそのまま残す。
function decodePercent(bytes: Uint8Array, plusAsSpace: boolean): Uint8Array {
  const out = new Uint8Array(bytes.length)
  let length = 0
  for (let at = 0; at < bytes.length; at += 1) {
    const byte = bytes[at]!
    const pair = byte === 0x25 ? String.fromCharCode(...bytes.subarray(at + 1, at + 3)) : ''
    if (/^[\da-f]{2}$/i.test(pair)) {
      out[length] = Number.parseInt(pair, 16)
      at += 2
    } else {
      out[length] = plusAsSpace && byte === 0x2b ? 0x20 : byte
    }
    length += 1
  }
  return out.slice(0, length)
}

function decodeBase64(text: string): Uint8Array {
  const clean = text.replace(/\s+/g, '').replaceAll('-', '+').replaceAll('_', '/').replace(/=+$/, '')
  if (!/^[A-Za-z\d+/]*$/.test(clean) || clean.length % 4 === 1) throw new Error('Base64 として正しくありません')
  return Uint8Array.from(atob(clean), (char) => char.charCodeAt(0))
}

function encodeBase64(bytes: Uint8Array): string {
  return btoa(mapBytes(bytes, (byte) => String.fromCharCode(byte)))
}

function decodeHex(text: string): Uint8Array {
  const clean = text.replace(/0x|\\x|[\s:,]/gi, '')
  if (!/^(?:[\da-f]{2})*$/i.test(clean)) throw new Error('Hex として正しくありません')
  return Uint8Array.from(clean.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
}

const SIMPLE_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0', '\\': '\\', '/': '/', '"': '"', "'": "'" }

function decodeEscapes(text: string): string {
  return text.replace(/\\(?:u\{([\da-f]{1,6})\}|u([\da-f]{4})|x([\da-f]{2})|([nrtbfv0\\/"']))/gi, (whole, point?: string, unit?: string, byte?: string, simple?: string) => {
    if (point) return codePoint(Number.parseInt(point, 16)) ?? whole
    if (unit || byte) return String.fromCharCode(Number.parseInt((unit ?? byte)!, 16))
    return SIMPLE_ESCAPES[simple!] ?? whole
  })
}

function codePoint(value: number): string | null {
  return value <= 0x10ffff ? String.fromCodePoint(value) : null
}

// よく見るものと、フィルタの回避に使われるもの。
const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', Tab: '\t', NewLine: '\n', excl: '!', num: '#', dollar: '$', percnt: '%',
  lpar: '(', rpar: ')', ast: '*', plus: '+', comma: ',', period: '.', sol: '/', colon: ':', semi: ';', equals: '=', quest: '?', commat: '@',
  lsqb: '[', lbrack: '[', bsol: '\\', rsqb: ']', rbrack: ']', Hat: '^', lowbar: '_', grave: '`', lcub: '{', lbrace: '{', vert: '|', verbar: '|',
  rcub: '}', rbrace: '}', copy: '©', reg: '®', trade: '™', hellip: '…', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', yen: '¥',
}

function decodeHtml(text: string): string {
  return text.replace(/&(?:#x([\da-f]+);?|#(\d+);?|([a-z]+);)/gi, (whole, hexPoint?: string, point?: string, name?: string) => {
    if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name]! : whole
    return codePoint(hexPoint ? Number.parseInt(hexPoint, 16) : Number(point)) ?? whole
  })
}

function decodeJwt(text: string): string {
  const parts = text.trim().replace(/^Bearer\s+/i, '').split('.')
  if (parts.length !== 3) throw new Error('JWT として正しくありません')
  const [header, payload] = parts.slice(0, 2).map((part) => {
    try {
      return JSON.parse(requireText(decodeBase64(part))) as unknown
    } catch {
      throw new Error('JWT の中身を JSON として読めません')
    }
  })
  const times = payload && typeof payload === 'object' ? Object.entries(payload).filter(([key, value]) => ['iat', 'nbf', 'exp'].includes(key) && typeof value === 'number') : []
  const dates = times.flatMap(([key, value]) => {
    const date = new Date((value as number) * 1000)
    return Number.isNaN(date.getTime()) ? [] : [`${key}: ${date.toISOString()}`]
  })
  return [
    `Header\n${JSON.stringify(header, null, 2)}`,
    `Payload\n${JSON.stringify(payload, null, 2)}`,
    ...(dates.length > 0 ? [dates.join('\n')] : []),
    `Signature (検証していません)\n${parts[2] || '(なし)'}`,
  ].join('\n\n')
}
