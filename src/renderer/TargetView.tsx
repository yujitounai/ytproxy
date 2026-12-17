import { useEffect, useMemo, useRef, useState } from 'react'
import { groupHistoryByOrigin, mergeSummaries, requestPath } from '../features/sitemap/group'
import type { ExchangeDetail, HistorySummary } from '@shared/types'
import { MessagePane } from './MessagePane'

// 詳細は大きいので、直近の数十件だけ覚える。
const DETAIL_CACHE_LIMIT = 40

function rememberDetail(cache: Map<number, ExchangeDetail | null>, id: number, detail: ExchangeDetail | null): void {
  cache.delete(id)
  cache.set(id, detail)
  while (cache.size > DETAIL_CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export function TargetView() {
  const [history, setHistory] = useState<HistorySummary[]>([])
  const [selected, setSelected] = useState<number | null>(null)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [side, setSide] = useState<'request' | 'response'>('request')
  const [detail, setDetail] = useState<ExchangeDetail | null>(null)
  const cache = useRef(new Map<number, ExchangeDetail | null>())

  useEffect(() => {
    const api = window.webproxy
    if (!api) return
    let epoch = 0
    const unsub = api.onEvent((event) => {
      if (event.type === 'history-clear') {
        const ticket = ++epoch
        cache.current.clear()
        setHistory([])
        setSelected(null)
        setDetail(null)
        void api.getHistory().then((items) => {
          if (ticket === epoch) setHistory((current) => mergeSummaries(items, current))
        })
      }
      if (event.type === 'exchange') {
        cache.current.delete(event.summary.id)
        setHistory((current) => mergeSummaries(current, [event.summary]))
      }
    })
    const ticket = epoch
    void api.getHistory().then((items) => {
      if (ticket === epoch) setHistory((current) => mergeSummaries(items, current))
    })
    return () => {
      epoch += 1
      unsub()
    }
  }, [])

  const groups = useMemo(() => groupHistoryByOrigin(history), [history])
  const current = useMemo(() => history.find((item) => item.id === selected) ?? null, [history, selected])

  useEffect(() => {
    if (history.length === 0) {
      setSelected(null)
      return
    }
    if (selected !== null && history.some((item) => item.id === selected)) return
    setSelected(groups[0]?.requests[0]?.id ?? null)
  }, [history, groups, selected])

  useEffect(() => {
    if (!current) {
      setDetail(null)
      return
    }
    setSide('request')
    const cached = cache.current.get(current.id)
    if (cached !== undefined) {
      setDetail(cached)
      return
    }
    let cancel = false
    void window.webproxy?.getHistoryItem(current.id).then((item) => {
      if (cancel) return
      const stored = item ?? null
      rememberDetail(cache.current, current.id, stored)
      setDetail(stored)
    })
    return () => {
      cancel = true
    }
  }, [current])

  function toggleOrigin(origin: string) {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(origin)) next.delete(origin)
      else next.add(origin)
      return next
    })
  }

  const fresh = Boolean(current && detail && detail.id === current.id && cache.current.has(current.id))
  const text = !detail ? '' : side === 'request' ? detail.requestText : detail.responseText

  return (
    <div className="target-pane">
      <div className="panel-head">
        <h2>Target</h2>
        <span className="muted">
          {groups.length} ドメイン / {history.length} 件
        </span>
      </div>
      <p className="note">履歴をドメインごとに分けて表示します。行を選ぶと、その通信のリクエストとレスポンスを見られます。</p>
      {history.length === 0 ? (
        <p className="empty-pane">履歴がありません。</p>
      ) : (
        <div className="target-body">
          <div className="target-tree" role="tree">
            {groups.map((group) => {
              const closed = collapsed.has(group.origin)
              return (
                <div key={group.origin}>
                  <button type="button" className="target-host" aria-expanded={!closed} onClick={() => toggleOrigin(group.origin)}>
                    <span>{closed ? '▸' : '▾'}</span>
                    <span className="target-host-name">{group.origin}</span>
                    <span className="muted">{group.requests.length}</span>
                  </button>
                  {closed
                    ? null
                    : group.requests.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className={item.id === selected ? 'target-row selected' : 'target-row'}
                          onClick={() => setSelected(item.id)}
                        >
                          <span className="target-method">{item.method}</span>
                          <span className="target-status">{item.status ?? ''}</span>
                          <span className="url" title={item.url}>
                            {requestPath(item.url)}
                          </span>
                          {item.source === 'proxy' ? null : <span className="tag">{item.source}</span>}
                        </button>
                      ))}
                </div>
              )
            })}
          </div>
          <section className="target-detail">
            {current ? (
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
                  <span className="muted url" title={current.url}>
                    {current.method} {current.url}
                  </span>
                </div>
                {current.error ? <p className="note">{current.error}</p> : null}
                {fresh && detail ? (
                  <MessagePane text={text} readOnly={false} resetKey={`${current.id}:${side}`} />
                ) : (
                  <p className="empty-pane">{cache.current.has(current.id) ? 'この通信は履歴にありません' : '読み込み中'}</p>
                )}
              </>
            ) : (
              <p className="empty-pane">通信を選んでください</p>
            )}
          </section>
        </div>
      )}
    </div>
  )
}
