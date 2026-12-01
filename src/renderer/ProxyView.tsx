import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import type { ExchangeDetail, HistorySummary, InterceptItem } from '@shared/types'
import { MessagePane } from './MessagePane'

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
  onClearHistory: () => void
}) {
  const [filter, setFilter] = useState('')
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [side, setSide] = useState<'request' | 'response'>('request')
  const [menu, setMenu] = useState<HistoryMenuState | null>(null)
  const [saveNote, setSaveNote] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [openDetail, setOpenDetail] = useState<ExchangeDetail | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewHeight, setViewHeight] = useState(400)
  const wrapRef = useRef<HTMLDivElement>(null)
  const needle = filter.trim().toLowerCase()
  const rows = useMemo(
    () =>
      props.history.filter((item) => {
        if (!needle) return true
        return `${item.method} ${item.url} ${item.status ?? ''} ${item.protocol} ${item.error ?? ''} ${item.source}`.toLowerCase().includes(needle)
      }),
    [props.history, needle],
  )
  const displayed = rows.find((item) => item.id === selectedId) ?? rows[0] ?? null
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

  useEffect(() => {
    const node = wrapRef.current
    if (!node) return
    node.scrollTop = 0
    setScrollTop(0)
  }, [needle])

  const displayedId = displayed?.id ?? null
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

  async function sendRow(id: number, target: 'repeater' | 'intruder') {
    const detail = openDetail?.id === id ? openDetail : await props.loadDetail(id)
    if (!detail) return
    if (target === 'repeater') props.onSendToRepeater(detail)
    else props.onSendToIntruder(detail)
  }

  function openMenu(event: ReactMouseEvent) {
    event.preventDefault()
    const row = (event.target as HTMLElement).closest('tr[data-id]')
    const id = row ? Number(row.getAttribute('data-id')) : Number.NaN
    const item = rows.find((entry) => entry.id === id) ?? null
    if (item) setSelectedId(item.id)
    setMenu({ x: event.clientX, y: event.clientY, item })
  }

  async function saveLog() {
    setMenu(null)
    setSaving(true)
    setSaveNote(null)
    try {
      const path = await window.webproxy?.saveLog()
      if (path) setSaveNote(path)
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
          <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="絞り込み" spellCheck={false} />
        </div>
        {saveNote ? (
          <p className="note save-note" title={saveNote}>
            {saveNote.startsWith('/') ? `保存しました: ${saveNote}` : saveNote}
          </p>
        ) : null}
        <div className="table-wrap" ref={wrapRef} onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)} onContextMenu={openMenu}>
          <table>
            <thead>
              <tr>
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
                  <td colSpan={6} className="empty">
                    履歴はまだありません。Open Browser から開くか、上部の待受アドレスへプロキシを向けたクライアントから送ってください。
                  </td>
                </tr>
              ) : (
                <>
                  <tr className="spacer" aria-hidden="true">
                    <td colSpan={6} style={{ height: windowStart * ROW_HEIGHT }} />
                  </tr>
                  {visibleRows.map((item) => (
                    <tr
                      key={item.id}
                      data-id={item.id}
                      className={displayed?.id === item.id ? 'selected' : ''}
                      onClick={() => setSelectedId(item.id)}
                    >
                      <td>{item.id}</td>
                      <td>{item.method}</td>
                      <td className="url" title={item.url}>
                        {item.source === 'repeater' ? <span className="tag">Repeater</span> : null}
                        {item.source === 'intruder' ? <span className="tag">Intruder</span> : null}
                        {item.url}
                      </td>
                      <td>{item.error ? 'ERR' : (item.status ?? '…')}</td>
                      <td>{item.length ?? ''}</td>
                      <td>{item.protocol}</td>
                    </tr>
                  ))}
                  <tr className="spacer" aria-hidden="true">
                    <td colSpan={6} style={{ height: (rows.length - windowEnd) * ROW_HEIGHT }} />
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
            onSaveLog={() => void saveLog()}
            saving={saving}
            onClearHistory={() => {
              setMenu(null)
              props.onClearHistory()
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
              <div className="segmented">
                <button className={side === 'request' ? 'active' : ''} type="button" onClick={() => setSide('request')}>
                  Request
                </button>
                <button className={side === 'response' ? 'active' : ''} type="button" onClick={() => setSide('response')}>
                  Response
                </button>
              </div>
              <button type="button" onClick={() => void sendRow(displayed.id, 'repeater')}>
                Send to Repeater
              </button>
              <button type="button" onClick={() => void sendRow(displayed.id, 'intruder')}>
                Send to Intruder
              </button>
            </div>
            {displayed.error ? <p className="note">{displayed.error}</p> : null}
            {openDetail && openDetail.id === displayed.id ? (
              <MessagePane
                text={side === 'request' ? openDetail.requestText : openDetail.responseText}
                readOnly={false}
                resetKey={`${openDetail.id}:${side}:${detailStamp}`}
              />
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

function HistoryMenu(props: {
  menu: HistoryMenuState
  canClear: boolean
  onClose: () => void
  onSendToRepeater: () => void
  onSendToIntruder: () => void
  onSaveLog: () => void
  saving: boolean
  onClearHistory: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [point, setPoint] = useState({ x: props.menu.x, y: props.menu.y })

  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const rect = node.getBoundingClientRect()
    setPoint({
      x: Math.max(8, Math.min(props.menu.x, window.innerWidth - rect.width - 8)),
      y: Math.max(8, Math.min(props.menu.y, window.innerHeight - rect.height - 8)),
    })
  }, [props.menu.x, props.menu.y])

  useEffect(() => {
    const onPointer = (event: MouseEvent) => {
      if (ref.current?.contains(event.target as Node)) return
      props.onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') props.onClose()
    }
    window.addEventListener('mousedown', onPointer)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', props.onClose)
    return () => {
      window.removeEventListener('mousedown', onPointer)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', props.onClose)
    }
  }, [props])

  return (
    <div ref={ref} className="context-menu" role="menu" style={{ left: point.x, top: point.y }}>
      <button type="button" role="menuitem" disabled={!props.menu.item} onClick={props.onSendToRepeater}>
        Send to Repeater
      </button>
      <button type="button" role="menuitem" disabled={!props.menu.item} onClick={props.onSendToIntruder}>
        Send to Intruder
      </button>
      <button type="button" role="menuitem" disabled={!props.canClear || props.saving} onClick={props.onSaveLog}>
        Save log
      </button>
      <button type="button" role="menuitem" disabled={!props.canClear} onClick={props.onClearHistory}>
        Clear history
      </button>
    </div>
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
