import { useRef, useState, type ChangeEvent } from 'react'
import { attackPlan, PAYLOAD_FILE_LIMIT, payloadLines, payloadTextFromBytes, positionCount, type AttackType } from '@shared/intruder'
import { urlInScope, type ScopeSettings } from '@shared/scope'
import { MessagePane } from './MessagePane'

const ROW_HEIGHT = 28

type AttackRow = {
  index: number
  payload: string
  position: number | null
  status: number | null
  length: number | null
  durationMs: number | null
  error: string | null
  responseText: string
  pending: boolean
}

export function IntruderView(props: {
  url: string
  requestText: string
  scope: ScopeSettings
  onChangeUrl: (value: string) => void
  onChangeRequest: (value: string) => void
}) {
  const [attack, setAttack] = useState<AttackType>('sniper')
  const [mode, setMode] = useState<'single' | 'parallel'>('single')
  const [threads, setThreads] = useState('5')
  const [delay, setDelay] = useState('0')
  const [payloads, setPayloads] = useState<string[]>([''])
  const [payloadFiles, setPayloadFiles] = useState<string[]>([])
  const [rows, setRows] = useState<AttackRow[]>([])
  const [selected, setSelected] = useState(0)
  const [running, setRunning] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewHeight, setViewHeight] = useState(240)
  const requestRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const fileIndexRef = useRef(0)
  const stopRef = useRef(false)
  const runRef = useRef(0)
  const positions = positionCount(props.requestText)
  const setsNeeded = attack === 'sniper' || attack === 'battering-ram' ? 1 : Math.max(positions, 1)
  const done = rows.filter((row) => !row.pending).length
  const chosen = rows[selected] ?? null
  const start = rows.length === 0 ? 0 : Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 8)
  const end = Math.min(rows.length, Math.ceil((scrollTop + viewHeight) / ROW_HEIGHT) + 8)

  function markSelection() {
    const node = requestRef.current
    if (!node) return
    const from = node.selectionStart ?? props.requestText.length
    const to = node.selectionEnd ?? from
    const next = `${props.requestText.slice(0, from)}§${props.requestText.slice(from, to)}§${props.requestText.slice(to)}`
    props.onChangeRequest(next)
    requestAnimationFrame(() => {
      node.focus()
      node.selectionStart = from + 1
      node.selectionEnd = to + 1
    })
  }

  async function startAttack() {
    if (!urlInScope(props.url, props.scope)) {
      setNotice('Scope の外なので送りません。Settings の対象範囲を確認してください。')
      return
    }
    const plan = attackPlan(props.requestText, attack, payloads.slice(0, setsNeeded))
    if (!plan.ok) {
      setNotice(plan.error)
      return
    }
    const run = runRef.current + 1
    runRef.current = run
    stopRef.current = false
    setNotice(null)
    setSelected(0)
    setRows(
      plan.requests.map((item, index) => ({
        index,
        payload: item.payload,
        position: item.position,
        status: null,
        length: null,
        durationMs: null,
        error: null,
        responseText: '',
        pending: true,
      })),
    )
    setRunning(true)
    let cursor = 0
    const delayMs = clampDelay(delay)
    const workers = mode === 'single' ? 1 : Math.min(plan.requests.length, clampThreads(threads))
    await Promise.all(
      Array.from({ length: workers }, async () => {
        let first = true
        while (!stopRef.current && runRef.current === run) {
          if (!first && delayMs > 0) await pause(delayMs, () => stopRef.current || runRef.current !== run)
          if (stopRef.current || runRef.current !== run) return
          first = false
          const index = cursor
          cursor += 1
          if (index >= plan.requests.length) return
          const item = plan.requests[index]
          if (!item) return
          const result = await window.webproxy?.repeat({ url: props.url, requestText: item.requestText, source: 'intruder' })
          if (runRef.current !== run) return
          setRows((current) =>
            current.map((row) =>
              row.index === index
                ? {
                    ...row,
                    pending: false,
                    status: result?.status ?? null,
                    length: result ? bodyLength(result.responseText) : null,
                    durationMs: result?.durationMs ?? null,
                    error: result?.error ?? (result ? null : '応答がありません'),
                    responseText: result?.responseText ?? '',
                  }
                : row,
            ),
          )
        }
      }),
    )
    if (runRef.current !== run) return
    if (stopRef.current) {
      setRows((current) => current.map((row) => (row.pending ? { ...row, pending: false, error: 'stopped' } : row)))
    }
    setRunning(false)
  }

  function stopAttack() {
    stopRef.current = true
  }

  function openPayloadFile(index: number) {
    fileIndexRef.current = index
    const input = fileInputRef.current
    if (!input) return
    input.value = ''
    input.click()
  }

  async function onPayloadFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    const index = fileIndexRef.current
    if (file.size > PAYLOAD_FILE_LIMIT) {
      setNotice('ペイロードファイルは 1MB までです')
      return
    }
    const parsed = payloadTextFromBytes(new Uint8Array(await file.arrayBuffer()))
    if (!parsed.ok) {
      setNotice(parsed.error)
      return
    }
    if (payloadLines(parsed.text).length === 0) {
      setNotice('ファイルにペイロードがありません')
      return
    }
    setPayloads((current) => {
      const next = current.slice()
      next[index] = parsed.text
      return next
    })
    setPayloadFiles((current) => {
      const next = current.slice()
      next[index] = file.name
      return next
    })
    setNotice(`${file.name} を読み込みました`)
  }

  return (
    <div className="intruder">
      <div className="panel-head">
        <h2>Intruder</h2>
        <select value={attack} onChange={(event) => setAttack(event.target.value as AttackType)} disabled={running}>
          <option value="sniper">Sniper</option>
          <option value="battering-ram">Battering ram</option>
          <option value="pitchfork">Pitchfork</option>
          <option value="cluster-bomb">Cluster bomb</option>
        </select>
        <label className="threads">
          Send
          <select value={mode} onChange={(event) => setMode(event.target.value as 'single' | 'parallel')} disabled={running}>
            <option value="single">One at a time</option>
            <option value="parallel">Parallel</option>
          </select>
        </label>
        {mode === 'parallel' ? (
          <label className="threads">
            Threads
            <input value={threads} onChange={(event) => setThreads(event.target.value)} inputMode="numeric" disabled={running} />
          </label>
        ) : null}
        <label className="threads">
          Delay
          <input value={delay} onChange={(event) => setDelay(event.target.value)} inputMode="numeric" disabled={running} />
          <span>ms</span>
        </label>
        {running ? (
          <button type="button" className="danger" onClick={stopAttack}>
            Stop
          </button>
        ) : (
          <button className="primary" type="button" disabled={!props.url.trim() || !props.requestText.trim()} onClick={() => void startAttack()}>
            Start attack
          </button>
        )}
        <span className="muted">{rows.length === 0 ? `${positions} positions` : `${done}/${rows.length}`}</span>
      </div>
      {notice ? <p className="note">{notice}</p> : null}
      <div className="split">
        <section className="editor">
          <label className="url-field">
            URL
            <input value={props.url} spellCheck={false} onChange={(event) => props.onChangeUrl(event.target.value)} />
          </label>
          <div className="panel-head">
            <button type="button" onClick={markSelection} disabled={running}>
              Mark §
            </button>
            <button type="button" onClick={() => props.onChangeRequest(props.requestText.replaceAll('§', ''))} disabled={running}>
              Clear §
            </button>
          </div>
          <textarea
            ref={requestRef}
            className="request-editor"
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            value={props.requestText}
            onChange={(event) => props.onChangeRequest(event.target.value)}
          />
          <div className="payloads">
            {Array.from({ length: setsNeeded }, (_, index) => (
              <div className="payload-set" key={index}>
                <div className="payload-head">
                  <span>Payload set {index + 1}</span>
                  <button type="button" disabled={running} onClick={() => openPayloadFile(index)}>
                    Load file
                  </button>
                  <span className="muted">{payloadLines(payloads[index] ?? '').length} payloads</span>
                  {payloadFiles[index] ? <span className="muted payload-file">{payloadFiles[index]}</span> : null}
                </div>
                <textarea
                  spellCheck={false}
                  value={payloads[index] ?? ''}
                  disabled={running}
                  onChange={(event) => {
                    const value = event.target.value
                    setPayloads((current) => {
                      const next = current.slice()
                      next[index] = value
                      return next
                    })
                    setPayloadFiles((current) => {
                      if (!current[index]) return current
                      const next = current.slice()
                      next[index] = ''
                      return next
                    })
                  }}
                />
              </div>
            ))}
            <input ref={fileInputRef} type="file" hidden onChange={(event) => void onPayloadFile(event)} />
          </div>
        </section>
        <section className="editor">
          <div
            className="table-wrap results"
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            ref={(node) => {
              if (node && node.clientHeight !== viewHeight) setViewHeight(node.clientHeight)
            }}
          >
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Pos</th>
                  <th>Payload</th>
                  <th>Status</th>
                  <th>Len</th>
                  <th>Time</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr className="empty-row">
                    <td className="empty" colSpan={6}>
                      § で囲んだ位置に、ペイロードを順に入れて送ります。
                    </td>
                  </tr>
                ) : (
                  <>
                    <tr className="spacer" aria-hidden="true">
                      <td colSpan={6} style={{ height: start * ROW_HEIGHT }} />
                    </tr>
                    {rows.slice(start, end).map((row) => (
                      <tr key={row.index} className={selected === row.index ? 'selected' : ''} onClick={() => setSelected(row.index)}>
                        <td>{row.index + 1}</td>
                        <td>{row.position ?? ''}</td>
                        <td className="url" title={row.payload}>
                          {row.payload}
                        </td>
                        <td>{row.pending ? '…' : row.error === 'stopped' ? '' : row.error ? 'ERR' : (row.status ?? '')}</td>
                        <td>{row.length ?? ''}</td>
                        <td>{row.durationMs === null ? '' : `${row.durationMs}ms`}</td>
                      </tr>
                    ))}
                    <tr className="spacer" aria-hidden="true">
                      <td colSpan={6} style={{ height: (rows.length - end) * ROW_HEIGHT }} />
                    </tr>
                  </>
                )}
              </tbody>
            </table>
          </div>
          {chosen?.error && chosen.error !== 'stopped' ? <p className="note">{chosen.error}</p> : null}
          {chosen && !chosen.pending ? (
            <MessagePane text={chosen.responseText} readOnly={false} resetKey={String(chosen.index)} />
          ) : (
            <p className="empty-pane">結果を選ぶと、ここに応答を表示します。</p>
          )}
        </section>
      </div>
    </div>
  )
}

function clampThreads(value: string): number {
  const parsed = Math.floor(Number(value))
  if (!Number.isFinite(parsed)) return 1
  return Math.min(10, Math.max(1, parsed))
}

function clampDelay(value: string): number {
  const parsed = Math.floor(Number(value))
  if (!Number.isFinite(parsed) || parsed < 0) return 0
  return Math.min(60_000, parsed)
}

function pause(ms: number, shouldStop: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (shouldStop() || Date.now() - started >= ms) {
        clearInterval(timer)
        resolve()
      }
    }, Math.min(100, ms))
  })
}

function bodyLength(text: string): number {
  const split = text.indexOf('\n\n')
  const body = split === -1 ? '' : text.slice(split + 2)
  return new TextEncoder().encode(body).length
}
