import { useState } from 'react'
import { CompareView } from './CompareView'

export type CompareMessage = { label: string; requestText: string; responseText: string }

export type ComparerState = { items: (CompareMessage & { id: number })[]; left: number | null; right: number | null; nextId: number }

export const EMPTY_COMPARER: ComparerState = { items: [], left: null, right: null, nextId: 1 }

const ITEM_LIMIT = 20

// 1 件目を左に置いて基準にし、そのあとに送ったものを右に置く。
export function addToComparer(state: ComparerState, message: CompareMessage): ComparerState {
  const id = state.nextId
  const items = [...state.items, { ...message, id }]
  if (items.length > ITEM_LIMIT) items.splice(items.findIndex((item) => item.id !== state.left), 1)
  return { items, left: state.left ?? id, right: state.left === null ? null : id, nextId: id + 1 }
}

export function ComparerView(props: { state: ComparerState; onChange: (change: (current: ComparerState) => ComparerState) => void }) {
  const { state, onChange } = props
  const [side, setSide] = useState<'request' | 'response'>('response')
  const left = state.items.find((item) => item.id === state.left)
  const right = state.items.find((item) => item.id === state.right)
  const textOf = (item: CompareMessage) => (side === 'request' ? item.requestText : item.responseText)

  function picker(place: 'left' | 'right', label: string) {
    return (
      <label>
        {label}
        <select value={state[place] ?? ''} onChange={(event) => {
          const id = event.target.value ? Number(event.target.value) : null
          onChange((current) => ({ ...current, [place]: id }))
        }}>
          <option value="">選んでください</option>
          {state.items.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
    )
  }

  return (
    <div className="comparer">
      <div className="panel-head">
        <h2>Comparer</h2>
        <div className="segmented">
          <button type="button" className={side === 'request' ? 'active' : ''} onClick={() => setSide('request')}>
            Request
          </button>
          <button type="button" className={side === 'response' ? 'active' : ''} onClick={() => setSide('response')}>
            Response
          </button>
        </div>
        <button type="button" disabled={!left && !right} onClick={() => onChange((current) => ({ ...current, left: current.right, right: current.left }))}>
          左右を入れ替え
        </button>
        <button type="button" disabled={state.items.length === 0} onClick={() => onChange((current) => ({ ...EMPTY_COMPARER, nextId: current.nextId }))}>
          Clear
        </button>
      </div>
      <div className="comparer-pick">
        {picker('left', '左')}
        {picker('right', '右')}
      </div>
      {left && right ? (
        <CompareView left={textOf(left)} right={textOf(right)} leftLabel={left.label} rightLabel={right.label} />
      ) : (
        <p className="empty-pane">
          {state.items.length === 0
            ? '履歴か Intruder の結果の右クリック、または Repeater の Send to Comparer で、比べる 2 件を送ります。'
            : 'もう 1 件を Send to Comparer で送るか、上の欄で選ぶと比べられます。'}
        </p>
      )}
    </div>
  )
}
