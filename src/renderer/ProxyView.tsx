import { useMemo, useState } from 'react'
import type { ExchangeDetail, InterceptItem } from '@shared/types'
import { MessagePane } from './MessagePane'

export function ProxyView(props: {
  history: ExchangeDetail[]
  intercepts: InterceptItem[]
  onDecide: (item: InterceptItem, action: 'forward' | 'drop', text: string) => Promise<void>
  onForwardAll: () => Promise<void>
  onDraft: (item: InterceptItem, text: string) => void
  onSendToRepeater: (detail: ExchangeDetail) => void
}) {
  const [filter, setFilter] = useState('')
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [side, setSide] = useState<'request' | 'response'>('request')
  const needle = filter.trim().toLowerCase()
  const rows = useMemo(
    () =>
      props.history.filter((item) => {
        if (!needle) return true
        return `${item.method} ${item.url} ${item.status ?? ''} ${item.protocol} ${item.error ?? ''}`.toLowerCase().includes(needle)
      }),
    [props.history, needle],
  )
  const selected = rows.find((item) => item.id === selectedId) ?? rows[0] ?? null
  const held = props.intercepts[0] ?? null

  return (
    <div className="split">
      <section className="history">
        <div className="panel-head">
          <h2>HTTP history</h2>
          <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="絞り込み" spellCheck={false} />
        </div>
        <div className="table-wrap">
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
                <tr>
                  <td colSpan={6} className="empty">
                    履歴はまだありません。Open Browser から開くか、127.0.0.1 の待受へプロキシ設定したクライアントから送ってください。
                  </td>
                </tr>
              ) : (
                rows.map((item) => (
                  <tr key={item.id} className={selected?.id === item.id ? 'selected' : ''} onClick={() => setSelectedId(item.id)}>
                    <td>{item.id}</td>
                    <td>{item.method}</td>
                    <td className="url" title={item.url}>
                      {item.source === 'repeater' ? <span className="tag">Repeater</span> : null}
                      {item.url}
                    </td>
                    <td>{item.error ? 'ERR' : (item.status ?? '…')}</td>
                    <td>{item.length ?? ''}</td>
                    <td>{item.protocol}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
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
        ) : selected ? (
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
              <button type="button" onClick={() => props.onSendToRepeater(selected)}>
                Send to Repeater
              </button>
            </div>
            {selected.error ? <p className="note">{selected.error}</p> : null}
            <MessagePane text={side === 'request' ? selected.requestText : selected.responseText} readOnly={false} resetKey={`${selected.id}:${side}`} />
          </>
        ) : (
          <p className="empty-pane">履歴を選ぶと、ここにリクエストとレスポンスを表示します。</p>
        )}
      </section>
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
