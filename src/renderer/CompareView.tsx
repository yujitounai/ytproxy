import { useEffect, useMemo, useRef, useState } from 'react'
import { compareTexts, indentJson, type ComparePart, type CompareRow } from '@shared/compare'
import { hiddenBody, splitEditorMessage } from '@shared/editor-message'

const CONTEXT_ROWS = 3
const FOLD_MINIMUM = 8
const ROW_LIMIT = 2000

type Item = { fold: false; index: number; row: CompareRow } | { fold: true; index: number; length: number }

// 2 つのメッセージを左右に並べ、違う行と文字に色を付ける。
export function CompareView(props: { left: string; right: string; leftLabel: string; rightLabel: string }) {
  const { left, right } = props
  const [indent, setIndent] = useState(true)
  const [fold, setFold] = useState(true)
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set())
  const [limit, setLimit] = useState(ROW_LIMIT)
  const [active, setActive] = useState(-1)
  const [jump, setJump] = useState(0)
  const bodyRef = useRef<HTMLDivElement>(null)
  const result = useMemo(() => (indent ? compareTexts(indentBody(left), indentBody(right)) : compareTexts(left, right)), [left, right, indent])
  const items = useMemo(() => arrange(result.rows, fold, opened), [result, fold, opened])
  const hidden = useMemo(() => [left, right].some((text) => hiddenBody(splitEditorMessage(text).bodyText)), [left, right])

  // 比べる中身が変わったら、前の位置や開いた行は使えない。
  const [seen, setSeen] = useState(result)
  if (seen !== result) {
    setSeen(result)
    setOpened(new Set())
    setLimit(ROW_LIMIT)
    setActive(-1)
  }

  useEffect(() => {
    if (active < 0) return
    const mark = bodyRef.current?.querySelector(`[data-hit="${active}"]`)
    if (mark) mark.scrollIntoView({ block: 'center' })
    else setLimit(Number.POSITIVE_INFINITY)
  }, [active, jump, limit])

  function step(delta: number) {
    setActive((current) => (current < 0 && delta < 0 ? result.count - 1 : (current + delta + result.count) % result.count))
    setJump((current) => current + 1)
  }

  return (
    <div className="compare">
      <div className="compare-tools">
        <span>{result.count > 0 ? `違い ${active < 0 ? '' : `${active + 1}/`}${result.count} か所` : left === right ? '内容は同じです' : 'JSON の空白だけが違います'}</span>
        <button type="button" disabled={result.count === 0} onClick={() => step(-1)}>
          前
        </button>
        <button type="button" disabled={result.count === 0} onClick={() => step(1)}>
          次
        </button>
        <label className="check" title="JSON の本文は、字下げを揃えてから比べます">
          <input type="checkbox" checked={indent} onChange={(event) => setIndent(event.target.checked)} />
          JSON を整形
        </label>
        <label className="check">
          <input type="checkbox" checked={fold} onChange={(event) => setFold(event.target.checked)} />
          同じ行をたたむ
        </label>
      </div>
      {result.rough ? <p className="note">違いが多いので、一部は細かく調べずに、まとめて違いとして表示しています。</p> : null}
      {hidden ? <p className="note">バイナリや大きすぎる本文は表示できません。その本文どうしが同じかどうかは、ここでは分かりません。</p> : null}
      <div className="compare-row compare-labels">
        <span />
        <span title={props.leftLabel}>{props.leftLabel}</span>
        <span />
        <span title={props.rightLabel}>{props.rightLabel}</span>
      </div>
      <div className="compare-body" ref={bodyRef}>
        {items.slice(0, limit).map((item) =>
          item.fold ? (
            <button key={item.index} type="button" className="compare-fold" onClick={() => setOpened(new Set(opened).add(item.index))}>
              同じ {item.length} 行を開く
            </button>
          ) : (
            <Row key={item.index} row={item.row} active={active} />
          ),
        )}
        {items.length > limit ? (
          <button type="button" className="compare-fold" onClick={() => setLimit(Number.POSITIVE_INFINITY)}>
            残り {items.length - limit} 行を表示
          </button>
        ) : null}
      </div>
    </div>
  )
}

function Row(props: { row: CompareRow; active: number }) {
  const { row } = props
  if (row.same) {
    return (
      <div className="compare-row">
        <span className="compare-number">{row.left}</span>
        <span>{row.text}</span>
        <span className="compare-number">{row.right}</span>
        <span>{row.text}</span>
      </div>
    )
  }
  return (
    <div className="compare-row changed">
      <span className="compare-number">{row.left}</span>
      <Side className="removed" parts={row.leftParts} active={props.active} />
      <span className="compare-number">{row.right}</span>
      <Side className="added" parts={row.rightParts} active={props.active} />
    </div>
  )
}

function Side(props: { className: string; parts: ComparePart[]; active: number }) {
  return (
    <span className={props.parts.length > 0 ? props.className : 'absent'}>
      {props.parts.map((part, index) =>
        part.hit === null ? (
          part.text
        ) : (
          <mark key={index} data-hit={part.hit} className={part.hit === props.active ? 'active' : undefined}>
            {/* 行末の CR だけが違うと、見た目では分からない。 */}
            {part.text.replaceAll('\r', '␍')}
          </mark>
        ),
      )}
    </span>
  )
}

function indentBody(text: string): string {
  const at = text.indexOf('\n\n')
  return at < 0 ? text : text.slice(0, at + 2) + indentJson(text.slice(at + 2))
}

function arrange(rows: CompareRow[], fold: boolean, opened: ReadonlySet<number>): Item[] {
  const items: Item[] = []
  let at = 0
  while (at < rows.length) {
    let end = at
    while (end < rows.length && rows[end]!.same) end += 1
    // 違いに接する側だけ、前後の数行を残す。
    const from = at === 0 ? at : at + CONTEXT_ROWS
    const to = end === rows.length ? end : end - CONTEXT_ROWS
    const folding = fold && to - from >= FOLD_MINIMUM && !opened.has(from)
    for (let index = at; index < end; index += 1) {
      if (folding && index === from) {
        items.push({ fold: true, index, length: to - from })
        index = to - 1
      } else items.push({ fold: false, index, row: rows[index]! })
    }
    if (end < rows.length) items.push({ fold: false, index: end, row: rows[end]! })
    at = end + 1
  }
  return items
}
