import { createContext, useEffect, useMemo, useState } from 'react'
import { autoSteps, convertAll, DECODE_LABELS, ENCODE_LABELS, toBytes, toText, type DecoderKind } from '@shared/decoder'
import { copyText } from './clipboard'
import { hexBytes } from './format'

// どの画面のメッセージ欄からでも、選んだ文字を Decoder へ送れるようにする。
export const DecoderContext = createContext<((text: string) => void) | null>(null)

// 途中の結果をすべて出すので、大きな入力では表示だけを切る。コピーと次の変換には全体を使う。
const SHOWN_LIMIT = 100_000
const HEX_LIMIT = 16 * 1024

export function DecoderView(props: { incoming: { nonce: number; text: string } | null }) {
  const [input, setInput] = useState('')
  const [steps, setSteps] = useState<DecoderKind[]>([])
  const [note, setNote] = useState<string | null>(null)
  const results = useMemo(() => convertAll(input, steps), [input, steps])
  const last = results.at(-1)
  const current = last ? (last.ok ? last.bytes : null) : toBytes(input)

  useEffect(() => {
    if (!props.incoming) return
    setInput(props.incoming.text)
    setSteps(autoSteps(toBytes(props.incoming.text)))
    setNote(null)
  }, [props.incoming])

  function add(kinds: DecoderKind[]) {
    setNote(null)
    setSteps([...steps, ...kinds])
  }

  function auto() {
    const found = current ? autoSteps(current) : []
    if (found.length === 0) setNote('符号化の形を見分けられません。Decode から選んでください。')
    else add(found)
  }

  async function copy(text: string) {
    setNote(await copyText(text).then(() => 'コピーしました', () => 'コピーできませんでした'))
  }

  return (
    <div className="decoder">
      <div className="panel-head">
        <h2>Decoder</h2>
        <button type="button" disabled={!input && steps.length === 0} onClick={() => { setInput(''); setSteps([]); setNote(null) }}>
          Clear
        </button>
      </div>
      <textarea
        className="decoder-input"
        aria-label="変換する文字"
        placeholder="変換する文字を入れます。ほかの画面で文字を選び、To Decoder でも送れます。"
        value={input}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        onChange={(event) => setInput(event.target.value)}
      />
      {results.map((result, index) => {
        const kind = steps[index]!
        const text = result.ok ? toText(result.bytes) : null
        return (
          <section className="decoder-step" key={index}>
            <div className="decoder-head">
              <span className="muted">{index + 1}.</span>
              <select
                value={kind}
                aria-label={`${index + 1} 番目の変換`}
                onChange={(event) => setSteps(steps.map((step, at) => (at === index ? (event.target.value as DecoderKind) : step)))}
              >
                <KindOptions />
              </select>
              {result.ok ? <span className="muted">{result.bytes.length} bytes{text === null ? ' (バイナリ)' : ''}</span> : null}
              <span className="spacer" />
              {result.ok ? (
                <button type="button" onClick={() => void copy(text ?? hexBytes(result.bytes))}>
                  {text === null ? 'Copy hex' : 'Copy'}
                </button>
              ) : null}
              <button type="button" aria-label={`${index + 1} 番目の変換を削除`} onClick={() => setSteps(steps.filter((_, at) => at !== index))}>
                ×
              </button>
            </div>
            {result.ok ? <pre>{shownText(result.bytes, text)}</pre> : <p className="note">{result.error}</p>}
          </section>
        )
      })}
      <div className="decoder-actions">
        <button type="button" className="primary" disabled={!current?.length} onClick={auto}>
          自動
        </button>
        <span className="muted">Decode</span>
        <KindButtons labels={DECODE_LABELS} disabled={!current?.length} onAdd={(kind) => add([kind])} />
      </div>
      <div className="decoder-actions">
        <span className="muted">Encode</span>
        <KindButtons labels={ENCODE_LABELS} disabled={!current?.length} onAdd={(kind) => add([kind])} />
      </div>
      {note ? <p className="note">{note}</p> : null}
    </div>
  )
}

function KindButtons(props: { labels: Partial<Record<DecoderKind, string>>; disabled: boolean; onAdd: (kind: DecoderKind) => void }) {
  return Object.entries(props.labels).map(([kind, label]) => (
    <button key={kind} type="button" disabled={props.disabled} onClick={() => props.onAdd(kind as DecoderKind)}>
      {label}
    </button>
  ))
}

function KindOptions() {
  return (
    <>
      {([['Decode', DECODE_LABELS], ['Encode', ENCODE_LABELS]] as const).map(([group, labels]) => (
        <optgroup key={group} label={group}>
          {Object.entries(labels).map(([kind, label]) => (
            <option key={kind} value={kind}>
              {group} {label}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  )
}

function shownText(bytes: Uint8Array, text: string | null): string {
  const whole = text ?? hexBytes(bytes.subarray(0, HEX_LIMIT))
  const cut = text === null ? bytes.length > HEX_LIMIT : whole.length > SHOWN_LIMIT
  return `${whole.slice(0, SHOWN_LIMIT) || ' '}${cut ? '\n… 長いので、ここまでを表示しています。' : ''}`
}
