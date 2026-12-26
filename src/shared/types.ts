import type { MatchReplaceRule } from './match-replace.js'
import type { SlowRule } from './regex-runner.js'
import type { ScopeSettings } from './scope.js'

export const HISTORY_LABELS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray'] as const

export type HistoryLabel = (typeof HISTORY_LABELS)[number]

export const HISTORY_LABEL_NAMES: Record<HistoryLabel, string> = {
  red: '赤',
  orange: '橙',
  yellow: '黄',
  green: '緑',
  blue: '青',
  purple: '紫',
  gray: '灰',
}

export const NOTE_LIMIT = 2000

const HISTORY_SOURCES = ['proxy', 'repeater', 'intruder', 'race', 'access', 'token'] as const

export type HistorySource = (typeof HISTORY_SOURCES)[number]

// repeat で送れるもの。token は、CSRF トークンの取得。
export type RepeatSource = 'repeater' | 'intruder' | 'access' | 'token'

// Scope の外へ送らないもの。token は、何のために取るかで決まるので、main が送る前に調べる。
export function needsScope(source: RepeatSource): boolean {
  return source === 'intruder' || source === 'access'
}

export function historySource(value: unknown): HistorySource {
  return HISTORY_SOURCES.find((source) => source === value) ?? 'proxy'
}

export function repeatSource(value: unknown): RepeatSource {
  return value === 'intruder' || value === 'access' || value === 'token' ? value : 'repeater'
}

export function historyLabel(value: unknown): HistoryLabel | '' {
  return typeof value === 'string' && (HISTORY_LABELS as readonly string[]).includes(value) ? (value as HistoryLabel) : ''
}

export function historyNote(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').slice(0, NOTE_LIMIT)
}

export type ExchangeDetail = {
  id: number
  source: HistorySource
  method: string
  url: string
  status: number | null
  length: number | null
  durationMs: number | null
  protocol: string
  error: string | null
  requestText: string
  responseText: string
  readOnly: boolean
  label?: HistoryLabel | ''
  note?: string
}

export type HistorySummary = {
  id: number
  source: HistorySource
  method: string
  url: string
  status: number | null
  length: number | null
  protocol: string
  contentType: string
  error: string | null
  label: HistoryLabel | ''
  note: string
}

export type HistoryHit = {
  id: number
  side: 'request' | 'response' | 'url'
  at: number
  snippet: string
}

export function contentTypeOf(responseText: string): string {
  const end = responseText.indexOf('\n\n')
  const head = end === -1 ? responseText.slice(0, 4000) : responseText.slice(0, end)
  const match = /^content-type:[ \t]*([^\n]+)$/im.exec(head)
  return match?.[1]?.trim() ?? ''
}

export function historySummary(detail: ExchangeDetail): HistorySummary {
  return {
    id: detail.id,
    source: detail.source,
    method: detail.method,
    url: detail.url,
    status: detail.status,
    length: detail.length,
    protocol: detail.protocol,
    contentType: contentTypeOf(detail.responseText),
    error: detail.error,
    label: historyLabel(detail.label),
    note: historyNote(detail.note),
  }
}

export type InterceptItem = {
  id: number
  direction: 'request' | 'response'
  method: string
  url: string
  protocol: string
  text: string
  readOnly: boolean
}

export type WebSocketKind = 'text' | 'binary' | 'close' | 'ping' | 'pong'

export type WebSocketBody = {
  kind: WebSocketKind
  text: string
  length: number
  truncated: boolean
}

export type WebSocketFrame = WebSocketBody & { direction: 'client' | 'server' }

export type WebSocketLog = WebSocketFrame & { id: number }

export type PassiveFinding = {
  id: number
  exchangeId: number
  url: string
  method: string
  side: 'request' | 'response'
  name: string
  match: string
  snippet: string
  dedupeKey?: string
}

export type ProxyEvent =
  | { type: 'exchange'; detail: ExchangeDetail; generation?: number }
  | { type: 'intercept'; item: InterceptItem }
  | { type: 'intercept-cancel'; id: number; direction: 'request' | 'response' }
  | { type: 'websocket'; exchangeId: number; message: WebSocketFrame; generation?: number }
  | { type: 'rule-stopped'; rule: SlowRule }

export type InterceptSettings = {
  requests: boolean
  responses: boolean
}

export type RepeatResult = {
  ok: boolean
  protocol: string
  status: number | null
  responseText: string
  error: string | null
  durationMs: number
  // CSRF トークンを入れて送ったときの、実際に送った内容と、そのトークン。
  sentText?: string
  token?: string
  // トークンを取れず、送らなかった。
  tokenFailed?: boolean
}

// off: 終了すると消える。on: 次の起動へ引き継ぐ。busy: ほかの ytProxy が使用中。broken: 残したファイルを開けない、または消せない。
export type WorkState = { mode: 'off' | 'on' | 'busy' | 'broken'; reason: string | null }

export type AppState = {
  host: string
  port: number | null
  preferredPort: number
  verifyUpstream: boolean
  interceptRequests: boolean
  interceptResponses: boolean
  scope: ScopeSettings
  rules: MatchReplaceRule[]
  // 時間がかかりすぎて止めた、Scope と Match & Replace の正規表現。
  slowRules: SlowRule[]
  passiveScan: boolean
  historySplit: boolean
  error: string | null
  cliCommand: string | null
  work: WorkState
}

export type BrowserTab = {
  id: number
  title: string
  url: string
  active: boolean
}

export type BrowserAuthPrompt = {
  id: number
  url: string
  host: string
  port: number
  realm: string
  scheme: string
  isProxy: boolean
}

export type UiEvent =
  | { type: 'state'; state: AppState }
  | { type: 'exchange'; summary: HistorySummary }
  | { type: 'intercept'; item: InterceptItem }
  | { type: 'intercept-sync'; items: InterceptItem[] }
  | { type: 'history-clear' }
  | { type: 'browser-tabs'; tabs: BrowserTab[] }
  | { type: 'browser-auth'; prompt: BrowserAuthPrompt }
  | { type: 'websocket'; exchangeId: number; message: WebSocketLog }
  | { type: 'passive-findings'; exchangeId: number; findings: PassiveFinding[] }

export type BrowserCommand =
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'reload' }
  | { type: 'navigate'; url: string }
  | { type: 'new-tab'; url?: string }
  | { type: 'close-tab'; id: number }
  | { type: 'select-tab'; id: number }
  | { type: 'devtools' }
  | { type: 'clear-storage' }
