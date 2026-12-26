import { splitEditorMessage } from './editor-message.js'
import { requestUrl } from './request-url.js'

export type CurlCommand = { ok: true; command: string; bodyMissing: boolean } | { ok: false; error: string }

// 編集欄に出せない本文の代わりに入る説明。http.ts の decodeForDisplay が作る。
const BODY_NOTE = /^\[(?:binary body, \d+ bytes|body truncated — [^\n]*|unsupported content-encoding: [^\n]*|\S+ body expands beyond [^\n]*|failed to decode \S+ body|body is \d+ bytes and was not loaded into the editor)\]$/
// 本文に合わせて curl が付け直す。Repeater も送るときに外す。
const REBUILT_HEADERS = new Set(['content-length', 'transfer-encoding', 'content-encoding'])
const HTTP2_DROPPED = new Set(['connection', 'keep-alive', 'proxy-connection', 'upgrade'])
const USUAL_ENCODING = /^(?:gzip|x-gzip|deflate|br|zstd|\*)(?:;q=[\d.]+)?$/i

// bash と zsh に貼って、Repeater の送信と同じリクエストになるコマンドを作る。
export function curlCommand(input: { url: string; requestText: string; insecure: boolean }): CurlCommand {
  const { startLine, headers, bodyText } = splitEditorMessage(input.requestText)
  const [, method, target, version] = /^(\S+) +(.*?) +HTTP\/([\d.]+)\s*$/.exec(startLine) ?? []
  if (!method || !target || !version) return { ok: false, error: 'リクエスト行が正しくありません' }
  let url: URL
  try {
    url = new URL(input.url.replace(/^ws(s?):/i, 'http$1:'))
  } catch {
    return { ok: false, error: 'URL が正しくありません' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: 'http と https だけ対応しています' }
  const secure = url.protocol === 'https:'
  const http2 = version.startsWith('2')
  const args: string[] = []
  const option = (name: string, value?: string) => args.push(value === undefined ? name : `${name} ${quote(value)}`)

  // curl が書き換えるか受け付けない宛先は、そのままの形で別に渡す。
  const rawTarget = target === '*' || /[#\s]/.test(target)
  const address = rawTarget ? `${url.protocol}//${url.host}/` : requestUrl(url, startLine)
  if (rawTarget) option('--request-target', target)
  if (/[[\]{}]/.test(address)) option('--globoff')
  if (/\/\.{1,2}(?:[/?]|$)/.test(address)) option('--path-as-is')
  if (secure && input.insecure) option('--insecure')
  if (version === '1.0') option('--http1.0')
  else if (secure) option(http2 ? '--http2' : '--http1.1')

  const bodyMissing = BODY_NOTE.test(bodyText)
  const needsBody = bodyText !== '' || /^(?:POST|PUT|PATCH)$/.test(method)
  if (method === 'HEAD' && !needsBody) option('--head')
  else {
    option('--include')
    if (method !== (needsBody ? 'POST' : 'GET')) option('--request', method)
  }

  const names = new Set(headers.map((header) => header.name.toLowerCase()))
  for (const { name, value } of headers) {
    const lower = name.toLowerCase()
    if (REBUILT_HEADERS.has(lower) || (http2 && HTTP2_DROPPED.has(lower))) continue
    // curl は @ で始まる値をファイル名として読む。
    if (name.startsWith('@')) continue
    if (lower === 'host' && value.trim().toLowerCase() === new URL(address).host) continue
    if (lower === 'accept-encoding' && value.split(',').every((item) => USUAL_ENCODING.test(item.replace(/\s/g, '')))) {
      // その curl が展開できる形式だけを求め、応答を読めるようにする。
      option('--compressed')
      continue
    }
    option('--header', value.trim() ? `${name}: ${value}` : `${name};`)
  }
  // 元に無いヘッダを curl に足させない。
  for (const name of [...(http2 ? [] : ['Host']), 'User-Agent', 'Accept', ...(needsBody ? ['Content-Type'] : [])]) {
    if (!names.has(name.toLowerCase())) option('--header', `${name}:`)
  }
  if (bodyMissing) option('--data-binary', '@body.bin')
  else if (needsBody) option('--data-raw', bodyText)
  return { ok: true, command: ['curl', ...args, quote(address)].join(' \\\n  '), bodyMissing }
}

// 端末に貼る文字列。制御文字をそのまま入れると、貼り付けの終わりと見なされて続きが実行されることがある。
function quote(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value
  // eslint-disable-next-line no-control-regex
  if (!/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(value)) return `'${value.replaceAll("'", `'\\''`)}'`
  // eslint-disable-next-line no-control-regex
  return `$'${value.replace(/[\x00-\x1f\x7f-\x9f'\\!]/g, (char) => (char === '\n' ? '\\n' : hexEscapes(char)))}'`
}

function hexEscapes(char: string): string {
  return [...new TextEncoder().encode(char)].map((byte) => `\\x${byte.toString(16).padStart(2, '0')}`).join('')
}
