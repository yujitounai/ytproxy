export const HISTORY_LIMIT = 2000

export type ExchangeDetail = {
  id: number
  source: 'proxy' | 'repeater'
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
  port: number | null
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
  | { type: 'exchange'; detail: ExchangeDetail }
  | { type: 'intercept'; item: InterceptItem }
  | { type: 'intercept-sync'; items: InterceptItem[] }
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
