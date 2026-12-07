export const ATTACK_LIMIT = 5000
export const PAYLOAD_FILE_LIMIT = 1024 * 1024
export const POSITION_MARK = '§'

export type PayloadType = 'list' | 'numbers' | 'dates'

export type NumbersConfig = {
  from: string
  to: string
  step: string
  minDigits: string
  radix: '10' | '16'
}

export type DateUnit = 'day' | 'week' | 'month' | 'year'

export type DatesConfig = {
  from: string
  to: string
  step: string
  unit: DateUnit
  format: string
}

export const DATE_UNIT_LABELS: Record<DateUnit, string> = { day: 'Days', week: 'Weeks', month: 'Months', year: 'Years' }

export type ProcessingKind = 'prefix' | 'suffix' | 'url-encode' | 'base64'

export type ProcessingStep = { kind: ProcessingKind; value: string }

// 1 つのペイロードセットの設定。type ごとの値を持ち、steps を上から順に当てる。
export type PayloadSet = {
  type: PayloadType
  text: string
  numbers: NumbersConfig
  dates: DatesConfig
  steps: ProcessingStep[]
}

export type PayloadBuild = { ok: true; payloads: string[] } | { ok: false; error: string }

export const PROCESSING_LABELS: Record<ProcessingKind, string> = {
  prefix: 'Add prefix',
  suffix: 'Add suffix',
  'url-encode': 'URL-encode',
  base64: 'Base64-encode',
}

export function emptyPayloadSet(): PayloadSet {
  return {
    type: 'list',
    text: '',
    numbers: { from: '1', to: '100', step: '1', minDigits: '0', radix: '10' },
    dates: { from: '2024-01-01', to: '2024-01-31', step: '1', unit: 'day', format: 'yyyy-MM-dd' },
    steps: [],
  }
}

export type AttackType = 'sniper' | 'battering-ram' | 'pitchfork' | 'cluster-bomb'

export type AttackRequest = {
  payload: string
  position: number | null
  requestText: string
}

export type AttackPlan = { ok: true; positions: number; requests: AttackRequest[] } | { ok: false; error: string }

export function positionCount(requestText: string): number {
  const marks = requestText.split(POSITION_MARK).length - 1
  if (marks % 2 !== 0) return 0
  return marks / 2
}

type Range = [number, number]

export type AutoMarkOptions = {
  // URL のパスを / で区切った各部分。
  path?: boolean
  // Cookie 以外のヘッダの値。Host や Content-Length のように、付けると通信が壊れるものは除く。
  headers?: boolean
}

// 付けると HTTP のやり取りそのものが壊れるヘッダ。
const UNMARKED_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'content-encoding',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'accept-encoding',
  'expect',
  'upgrade',
  'te',
  'trailer',
  'cookie',
])

// Burp の Auto § と同じ考え方で、値だと分かる所に § を付ける。
// 常に付けるのは、URL のクエリ、Cookie、フォーム・JSON・multipart・XML の本文。
// パスとヘッダの値は options で選ぶ。ヘッダ名や、ファイルの中身は付けない。
// すでにある § は外してから付け直す。
export function autoMarkPositions(requestText: string, options: AutoMarkOptions = {}): { text: string; count: number } {
  const text = requestText.replaceAll(POSITION_MARK, '')
  const blank = /\r?\n\r?\n/.exec(text)
  const headEnd = blank ? blank.index : text.length
  const bodyStart = blank ? blank.index + blank[0].length : text.length
  const ranges: Range[] = []
  let contentType = ''
  let lineStart = 0
  let first = true
  while (lineStart <= headEnd) {
    let lineEnd = text.indexOf('\n', lineStart)
    if (lineEnd === -1 || lineEnd > headEnd) lineEnd = headEnd
    const end = lineEnd > lineStart && text[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd
    if (first) {
      first = false
      const space = text.indexOf(' ', lineStart)
      if (space !== -1 && space < end) {
        const last = text.lastIndexOf(' ', end)
        const targetEnd = last > space ? last : end
        const query = text.indexOf('?', space)
        const hasQuery = query !== -1 && query < targetEnd
        if (hasQuery) {
          const hash = text.indexOf('#', query)
          markPairs(text, query + 1, hash !== -1 && hash < targetEnd ? hash : targetEnd, '&', ranges)
        }
        if (options.path) markPath(text, space + 1, hasQuery ? query : targetEnd, ranges)
      }
    } else {
      const colon = text.indexOf(':', lineStart)
      if (colon !== -1 && colon < end) {
        const name = text.slice(lineStart, colon).trim().toLowerCase()
        if (name === 'cookie') markPairs(text, colon + 1, end, ';', ranges)
        if (name === 'content-type') contentType = text.slice(colon + 1, end)
        if (options.headers && !UNMARKED_HEADERS.has(name) && !name.startsWith('proxy-') && !name.startsWith('sec-websocket-')) {
          let valueStart = colon + 1
          while (valueStart < end && (text[valueStart] === ' ' || text[valueStart] === '\t')) valueStart += 1
          let valueEnd = end
          while (valueEnd > valueStart && (text[valueEnd - 1] === ' ' || text[valueEnd - 1] === '\t')) valueEnd -= 1
          if (valueEnd > valueStart) ranges.push([valueStart, valueEnd])
        }
      }
    }
    if (lineEnd >= headEnd) break
    lineStart = lineEnd + 1
  }
  let bodyEnd = text.length
  while (bodyEnd > bodyStart && /\s/.test(text[bodyEnd - 1] ?? '')) bodyEnd -= 1
  if (bodyEnd > bodyStart) {
    const kind = contentType.toLowerCase()
    if (kind.includes('json')) markJson(text, bodyStart, bodyEnd, ranges)
    else if (kind.includes('x-www-form-urlencoded')) markPairs(text, bodyStart, bodyEnd, '&', ranges)
    else if (kind.includes('multipart/')) {
      const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
      const delimiter = boundary ? `--${boundary[1] ?? boundary[2] ?? ''}` : ''
      if (delimiter.length > 2) markMultipart(text, bodyStart, bodyEnd, delimiter, ranges)
    } else if (kind.includes('xml')) markXml(text, bodyStart, bodyEnd, ranges)
  }
  let marked = text
  for (const [from, to] of ranges.sort((left, right) => right[0] - left[0])) {
    marked = `${marked.slice(0, from)}${POSITION_MARK}${marked.slice(from, to)}${POSITION_MARK}${marked.slice(to)}`
  }
  return { text: marked, count: ranges.length }
}

// 最初の / から、クエリの手前までを / で区切る。空の部分は付けない。
function markPath(text: string, targetStart: number, pathEnd: number, ranges: Range[]): void {
  let start = targetStart
  if (/^https?:\/\//i.test(text.slice(targetStart, targetStart + 8))) {
    const slash = text.indexOf('/', text.indexOf('://', targetStart) + 3)
    if (slash === -1 || slash >= pathEnd) return
    start = slash
  }
  if (text[start] !== '/') return
  let from = start + 1
  while (from <= pathEnd) {
    let to = text.indexOf('/', from)
    if (to === -1 || to > pathEnd) to = pathEnd
    if (to > from) ranges.push([from, to])
    from = to + 1
  }
}

// 文字の部分は本文を、ファイルの部分は filename だけを付ける。ファイルの中身は付けない。
function markMultipart(text: string, start: number, end: number, delimiter: string, ranges: Range[]): void {
  let at = text.indexOf(delimiter, start)
  while (at !== -1 && at < end) {
    let cursor = at + delimiter.length
    if (text.startsWith('--', cursor)) return
    const lineEnd = text.indexOf('\n', cursor)
    if (lineEnd === -1 || lineEnd >= end) return
    cursor = lineEnd + 1
    const blank = /\r?\n\r?\n|^\r?\n/.exec(text.slice(cursor, end))
    if (!blank) return
    const headers = text.slice(cursor, cursor + blank.index)
    const bodyFrom = cursor + blank.index + blank[0].length
    const next = text.indexOf(delimiter, bodyFrom)
    const limit = next === -1 || next > end ? end : next
    let bodyTo = limit
    if (next !== -1 && next <= end) {
      if (text[bodyTo - 1] === '\n') bodyTo -= 1
      if (text[bodyTo - 1] === '\r') bodyTo -= 1
    }
    const file = /filename\*?="([^"]*)"/i.exec(headers)
    if (file) {
      const valueStart = cursor + file.index + file[0].indexOf('"') + 1
      ranges.push([valueStart, valueStart + (file[1]?.length ?? 0)])
    } else if (bodyTo >= bodyFrom) ranges.push([bodyFrom, bodyTo])
    at = next === -1 || next > end ? -1 : next
  }
}

// 要素の文字、CDATA の中身、属性の値を付ける。要素名と属性名、コメント、xmlns は付けない。
function markXml(text: string, start: number, end: number, ranges: Range[]): void {
  let index = start
  while (index < end) {
    if (text[index] !== '<') {
      let stop = text.indexOf('<', index)
      if (stop === -1 || stop > end) stop = end
      let from = index
      let to = stop
      while (from < to && /\s/.test(text[from] ?? '')) from += 1
      while (to > from && /\s/.test(text[to - 1] ?? '')) to -= 1
      if (to > from) ranges.push([from, to])
      index = stop
      continue
    }
    if (text.startsWith('<!--', index)) {
      const close = text.indexOf('-->', index + 4)
      index = close === -1 ? end : close + 3
      continue
    }
    if (text.startsWith('<![CDATA[', index)) {
      const close = text.indexOf(']]>', index + 9)
      if (close === -1 || close > end) return
      if (close > index + 9) ranges.push([index + 9, close])
      index = close + 3
      continue
    }
    if (text[index + 1] === '?' || text[index + 1] === '!') {
      const close = text.indexOf('>', index)
      index = close === -1 ? end : close + 1
      continue
    }
    // 開始タグと終了タグ。引用符の中の > では閉じない。
    let cursor = index + 1
    let attributeName = ''
    while (cursor < end) {
      const char = text[cursor] ?? ''
      if (char === '>') break
      if (char === '"' || char === "'") {
        const close = text.indexOf(char, cursor + 1)
        if (close === -1 || close > end) return
        if (!attributeName.toLowerCase().startsWith('xmlns')) ranges.push([cursor + 1, close])
        cursor = close + 1
        continue
      }
      if (/[\s=/]/.test(char)) {
        cursor += 1
        continue
      }
      let nameEnd = cursor
      while (nameEnd < end && !/[\s=/>]/.test(text[nameEnd] ?? '')) nameEnd += 1
      attributeName = text.slice(cursor, nameEnd)
      cursor = nameEnd
    }
    index = cursor + 1
  }
}

function markPairs(text: string, start: number, end: number, separator: string, ranges: Range[]): void {
  let from = start
  while (from <= end) {
    let to = text.indexOf(separator, from)
    if (to === -1 || to > end) to = end
    const equals = text.indexOf('=', from)
    if (equals !== -1 && equals < to) {
      let valueEnd = to
      while (valueEnd > equals + 1 && text[valueEnd - 1] === ' ') valueEnd -= 1
      ranges.push([equals + 1, valueEnd])
    }
    from = to + 1
  }
}

// JSON の値(文字列の中身、数値、true、false、null)を付ける。キーは付けない。
function markJson(text: string, start: number, end: number, ranges: Range[]): void {
  let index = start
  while (index < end) {
    const char = text[index]
    if (char === '"') {
      let close = index + 1
      while (close < end && text[close] !== '"') close += text[close] === '\\' ? 2 : 1
      if (close >= end) return
      let after = close + 1
      while (after < end && /\s/.test(text[after] ?? '')) after += 1
      if (text[after] !== ':') ranges.push([index + 1, close])
      index = close + 1
      continue
    }
    if (char !== undefined && /[-\dtfn]/.test(char)) {
      let stop = index
      while (stop < end && !/[\s,\]}]/.test(text[stop] ?? '')) stop += 1
      if (/^(?:-?\d[\d.eE+-]*|true|false|null)$/.test(text.slice(index, stop))) ranges.push([index, stop])
      index = stop
      continue
    }
    index += 1
  }
}

export function payloadTextFromBytes(bytes: Uint8Array): { ok: true; text: string } | { ok: false; error: string } {
  if (bytes.byteLength > PAYLOAD_FILE_LIMIT) return { ok: false, error: 'ペイロードファイルは 1MB までです' }
  for (const byte of bytes) {
    if (byte === 0) return { ok: false, error: 'テキストファイルを選んでください' }
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { ok: false, error: 'UTF-8 のテキストファイルを選んでください' }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  return { ok: true, text: text.replace(/\r\n/g, '\n').replace(/\r/g, '\n') }
}

export function payloadLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

export function attackPlan(requestText: string, type: AttackType, payloadSets: string[]): AttackPlan {
  return planFromLists(requestText, type, payloadSets.map(payloadLines))
}

// 設定(type と processing)からペイロードを作り、攻撃の計画に渡す。
export function attackPlanFromSets(requestText: string, type: AttackType, sets: PayloadSet[]): AttackPlan {
  const lists: string[][] = []
  for (const [index, set] of sets.entries()) {
    const built = buildPayloads(set)
    if (!built.ok) return { ok: false, error: sets.length > 1 ? `Payload set ${index + 1}: ${built.error}` : built.error }
    lists.push(built.payloads)
  }
  return planFromLists(requestText, type, lists)
}

export function buildPayloads(set: PayloadSet): PayloadBuild {
  const base: PayloadBuild =
    set.type === 'numbers' ? numberPayloads(set.numbers) : set.type === 'dates' ? datePayloads(set.dates) : { ok: true, payloads: payloadLines(set.text) }
  if (!base.ok) return base
  if (set.steps.length === 0) return base
  return { ok: true, payloads: base.payloads.map((payload) => set.steps.reduce(applyStep, payload)) }
}

function numberPayloads(config: NumbersConfig): PayloadBuild {
  const from = parseWhole(config.from)
  const to = parseWhole(config.to)
  const step = parseWhole(config.step)
  const digits = parseWhole(config.minDigits)
  if (from === null || to === null) return { ok: false, error: 'From と To には整数を入れてください' }
  if (step === null || step === 0) return { ok: false, error: 'Step には 0 以外の整数を入れてください' }
  if (digits === null || digits < 0 || digits > 32) return { ok: false, error: 'Min digits は 0 から 32 までです' }
  if ((to - from) * step < 0) return { ok: false, error: 'Step の向きが From と To に合っていません' }
  const count = Math.floor((to - from) / step) + 1
  if (count > ATTACK_LIMIT) return { ok: false, error: `数値が ${ATTACK_LIMIT} 件を超えます` }
  const radix = config.radix === '16' ? 16 : 10
  const payloads: string[] = []
  for (let index = 0; index < count; index += 1) {
    const value = from + index * step
    const text = Math.abs(value).toString(radix).padStart(digits, '0')
    payloads.push(value < 0 ? `-${text}` : text)
  }
  return { ok: true, payloads }
}

const DAY_MS = 86_400_000

function parseDate(value: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const check = new Date(Date.UTC(year, month - 1, day))
  if (year < 1000 || check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null
  return { year, month, day }
}

// 月と年の加算は、開始日から数えて月末を超えたら月末に寄せる(1/31 の 1 か月後は 2 月末)。
function dateAt(from: { year: number; month: number; day: number }, unit: DateUnit, offset: number): Date {
  if (unit === 'day' || unit === 'week') return new Date(Date.UTC(from.year, from.month - 1, from.day) + offset * (unit === 'week' ? 7 : 1) * DAY_MS)
  const months = unit === 'year' ? offset * 12 : offset
  const total = from.year * 12 + (from.month - 1) + months
  const year = Math.floor(total / 12)
  const month = total - year * 12
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  return new Date(Date.UTC(year, month, Math.min(from.day, last)))
}

function formatDate(date: Date, format: string): string {
  const year = String(date.getUTCFullYear()).padStart(4, '0')
  const month = date.getUTCMonth() + 1
  const day = date.getUTCDate()
  return format.replace(/'([^']*)'|yyyy|yy|MM|M|dd|d/g, (token, literal: string | undefined) => {
    if (literal !== undefined) return literal
    if (token === 'yyyy') return year
    if (token === 'yy') return year.slice(-2)
    if (token === 'MM') return String(month).padStart(2, '0')
    if (token === 'M') return String(month)
    if (token === 'dd') return String(day).padStart(2, '0')
    return String(day)
  })
}

function datePayloads(config: DatesConfig): PayloadBuild {
  const from = parseDate(config.from)
  const to = parseDate(config.to)
  if (!from || !to) return { ok: false, error: 'From と To は yyyy-MM-dd の実在する日付にしてください' }
  const step = parseWhole(config.step)
  if (step === null || step === 0) return { ok: false, error: 'Step には 0 以外の整数を入れてください' }
  if (!config.format) return { ok: false, error: 'Format を入れてください' }
  const end = Date.UTC(to.year, to.month - 1, to.day)
  const start = Date.UTC(from.year, from.month - 1, from.day)
  if ((end - start) * step < 0) return { ok: false, error: 'Step の向きが From と To に合っていません' }
  const payloads: string[] = []
  for (let index = 0; ; index += 1) {
    const date = dateAt(from, config.unit, index * step)
    const time = date.getTime()
    if (step > 0 ? time > end : time < end) break
    if (payloads.length >= ATTACK_LIMIT) return { ok: false, error: `日付が ${ATTACK_LIMIT} 件を超えます` }
    payloads.push(formatDate(date, config.format))
  }
  return { ok: true, payloads }
}

function parseWhole(value: string): number | null {
  const text = value.trim()
  if (!/^-?\d+$/.test(text)) return null
  const parsed = Number(text)
  return Number.isSafeInteger(parsed) ? parsed : null
}

function applyStep(payload: string, step: ProcessingStep): string {
  if (step.kind === 'prefix') return step.value + payload
  if (step.kind === 'suffix') return payload + step.value
  if (step.kind === 'url-encode') return encodeAll(payload)
  return toBase64(payload)
}

// 予約文字だけでなく、英数字以外をすべて %XX にする。
function encodeAll(value: string): string {
  let out = ''
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte)
    out += /[A-Za-z0-9]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return out
}

function toBase64(value: string): string {
  let binary = ''
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function planFromLists(requestText: string, type: AttackType, sets: string[][]): AttackPlan {
  const parsed = parsePositions(requestText)
  if (!parsed.ok) return parsed
  if (type === 'sniper' || type === 'battering-ram') {
    const payloads = sets[0] ?? []
    if (payloads.length === 0) return { ok: false, error: 'ペイロードがありません' }
    const requests = type === 'sniper' ? sniper(parsed.literals, parsed.values, payloads) : batteringRam(parsed.literals, parsed.values, payloads)
    return limit(parsed.values.length, requests)
  }
  if (sets.length < parsed.values.length) {
    return { ok: false, error: `攻撃位置が ${parsed.values.length} 個あるので、ペイロードセットも ${parsed.values.length} 個必要です` }
  }
  const used = sets.slice(0, parsed.values.length)
  if (used.some((set) => set.length === 0)) return { ok: false, error: '空のペイロードセットがあります' }
  const requests = type === 'pitchfork' ? pitchfork(parsed.literals, used) : clusterBomb(parsed.literals, used)
  if (!requests.ok) return requests
  return limit(parsed.values.length, requests.requests)
}

function sniper(literals: string[], values: string[], payloads: string[]): AttackRequest[] {
  const requests: AttackRequest[] = []
  values.forEach((_, position) => {
    for (const payload of payloads) {
      const next = values.slice()
      next[position] = payload
      requests.push({ payload, position: position + 1, requestText: assemble(literals, next) })
    }
  })
  return requests
}

function batteringRam(literals: string[], values: string[], payloads: string[]): AttackRequest[] {
  return payloads.map((payload) => ({
    payload,
    position: null,
    requestText: assemble(literals, values.map(() => payload)),
  }))
}

function pitchfork(literals: string[], sets: string[][]): { ok: true; requests: AttackRequest[] } {
  const count = Math.min(...sets.map((set) => set.length))
  const requests: AttackRequest[] = []
  for (let index = 0; index < count; index += 1) {
    const values = sets.map((set) => set[index] ?? '')
    requests.push({ payload: values.join(', '), position: null, requestText: assemble(literals, values) })
  }
  return { ok: true, requests }
}

function clusterBomb(literals: string[], sets: string[][]): { ok: true; requests: AttackRequest[] } | { ok: false; error: string } {
  let rows: string[][] = [[]]
  for (const set of sets) {
    const next: string[][] = []
    for (const row of rows) {
      for (const payload of set) {
        next.push([...row, payload])
        if (next.length > ATTACK_LIMIT) return { ok: false, error: `送信が ${ATTACK_LIMIT} 件を超えます` }
      }
    }
    rows = next
  }
  return {
    ok: true,
    requests: rows.map((values) => ({ payload: values.join(', '), position: null, requestText: assemble(literals, values) })),
  }
}

function limit(positions: number, requests: AttackRequest[]): AttackPlan {
  if (requests.length > ATTACK_LIMIT) return { ok: false, error: `送信が ${ATTACK_LIMIT} 件を超えます` }
  return { ok: true, positions, requests }
}

function parsePositions(requestText: string): { ok: true; literals: string[]; values: string[] } | { ok: false; error: string } {
  const parts = requestText.split(POSITION_MARK)
  if (parts.length === 1) return { ok: false, error: '§ で置き換える箇所を囲んでください' }
  if (parts.length % 2 === 0) return { ok: false, error: '§ の対応が取れていません' }
  const literals: string[] = []
  const values: string[] = []
  parts.forEach((part, index) => {
    if (index % 2 === 0) literals.push(part)
    else values.push(part)
  })
  return { ok: true, literals, values }
}

function assemble(literals: string[], values: string[]): string {
  let text = ''
  values.forEach((value, index) => {
    text += literals[index] ?? ''
    text += value
  })
  return text + (literals[values.length] ?? '')
}
