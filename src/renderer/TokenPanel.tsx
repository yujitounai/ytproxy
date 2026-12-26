import { useState, type RefObject } from 'react'
import { placeToken, TOKEN_MARK, type TokenSource } from '@shared/token'

export type TokenControl = {
  source: TokenSource
  // 引き継いだ設定を読み終わったか。
  ready: boolean
  open: boolean
  onOpen: (open: boolean) => void
  onChange: (patch: Partial<TokenSource>) => void
}

export function TokenButton(props: { control: TokenControl; requestText: string }) {
  const { open, onOpen } = props.control
  const used = props.requestText.includes(TOKEN_MARK)
  return (
    <button type="button" className={open ? 'active' : ''} aria-expanded={open} title="送るたびに CSRF トークンを取り直して入れます" onClick={() => onOpen(!open)}>
      CSRF token{used ? ' ●' : ''}
    </button>
  )
}

// Repeater と Intruder で同じ設定を使う。
export function TokenPanel(props: {
  control: TokenControl
  message: { url: string; requestText: string }
  // どちらの画面か。Intruder は、試すときも Scope の外へ送らない。
  tool: 'repeater' | 'intruder'
  areaRef: RefObject<HTMLTextAreaElement | null>
  disabled?: boolean
  onEditRequest: (text: string) => void
}) {
  const { source, onChange } = props.control
  const disabled = props.disabled || !props.control.ready
  const [note, setNote] = useState<string | null>(null)
  const [testing, setTesting] = useState(false)

  async function test() {
    setTesting(true)
    setNote(null)
    try {
      const result = await window.webproxy?.testToken({ ...props.message, source: props.tool, token: source })
      if (!result) return
      if (result.candidates.length > 0) onChange({ candidates: result.candidates })
      setNote(result.ok ? `取れました: ${result.value}` : `取れませんでした。${result.error}`)
    } catch (cause) {
      setNote(cause instanceof Error ? cause.message : '取得できませんでした')
    } finally {
      setTesting(false)
    }
  }

  function place() {
    const area = props.areaRef.current
    const placed = placeToken(props.message.requestText, area ? { start: area.selectionStart, end: area.selectionEnd } : null, source.kind === 'name' ? source.pattern.trim() : '')
    if (!placed) {
      setNote('入れる場所が分かりません。リクエストの Raw で、古いトークンの値を選んでから押してください。')
      return
    }
    props.onEditRequest(placed.text)
    // 同じ選択のまま、もう一度押して別の場所を壊さないようにする。
    area?.setSelectionRange(0, 0)
    setNote(`${placed.names.join('、')} を ${TOKEN_MARK} にしました`)
  }

  return (
    <div className="token-panel">
      <label>
        取得元の URL
        <input value={source.url} spellCheck={false} disabled={disabled} onChange={(event) => onChange({ url: event.target.value })} />
      </label>
      <textarea
        aria-label="取得元のリクエスト"
        value={source.requestText}
        spellCheck={false}
        disabled={disabled}
        placeholder="フォームのあるページを、履歴の右クリックの Use as token source で取り込めます。"
        onChange={(event) => onChange({ requestText: event.target.value })}
      />
      <div className="token-row">
        <select value={source.kind} aria-label="トークンの探し方" disabled={disabled} onChange={(event) => onChange({ kind: event.target.value === 'regex' ? 'regex' : 'name', pattern: '' })}>
          <option value="name">名前で探す</option>
          <option value="regex">正規表現で探す</option>
        </select>
        <input
          value={source.pattern}
          aria-label="トークンの名前か正規表現"
          list="token-names"
          spellCheck={false}
          disabled={disabled}
          placeholder={source.kind === 'name' ? 'csrf_token' : 'name="csrf" value="([^"]+)"'}
          title={source.kind === 'name' ? 'input、meta、JSON、スクリプト、ヘッダ、Set-Cookie の名前です' : '( ) があれば、1 つ目の中身を使います'}
          onChange={(event) => onChange({ pattern: event.target.value })}
        />
        <datalist id="token-names">{source.kind === 'name' ? source.candidates.map((name) => <option key={name} value={name} />) : null}</datalist>
        <button type="button" disabled={disabled || testing} onClick={() => void test()}>
          {testing ? '取得中' : '取得を試す'}
        </button>
        <button
          type="button"
          disabled={disabled || !props.message.requestText.trim()}
          title={`選んだ値か、トークンらしい項目の値を ${TOKEN_MARK} に置き換えます`}
          // 押しても文字の選択を外さない。
          onMouseDown={(event) => event.preventDefault()}
          onClick={place}
        >
          リクエストに入れる
        </button>
      </div>
      {source.kind === 'name' && source.candidates.length > 0 ? (
        <div className="token-row">
          <span className="muted">候補</span>
          {source.candidates.map((name) => (
            <button key={name} type="button" className={name === source.pattern ? 'active' : ''} disabled={disabled} onClick={() => onChange({ pattern: name })}>
              {name}
            </button>
          ))}
        </div>
      ) : null}
      <label className="check" title="取得には、送るリクエストの Cookie を使います。取得元の応答の Set-Cookie は、送るリクエストの Cookie に入れます。URL のオリジンが同じときだけです">
        <input type="checkbox" checked={source.cookies} disabled={disabled} onChange={(event) => onChange({ cookies: event.target.checked })} />
        Cookie を取得元と合わせる
      </label>
      {note ? <p className="note">{note}</p> : null}
    </div>
  )
}
