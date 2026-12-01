import { useCallback, useEffect, useRef, useState } from 'react'
import type { AppState, ExchangeDetail, HistorySummary, InterceptItem, InterceptSettings, RepeatResult } from '@shared/types'
import { BrowserChrome } from './BrowserChrome'
import { IntruderView } from './IntruderView'
import { ProxyView } from './ProxyView'
import { RepeaterView } from './RepeaterView'
import { SettingsView } from './SettingsView'

const DEFAULT_REQUEST = 'GET / HTTP/1.1\nHost: example.com\nAccept: */*\n'

export function App() {
  if (new URLSearchParams(window.location.search).get('view') === 'browser') return <BrowserChrome />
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
    error: null,
  })
  const [history, setHistory] = useState<HistorySummary[]>([])
  const [intercepts, setIntercepts] = useState<InterceptItem[]>([])
  const [pane, setPane] = useState<'proxy' | 'repeater' | 'intruder' | 'settings'>('proxy')
  const [repeatUrl, setRepeatUrl] = useState('https://example.com/')
  const [repeatRequest, setRepeatRequest] = useState(DEFAULT_REQUEST)
  const [intruderUrl, setIntruderUrl] = useState('https://example.com/')
  const [intruderRequest, setIntruderRequest] = useState(DEFAULT_REQUEST)
  const [intruderEpoch, setIntruderEpoch] = useState(0)
  const [repeatResult, setRepeatResult] = useState<RepeatResult | null>(null)
  const [repeatPending, setRepeatPending] = useState(false)
  const [removed] = useState(() => new Set<string>())
  const draftRef = useRef<{ key: string; text: string } | null>(null)

  useEffect(() => {
    const api = window.webproxy
    if (!api) return
    const unsub = api.onEvent((event) => {
      if (event.type === 'state') setState(event.state)
      if (event.type === 'history-clear') setHistory([])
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
    void api.getState().then(setState)
    void api.getHistory().then((items) => setHistory((current) => mergeHistory(current, items)))
    void api.getIntercepts().then((items) => setIntercepts(items.filter((item) => !removed.has(holdKey(item)))))
    return unsub
  }, [removed])

  async function decide(item: InterceptItem, action: 'forward' | 'drop', text: string) {
    removed.add(holdKey(item))
    setIntercepts((current) => current.filter((entry) => holdKey(entry) !== holdKey(item)))
    await window.webproxy?.decide({ id: item.id, direction: item.direction, action, text })
  }

  async function forwardAll() {
    const snapshot = intercepts.slice()
    for (const item of snapshot) removed.add(holdKey(item))
    setIntercepts([])
    const next = await window.webproxy?.release(
      snapshot.map((item) => {
        const edited = draftRef.current
        const text = edited && edited.key === holdKey(item) && edited.text !== item.text ? edited.text : undefined
        return text === undefined ? { id: item.id, direction: item.direction } : { id: item.id, direction: item.direction, text }
      }),
    )
    if (next) setState(next)
  }

  async function send() {
    setRepeatPending(true)
    try {
      const result = await window.webproxy?.repeat({ url: repeatUrl, requestText: repeatRequest })
      if (result) setRepeatResult(result)
    } finally {
      setRepeatPending(false)
    }
  }

  const loadDetail = useCallback((id: number) => window.webproxy?.getHistoryItem(id) ?? Promise.resolve(null), [])

  async function changeIntercept(settings: InterceptSettings) {
    const next = await window.webproxy?.setIntercept(settings)
    if (next) setState(next)
  }

  function clearHistory() {
    void window.webproxy?.clearHistory()
  }

  function sendToRepeater(detail: ExchangeDetail) {
    setRepeatUrl(detail.url)
    if (detail.requestText) setRepeatRequest(detail.requestText)
    setRepeatResult(null)
    setPane('repeater')
  }

  function sendToIntruder(detail: { url: string; requestText: string }) {
    setIntruderUrl(detail.url)
    if (detail.requestText) setIntruderRequest(detail.requestText)
    setIntruderEpoch((current) => current + 1)
    setPane('intruder')
  }

  return (
    <div className="app">
      <header className="topbar">
        <strong>WebProxy</strong>
        <span className="muted">{state.port === null ? '起動中' : formatEndpoint(state.host, state.port)}</span>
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
        <button type="button" className={pane === 'repeater' ? 'active' : ''} onClick={() => setPane('repeater')}>
          Repeater
        </button>
        <button type="button" className={pane === 'intruder' ? 'active' : ''} onClick={() => setPane('intruder')}>
          Intruder
        </button>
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
          onClearHistory={clearHistory}
          loadDetail={loadDetail}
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
      ) : pane === 'settings' ? (
        <SettingsView
          state={state}
          onApply={async (settings) => {
            const next = await window.webproxy?.applySettings({ ...settings, port: Number(settings.port) })
            if (next) setState(next)
          }}
          onIntercept={(settings) => void changeIntercept(settings)}
        />
      ) : null}
      <div className={pane === 'intruder' ? 'pane-slot' : 'pane-slot hidden'}>
        <IntruderView key={intruderEpoch} url={intruderUrl} requestText={intruderRequest} onChangeUrl={setIntruderUrl} onChangeRequest={setIntruderRequest} />
      </div>
    </div>
  )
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
