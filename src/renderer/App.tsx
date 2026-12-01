import { useEffect, useState } from 'react'
import type { AppState, ExchangeDetail, InterceptItem, RepeatResult } from '@shared/types'
import { BrowserChrome } from './BrowserChrome'
import { ProxyView } from './ProxyView'
import { RepeaterView } from './RepeaterView'

const DEFAULT_REQUEST = 'GET / HTTP/1.1\nHost: example.com\nAccept: */*\n'

export function App() {
  if (new URLSearchParams(window.location.search).get('view') === 'browser') return <BrowserChrome />
  return <Workbench />
}

function Workbench() {
  const [state, setState] = useState<AppState>({ port: null, interceptRequests: false, interceptResponses: false, error: null })
  const [history, setHistory] = useState<ExchangeDetail[]>([])
  const [intercepts, setIntercepts] = useState<InterceptItem[]>([])
  const [pane, setPane] = useState<'proxy' | 'repeater'>('proxy')
  const [repeatUrl, setRepeatUrl] = useState('https://example.com/')
  const [repeatRequest, setRepeatRequest] = useState(DEFAULT_REQUEST)
  const [repeatResult, setRepeatResult] = useState<RepeatResult | null>(null)
  const [repeatPending, setRepeatPending] = useState(false)
  const [removed] = useState(() => new Set<string>())

  useEffect(() => {
    const api = window.webproxy
    if (!api) return
    const unsub = api.onEvent((event) => {
      if (event.type === 'state') setState(event.state)
      if (event.type === 'exchange') {
        setHistory((current) => mergeHistory(current, [event.detail]))
      }
      if (event.type === 'intercept') {
        const key = holdKey(event.item)
        if (removed.has(key)) return
        setIntercepts((current) => (current.some((item) => holdKey(item) === key) ? current : [...current, event.item]))
        setPane('proxy')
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

  async function send() {
    setRepeatPending(true)
    try {
      const result = await window.webproxy?.repeat({ url: repeatUrl, requestText: repeatRequest })
      if (result) setRepeatResult(result)
    } finally {
      setRepeatPending(false)
    }
  }

  function sendToRepeater(detail: ExchangeDetail) {
    setRepeatUrl(detail.url)
    if (detail.requestText) setRepeatRequest(detail.requestText)
    setRepeatResult(null)
    setPane('repeater')
  }

  return (
    <div className="app">
      <header className="topbar">
        <strong>WebProxy</strong>
        <span className="muted">{state.port ? `127.0.0.1:${state.port}` : '起動中'}</span>
        <label>
          <input
            type="checkbox"
            checked={state.interceptRequests}
            onChange={(event) => void window.webproxy?.setIntercept({ requests: event.target.checked, responses: state.interceptResponses })}
          />
          Intercept requests
        </label>
        <label>
          <input
            type="checkbox"
            checked={state.interceptResponses}
            onChange={(event) => void window.webproxy?.setIntercept({ requests: state.interceptRequests, responses: event.target.checked })}
          />
          Intercept responses
        </label>
        <span className="spacer" />
        <button type="button" className={pane === 'proxy' ? 'active' : ''} onClick={() => setPane('proxy')}>
          Proxy
        </button>
        <button type="button" className={pane === 'repeater' ? 'active' : ''} onClick={() => setPane('repeater')}>
          Repeater
        </button>
        <button type="button" className="primary" disabled={!state.port} onClick={() => void window.webproxy?.openBrowser()}>
          Open Browser
        </button>
      </header>
      {state.error ? <p className="banner">{state.error}</p> : null}
      {pane === 'proxy' ? (
        <ProxyView history={history} intercepts={intercepts} onDecide={decide} onSendToRepeater={sendToRepeater} />
      ) : (
        <RepeaterView
          url={repeatUrl}
          requestText={repeatRequest}
          pending={repeatPending}
          result={repeatResult}
          onChangeUrl={setRepeatUrl}
          onChangeRequest={setRepeatRequest}
          onSend={() => void send()}
        />
      )}
    </div>
  )
}

function holdKey(item: InterceptItem): string {
  return `${item.id}:${item.direction}`
}

function mergeHistory(current: ExchangeDetail[], incoming: ExchangeDetail[]): ExchangeDetail[] {
  const map = new Map<number, ExchangeDetail>()
  for (const item of [...current, ...incoming]) map.set(item.id, item)
  return [...map.values()].sort((a, b) => b.id - a.id).slice(0, 400)
}
