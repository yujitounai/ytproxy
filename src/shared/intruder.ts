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
