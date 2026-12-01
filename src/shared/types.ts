export type ExchangeDetail = {
  id: number
  source: 'proxy' | 'repeater' | 'intruder'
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
}

export type HistorySummary = {
  id: number
  source: 'proxy' | 'repeater' | 'intruder'
  method: string
  url: string
  status: number | null
  length: number | null
  protocol: string
  error: string | null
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
    error: detail.error,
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

export type ProxyEvent =
  | { type: 'exchange'; detail: ExchangeDetail }
  | { type: 'intercept'; item: InterceptItem }
  | { type: 'intercept-cancel'; id: number; direction: 'request' | 'response' }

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
}

export type AppState = {
  host: string
  port: number | null
  preferredPort: number
  verifyUpstream: boolean
  interceptRequests: boolean
  interceptResponses: boolean
  error: string | null
}

export type BrowserTab = {
  id: number
  title: string
  url: string
  active: boolean
}

export type UiEvent =
  | { type: 'state'; state: AppState }
  | { type: 'exchange'; summary: HistorySummary }
  | { type: 'intercept'; item: InterceptItem }
  | { type: 'intercept-sync'; items: InterceptItem[] }
  | { type: 'history-clear' }
  | { type: 'browser-tabs'; tabs: BrowserTab[] }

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
