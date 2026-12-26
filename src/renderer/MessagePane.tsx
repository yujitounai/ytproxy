import { convert, DECODE_LABELS, ENCODE_LABELS, toBytes, toText, type DecoderKind } from '@shared/decoder'
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type MouseEvent, type RefObject } from 'react'
import { ContextMenu } from './ContextMenu'
import { DecoderContext } from './DecoderView'
import { hexText, prettyText } from './format'
import { FIND_MATCH_LIMIT, findTextMatches } from './text-find'

type Mode = 'raw' | 'pretty' | 'hex'

// JWT は表示用の文章になるので、その場の置き換えには出さない。
const { 'jwt-decode': _, ...DECODE_IN_PLACE } = DECODE_LABELS
const CONVERT_GROUPS = [
  ['Decode', DECODE_IN_PLACE],
  ['Encode', ENCODE_LABELS],
] as const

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
  const [jump, setJump] = useState(0)
  const [menu, setMenu] = useState<{ x: number; y: number; selected: boolean } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const [convertNote, setConvertNote] = useState<string | null>(null)
  const sendToDecoder = useContext(DecoderContext)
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
    setConvertNote(null)
    setMenu(null)
    // 別のメッセージへ移ったら、前のメッセージで見ていた番号ではなく、先頭の一致から見る。
    setActive(0)
  }, [props.resetKey])

  useLayoutEffect(() => {
    if (!searching) return
    const root = editing ? backRef.current : viewRef.current
    if (!root) return
    const mark = root.querySelector<HTMLElement>(`mark[data-find="${safeActive}"]`)
    // 一致が無いと背景のスクロールが先頭に戻る。入力欄の位置へ戻して、見えている文字と編集位置を揃える。
    if (!mark) {
      const area = areaRef.current
      if (!editing || !area) return
      root.scrollTop = area.scrollTop
      root.scrollLeft = area.scrollLeft
      return
    }
    const markRect = mark.getBoundingClientRect()
    const rootRect = root.getBoundingClientRect()
    root.scrollTop += markRect.top - rootRect.top - root.clientHeight / 3
    if (editing && areaRef.current) areaRef.current.scrollTop = root.scrollTop
    // 編集中の文字入力ではスクロールしない。検索語の変更、前/次、応答の差し替えで合わせる。
  }, [searching, safeActive, jump, editing, mode, props.resetKey, editing ? '' : shown])

  function setArea(node: HTMLTextAreaElement | null) {
    areaRef.current = node
    if (props.textareaRef) props.textareaRef.current = node
  }

  function selectedText(): string {
    const area = areaRef.current
    if (editing && area) return area.value.slice(area.selectionStart, area.selectionEnd)
    const selection = window.getSelection()
    return selection && viewRef.current?.contains(selection.anchorNode) && viewRef.current.contains(selection.focusNode) ? selection.toString() : ''
  }

  function openMenu(event: MouseEvent) {
    event.preventDefault()
    setMenu({ x: event.clientX, y: event.clientY, selected: selectedText() !== '' })
  }

  function convertSelection(kind: DecoderKind) {
    setMenu(null)
    const area = areaRef.current
    const selected = selectedText()
    if (!area || !selected) return
    const result = convert(kind, toBytes(selected))
    const text = result.ok ? toText(result.bytes) : null
    if (!result.ok || text === null) {
      setConvertNote(result.ok ? '結果がバイナリなので、ここには入れられません。To Decoder で中身を見られます。' : result.error)
      return
    }
    setConvertNote(null)
    const start = area.selectionStart
    area.focus()
    // 入力として差し替えると、⌘Z で戻せる。
    document.execCommand(text ? 'insertText' : 'delete', false, text)
    area.setSelectionRange(start, start + text.length)
  }

  function reveal() {
    setJump((current) => current + 1)
  }

  function step(delta: number) {
    if (found.matches.length === 0) return
    setActive((current) => (Math.min(current, found.matches.length - 1) + delta + found.matches.length) % found.matches.length)
    reveal()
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
                reveal()
              }}
              type="button"
            >
              {item === 'raw' ? 'Raw' : item === 'pretty' ? 'Pretty' : 'Hex'}
            </button>
          ))}
        </div>
        {sendToDecoder && mode !== 'hex' ? (
          <button
            type="button"
            title="選んだ文字を Decoder で開きます。選んでいなければ全体を送ります"
            // 押しても文字の選択を外さない。
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => sendToDecoder(selectedText() || shown)}
          >
            To Decoder
          </button>
        ) : null}
        {props.searchable ? (
          <div className="find-bar">
            <input
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setActive(0)
                reveal()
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
      {convertNote ? <p className="note">{convertNote}</p> : null}
      {props.readOnly ? <p className="note">バイナリまたは途中で切れた本文です。Forward は受信したバイト列をそのまま送ります。</p> : null}
      {mode !== 'raw' ? <p className="note">表示用のテキストです。転送に使うのは Raw の内容です。</p> : null}
      {editing ? (
        <div className={searching ? 'find-editor searching' : 'find-editor'}>
          <pre ref={backRef} className="find-back" aria-hidden="true">
            {searching ? body : null}
            {/* textarea は末尾の改行の後にも空行を持つ。同じ高さにそろえる。 */}
            {searching && props.text.endsWith('\n') ? '\n' : null}
          </pre>
          <textarea
            ref={setArea}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            value={props.text}
            disabled={props.disabled}
            onScroll={(event) => {
              if (!searching) return
              const back = backRef.current
              if (!back) return
              back.scrollTop = event.currentTarget.scrollTop
              back.scrollLeft = event.currentTarget.scrollLeft
            }}
            onChange={(event) => props.onChange?.(event.target.value)}
            onContextMenu={openMenu}
          />
        </div>
      ) : (
        <pre ref={viewRef}>{body}</pre>
      )}
      {editing && menu ? (
        <ContextMenu x={menu.x} y={menu.y} className="convert-menu" onClose={closeMenu}>
          {menu.selected ? null : <p className="muted">文字を選ぶと変換できます</p>}
          <div className="convert-groups">
            {CONVERT_GROUPS.map(([group, labels]) => (
              <div key={group} role="group" aria-label={group}>
                <span className="muted">{group}</span>
                {Object.entries(labels).map(([kind, label]) => (
                  <button key={kind} type="button" role="menuitem" disabled={!menu.selected} onClick={() => convertSelection(kind as DecoderKind)}>
                    {label}
                  </button>
                ))}
              </div>
            ))}
          </div>
          {sendToDecoder ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null)
                sendToDecoder(selectedText() || shown)
              }}
            >
              To Decoder
            </button>
          ) : null}
        </ContextMenu>
      ) : null}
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
