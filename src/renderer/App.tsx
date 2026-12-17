import { useCallback, useEffect, useRef, useState } from 'react'
import { mergeSummaries } from '../features/sitemap/group'
import { EMPTY_SCOPE } from '@shared/scope'
import type { AppState, ExchangeDetail, HistorySummary, InterceptItem, InterceptSettings, RepeatResult } from '@shared/types'
import { BrowserAuth } from './BrowserAuth'
import { BrowserChrome } from './BrowserChrome'
import { type FeaturePaneId, workbenchFeatures } from './features'
import { IntruderView } from './IntruderView'
import { ProxyView } from './ProxyView'
import { RaceView } from './RaceView'
import { RepeaterView } from './RepeaterView'
import { SettingsView } from './SettingsView'

type PaneId = 'proxy' | 'repeater' | 'intruder' | 'race' | 'settings' | FeaturePaneId

const DEFAULT_REQUEST = 'GET / HTTP/1.1\nHost: example.com\nAccept: */*\n'

export function App() {
  const view = new URLSearchParams(window.location.search).get('view')
  if (view === 'browser') return <BrowserChrome />
  if (view === 'auth') return <BrowserAuth />
  return <Workbench />
}

function Workbench() {
  const [state, setState] = useState<AppState>({
    host: '127.0.0.1',
    port: null,
    preferredPort: 8080,
    verifyUpstream: true,
    interceptRequests: false,
    interceptResponses: false,
    scope: EMPTY_SCOPE,
    rules: [],
    passiveScan: false,
    historySplit: false,
    error: null,
    cliCommand: null,
  })
  // 保存済みの設定を読み込むまでは設定画面を作らない(初期値のまま保存し直して上書きするのを防ぐ)。
  const [loaded, setLoaded] = useState(false)
  const [history, setHistory] = useState<HistorySummary[]>([])
  const [intercepts, setIntercepts] = useState<InterceptItem[]>([])
  const [pane, setPane] = useState<PaneId>('proxy')
  const [repeatUrl, setRepeatUrl] = useState('https://example.com/')
  const [repeatRequest, setRepeatRequest] = useState(DEFAULT_REQUEST)
  const [intruderUrl, setIntruderUrl] = useState('https://example.com/')
  const [intruderRequest, setIntruderRequest] = useState(DEFAULT_REQUEST)
  const [intruderEpoch, setIntruderEpoch] = useState(0)
  const [raceSend, setRaceSend] = useState<{ nonce: number; url: string; requestText: string } | null>(null)
  const raceNonce = useRef(0)
  const [repeatResult, setRepeatResult] = useState<RepeatResult | null>(null)
  const [repeatPending, setRepeatPending] = useState(false)
  const repeatVersion = useRef(0)
  const [removed] = useState(() => new Set<string>())
  const draftRef = useRef<{ key: string; text: string } | null>(null)

  useEffect(() => {
    const api = window.webproxy
    if (!api) return
    let historyValid = true
    let historyEpoch = 0
    const unsub = api.onEvent((event) => {
      if (event.type === 'state') setState(withTools(event.state))
      if (event.type === 'history-clear') {
        const ticket = ++historyEpoch
        historyValid = false
        setHistory([])
        void api.getHistory().then((items) => {
          if (ticket !== historyEpoch) return
          setHistory((current) => mergeSummaries(items, current).sort((a, b) => b.id - a.id))
        })
      }
      if (event.type === 'exchange') {
        setHistory((current) => mergeHistory(current, [event.summary]))
      }
      if (event.type === 'intercept') {
        const key = holdKey(event.item)
        if (removed.has(key)) return
        setIntercepts((current) => (current.some((item) => holdKey(item) === key) ? current : [...current, event.item]))
        setPane('proxy')
      }
      if (event.type === 'intercept-sync') {
        setIntercepts(event.items.filter((item) => !removed.has(holdKey(item))))
      }
    })
    void api.getState().then((next) => {
      setState(withTools(next))
      setLoaded(true)
    })
    void api.getHistory().then((items) => {
      if (historyValid) setHistory((current) => mergeSummaries(items, current).sort((a, b) => b.id - a.id))
    })
    void api.getIntercepts().then((items) => setIntercepts(items.filter((item) => !removed.has(holdKey(item)))))
    return () => {
      historyEpoch += 1
      historyValid = false
      unsub()
    }
  }, [removed])

  function rememberRemoved(item: InterceptItem) {
    removed.add(holdKey(item))
    if (removed.size > 4096) removed.delete(removed.values().next().value!)
  }

  async function decide(item: InterceptItem, action: 'forward' | 'drop', text: string) {
    rememberRemoved(item)
    setIntercepts((current) => current.filter((entry) => holdKey(entry) !== holdKey(item)))
    await window.webproxy?.decide({ id: item.id, direction: item.direction, action, text })
  }

  async function forwardAll() {
    const snapshot = intercepts.slice()
    for (const item of snapshot) rememberRemoved(item)
    setIntercepts([])
    const next = await window.webproxy?.release(
      snapshot.map((item) => {
        const edited = draftRef.current
        const text = edited && edited.key === holdKey(item) && edited.text !== item.text ? edited.text : undefined
        return text === undefined ? { id: item.id, direction: item.direction } : { id: item.id, direction: item.direction, text }
      }),
    )
    if (next) setState(withTools(next))
  }

  function invalidateRepeat() {
    repeatVersion.current += 1
    setRepeatResult(null)
    setRepeatPending(false)
  }

  async function send() {
    const version = ++repeatVersion.current
    setRepeatResult(null)
    setRepeatPending(true)
    try {
      const result = await window.webproxy?.repeat({ url: repeatUrl, requestText: repeatRequest })
      if (version === repeatVersion.current && result) setRepeatResult(result)
    } finally {
      if (version === repeatVersion.current) setRepeatPending(false)
    }
  }

  const loadDetail = useCallback((id: number) => window.webproxy?.getHistoryItem(id) ?? Promise.resolve(null), [])
  const searchHistory = useCallback((text: string) => {
    const search = window.webproxy?.searchHistory
    return search ? search(text) : Promise.resolve([])
  }, [])

  async function changeIntercept(settings: InterceptSettings) {
    const next = await window.webproxy?.setIntercept(settings)
    if (next) setState(withTools(next))
  }

  async function clearHistory() {
    await window.webproxy?.clearHistory()
  }

  function sendToRepeater(detail: ExchangeDetail) {
    setRepeatUrl(detail.url)
    setRepeatRequest(detail.requestText)
    invalidateRepeat()
    setPane('repeater')
  }

  function sendToIntruder(detail: { url: string; requestText: string }) {
    setIntruderUrl(detail.url)
    setIntruderRequest(detail.requestText)
    setIntruderEpoch((current) => current + 1)
    setPane('intruder')
  }

  function sendToRace(detail: { url: string; requestText: string }) {
    raceNonce.current += 1
    setRaceSend({ nonce: raceNonce.current, url: detail.url, requestText: detail.requestText })
    setPane('race')
  }

  return (
    <div className="app">
      <header className="topbar">
        <strong>ytProxy</strong>
        <span className="muted">{state.port === null ? '起動中' : formatEndpoint(state.host, state.port)}</span>
        {state.cliCommand ? <span className="muted cli-command" title={state.cliCommand}>CLI {state.cliCommand}</span> : null}
        <label>
          <input
            type="checkbox"
            checked={state.interceptRequests}
            onChange={(event) => void changeIntercept({ requests: event.target.checked, responses: state.interceptResponses })}
          />
          Intercept requests
        </label>
        <label>
          <input
            type="checkbox"
            checked={state.interceptResponses}
            onChange={(event) => void changeIntercept({ requests: state.interceptRequests, responses: event.target.checked })}
          />
          Intercept responses
        </label>
        <button type="button" disabled={intercepts.length === 0} onClick={() => void forwardAll()}>
          Forward all
        </button>
        <span className="spacer" />
        <button type="button" className={pane === 'proxy' ? 'active' : ''} onClick={() => setPane('proxy')}>
          Proxy
        </button>
        {workbenchFeatures
          .filter((feature) => feature.place === 'after-proxy')
          .map((feature) => (
            <button key={feature.id} type="button" className={pane === feature.id ? 'active' : ''} onClick={() => setPane(feature.id)}>
              {feature.label}
            </button>
          ))}
        <button type="button" className={pane === 'repeater' ? 'active' : ''} onClick={() => setPane('repeater')}>
          Repeater
        </button>
        <button type="button" className={pane === 'intruder' ? 'active' : ''} onClick={() => setPane('intruder')}>
          Intruder
        </button>
        <button type="button" className={pane === 'race' ? 'active' : ''} onClick={() => setPane('race')}>
          Race
        </button>
        {workbenchFeatures
          .filter((feature) => feature.place === 'tools')
          .map((feature) => (
            <button key={feature.id} type="button" className={pane === feature.id ? 'active' : ''} onClick={() => setPane(feature.id)}>
              {feature.label}
            </button>
          ))}
        <button type="button" className={pane === 'settings' ? 'active' : ''} onClick={() => setPane('settings')}>
          Settings
        </button>
        <button type="button" className="primary" disabled={!state.port} onClick={() => void window.webproxy?.openBrowser()}>
          Open Browser
        </button>
      </header>
      {state.error ? <p className="banner">{state.error}</p> : null}
      {pane === 'proxy' ? (
        <ProxyView
          history={history}
          intercepts={intercepts}
          onDecide={decide}
          onForwardAll={forwardAll}
          onDraft={(item, text) => {
            draftRef.current = { key: holdKey(item), text }
          }}
          onSendToRepeater={sendToRepeater}
          onSendToIntruder={sendToIntruder}
          onSendToRace={sendToRace}
          onClearHistory={clearHistory}
          loadDetail={loadDetail}
          scope={state.scope ?? EMPTY_SCOPE}
          split={state.historySplit}
          search={searchHistory}
          onAnnotate={async (id, patch) => {
            await window.webproxy?.annotateHistory({ id, ...patch })
          }}
        />
      ) : pane === 'repeater' ? (
        <RepeaterView
          url={repeatUrl}
          requestText={repeatRequest}
          pending={repeatPending}
          result={repeatResult}
          onChangeUrl={setRepeatUrl}
          onChangeRequest={setRepeatRequest}
          onSend={() => void send()}
          onSendToIntruder={() => sendToIntruder({ url: repeatUrl, requestText: repeatRequest })}
        />
      ) : null}
      {loaded ? (
        <div className={pane === 'settings' ? 'pane-slot' : 'pane-slot hidden'}>
          <SettingsView
            state={state}
            onApply={async (settings, options) => {
              const payload = options?.toolsOnly ? { ...settings, toolsOnly: true } : settings
              const next = await window.webproxy?.applySettings(payload)
              if (next) setState(withTools(next))
            }}
            onIntercept={(settings) => void changeIntercept(settings)}
            onPassiveScan={(enabled) => {
              void window.webproxy?.setPassiveScan(enabled)?.then((next) => setState(withTools(next)))
            }}
            onHistorySplit={(enabled) => {
              void window.webproxy?.setHistorySplit(enabled)?.then((next) => setState(withTools(next)))
            }}
          />
        </div>
      ) : null}
      {workbenchFeatures.map((feature) => (
        <div key={feature.id} className={pane === feature.id ? 'pane-slot' : 'pane-slot hidden'}>
          <feature.Pane />
        </div>
      ))}
      <div className={pane === 'race' ? 'pane-slot' : 'pane-slot hidden'}>
        <RaceView incoming={raceSend} />
      </div>
      <div className={pane === 'intruder' ? 'pane-slot' : 'pane-slot hidden'}>
        <IntruderView
          key={intruderEpoch}
          url={intruderUrl}
          requestText={intruderRequest}
          scope={state.scope ?? EMPTY_SCOPE}
          onChangeUrl={setIntruderUrl}
          onChangeRequest={setIntruderRequest}
        />
      </div>
    </div>
  )
}

function withTools(state: AppState): AppState {
  return {
    ...state,
    scope: state.scope ?? EMPTY_SCOPE,
    rules: state.rules ?? [],
    passiveScan: state.passiveScan ?? false,
    historySplit: state.historySplit ?? false,
  }
}

function formatEndpoint(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

function holdKey(item: InterceptItem): string {
  return `${item.id}:${item.direction}`
}

function mergeHistory(current: HistorySummary[], incoming: HistorySummary[]): HistorySummary[] {
  let next = current
  for (const item of incoming) {
    const index = next.findIndex((entry) => entry.id === item.id)
    if (index >= 0) {
      if (next === current) next = current.slice()
      next[index] = item
      continue
    }
    if (next === current) next = current.slice()
    const insertAt = next.findIndex((entry) => entry.id < item.id)
    if (insertAt < 0) next.push(item)
    else next.splice(insertAt, 0, item)
  }
  return next
}
