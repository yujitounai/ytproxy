import { contextBridge, ipcRenderer } from 'electron'
import type { SendGroupMode, SendGroupResponse } from '../shared/group-send.js'
import type { AttackRow } from '../shared/intruder-results.js'
import type { IntruderPatch, SavedIntruder } from '../shared/intruder-saved.js'
import type { RepeaterPatch, StoredRepeater } from '../shared/repeater-saved.js'
import type { ProxySettings } from '../shared/settings.js'
import type { TokenSource, TokenTest } from '../shared/token.js'
import type { AppState, BrowserAuthPrompt, BrowserCommand, BrowserTab, ExchangeDetail, HistoryHit, HistoryLabel, HistorySummary, InterceptItem, InterceptSettings, PassiveFinding, RepeatResult, RepeatSource, UiEvent, WebSocketLog } from '../shared/types.js'

const api = {
  getState: (): Promise<AppState> => ipcRenderer.invoke('state:get'),
  getHistory: (): Promise<HistorySummary[]> => ipcRenderer.invoke('history:get'),
  searchHistory: (text: string): Promise<HistoryHit[]> => ipcRenderer.invoke('history:search', text),
  getHistoryItem: (id: number): Promise<ExchangeDetail | null> => ipcRenderer.invoke('history:item', id),
  annotateHistory: (input: { id: number; label?: HistoryLabel | ''; note?: string }): Promise<HistorySummary | null> =>
    ipcRenderer.invoke('history:annotate', input),
  webSocketMessages: (id: number): Promise<WebSocketLog[]> => ipcRenderer.invoke('history:websocket', id),
  clearHistory: (): Promise<void> => ipcRenderer.invoke('history:clear'),
  saveLog: (): Promise<string | null> => ipcRenderer.invoke('history:save'),
  openLog: (): Promise<string | null> => ipcRenderer.invoke('history:open'),
  getIntercepts: (): Promise<InterceptItem[]> => ipcRenderer.invoke('intercepts:get'),
  getTabs: (): Promise<BrowserTab[]> => ipcRenderer.invoke('browser:tabs'),
  applySettings: (settings: ProxySettings & { toolsOnly?: boolean }): Promise<AppState> => ipcRenderer.invoke('settings:apply', settings),
  setKeepWork: (keep: boolean): Promise<AppState> => ipcRenderer.invoke('work:set', keep),
  loadRepeater: (): Promise<StoredRepeater | null> => ipcRenderer.invoke('repeater:load'),
  saveRepeater: (patch: RepeaterPatch): Promise<void> => ipcRenderer.invoke('repeater:save', patch),
  flushRepeater: (patch: RepeaterPatch): void => {
    ipcRenderer.sendSync('repeater:flush', patch)
  },
  loadIntruder: (): Promise<Omit<SavedIntruder, 'rows'> | null> => ipcRenderer.invoke('intruder:load'),
  loadIntruderRows: (from: number): Promise<AttackRow[]> => ipcRenderer.invoke('intruder:rows', from),
  saveIntruder: (patch: IntruderPatch): Promise<void> => ipcRenderer.invoke('intruder:save', patch),
  flushIntruder: (patch: IntruderPatch): void => {
    ipcRenderer.sendSync('intruder:flush', patch)
  },
  checkScope: (urls: string[]): Promise<boolean[]> => ipcRenderer.invoke('scope:check', urls),
  setIntercept: (settings: InterceptSettings): Promise<AppState> => ipcRenderer.invoke('intercept:set', settings),
  setPassiveScan: (enabled: boolean): Promise<AppState> => ipcRenderer.invoke('passive-scan:set', enabled),
  setHistorySplit: (enabled: boolean): Promise<AppState> => ipcRenderer.invoke('history-split:set', enabled),
  passiveFindings: (): Promise<PassiveFinding[]> => ipcRenderer.invoke('passive-scan:list'),
  decide: (input: { id: number; direction: 'request' | 'response'; action: 'forward' | 'drop'; text: string }): Promise<void> =>
    ipcRenderer.invoke('intercept:decide', input),
  release: (overrides: Array<{ id: number; direction: 'request' | 'response'; text?: string }>): Promise<AppState> =>
    ipcRenderer.invoke('intercept:release', overrides),
  repeat: (input: { url: string; requestText: string; source?: RepeatSource; token?: TokenSource }): Promise<RepeatResult> =>
    ipcRenderer.invoke('repeat', input),
  testToken: (input: { url: string; requestText: string; source: RepeatSource; token: TokenSource }): Promise<TokenTest> => ipcRenderer.invoke('token:test', input),
  loadToken: (): Promise<TokenSource | null> => ipcRenderer.invoke('token:load'),
  saveToken: (source: TokenSource): Promise<void> => ipcRenderer.invoke('token:save', source),
  sendGroup: (input: { mode: SendGroupMode; items: { url: string; requestText: string }[] }): Promise<SendGroupResponse> =>
    ipcRenderer.invoke('group:send', input),
  openBrowser: (): Promise<void> => ipcRenderer.invoke('browser:open'),
  browser: (command: BrowserCommand): Promise<void> => ipcRenderer.invoke('browser:command', command),
  currentBrowserAuth: (): Promise<BrowserAuthPrompt | null> => ipcRenderer.invoke('browser:auth-current'),
  replyBrowserAuth: (reply: { id: number; username: string; password: string } | { id: number; cancel: true }): Promise<void> =>
    ipcRenderer.invoke('browser:auth-reply', reply),
  onEvent: (listener: (event: UiEvent) => void): (() => void) => {
    const wrapped = (_event: unknown, payload: UiEvent) => listener(payload)
    ipcRenderer.on('ui-event', wrapped)
    return () => ipcRenderer.removeListener('ui-event', wrapped)
  },
}

contextBridge.exposeInMainWorld('webproxy', api)

export type WebProxyApi = typeof api
