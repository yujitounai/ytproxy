import { useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import { mergeSummaries } from '../features/sitemap/group'
import { activeTab, createRepeaterState, currentMessage, DEFAULT_REPEATER_REQUEST, repeaterReducer } from '@shared/repeater-tabs'
import { EMPTY_SCOPE } from '@shared/scope'
import { hiddenBody, splitEditorMessage } from '@shared/editor-message'
import { findTokenNames, TOKEN_MARK } from '@shared/token'
import type { AppState, ExchangeDetail, HistorySummary, InterceptItem, InterceptSettings } from '@shared/types'
import { AccessView, type AccessIncoming } from './AccessView'
import { BrowserAuth } from './BrowserAuth'
import { BrowserChrome } from './BrowserChrome'
import { addToComparer, ComparerView, EMPTY_COMPARER, type CompareMessage, type ComparerState } from './ComparerView'
import { DecoderContext, DecoderView } from './DecoderView'
import { type FeaturePaneId, workbenchFeatures } from './features'
import { IntruderView } from './IntruderView'
import { ProxyView } from './ProxyView'
import { RaceView, type RaceIncoming } from './RaceView'
import { RepeaterView } from './RepeaterView'
import { SettingsView } from './SettingsView'
import { loadIntruder, type RestoredIntruder } from './useIntruderStore'
import { createTokenStore } from './token-store'
import type { TokenControl } from './TokenPanel'
import { useRepeaterStore } from './useRepeaterStore'

type PaneId = 'proxy' | 'repeater' | 'intruder' | 'race' | 'access' | 'comparer' | 'decoder' | 'settings' | FeaturePaneId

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
    slowRules: [],
    passiveScan: false,
    historySplit: false,
    error: null,
    cliCommand: null,
    work: { mode: 'off', reason: null },
  })
  // 保存済みの設定を読み込むまでは設定画面を作らない(初期値のまま保存し直して上書きするのを防ぐ)。
  const [loaded, setLoaded] = useState(false)
  const [history, setHistory] = useState<HistorySummary[]>([])
  const [intercepts, setIntercepts] = useState<InterceptItem[]>([])
  const [pane, setPane] = useState<PaneId>('proxy')
  const [repeater, dispatchRepeater] = useReducer(repeaterReducer, undefined, createRepeaterState)
  const repeaterTab = activeTab(repeater)
  // 保存済みの送信を読み込む前に送っても、番号が重ならないように時刻から始める。
  const repeatSendId = useRef(Date.now())
  useRepeaterStore(repeater, dispatchRepeater, repeatSendId)
  const [intruderUrl, setIntruderUrl] = useState('https://example.com/')
  const [intruderRequest, setIntruderRequest] = useState(DEFAULT_REPEATER_REQUEST)
  const [intruderEpoch, setIntruderEpoch] = useState(0)
  // 引き継いだ結果とトークンの設定を読み終わるまでは、Intruder の画面を作らない。
  const [intruderWork, setIntruderWork] = useState<{ restored: RestoredIntruder | null; saving: boolean } | null>(null)
  const intruderSent = useRef(false)
  // 描き直す前に続けて届いても消えないように、受け取られるまで並べておく。
  const [raceQueue, setRaceQueue] = useState<RaceIncoming[]>([])
  const [accessQueue, setAccessQueue] = useState<AccessIncoming[]>([])
  const sendNonce = useRef(0)
  const takeRace = useCallback((nonce: number) => setRaceQueue((current) => current.filter((item) => item.nonce !== nonce)), [])
  const takeAccess = useCallback((nonce: number) => setAccessQueue((current) => current.filter((item) => item.nonce !== nonce)), [])
  const [tokenStore] = useState(() =>
    createTokenStore({
      load: async () => (await window.webproxy?.loadToken()) ?? null,
      save: (source) => {
        window.webproxy?.saveToken(source).catch(() => {
          // 理由は main が画面の上に出す。
        })
      },
    }),
  )
  const { source: tokenSource, ready: tokenReady } = useSyncExternalStore(tokenStore.subscribe, tokenStore.snapshot)
  const [tokenOpen, setTokenOpen] = useState(false)
  const token: TokenControl = { source: tokenSource, ready: tokenReady, open: tokenOpen, onOpen: setTokenOpen, onChange: tokenStore.change }
  const [comparer, setComparer] = useState(EMPTY_COMPARER)
  const comparerRef = useRef(comparer)
  const [decoderInput, setDecoderInput] = useState<{ nonce: number; text: string } | null>(null)
  const sendToDecoder = useCallback((text: string) => {
    setDecoderInput((current) => ({ nonce: (current?.nonce ?? 0) + 1, text }))
    setPane('decoder')
  }, [])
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

  useEffect(() => {
    let active = true
    void loadIntruder()
      .then((restored) => {
        // 読み込み中に Send to Intruder されていたら、そちらを使う。
        if (!active || intruderSent.current) return
        if (restored) {
          setIntruderUrl(restored.saved.form.url)
          setIntruderRequest(restored.saved.form.requestText)
        }
        setIntruderWork({ restored, saving: true })
      })
      .catch((cause: unknown) => {
        console.error('[intruder]', cause)
        if (active) setIntruderWork({ restored: null, saving: false })
      })
    return () => {
      active = false
    }
  }, [])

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

  async function send() {
    const sendId = ++repeatSendId.current
    const message = currentMessage(repeaterTab)
    const started = Date.now()
    dispatchRepeater({ type: 'send', tabId: repeaterTab.id, sendId, ...message })
    let failure = '送信できませんでした'
    // トークンを使うときだけ、引き継いだ設定を読み終わるまで待つ。
    const source = message.requestText.includes(TOKEN_MARK) ? await tokenStore.read() : undefined
    const result = await window.webproxy?.repeat({ ...message, token: source }).catch((cause: unknown) => {
      if (cause instanceof Error) failure = cause.message
      return undefined
    })
    dispatchRepeater({
      type: 'settle',
      sendId,
      result: result ?? { ok: false, protocol: '', status: null, responseText: '', error: failure, durationMs: Date.now() - started },
    })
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
    dispatchRepeater({ type: 'open', url: detail.url, requestText: detail.requestText })
    setPane('repeater')
  }

  function sendToIntruder(detail: { url: string; requestText: string }) {
    setIntruderUrl(detail.url)
    setIntruderRequest(detail.requestText)
    intruderSent.current = true
    setIntruderWork((current) => ({ restored: null, saving: current?.saving ?? true }))
    setIntruderEpoch((current) => current + 1)
    setPane('intruder')
  }

  function sendToRace(detail: { url: string; requestText: string }) {
    const nonce = ++sendNonce.current
    setRaceQueue((current) => [...current, { nonce, url: detail.url, requestText: detail.requestText }])
    setPane('race')
  }

  function sendToAccess(detail: ExchangeDetail, use: AccessIncoming['use']) {
    const nonce = ++sendNonce.current
    setAccessQueue((current) => [...current, { nonce, use, detail }])
    setPane('access')
  }

  // 返した文は、履歴の画面に出す。
  function takeTokenSource(detail: ExchangeDetail): string {
    if (!/^https?:/i.test(detail.url)) return 'http と https のリクエストだけ使えます'
    if (hiddenBody(splitEditorMessage(detail.requestText).bodyText)) return '本文を文字にできないリクエストなので使えません'
    const candidates = findTokenNames(detail.responseText)
    tokenStore.change({ url: detail.url, requestText: detail.requestText, kind: 'name', pattern: candidates[0] ?? '', candidates })
    setTokenOpen(true)
    return candidates[0]
      ? `CSRF トークンの取得元にしました。名前は ${candidates[0]} です。Repeater か Intruder の CSRF token で確かめられます`
      : 'CSRF トークンの取得元にしました。トークンらしい名前は見つかりません。Repeater か Intruder の CSRF token で指定してください'
  }

  // 描き直す前に続けて変えても、直前の変更の上に重ねる。
  function changeComparer(change: (current: ComparerState) => ComparerState): ComparerState {
    comparerRef.current = change(comparerRef.current)
    setComparer(comparerRef.current)
    return comparerRef.current
  }

  // 2 件そろうまでは、今の画面で続けて選べるように移らない。返した文は、その画面に出す。
  function sendToComparer(message: CompareMessage): string {
    const next = changeComparer((current) => addToComparer(current, message))
    if (next.right !== null) setPane('comparer')
    return next.right === null ? 'Comparer に入れました。比べる相手も Send to Comparer で送ってください' : 'Comparer に入れました'
  }

  const content = (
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
        <button type="button" className={pane === 'access' ? 'active' : ''} onClick={() => setPane('access')}>
          Access
        </button>
        <button type="button" className={pane === 'comparer' ? 'active' : ''} onClick={() => setPane('comparer')}>
          Comparer
        </button>
        <button type="button" className={pane === 'decoder' ? 'active' : ''} onClick={() => setPane('decoder')}>
          Decoder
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
      {state.work.mode === 'busy' ? (
        <p className="banner">ほかの ytProxy が残した作業を使っています。この画面の作業は、終了すると消えます。</p>
      ) : state.work.mode === 'broken' ? (
        <p className="banner">残した作業を使えません({state.work.reason})。この画面の作業は、終了すると消えます。Settings で引き継ぎをオフにすると、そのファイルを消します。</p>
      ) : null}
      {state.slowRules.length > 0 ? (
        <p className="banner">
          時間がかかりすぎる正規表現を止めました: {state.slowRules.map((rule) => `${rule.kind === 'scope' ? 'Scope' : 'Match & Replace'}「${rule.pattern}」`).join('、')}。Settings で直すまで、このルールは使いません。
        </p>
      ) : null}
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
          onSendToAccess={sendToAccess}
          onTakeTokenSource={takeTokenSource}
          onSendToComparer={sendToComparer}
          onClearHistory={clearHistory}
          loadDetail={loadDetail}
          scope={state.scope ?? EMPTY_SCOPE}
          slowRules={state.slowRules}
          insecure={!state.verifyUpstream}
          split={state.historySplit}
          search={searchHistory}
          onAnnotate={async (id, patch) => {
            await window.webproxy?.annotateHistory({ id, ...patch })
          }}
        />
      ) : pane === 'repeater' ? (
        <RepeaterView
          tabs={repeater.tabs}
          tab={repeaterTab}
          onSelectTab={(tabId) => dispatchRepeater({ type: 'select', tabId })}
          onCloseTab={(tabId) => dispatchRepeater({ type: 'close', tabId })}
          onAddTab={() => dispatchRepeater({ type: 'add' })}
          onMove={(step) => dispatchRepeater({ type: 'move', tabId: repeaterTab.id, step })}
          onEdit={(patch) => dispatchRepeater({ type: 'edit', tabId: repeaterTab.id, ...patch })}
          onSend={() => void send()}
          onSendToIntruder={() => sendToIntruder(currentMessage(repeaterTab))}
          onSendToComparer={sendToComparer}
          insecure={!state.verifyUpstream}
          token={token}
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
            onKeepWork={async (keep) => {
              const next = await window.webproxy?.setKeepWork(keep)
              if (next) setState(withTools(next))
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
        <RaceView incoming={raceQueue[0] ?? null} onTaken={takeRace} />
      </div>
      <div className={pane === 'access' ? 'pane-slot' : 'pane-slot hidden'}>
        <AccessView incoming={accessQueue[0] ?? null} onTaken={takeAccess} />
      </div>
      {pane === 'comparer' ? <ComparerView state={comparer} onChange={changeComparer} /> : null}
      <div className={pane === 'decoder' ? 'pane-slot' : 'pane-slot hidden'}>
        <DecoderView incoming={decoderInput} />
      </div>
      <div className={pane === 'intruder' ? 'pane-slot' : 'pane-slot hidden'}>
        {intruderWork && tokenReady ? (
          <IntruderView
            key={intruderEpoch}
            url={intruderUrl}
            requestText={intruderRequest}
            onChangeUrl={setIntruderUrl}
            onChangeRequest={setIntruderRequest}
            restored={intruderWork.restored}
            saving={intruderWork.saving}
            token={token}
            onSendToComparer={sendToComparer}
          />
        ) : (
          <p className="empty-pane">前回の結果を読み込んでいます。</p>
        )}
      </div>
    </div>
  )
  return <DecoderContext value={sendToDecoder}>{content}</DecoderContext>
}

function withTools(state: AppState): AppState {
  return {
    ...state,
    scope: state.scope ?? EMPTY_SCOPE,
    rules: state.rules ?? [],
    slowRules: state.slowRules ?? [],
    passiveScan: state.passiveScan ?? false,
    historySplit: state.historySplit ?? false,
    work: state.work ?? { mode: 'off', reason: null },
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
