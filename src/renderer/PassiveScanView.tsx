import { useEffect, useMemo, useRef, useState } from 'react'
import { findingPath, groupFindingsByHost } from '../features/passive-scan/group'
import type { ExchangeDetail, PassiveFinding } from '@shared/types'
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

export function PassiveScanView() {
  const [enabled, setEnabled] = useState(false)
  const [findings, setFindings] = useState<PassiveFinding[]>([])
  const [selected, setSelected] = useState<number | null>(null)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [side, setSide] = useState<'request' | 'response'>('response')
  const [detail, setDetail] = useState<ExchangeDetail | null>(null)
  const cache = useRef(new Map<number, ExchangeDetail | null>())

  useEffect(() => {
    const api = window.webproxy
    if (!api) return
    let epoch = 0
    const unsub = api.onEvent((event) => {
      if (event.type === 'state') setEnabled(event.state.passiveScan)
      if (event.type === 'history-clear') {
        epoch += 1
        cache.current.clear()
        setFindings([])
        setSelected(null)
        setDetail(null)
      }
      if (event.type === 'passive-findings') {
        cache.current.delete(event.exchangeId)
        setFindings((current) => mergeExchange(current, event.exchangeId, event.findings))
      }
    })
    const ticket = epoch
    void api.getState().then((state) => {
      if (ticket === epoch) setEnabled(state.passiveScan)
    })
    void api.passiveFindings().then((items) => {
      if (ticket === epoch) setFindings((current) => mergeMissing(current, items))
    })
    return unsub
  }, [])

  const groups = useMemo(() => groupFindingsByHost(findings), [findings])
  const current = useMemo(() => findings.find((item) => item.id === selected) ?? null, [findings, selected])

  useEffect(() => {
    if (findings.length === 0) {
      setSelected(null)
      return
    }
    if (current) return
    // 画面の先頭に見える行を選ぶ。
    setSelected(groups[0]?.findings[0]?.id ?? null)
  }, [findings, groups, current])

  useEffect(() => {
    if (!current) {
      setDetail(null)
      return
    }
    setSide(current.side)
    const cached = cache.current.get(current.exchangeId)
    if (cached !== undefined) {
      setDetail(cached)
      return
    }
    let cancel = false
    void window.webproxy?.getHistoryItem(current.exchangeId).then((item) => {
      if (cancel) return
      const stored = item ?? null
      rememberDetail(cache.current, current.exchangeId, stored)
      setDetail(stored)
    })
    return () => {
      cancel = true
    }
  }, [current])

  async function toggle(next: boolean) {
    const state = await window.webproxy?.setPassiveScan(next)
    if (state) setEnabled(state.passiveScan)
  }

  function toggleHost(host: string) {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(host)) next.delete(host)
      else next.add(host)
      return next
    })
  }

  const fresh = Boolean(current && detail && detail.id === current.exchangeId && cache.current.has(current.exchangeId))
  const text = !detail ? '' : side === 'request' ? detail.requestText : detail.responseText
  const showMark = fresh && current && side === current.side ? current.match : undefined

  return (
    <div className="scan-pane">
      <div className="panel-head">
        <h2>Passive scan</h2>
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(event) => void toggle(event.target.checked)} />
          スキャンする
        </label>
        <span className="muted">
          {groups.length} ドメイン / {findings.length} 件
        </span>
      </div>
      <p className="note">
        履歴に残った通信から、API キーやトークン、それにセキュリティヘッダと Cookie の問題を探します。同じドメインの同じヘッダ問題は 1 件にまとめます。オフのときは新しい通信を見ません。オンにすると、すでに履歴にある通信も見ます。WebSocket のフレームは見ません。新しいリクエストは出しません。
      </p>
      {findings.length === 0 ? (
        <p className="empty-pane">{enabled ? 'まだ候補はありません。' : 'オフです。オンにすると、履歴にある通信と、これから通る通信を見ます。'}</p>
      ) : (
        <div className="scan-body">
          <div className="scan-tree" role="tree">
            {groups.map((group) => {
              const closed = collapsed.has(group.host)
              return (
                <div key={group.host}>
                  <button type="button" className="scan-host" aria-expanded={!closed} onClick={() => toggleHost(group.host)}>
                    <span>{closed ? '▸' : '▾'}</span>
                    <span className="scan-host-name">{group.host}</span>
                    <span className="muted">{group.findings.length}</span>
                  </button>
                  {closed
                    ? null
                    : group.findings.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className={item.id === selected ? 'scan-row selected' : 'scan-row'}
                          onClick={() => setSelected(item.id)}
                        >
                          <span className="scan-method">{item.method}</span>
                          <span className="url" title={item.url}>
                            {findingPath(item.url)}
                          </span>
                          <span className="scan-name">{item.name}</span>
                        </button>
                      ))}
                </div>
              )
            })}
          </div>
          <section className="scan-detail">
            {current ? (
              <>
                <div className="panel-head">
                  <h2>{current.name}</h2>
                  <span className="tag">{current.side === 'request' ? 'Request' : 'Response'}</span>
                </div>
                <p className="scan-match" title={current.match}>
                  {current.match}
                </p>
                <p className="note">{current.snippet}</p>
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
                {fresh && detail ? (
                  <MessagePane text={text} readOnly={false} mark={showMark} resetKey={`${current.id}:${side}`} />
                ) : (
                  <p className="empty-pane">{cache.current.has(current.exchangeId) ? 'この通信は履歴にありません' : '読み込み中'}</p>
                )}
              </>
            ) : (
              <p className="empty-pane">候補を選んでください</p>
            )}
          </section>
        </div>
      )}
    </div>
  )
}

function mergeExchange(current: PassiveFinding[], exchangeId: number, incoming: PassiveFinding[]): PassiveFinding[] {
  return [...incoming, ...current.filter((item) => item.exchangeId !== exchangeId)]
}

function mergeMissing(current: PassiveFinding[], incoming: PassiveFinding[]): PassiveFinding[] {
  const seen = new Set(current.map((item) => item.exchangeId))
  return [...current, ...incoming.filter((item) => !seen.has(item.exchangeId))]
}
