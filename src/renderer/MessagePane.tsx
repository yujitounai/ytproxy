import { useEffect, useState } from 'react'
import { hexText, prettyText } from './format'

type Mode = 'raw' | 'pretty' | 'hex'

export function MessagePane(props: {
  text: string
  readOnly: boolean
  editable?: boolean
  resetKey?: string
  onChange?: (value: string) => void
}) {
  const [mode, setMode] = useState<Mode>('raw')
  const shown = mode === 'hex' ? hexText(props.text) : mode === 'pretty' ? prettyText(props.text) : props.text
  const editing = Boolean(props.editable) && mode === 'raw' && !props.readOnly

  useEffect(() => {
    setMode('raw')
  }, [props.resetKey])

  return (
    <div className="message">
      <div className="segmented">
        {(['raw', 'pretty', 'hex'] as const).map((item) => (
          <button key={item} className={mode === item ? 'active' : ''} onClick={() => setMode(item)} type="button">
            {item === 'raw' ? 'Raw' : item === 'pretty' ? 'Pretty' : 'Hex'}
          </button>
        ))}
      </div>
      {props.readOnly ? <p className="note">バイナリまたは途中で切れた本文です。Forward は受信したバイト列をそのまま送ります。</p> : null}
      {mode !== 'raw' ? <p className="note">表示用のテキストです。転送に使うのは Raw の内容です。</p> : null}
      {editing ? (
        <textarea spellCheck={false} autoCorrect="off" autoCapitalize="off" value={props.text} onChange={(event) => props.onChange?.(event.target.value)} />
      ) : (
        <pre>{shown || ' '}</pre>
      )}
    </div>
  )
}
