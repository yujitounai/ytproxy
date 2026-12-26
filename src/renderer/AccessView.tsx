import { useEffect, useRef, useState } from 'react'
import {
  authHeaderNames,
  authHeadersOf,
  DEFAULT_AUTH_HEADERS,
  isSafeMethod,
  judgeAccess,
  parseUserHeaders,
  requestAs,
  type AccessResponse,
  type Verdict,
} from '@shared/access'
import { hiddenBody, splitEditorMessage, type HeaderField } from '@shared/editor-message'
import type { ExchangeDetail } from '@shared/types'
import { CompareView } from './CompareView'
import { MessagePane } from './MessagePane'

export type AccessIncoming = { nonce: number; use: 'request' | 'user'; detail: ExchangeDetail }

type User = { id: number; name: string; headers: string }
// recorded は、送り直していない履歴の応答。verdict は元の応答と比べた結果。
type Cell = AccessResponse & { requestText: string; durationMs: number | null; recorded: boolean; verdict: Verdict | null }
type Row = { key: number; url: string; requestText: string; cells: Record<string, Cell | 'pending'> }
type Side = 'compare' | 'request' | 'response'

const BASE = 'base'
const ANONYMOUS = 'anonymous'
const ROW_LIMIT = 100
const USER_LIMIT = 5

const columnOf = (user: User) => `user-${user.id}`

// incoming は受け取り待ちの先頭。onTaken で知らせると、次の 1 件が来る。
export function AccessView(props: { incoming: AccessIncoming | null; onTaken: (nonce: number) => void }) {
  const [strip, setStrip] = useState(DEFAULT_AUTH_HEADERS)
  const [users, setUsers] = useState<User[]>([])
  const [rows, setRows] = useState<Row[]>([])
  const [selected, setSelected] = useState<{ key: number; column: string } | null>(null)
  const [side, setSide] = useState<Side>('compare')
  const [unsafe, setUnsafe] = useState(false)
  const [running, setRunning] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const runRef = useRef(0)
  const nextId = useRef(1)
  const seenNonce = useRef(0)

  const columns = [
    { id: BASE, label: '元のまま' },
    ...users.map((user) => ({ id: columnOf(user), label: user.name || '名前なし' })),
    { id: ANONYMOUS, label: '認証なし' },
  ]
  const row = rows.find((item) => item.key === selected?.key) ?? null
  const column = columns.find((item) => item.id === selected?.column) ?? columns[0]!
  const cell = finished(row?.cells[column.id])
  const base = finished(row?.cells[BASE])
  const shownSide = side === 'compare' && column.id === BASE ? 'response' : side

  useEffect(() => {
    const { incoming } = props
    if (!incoming || incoming.nonce === seenNonce.current) return
    seenNonce.current = incoming.nonce
    if (incoming.use === 'user') addUserFrom(incoming.detail)
    else addRequest(incoming.detail)
    props.onTaken(incoming.nonce)
    // 送られてきたときにだけ足す。
  }, [props.incoming])

  function addRequest(detail: ExchangeDetail) {
    if (!/^https?:/i.test(detail.url)) {
      setNotice('http と https のリクエストだけ使えます')
      return
    }
    if (hiddenBody(splitEditorMessage(detail.requestText).bodyText)) {
      setNotice('本文を文字にできないリクエストなので、送り直せません')
      return
    }
    if (rows.length >= ROW_LIMIT) {
      setNotice(`並べられるのは ${ROW_LIMIT} 件までです`)
      return
    }
    const key = nextId.current++
    const { requestText, responseText, status, error, durationMs } = detail
    const recorded: Cell = { requestText, responseText, status, error, durationMs, recorded: true, verdict: null }
    setRows((current) => [...current, { key, url: detail.url, requestText, cells: status === null && !error ? {} : { [BASE]: recorded } }])
    setSelected({ key, column: BASE })
    setNotice(null)
  }

  function addUser(headers: string) {
    if (users.length >= USER_LIMIT) {
      setNotice(`ユーザーは ${USER_LIMIT} 人までです`)
      return
    }
    const id = nextId.current++
    setUsers((current) => [...current, { id, name: `ユーザー ${current.length + 2}`, headers }])
    if (headers) forgetResults()
  }

  function addUserFrom(detail: ExchangeDetail) {
    const headers = authHeadersOf(detail.requestText, strip)
    if (headers.length === 0) {
      setNotice(`このリクエストには、認証のヘッダ (${strip}) がありません`)
      return
    }
    setNotice(null)
    addUser(headers.map((header) => `${header.name}: ${header.value}`).join('\n'))
  }

  // 認証の値を変えたら、前の値で送った結果をその名前の下に残さない。元のままの列は認証の設定に左右されない。
  function forgetResults() {
    stop()
    setRows((current) => current.map((item) => ({ ...item, cells: Object.fromEntries(Object.entries(item.cells).filter(([id]) => id === BASE)) })))
  }

  function updateUser(id: number, patch: Partial<User>) {
    setUsers((current) => current.map((user) => (user.id === id ? { ...user, ...patch } : user)))
    if (patch.headers !== undefined) forgetResults()
  }

  function setCell(key: number, id: string, value: Cell | 'pending') {
    setRows((current) => current.map((item) => (item.key === key ? { ...item, cells: { ...item.cells, [id]: value } } : item)))
  }

  function stop() {
    runRef.current += 1
    setRunning(false)
    setRows((current) =>
      current.map((item) => ({ ...item, cells: Object.fromEntries(Object.entries(item.cells).filter(([, value]) => value !== 'pending')) })),
    )
  }

  async function send(targets: Row[]) {
    const plans: { id: string; headers: HeaderField[] }[] = []
    for (const user of users) {
      const parsed = parseUserHeaders(user.headers)
      if (!parsed.ok) {
        setNotice(`${user.name || '名前なし'}: ${parsed.error}`)
        return
      }
      plans.push({ id: columnOf(user), headers: parsed.headers })
    }
    const names = authHeaderNames(strip, plans.map((plan) => plan.headers))
    plans.push({ id: ANONYMOUS, headers: [] })
    setNotice(null)
    setRunning(true)
    const run = ++runRef.current

    const deliver = async (target: Row, id: string, requestText: string, original: Cell | null): Promise<Cell | null> => {
      setCell(target.key, id, 'pending')
      let failure = '送信できませんでした'
      const result = await window.webproxy?.repeat({ url: target.url, requestText, source: 'access' }).catch((cause: unknown) => {
        if (cause instanceof Error) failure = cause.message
        return undefined
      })
      if (runRef.current !== run) return null
      const response: AccessResponse = { status: result?.status ?? null, responseText: result?.responseText ?? '', error: result ? result.error : failure }
      const made: Cell = { ...response, requestText, durationMs: result?.durationMs ?? null, recorded: false, verdict: id === BASE ? null : judgeAccess(original, response) }
      setCell(target.key, id, made)
      return made
    }

    for (const target of targets) {
      let original = finished(target.cells[BASE])
      // 状態を変えるリクエストは、比べるためだけに元の利用者で送り直さない。
      if (isSafeMethod(target.requestText)) {
        original = await deliver(target, BASE, requestAs(target.requestText, new Set(), []), null)
        if (runRef.current !== run) return
      }
      for (const plan of plans) {
        await deliver(target, plan.id, requestAs(target.requestText, names, plan.headers), original)
        if (runRef.current !== run) return
      }
    }
    setRunning(false)
  }

  function sendAll() {
    const targets = rows.filter((item) => unsafe || isSafeMethod(item.requestText))
    if (targets.length === 0) setNotice('送れる行がありません。GET、HEAD、OPTIONS 以外は、「この行を送る」か「GET など以外も送る」で送ります。')
    else void send(targets)
  }

  return (
    <div className="access">
      <div className="panel-head">
        <h2>Access</h2>
        {running ? (
          <button type="button" className="danger" onClick={stop}>
            Stop
          </button>
        ) : (
          <button type="button" className="primary" disabled={rows.length === 0} onClick={sendAll}>
            すべて送る
          </button>
        )}
        <button type="button" disabled={running || !row} onClick={() => row && void send([row])}>
          この行を送る
        </button>
        <button
          type="button"
          disabled={running || !row}
          onClick={() => {
            setRows((current) => current.filter((item) => item.key !== row?.key))
            setSelected(null)
          }}
        >
          この行を削除
        </button>
        <label className="check" title="POST や DELETE などは、送るたびに相手のデータが変わることがあります">
          <input type="checkbox" checked={unsafe} disabled={running} onChange={(event) => setUnsafe(event.target.checked)} />
          GET など以外も送る
        </label>
      </div>
      {notice ? <p className="note">{notice}</p> : null}
      <div className="split">
        <section className="history">
          <div className="access-users">
            <label title="元の利用者のものとして、送る前に外します。下のユーザーに書いたヘッダも外します">
              外すヘッダ
              <input
                value={strip}
                spellCheck={false}
                disabled={running}
                onChange={(event) => {
                  setStrip(event.target.value)
                  forgetResults()
                }}
              />
            </label>
            {users.map((user) => (
              <div className="access-user" key={user.id}>
                <input value={user.name} aria-label="ユーザーの名前" spellCheck={false} disabled={running} onChange={(event) => updateUser(user.id, { name: event.target.value })} />
                <textarea
                  value={user.headers}
                  aria-label={`${user.name} のヘッダ`}
                  placeholder={'Cookie: session=…\nAuthorization: Bearer …'}
                  spellCheck={false}
                  disabled={running}
                  onChange={(event) => updateUser(user.id, { headers: event.target.value })}
                />
                <button type="button" aria-label={`${user.name} を削除`} disabled={running} onClick={() => {
                  setUsers((current) => current.filter((item) => item.id !== user.id))
                  forgetResults()
                }}>
                  ×
                </button>
              </div>
            ))}
            <button type="button" disabled={running} onClick={() => addUser('')}>
              ユーザーを追加
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Method</th>
                  <th>URL</th>
                  {columns.map((item) => (
                    <th key={item.id}>{item.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr className="empty-row">
                    <td colSpan={columns.length + 2} className="empty">
                      履歴の右クリックから Send to Access で、確かめるリクエストを足します。別ユーザーの認証は、そのユーザーで開いた通信の Use as Access user で取り込めます。
                    </td>
                  </tr>
                ) : (
                  rows.map((item) => (
                    <tr key={item.key} className={item.key === row?.key ? 'selected' : ''} onClick={() => setSelected({ key: item.key, column: column.id })}>
                      <td>{item.requestText.split(' ', 1)[0]}</td>
                      <td className="url" title={item.url}>
                        {authHeadersOf(item.requestText, strip).length === 0 ? <span className="tag">認証ヘッダなし</span> : null}
                        {item.url.replace(/^https?:\/\//i, '')}
                      </td>
                      {columns.map(({ id }) => (
                        <td key={id}>
                          <button
                            type="button"
                            className={cellClass(item, id, item.key === row?.key && id === column.id)}
                            title={finished(item.cells[id])?.verdict?.reason ?? undefined}
                            onClick={(event) => {
                              event.stopPropagation()
                              setSelected({ key: item.key, column: id })
                            }}
                          >
                            {cellText(item.cells[id])}
                          </button>
                        </td>
                      ))}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
        <section className="editor">
          {row ? (
            <>
              <div className="panel-head">
                <div className="segmented">
                  <button type="button" className={shownSide === 'compare' ? 'active' : ''} disabled={column.id === BASE} onClick={() => setSide('compare')}>
                    応答の違い
                  </button>
                  <button type="button" className={shownSide === 'request' ? 'active' : ''} onClick={() => setSide('request')}>
                    Request
                  </button>
                  <button type="button" className={shownSide === 'response' ? 'active' : ''} onClick={() => setSide('response')}>
                    Response
                  </button>
                </div>
                <span className="muted">
                  {column.label}
                  {cell?.recorded ? ' (履歴の応答)' : ''}
                  {cell && cell.durationMs !== null ? ` ${cell.durationMs}ms` : ''}
                </span>
              </div>
              {cell?.error ? <p className="note">{cell.error}</p> : null}
              {!cell ? (
                <p className="empty-pane">{row.cells[column.id] === 'pending' ? '応答を待っています。' : 'まだ送っていません。'}</p>
              ) : shownSide === 'compare' ? (
                base ? (
                  <CompareView left={base.responseText} right={cell.responseText} leftLabel={`元のまま${base.recorded ? ' (履歴の応答)' : ''}`} rightLabel={column.label} />
                ) : (
                  <p className="empty-pane">比べる元の応答がありません。</p>
                )
              ) : (
                <MessagePane
                  text={shownSide === 'request' ? cell.requestText : cell.responseText}
                  readOnly={false}
                  searchable
                  resetKey={`${row.key}:${column.id}:${shownSide}`}
                />
              )}
            </>
          ) : (
            <p className="empty-pane">結果を選ぶと、元の応答との違いをここに表示します。</p>
          )}
        </section>
      </div>
    </div>
  )
}

function finished(cell: Cell | 'pending' | undefined): Cell | null {
  return cell && cell !== 'pending' ? cell : null
}

function cellText(cell: Cell | 'pending' | undefined): string {
  if (!cell) return '—'
  if (cell === 'pending') return '…'
  const status = cell.error ? 'ERR' : String(cell.status ?? '')
  if (!cell.verdict) return cell.recorded ? `${status} 履歴` : status
  const { kind, percent } = cell.verdict
  const word = kind === 'same' ? '同じ' : kind === 'close' ? 'ほぼ同じ' : kind === 'different' ? '違う' : '不明'
  return `${status} ${word}${percent === null || kind === 'same' ? '' : ` ${percent}%`}`
}

// 元の利用者が見られたものと同じ応答なら、権限の確認が抜けている疑いがある。
function cellClass(row: Row, id: string, current: boolean): string {
  const cell = finished(row.cells[id])
  const base = finished(row.cells[BASE])
  const kind = cell?.verdict?.kind
  const suspect = (kind === 'same' || kind === 'close') && base?.status !== null && base !== null && base.status < 400
  return `access-cell${suspect ? ' suspect' : ''}${current ? ' current' : ''}`
}
