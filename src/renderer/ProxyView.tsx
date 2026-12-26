import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { matchesSummary, type HistoryFilter } from '@shared/history-filter'
import type { SlowRule } from '@shared/regex-runner'
import type { ScopeSettings } from '@shared/scope'
import { HISTORY_LABEL_NAMES, HISTORY_LABELS, NOTE_LIMIT, type ExchangeDetail, type HistoryHit, type HistoryLabel, type HistorySummary, type InterceptItem, type WebSocketLog } from '@shared/types'
import { copyCurl, copyText } from './clipboard'
import type { CompareMessage } from './ComparerView'
import { ContextMenu } from './ContextMenu'
import { MessagePane } from './MessagePane'
import { useScopeCheck } from './useScopeCheck'

const EMPTY_FILTER: HistoryFilter = { scopeOnly: false, method: '', status: '', extension: '', mime: '', label: '' }
const HISTORY_COLUMNS = 7

const ROW_HEIGHT = 28

type HistoryMenuState = { x: number; y: number; item: HistorySummary | null }

export function ProxyView(props: {
  history: HistorySummary[]
  loadDetail: (id: number) => Promise<ExchangeDetail | null>
  intercepts: InterceptItem[]
  onDecide: (item: InterceptItem, action: 'forward' | 'drop', text: string) => Promise<void>
  onForwardAll: () => Promise<void>
  onDraft: (item: InterceptItem, text: string) => void
  onSendToRepeater: (detail: ExchangeDetail) => void
  onSendToIntruder: (detail: ExchangeDetail) => void
  onSendToRace: (detail: ExchangeDetail) => void
  onSendToAccess: (detail: ExchangeDetail, use: 'request' | 'user') => void
  onTakeTokenSource: (detail: ExchangeDetail) => string
  onSendToComparer: (message: CompareMessage) => string
  onClearHistory: () => Promise<void>
  scope: ScopeSettings
  slowRules: SlowRule[]
  insecure: boolean
  split: boolean
  search: (text: string) => Promise<HistoryHit[]>
  onAnnotate: (id: number, patch: { label?: HistoryLabel | ''; note?: string }) => Promise<void>
}) {
  const [filter, setFilter] = useState<HistoryFilter>(EMPTY_FILTER)
  const inScope = useScopeCheck(props.history, props.scope, props.slowRules, filter.scopeOnly)
  const [text, setText] = useState('')
  const [hits, setHits] = useState<Map<number, HistoryHit>>(new Map())
  const [searching, setSearching] = useState(false)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [side, setSide] = useState<'request' | 'response'>('request')
  const [menu, setMenu] = useState<HistoryMenuState | null>(null)
  const [saveNote, setSaveNote] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [openDetail, setOpenDetail] = useState<ExchangeDetail | null>(null)
  const [socketMessages, setSocketMessages] = useState<WebSocketLog[]>([])
  const [noteDraft, setNoteDraft] = useState('')
  const [noteId, setNoteId] = useState<number | null>(null)
  const socketLogRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewHeight, setViewHeight] = useState(400)
  const wrapRef = useRef<HTMLDivElement>(null)
  const needle = text.trim().toLowerCase()
  const rows = useMemo(
    () =>
      props.history.filter((item) => {
        if (!matchesSummary(item, filter, inScope)) return false
        if (!needle) return true
        const summary = `${item.method} ${item.url} ${item.status ?? ''} ${item.protocol} ${item.error ?? ''} ${item.source} ${item.contentType} ${item.note}`.toLowerCase()
        return summary.includes(needle) || hits.has(item.id)
      }),
    [props.history, inScope, filter, needle, hits],
  )
  const displayed = rows.find((item) => item.id === selectedId) ?? rows[0] ?? null
  const openId = displayed?.id ?? null
  if (openId !== noteId) {
    setNoteId(openId)
    setNoteDraft(displayed?.note ?? '')
  }
  const detailStamp = displayed ? `${displayed.id}:${displayed.status ?? ''}:${displayed.length ?? ''}:${displayed.error ?? ''}` : ''
  const held = props.intercepts[0] ?? null
  const windowStart = rows.length === 0 ? 0 : Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 12)
  const windowEnd = Math.min(rows.length, Math.ceil((scrollTop + viewHeight) / ROW_HEIGHT) + 12)
  const visibleRows = rows.slice(windowStart, windowEnd)

  useEffect(() => {
    const node = wrapRef.current
    if (!node) return
    const measure = () => setViewHeight(node.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const filterKey = `${filter.scopeOnly}|${filter.method}|${filter.status}|${filter.extension}|${filter.mime}|${needle}`
  useEffect(() => {
    const node = wrapRef.current
    if (!node) return
    node.scrollTop = 0
    setScrollTop(0)
  }, [filterKey])

  // 検索は入力が変わったときに 1 回走らせ、通信が増えたときは数秒おきに結果だけ差し替える。
  // 結果を空にしないので、通信中でも本文だけにヒットした行が点滅して消えない。
  const historyRef = useRef(props.history)
  historyRef.current = props.history
  const searchSeq = useRef(0)
  const searched = useRef<{ needle: string; history: HistorySummary[] } | null>(null)
  const searchFn = props.search

  useEffect(() => {
    if (!needle) {
      searchSeq.current += 1
      searched.current = null
      setHits(new Map())
      setSearching(false)
      return
    }
    const run = (reset: boolean) => {
      const seq = ++searchSeq.current
      const snapshot = historyRef.current
      if (reset) setSearching(true)
      void searchFn(text).then((found) => {
        if (seq !== searchSeq.current) return
        searched.current = { needle, history: snapshot }
        setHits(new Map(found.map((hit) => [hit.id, hit])))
        setSearching(false)
      })
    }
    setHits(new Map())
    const first = setTimeout(() => run(true), 200)
    const refresh = setInterval(() => {
      const last = searched.current
      if (last && last.needle === needle && last.history !== historyRef.current) run(false)
    }, 3000)
    return () => {
      searchSeq.current += 1
      clearTimeout(first)
      clearInterval(refresh)
    }
  }, [needle, text, searchFn])

  const displayedId = displayed?.id ?? null
  const displayedHit = displayed ? hits.get(displayed.id) : undefined
  useEffect(() => {
    if (displayedHit?.side === 'request' || displayedHit?.side === 'response') setSide(displayedHit.side)
  }, [displayedId, displayedHit?.side])
  useEffect(() => {
    if (displayedId === null) {
      setOpenDetail(null)
      return
    }
    let cancel = false
    void props.loadDetail(displayedId).then((item) => {
      if (!cancel) setOpenDetail(item)
    })
    return () => {
      cancel = true
    }
  }, [displayedId, detailStamp, props.loadDetail])

  const showSocket = displayed?.protocol === 'WebSocket'
  useEffect(() => {
    if (!showSocket || displayedId === null) {
      setSocketMessages([])
      return
    }
    const api = window.webproxy
    if (!api) return
    let cancel = false
    void api.webSocketMessages(displayedId).then((items) => {
      if (cancel) return
      setSocketMessages((current) => mergeSocketMessages(items, current))
    })
    const stop = api.onEvent((event) => {
      if (event.type === 'history-clear') {
        setSocketMessages([])
        return
      }
      if (event.type !== 'websocket' || event.exchangeId !== displayedId) return
      setSocketMessages((current) => (current.some((item) => item.id === event.message.id) ? current : [...current, event.message]))
    })
    return () => {
      cancel = true
      stop()
    }
  }, [displayedId, showSocket])
  useEffect(() => {
    const node = socketLogRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [socketMessages])

  async function sendRow(id: number, target: 'repeater' | 'intruder' | 'race' | 'access' | 'access-user') {
    const detail = await props.loadDetail(id)
    if (!detail?.requestText.trim()) {
      setSaveNote('送信できるリクエストがありません')
      return
    }
    if (target === 'repeater') props.onSendToRepeater(detail)
    else if (target === 'intruder') props.onSendToIntruder(detail)
    else if (target === 'race') props.onSendToRace(detail)
    else props.onSendToAccess(detail, target === 'access' ? 'request' : 'user')
  }

  async function takeRowAsToken(id: number) {
    const detail = await props.loadDetail(id).catch(() => null)
    setSaveNote(detail?.requestText.trim() ? props.onTakeTokenSource(detail) : '送信できるリクエストがありません')
  }

  async function compareRow(id: number) {
    const detail = await props.loadDetail(id).catch(() => null)
    if (!detail) {
      setSaveNote('この通信を読み込めませんでした')
      return
    }
    const { method, url, status, requestText, responseText } = detail
    setSaveNote(props.onSendToComparer({ label: `#${id} ${method} ${url} ${status ?? ''}`, requestText, responseText }))
  }

  async function copyRowCurl(id: number) {
    const detail = await props.loadDetail(id).catch(() => null)
    setSaveNote(detail?.requestText ? await copyCurl({ url: detail.url, requestText: detail.requestText, insecure: props.insecure }) : 'curl にできるリクエストがありません')
  }

  async function copyPart(id: number, part: 'request' | 'response' | 'both') {
    const label = part === 'request' ? 'リクエスト' : part === 'response' ? 'レスポンス' : 'リクエストとレスポンス'
    try {
      const detail = await props.loadDetail(id)
      const request = detail?.requestText ?? ''
      const response = detail?.responseText ?? ''
      // 両方のときは、どこまでがリクエストか分かるよう見出しで区切る。応答がまだなければ、あるほうだけ。
      const text =
        part === 'request'
          ? request
          : part === 'response'
            ? response
            : [request && `----- Request -----\n${request}`, response && `----- Response -----\n${response}`].filter(Boolean).join('\n\n')
      if (!text) {
        setSaveNote(`コピーできる${label}がありません`)
        return
      }
      await copyText(text)
      setSaveNote(part === 'both' && (!request || !response) ? `${request ? 'リクエスト' : 'レスポンス'}だけをコピーしました(もう一方はありません)` : `${label}をコピーしました`)
    } catch {
      setSaveNote(`${label}をコピーできませんでした`)
    }
  }

  function openMenu(event: ReactMouseEvent) {
    event.preventDefault()
    const row = (event.target as HTMLElement).closest('tr[data-id]')
    const id = row ? Number(row.getAttribute('data-id')) : Number.NaN
    const item = rows.find((entry) => entry.id === id) ?? null
    if (item) setSelectedId(item.id)
    setMenu({ x: event.clientX, y: event.clientY, item })
  }

  useEffect(() => {
    const api = window.webproxy
    if (!api) return
    return api.onEvent((event) => {
      if (event.type !== 'history-clear') return
      setSelectedId(null)
      setOpenDetail(null)
      setHits(new Map())
    })
  }, [])

  async function openLog() {
    setMenu(null)
    setSaving(true)
    setSaveNote(null)
    try {
      const path = await window.webproxy?.openLog()
      if (path) setSaveNote(`開きました: ${path}`)
    } catch (error) {
      setSaveNote(error instanceof Error ? error.message : 'ログを開けませんでした')
    } finally {
      setSaving(false)
    }
  }

  async function saveLog() {
    setMenu(null)
    setSaving(true)
    setSaveNote(null)
    try {
      const path = await window.webproxy?.saveLog()
      if (path) setSaveNote(`保存しました: ${path}`)
    } catch (error) {
      setSaveNote(error instanceof Error ? error.message : '保存に失敗しました')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="split">
      <section className="history">
        <div className="panel-head">
          <h2>HTTP history</h2>
          <label className="check">
            <input
              type="checkbox"
              checked={filter.scopeOnly}
              disabled={!props.scope.enabled}
              onChange={(event) => setFilter({ ...filter, scopeOnly: event.target.checked })}
            />
            Scope 内のみ
          </label>
        </div>
        <div className="filter-bar">
          <label>
            Method
            <input value={filter.method} onChange={(event) => setFilter({ ...filter, method: event.target.value })} placeholder="GET, POST" spellCheck={false} />
          </label>
          <label>
            Status
            <input value={filter.status} onChange={(event) => setFilter({ ...filter, status: event.target.value })} placeholder="200, 2xx" spellCheck={false} />
          </label>
          <label>
            Ext
            <input value={filter.extension} onChange={(event) => setFilter({ ...filter, extension: event.target.value })} placeholder="js, png" spellCheck={false} />
          </label>
          <label>
            MIME
            <input value={filter.mime} onChange={(event) => setFilter({ ...filter, mime: event.target.value })} placeholder="json" spellCheck={false} />
          </label>
          <label>
            色
            <select value={filter.label} onChange={(event) => setFilter({ ...filter, label: event.target.value as HistoryFilter['label'] })}>
              <option value="">すべて</option>
              {HISTORY_LABELS.map((color) => (
                <option key={color} value={color}>
                  {HISTORY_LABEL_NAMES[color]}
                </option>
              ))}
              <option value="none">なし</option>
            </select>
          </label>
          <label>
            Search
            <input className="search" value={text} onChange={(event) => setText(event.target.value)} placeholder="cookie, API key" spellCheck={false} />
          </label>
          {searching ? <span className="muted">検索中</span> : null}
          {hits.size >= 500 ? <span className="muted">本文の一致は新しい 500 件までです</span> : null}
        </div>
        {saveNote ? (
          <p className="note save-note" title={saveNote}>
            {saveNote}
          </p>
        ) : null}
        <div className="table-wrap" ref={wrapRef} onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)} onContextMenu={openMenu}>
          <table>
            <thead>
              <tr>
                <th className="label-col" />
                <th>#</th>
                <th>Method</th>
                <th>URL</th>
                <th>Status</th>
                <th>Len</th>
                <th>Proto</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr className="empty-row">
                  <td colSpan={HISTORY_COLUMNS} className="empty">
                    {props.history.length === 0
                      ? '履歴はまだありません。Open Browser から開くか、上部の待受アドレスへプロキシを向けたクライアントから送ってください。'
                      : '条件に一致する履歴はありません。'}
                  </td>
                </tr>
              ) : (
                <>
                  <tr className="spacer" aria-hidden="true">
                    <td colSpan={HISTORY_COLUMNS} style={{ height: windowStart * ROW_HEIGHT }} />
                  </tr>
                  {visibleRows.map((item) => (
                    <tr
                      key={item.id}
                      data-id={item.id}
                      className={`${displayed?.id === item.id ? 'selected' : ''}${item.label ? ` label-${item.label}` : ''}`}
                      title={item.note || undefined}
                      onClick={() => setSelectedId(item.id)}
                    >
                      <td className="label-cell">
                        <span className={item.label ? `history-dot ${item.label}` : 'history-dot'} />
                      </td>
                      <td>{item.id}</td>
                      <td>{item.method}</td>
                      <td className="url" title={item.url}>
                        {item.source === 'repeater' ? <span className="tag">Repeater</span> : null}
                        {item.source === 'intruder' ? <span className="tag">Intruder</span> : null}
                        {item.source === 'race' ? <span className="tag">Race</span> : null}
                        {item.source === 'access' ? <span className="tag">Access</span> : null}
                        {item.source === 'token' ? <span className="tag">Token</span> : null}
                        {item.url}
                      </td>
                      <td>{item.error ? 'ERR' : (item.status ?? '…')}</td>
                      <td>{item.length ?? ''}</td>
                      <td>{item.protocol}</td>
                    </tr>
                  ))}
                  <tr className="spacer" aria-hidden="true">
                    <td colSpan={HISTORY_COLUMNS} style={{ height: (rows.length - windowEnd) * ROW_HEIGHT }} />
                  </tr>
                </>
              )}
            </tbody>
          </table>
        </div>
        {menu ? (
          <HistoryMenu
            menu={menu}
            canClear={props.history.length > 0}
            onClose={() => setMenu(null)}
            onSendToRepeater={() => {
              if (!menu.item) return
              const id = menu.item.id
              setMenu(null)
              void sendRow(id, 'repeater')
            }}
            onSendToIntruder={() => {
              if (!menu.item) return
              const id = menu.item.id
              setMenu(null)
              void sendRow(id, 'intruder')
            }}
            onSendToRace={() => {
              if (!menu.item) return
              const id = menu.item.id
              setMenu(null)
              void sendRow(id, 'race')
            }}
            onSendToAccess={(target) => {
              if (!menu.item) return
              const id = menu.item.id
              setMenu(null)
              void sendRow(id, target)
            }}
            onTakeTokenSource={() => {
              if (!menu.item) return
              const id = menu.item.id
              setMenu(null)
              void takeRowAsToken(id)
            }}
            onSendToComparer={() => {
              if (!menu.item) return
              const id = menu.item.id
              setMenu(null)
              void compareRow(id)
            }}
            onCopyUrl={() => {
              const url = menu.item?.url ?? ''
              if (!url) return
              setMenu(null)
              void copyText(url).catch(() => setSaveNote('URL をコピーできませんでした'))
            }}
            onCopyPart={(part) => {
              if (!menu.item) return
              const id = menu.item.id
              setMenu(null)
              void copyPart(id, part)
            }}
            onCopyCurl={() => {
              if (!menu.item) return
              const id = menu.item.id
              setMenu(null)
              void copyRowCurl(id)
            }}
            onOpenLog={() => void openLog()}
            onSaveLog={() => void saveLog()}
            saving={saving}
            onLabel={(label) => {
              if (!menu.item) return
              const id = menu.item.id
              setMenu(null)
              void props.onAnnotate(id, { label })
            }}
            onClearHistory={() => {
              setMenu(null)
              void props.onClearHistory().catch((error: unknown) => {
                setSaveNote(error instanceof Error ? error.message : '履歴を消去できませんでした')
              })
            }}
          />
        ) : null}
      </section>
      <section className="editor">
        {held ? (
          <InterceptEditor
            item={held}
            pendingCount={props.intercepts.length}
            onDecide={props.onDecide}
            onForwardAll={props.onForwardAll}
            onDraft={props.onDraft}
          />
        ) : displayed ? (
          <>
            <div className="panel-head">
              {props.split ? null : (
                <div className="segmented">
                  <button className={side === 'request' ? 'active' : ''} type="button" onClick={() => setSide('request')}>
                    Request
                  </button>
                  <button className={side === 'response' ? 'active' : ''} type="button" onClick={() => setSide('response')}>
                    Response
                  </button>
                </div>
              )}
              <div className="label-choices" role="group" aria-label="色ラベル">
                {HISTORY_LABELS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    className={`label-swatch ${color}${displayed.label === color ? ' active' : ''}`}
                    aria-label={HISTORY_LABEL_NAMES[color]}
                    aria-pressed={displayed.label === color}
                    title={displayed.label === color ? `${HISTORY_LABEL_NAMES[color]}を外す` : HISTORY_LABEL_NAMES[color]}
                    onClick={() => void props.onAnnotate(displayed.id, { label: displayed.label === color ? '' : color })}
                  />
                ))}
              </div>
              <button type="button" onClick={() => void sendRow(displayed.id, 'repeater')}>
                Send to Repeater
              </button>
              <button type="button" onClick={() => void sendRow(displayed.id, 'intruder')}>
                Send to Intruder
              </button>
              <button type="button" onClick={() => void sendRow(displayed.id, 'race')}>
                Send to Race
              </button>
            </div>
            <label className="history-note">
              メモ
              <textarea
                value={noteDraft}
                maxLength={NOTE_LIMIT}
                rows={2}
                spellCheck={false}
                placeholder="この通信のメモ"
                onFocus={() => setSelectedId(displayed.id)}
                onChange={(event) => setNoteDraft(event.target.value)}
                onBlur={() => {
                  if (noteDraft === displayed.note) return
                  void props.onAnnotate(displayed.id, { note: noteDraft })
                }}
              />
            </label>
            {displayed.error ? <p className="note">{displayed.error}</p> : null}
            {showSocket ? (
              <div className="ws-log" ref={socketLogRef} aria-label="WebSocket messages">
                {socketMessages.length === 0 ? (
                  <p className="note">メッセージはまだありません</p>
                ) : (
                  socketMessages.map((item) => (
                    <div className="ws-row" key={item.id}>
                      <span className="ws-dir" title={item.direction === 'client' ? 'クライアント' : 'サーバ'}>
                        {item.direction === 'client' ? '→' : '←'}
                      </span>
                      <span className="ws-kind">{item.kind}</span>
                      <span className="ws-body">
                        {item.text}
                        {item.truncated ? '…' : ''}
                      </span>
                    </div>
                  ))
                )}
              </div>
            ) : null}
            {displayedHit && displayedHit.snippet ? (
              <p className="note">
                検索ヒット: {displayedHit.side === 'request' ? 'リクエスト' : displayedHit.side === 'response' ? 'レスポンス' : 'URL'}の {displayedHit.at + 1} 文字目「{displayedHit.snippet}」
              </p>
            ) : null}
            {openDetail && openDetail.id === displayed.id ? (
              props.split ? (
                <MessagePair
                  request={openDetail.requestText}
                  response={openDetail.responseText}
                  requestKey={`${openDetail.id}:request:${detailStamp}`}
                  responseKey={`${openDetail.id}:response:${detailStamp}`}
                />
              ) : (
                <MessagePane
                  text={side === 'request' ? openDetail.requestText : openDetail.responseText}
                  readOnly={false}
                  searchable
                  resetKey={`${openDetail.id}:${side}:${detailStamp}`}
                />
              )
            ) : (
              <p className="empty-pane">読み込み中</p>
            )}
          </>
        ) : (
          <p className="empty-pane">履歴を選ぶと、ここにリクエストとレスポンスを表示します。</p>
        )}
      </section>
    </div>
  )
}

const PANE_RATIO_KEY = 'webproxy.historyPaneRatio'
const PANE_MIN = 0.15
const PANE_MAX = 0.85

function readPaneRatio(): number {
  try {
    const value = Number(localStorage.getItem(PANE_RATIO_KEY))
    if (Number.isFinite(value) && value >= PANE_MIN && value <= PANE_MAX) return value
  } catch {
    // localStorage が使えないときは等分。
  }
  return 0.5
}

function clampPaneRatio(value: number): number {
  return Math.min(PANE_MAX, Math.max(PANE_MIN, value))
}

function storePaneRatio(value: number): void {
  try {
    localStorage.setItem(PANE_RATIO_KEY, String(value))
  } catch {
    // 保存できなくても、今の画面では高さを変える。
  }
}

function MessagePair(props: { request: string; response: string; requestKey: string; responseKey: string }) {
  const pairRef = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)
  const [ratio, setRatio] = useState(readPaneRatio)
  const ratioRef = useRef(ratio)

  function apply(next: number, store: boolean) {
    const clamped = clampPaneRatio(next)
    ratioRef.current = clamped
    setRatio(clamped)
    if (store) storePaneRatio(clamped)
  }

  function ratioFrom(clientY: number): number {
    const rect = pairRef.current?.getBoundingClientRect()
    if (!rect || rect.height <= 0) return ratioRef.current
    return (clientY - rect.top) / rect.height
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault()
    dragging.current = true
    event.currentTarget.setPointerCapture(event.pointerId)
    apply(ratioFrom(event.clientY), false)
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!dragging.current) return
    apply(ratioFrom(event.clientY), false)
  }

  function finishDrag() {
    if (!dragging.current) return
    dragging.current = false
    storePaneRatio(ratioRef.current)
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    apply(ratioRef.current + (event.key === 'ArrowDown' ? 0.05 : -0.05), true)
  }

  const paneStyle = (grow: number) => ({ flexGrow: grow, flexShrink: 1, flexBasis: 0 })
  return (
    <div className="message-pair" ref={pairRef}>
      <section className="message-half" style={paneStyle(ratio)}>
        <h3>Request</h3>
        <MessagePane text={props.request} readOnly={false} searchable resetKey={props.requestKey} />
      </section>
      <div
        className="message-split"
        role="separator"
        aria-orientation="horizontal"
        aria-valuemin={15}
        aria-valuemax={85}
        aria-valuenow={Math.round(ratio * 100)}
        aria-label="リクエストとレスポンスの境目"
        title="ドラッグして高さを変える"
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishDrag}
        onLostPointerCapture={finishDrag}
        onDoubleClick={() => apply(0.5, true)}
        onKeyDown={onKeyDown}
      />
      <section className="message-half" style={paneStyle(1 - ratio)}>
        <h3>Response</h3>
        <MessagePane text={props.response} readOnly={false} searchable resetKey={props.responseKey} />
      </section>
    </div>
  )
}

function HistoryMenu(props: {
  menu: HistoryMenuState
  canClear: boolean
  onClose: () => void
  onSendToRepeater: () => void
  onSendToIntruder: () => void
  onSendToRace: () => void
  onSendToAccess: (target: 'access' | 'access-user') => void
  onTakeTokenSource: () => void
  onSendToComparer: () => void
  onCopyUrl: () => void
  onCopyPart: (part: 'request' | 'response' | 'both') => void
  onCopyCurl: () => void
  onOpenLog: () => void
  onSaveLog: () => void
  saving: boolean
  onLabel: (label: HistoryLabel | '') => void
  onClearHistory: () => void
}) {
  return (
    <ContextMenu x={props.menu.x} y={props.menu.y} onClose={props.onClose}>
      <button type="button" role="menuitem" disabled={!props.menu.item} onClick={props.onSendToRepeater}>
        Send to Repeater
      </button>
      <button type="button" role="menuitem" disabled={!props.menu.item} onClick={props.onSendToIntruder}>
        Send to Intruder
      </button>
      <button type="button" role="menuitem" disabled={!props.menu.item} onClick={props.onSendToRace}>
        Send to Race
      </button>
      <button type="button" role="menuitem" disabled={!props.menu.item} onClick={() => props.onSendToAccess('access')}>
        Send to Access
      </button>
      <button type="button" role="menuitem" disabled={!props.menu.item} title="このリクエストの Cookie などを、Access の別ユーザーとして使います" onClick={() => props.onSendToAccess('access-user')}>
        Use as Access user
      </button>
      <button type="button" role="menuitem" disabled={!props.menu.item} title="Repeater と Intruder で、送るたびにこのページから CSRF トークンを取り直します" onClick={props.onTakeTokenSource}>
        Use as token source
      </button>
      <button type="button" role="menuitem" disabled={!props.menu.item} onClick={props.onSendToComparer}>
        Send to Comparer
      </button>
      <button type="button" role="menuitem" disabled={!props.menu.item?.url} onClick={props.onCopyUrl}>
        Copy URL
      </button>
      <button type="button" role="menuitem" disabled={!props.menu.item} onClick={() => props.onCopyPart('request')}>
        Copy request
      </button>
      <button type="button" role="menuitem" disabled={!props.menu.item} onClick={() => props.onCopyPart('response')}>
        Copy response
      </button>
      <button type="button" role="menuitem" disabled={!props.menu.item} onClick={() => props.onCopyPart('both')}>
        Copy request & response
      </button>
      <button type="button" role="menuitem" disabled={!props.menu.item} onClick={props.onCopyCurl}>
        Copy as curl
      </button>
      <div className="label-menu" role="group" aria-label="色ラベル">
        {HISTORY_LABELS.map((color) => (
          <button
            key={color}
            type="button"
            className={`label-swatch ${color}${props.menu.item?.label === color ? ' active' : ''}`}
            aria-label={HISTORY_LABEL_NAMES[color]}
            disabled={!props.menu.item}
            title={HISTORY_LABEL_NAMES[color]}
            onClick={() => props.onLabel(color)}
          />
        ))}
        <button type="button" disabled={!props.menu.item?.label} onClick={() => props.onLabel('')}>
          外す
        </button>
      </div>
      <button type="button" role="menuitem" disabled={props.saving} onClick={props.onOpenLog}>
        Open log
      </button>
      <button type="button" role="menuitem" disabled={!props.canClear || props.saving} onClick={props.onSaveLog}>
        Save log
      </button>
      <button type="button" role="menuitem" disabled={!props.canClear || props.saving} onClick={props.onClearHistory}>
        Clear history
      </button>
    </ContextMenu>
  )
}

function InterceptEditor(props: {
  item: InterceptItem
  pendingCount: number
  onDecide: (item: InterceptItem, action: 'forward' | 'drop', text: string) => Promise<void>
  onForwardAll: () => Promise<void>
  onDraft: (item: InterceptItem, text: string) => void
}) {
  const [draft, setDraft] = useState(props.item.text)
  const [busy, setBusy] = useState(false)
  const [seen, setSeen] = useState(`${props.item.id}:${props.item.direction}`)
  const key = `${props.item.id}:${props.item.direction}`
  if (seen !== key) {
    setSeen(key)
    setDraft(props.item.text)
    setBusy(false)
  }

  async function decide(action: 'forward' | 'drop') {
    setBusy(true)
    try {
      await props.onDecide(props.item, action, props.item.readOnly ? props.item.text : draft)
    } finally {
      setBusy(false)
    }
  }

  async function forwardAll() {
    setBusy(true)
    try {
      props.onDraft(props.item, props.item.readOnly ? props.item.text : draft)
      await props.onForwardAll()
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="panel-head">
        <h2>
          Intercept <span className="tag">{props.item.direction === 'request' ? 'Request' : 'Response'}</span>
          {props.pendingCount > 1 ? <span className="muted"> 1 / {props.pendingCount}</span> : null}
        </h2>
        <div className="actions">
          <button type="button" className="primary" disabled={busy} onClick={() => void decide('forward')}>
            Forward
          </button>
          <button type="button" disabled={busy} onClick={() => void forwardAll()}>
            Forward all
          </button>
          <button type="button" className="danger" disabled={busy} onClick={() => void decide('drop')}>
            Drop
          </button>
        </div>
      </div>
      <p className="note url-line">{props.item.method} {props.item.url}</p>
      <MessagePane
        text={draft}
        readOnly={props.item.readOnly}
        editable
        resetKey={key}
        onChange={(value) => {
          setDraft(value)
          props.onDraft(props.item, value)
        }}
      />
    </>
  )
}

function mergeSocketMessages(stored: WebSocketLog[], live: WebSocketLog[]): WebSocketLog[] {
  const ids = new Set(stored.map((item) => item.id))
  const extra = live.filter((item) => !ids.has(item.id))
  return extra.length === 0 ? stored : [...stored, ...extra].sort((left, right) => left.id - right.id)
}
