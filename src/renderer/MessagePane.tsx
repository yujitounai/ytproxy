import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { hexText, prettyText } from './format'
import { FIND_MATCH_LIMIT, findTextMatches } from './text-find'

type Mode = 'raw' | 'pretty' | 'hex'

export function MessagePane(props: {
  text: string
  readOnly: boolean
  editable?: boolean
  disabled?: boolean
  resetKey?: string
  mark?: string
  searchable?: boolean
  textareaRef?: RefObject<HTMLTextAreaElement | null>
  onChange?: (value: string) => void
}) {
  const [mode, setMode] = useState<Mode>('raw')
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const viewRef = useRef<HTMLPreElement>(null)
  const backRef = useRef<HTMLPreElement>(null)
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const shown = mode === 'hex' ? hexText(props.text) : mode === 'pretty' ? prettyText(props.text) : props.text
  const editing = Boolean(props.editable) && mode === 'raw' && !props.readOnly
  const found = useMemo(() => findTextMatches(shown, props.searchable ? query : ''), [shown, props.searchable, query])
  const safeActive = found.matches.length === 0 ? 0 : Math.min(active, found.matches.length - 1)
  const searching = Boolean(props.searchable) && query.length > 0

  useEffect(() => {
    setMode('raw')
  }, [props.resetKey])

  useEffect(() => {
    if (!searching) return
    const root = editing ? backRef.current : viewRef.current
    const mark = root?.querySelector<HTMLElement>(`mark[data-find="${safeActive}"]`)
    if (!mark || !root) return
    const markRect = mark.getBoundingClientRect()
    const rootRect = root.getBoundingClientRect()
    root.scrollTop += markRect.top - rootRect.top - root.clientHeight / 3
    if (editing && areaRef.current) areaRef.current.scrollTop = root.scrollTop
    // 編集中の文字入力ではスクロールしない。応答の差し替えと前/次の移動だけ合わせる。
  }, [searching, safeActive, editing, mode, props.resetKey, editing ? '' : shown])

  function setArea(node: HTMLTextAreaElement | null) {
    areaRef.current = node
    if (props.textareaRef) props.textareaRef.current = node
  }

  function step(delta: number) {
    if (found.matches.length === 0) return
    setActive((current) => (Math.min(current, found.matches.length - 1) + delta + found.matches.length) % found.matches.length)
  }

  const body = searching ? <HighlightedText text={shown} active={safeActive} matches={found.matches} /> : mode === 'raw' && props.mark ? highlight(shown, props.mark) : shown || ' '

  return (
    <div className="message">
      <div className="message-tools">
        <div className="segmented">
          {(['raw', 'pretty', 'hex'] as const).map((item) => (
            <button
              key={item}
              className={mode === item ? 'active' : ''}
              onClick={() => {
                setMode(item)
                setActive(0)
              }}
              type="button"
            >
              {item === 'raw' ? 'Raw' : item === 'pretty' ? 'Pretty' : 'Hex'}
            </button>
          ))}
        </div>
        {props.searchable ? (
          <div className="find-bar">
            <input
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setActive(0)
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                step(event.shiftKey ? -1 : 1)
              }}
              placeholder="検索"
              aria-label="この表示を検索"
              spellCheck={false}
              title="大文字と小文字は区別しません。Enter で次、Shift+Enter で前へ移動します"
            />
            <span className="find-count muted">{searchLabel(query, safeActive, found.matches.length, found.capped)}</span>
            <button type="button" disabled={!searching || found.matches.length === 0} onClick={() => step(-1)}>
              前
            </button>
            <button type="button" disabled={!searching || found.matches.length === 0} onClick={() => step(1)}>
              次
            </button>
          </div>
        ) : null}
      </div>
      {props.readOnly ? <p className="note">バイナリまたは途中で切れた本文です。Forward は受信したバイト列をそのまま送ります。</p> : null}
      {mode !== 'raw' ? <p className="note">表示用のテキストです。転送に使うのは Raw の内容です。</p> : null}
      {editing && searching ? (
        <div className="find-editor">
          <pre ref={backRef} className="find-back" aria-hidden="true">
            {body}
          </pre>
          <textarea
            ref={setArea}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            value={props.text}
            disabled={props.disabled}
            onScroll={(event) => {
              const back = backRef.current
              if (!back) return
              back.scrollTop = event.currentTarget.scrollTop
              back.scrollLeft = event.currentTarget.scrollLeft
            }}
            onChange={(event) => props.onChange?.(event.target.value)}
          />
        </div>
      ) : editing ? (
        <textarea
          ref={setArea}
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          value={props.text}
          disabled={props.disabled}
          onChange={(event) => props.onChange?.(event.target.value)}
        />
      ) : (
        <pre ref={viewRef}>{body}</pre>
      )}
    </div>
  )
}

function searchLabel(query: string, active: number, count: number, capped: boolean): string {
  if (!query) return ''
  if (count === 0) return 'なし'
  return `${active + 1}/${capped ? `${FIND_MATCH_LIMIT}+` : count}`
}

function HighlightedText(props: { text: string; matches: { start: number; end: number }[]; active: number }) {
  const parts: ReactNode[] = []
  let cursor = 0
  props.matches.forEach((match, index) => {
    if (match.start < cursor || match.end > props.text.length) return
    if (match.start > cursor) parts.push(props.text.slice(cursor, match.start))
    parts.push(
      <mark key={`${match.start}:${match.end}`} className={index === props.active ? 'active' : undefined} data-find={index}>
        {props.text.slice(match.start, match.end)}
      </mark>,
    )
    cursor = match.end
  })
  if (cursor < props.text.length) parts.push(props.text.slice(cursor))
  return parts.length > 0 ? parts : props.text || ' '
}

function highlight(text: string, mark: string): ReactNode {
  const at = mark ? text.indexOf(mark) : -1
  if (at < 0) return text || ' '
  return (
    <>
      {text.slice(0, at)}
      <mark>{mark}</mark>
      {text.slice(at + mark.length)}
    </>
  )
}
