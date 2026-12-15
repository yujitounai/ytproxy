import type { RepeatResult } from '@shared/types'
import { MessagePane } from './MessagePane'

export function RepeaterView(props: {
  url: string
  requestText: string
  pending: boolean
  result: RepeatResult | null
  onChangeUrl: (value: string) => void
  onChangeRequest: (value: string) => void
  onSend: () => void
  onSendToIntruder: () => void
}) {
  return (
    <div className="split">
      <section className="editor">
        <div className="panel-head">
          <h2>Repeater</h2>
          <button className="primary" type="button" disabled={props.pending || !props.url.trim() || !props.requestText.trim()} onClick={props.onSend}>
            {props.pending ? 'Sending…' : 'Send'}
          </button>
          <button type="button" disabled={!props.requestText.trim()} onClick={props.onSendToIntruder}>
            Send to Intruder
          </button>
        </div>
        <label className="url-field">
          URL
          <input value={props.url} spellCheck={false} onChange={(event) => props.onChangeUrl(event.target.value)} />
        </label>
        <MessagePane text={props.requestText} readOnly={false} editable searchable onChange={props.onChangeRequest} />
      </section>
      <section className="editor">
        <div className="panel-head">
          <h2>Response</h2>
          {props.result ? (
            <span className="muted">
              {props.result.protocol || '—'} {props.result.status ?? ''} {props.result.durationMs}ms
            </span>
          ) : null}
        </div>
        {props.result?.error ? <p className="note">{props.result.error}</p> : null}
        {props.result ? <MessagePane text={props.result.responseText} readOnly={false} searchable /> : <p className="empty-pane">Send すると、ここに応答を表示します。</p>}
      </section>
    </div>
  )
}
