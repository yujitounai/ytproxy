import { useEffect, useRef, useState } from 'react'
import { SEND_GROUP_LIMIT, type SendGroupMode } from '@shared/group-send'
import { MessagePane } from './MessagePane'

type RaceItem = {
  key: number
  url: string
  requestText: string
  status: number | null
  length: number | null
  durationMs: number | null
  responseText: string
  error: string | null
}

const MODE_NOTE: Record<SendGroupMode, string> = {
  separate: '別々の接続で、同時に送ります。',
  single: '1本の接続で、上から順に応答を待って送ります。',
  'single-packet': '最後のバイトを揃えて送ります。HTTP/2 は 1 本の接続、HTTP/1.1 は接続ごとに最後の 1 バイトです。',
}

export type RaceIncoming = { nonce: number; url: string; requestText: string }

// incoming は受け取り待ちの先頭。onTaken で知らせると、次の 1 件が来る。
export function RaceView(props: { incoming: RaceIncoming | null; onTaken: (nonce: number) => void }) {
  const [items, setItems] = useState<RaceItem[]>([])
  const [selected, setSelected] = useState(0)
  const [mode, setMode] = useState<SendGroupMode>('separate')
  const [running, setRunning] = useState(false)
  const [notice, setNotice] = useState('')
  const itemsRef = useRef<RaceItem[]>([])
  const keyRef = useRef(1)
  const seenNonce = useRef(0)

  function commit(next: RaceItem[], index = selected) {
    itemsRef.current = next
    setItems(next)
    setSelected(Math.max(0, Math.min(index, next.length - 1)))
  }

  useEffect(() => {
    const incoming = props.incoming
    if (!incoming || incoming.nonce === seenNonce.current) return
    seenNonce.current = incoming.nonce
    props.onTaken(incoming.nonce)
    if (itemsRef.current.length >= SEND_GROUP_LIMIT) {
      setNotice(`一度に並べられるのは ${SEND_GROUP_LIMIT} 件までです`)
      return
    }
    const next = [
      ...itemsRef.current,
      {
        key: keyRef.current++,
        url: incoming.url,
        requestText: incoming.requestText,
        status: null,
        length: null,
        durationMs: null,
        responseText: '',
        error: null,
      },
    ]
    commit(next, next.length - 1)
    setNotice('')
  }, [props.incoming])

  const current = items[selected] ?? null

  function move(delta: number) {
    if (!current || running) return
    const index = selected + delta
    if (index < 0 || index >= items.length) return
    const next = items.slice()
    const [row] = next.splice(selected, 1)
    if (!row) return
    next.splice(index, 0, row)
    commit(next, index)
  }

  function editRequest(text: string) {
    if (!current || running) return
    commit(
      items.map((item, index) =>
        index === selected ? { ...item, requestText: text, status: null, length: null, durationMs: null, responseText: '', error: null } : item,
      ),
    )
  }

  async function go() {
    if (running || items.length === 0) return
    const sent = itemsRef.current.slice()
    setRunning(true)
    setNotice('')
    const response = await window.webproxy?.sendGroup({
      mode,
      items: sent.map((item) => ({ url: item.url, requestText: item.requestText })),
    })
    setRunning(false)
    if (!response) {
      setNotice('プロキシに送れませんでした')
      return
    }
    if (response.results.length === 0) {
      setNotice(response.error ?? '送信できませんでした')
      return
    }
    const byKey = new Map(sent.map((item, index) => [item.key, response.results[index]]))
    commit(
      itemsRef.current.map((item) => {
        const result = byKey.get(item.key)
        if (!result) return item
        return {
          ...item,
          status: result.status,
          length: result.length,
          durationMs: result.durationMs,
          responseText: result.responseText,
          error: result.error,
        }
      }),
    )
    if (response.error) setNotice(response.error)
  }

  return (
    <div className="race">
      <div className="panel-head">
        <h2>Race</h2>
        <label className="threads">
          送信形式
          <select value={mode} disabled={running} onChange={(event) => setMode(event.target.value as SendGroupMode)}>
            <option value="separate">Separate connections</option>
            <option value="single">Single connection</option>
            <option value="single-packet">Single-packet attack</option>
          </select>
        </label>
        <button type="button" disabled={running || items.length === 0} onClick={() => void go()}>
          {running ? '送信中' : 'Go'}
        </button>
        <button type="button" disabled={running || selected <= 0} onClick={() => move(-1)}>
          上へ
        </button>
        <button type="button" disabled={running || selected >= items.length - 1} onClick={() => move(1)}>
          下へ
        </button>
        <button
          type="button"
          disabled={running || !current}
          onClick={() => {
            commit(items.filter((_, index) => index !== selected))
            setNotice('')
          }}
        >
          削除
        </button>
        <span className="muted">{MODE_NOTE[mode]}</span>
      </div>
      {notice ? <p className="note">{notice}</p> : null}
      <div className="race-list">
        {items.length === 0 ? (
          <p className="empty-pane">履歴の Send to Race で、リクエストを 1 件ずつ追加します。</p>
        ) : (
          items.map((item, index) => (
            <button key={item.key} type="button" className={index === selected ? 'race-item selected' : 'race-item'} onClick={() => { if (!running) setSelected(index) }}>
              <span>{index + 1}</span>
              <span className="url" title={item.url}>
                {item.url}
              </span>
              <span>{item.error ? 'ERR' : (item.status ?? '')}</span>
              <span>{item.length ?? ''}</span>
              <span>{item.durationMs === null ? '' : `${item.durationMs} ms`}</span>
            </button>
          ))
        )}
      </div>
      {current ? (
        <div className="race-editor">
          <p className="note">{current.url}</p>
          <MessagePane
            text={current.requestText}
            readOnly={false}
            editable
            searchable
            disabled={running}
            resetKey={String(current.key)}
            onChange={editRequest}
          />
          <MessagePane
            text={current.responseText}
            readOnly={false}
            searchable
            resetKey={`${current.key}:${current.status ?? ''}:${current.durationMs ?? ''}`}
          />
        </div>
      ) : null}
    </div>
  )
}
