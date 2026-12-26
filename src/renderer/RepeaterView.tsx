import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { canMove, currentMessage, isPending, position, shownSend, tabLabel, type RepeaterTab } from '@shared/repeater-tabs'
import { copyCurl } from './clipboard'
import type { CompareMessage } from './ComparerView'
import { MessagePane } from './MessagePane'
import { TokenButton, TokenPanel, type TokenControl } from './TokenPanel'

export function RepeaterView(props: {
  tabs: RepeaterTab[]
  tab: RepeaterTab
  onSelectTab: (id: number) => void
  onCloseTab: (id: number) => void
  onAddTab: () => void
  onMove: (step: -1 | 1) => void
  onEdit: (patch: { url?: string; requestText?: string }) => void
  onSend: () => void
  onSendToIntruder: () => void
  onSendToComparer: (message: CompareMessage) => string
  insecure: boolean
  token: TokenControl
}) {
  const { tab } = props
  const { url, requestText } = currentMessage(tab)
  const pending = isPending(tab)
  const shown = shownSend(tab)
  const result = shown?.result ?? null
  const [copyNote, setCopyNote] = useState<string | null>(null)
  const activeRef = useRef<HTMLDivElement>(null)
  const requestRef = useRef<HTMLTextAreaElement>(null)

  // 履歴から開いたタブは右端に増える。隠れていれば見える所まで送る。
  useLayoutEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [tab.id])

  // 内容が変わったら、前のコピーの知らせは消す。
  useEffect(() => setCopyNote(null), [tab.id, url, requestText])

  return (
    <div className="repeater">
      <div className="repeater-tabs" role="group" aria-label="Repeater のタブ">
        {props.tabs.map((item) => (
          <div key={item.id} ref={item.id === tab.id ? activeRef : undefined} className={item.id === tab.id ? 'tab active' : 'tab'}>
            <button
              type="button"
              className="tab-title"
              aria-pressed={item.id === tab.id}
              title={currentMessage(item).url}
              onClick={() => props.onSelectTab(item.id)}
            >
              {tabLabel(item)}
              {isPending(item) ? ' …' : ''}
            </button>
            <button type="button" className="tab-close" aria-label={`タブ ${item.id} を閉じる`} onClick={() => props.onCloseTab(item.id)}>
              ×
            </button>
          </div>
        ))}
        <button type="button" className="tab-add" aria-label="新しいタブ" title="新しいタブ" onClick={props.onAddTab}>
          +
        </button>
      </div>
      {/* 検索語や表示形式、入力の取り消し履歴を、ほかのタブへ持ち越さない。 */}
      <div className="split" key={tab.id}>
        <section className="editor">
          <div className="panel-head">
            <h2>Repeater</h2>
            <button className="primary" type="button" disabled={pending || !url.trim() || !requestText.trim()} onClick={props.onSend}>
              {pending ? 'Sending…' : 'Send'}
            </button>
            <button type="button" aria-label="前の送信" title="前の送信" disabled={!canMove(tab, -1)} onClick={() => props.onMove(-1)}>
              ‹
            </button>
            <button type="button" aria-label="次の送信" title="次の送信" disabled={!canMove(tab, 1)} onClick={() => props.onMove(1)}>
              ›
            </button>
            {tab.sends.length > 0 ? (
              <span className="muted">{tab.at === null ? `未送信の編集 (送信 ${tab.sends.length} 件)` : `${position(tab) + 1}/${tab.sends.length}`}</span>
            ) : null}
            <button type="button" disabled={!requestText.trim()} onClick={props.onSendToIntruder}>
              Send to Intruder
            </button>
            <button
              type="button"
              title="右に出ている応答と、その応答のリクエストを送ります"
              disabled={!shown?.result}
              onClick={() => {
                if (!shown?.result) return
                const at = tab.sends.indexOf(shown) + 1
                setCopyNote(props.onSendToComparer({ label: `Repeater ${tabLabel(tab)} 送信 ${at} ${shown.result.status ?? ''}`, requestText: shown.result.sentText ?? shown.requestText, responseText: shown.result.responseText }))
              }}
            >
              Send to Comparer
            </button>
            <button type="button" disabled={!url.trim() || !requestText.trim()} onClick={() => void copyCurl({ url, requestText, insecure: props.insecure }).then(setCopyNote)}>
              Copy as curl
            </button>
            <TokenButton control={props.token} requestText={requestText} />
          </div>
          {copyNote ? <p className="note">{copyNote}</p> : null}
          {props.token.open ? (
            <TokenPanel tool="repeater" control={props.token} message={{ url, requestText }} areaRef={requestRef} onEditRequest={(value) => props.onEdit({ requestText: value })} />
          ) : null}
          <label className="url-field">
            URL
            <input value={url} spellCheck={false} onChange={(event) => props.onEdit({ url: event.target.value })} />
          </label>
          <MessagePane text={requestText} readOnly={false} editable searchable textareaRef={requestRef} onChange={(value) => props.onEdit({ requestText: value })} />
        </section>
        <section className="editor">
          <div className="panel-head">
            <h2>Response</h2>
            {result ? (
              <span className="muted">
                {result.protocol || '—'} {result.status ?? ''} {result.durationMs}ms
              </span>
            ) : null}
          </div>
          {result?.error ? <p className="note">{result.error}</p> : null}
          {result?.token ? <p className="note token-sent" title={result.token}>入れたトークン: {result.token}</p> : null}
          {result ? (
            <MessagePane text={result.responseText} readOnly={false} searchable />
          ) : (
            <p className="empty-pane">{shown ? '応答を待っています。' : 'Send すると、ここに応答を表示します。'}</p>
          )}
        </section>
      </div>
    </div>
  )
}
