import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import {
  attackPlanFromSets,
  autoMarkPositions,
  DATE_UNIT_LABELS,
  buildPayloads,
  emptyPayloadSet,
  PAYLOAD_FILE_LIMIT,
  payloadLines,
  payloadTextFromBytes,
  positionCount,
  PROCESSING_LABELS,
  type AttackType,
  type DateUnit,
  type PayloadSet,
  type PayloadType,
  type ProcessingKind,
} from '@shared/intruder'
import {
  arrangeResults,
  createGrep,
  EMPTY_GREP,
  nextSort,
  type AttackRow,
  type Grep,
  type GrepConfig,
  type ResultShow,
  type ResultSort,
  type SortKey,
} from '@shared/intruder-results'
import { TOKEN_MARK, tokenProblem } from '@shared/token'
import { DEFAULT_INTRUDER_FORM, type IntruderForm } from '@shared/intruder-saved'
import type { CompareMessage } from './ComparerView'
import { ContextMenu } from './ContextMenu'
import { createExtractor, type Extractor } from './grep-extract'
import GrepWorker from './grep-worker?worker&inline'
import { MessagePane } from './MessagePane'
import { TokenButton, TokenPanel, type TokenControl } from './TokenPanel'
import { useIntruderStore, type RestoredIntruder } from './useIntruderStore'

const ROW_HEIGHT = 28
// トークンを続けて取れなければ、ログインが切れたと見て攻撃を止める。
const TOKEN_FAILURE_LIMIT = 3

const NO_GREP: Grep = { config: EMPTY_GREP, read: () => ({ matches: null, extracted: undefined }), put: () => {} }

export function IntruderView(props: {
  url: string
  requestText: string
  onChangeUrl: (value: string) => void
  onChangeRequest: (value: string) => void
  // 前回から引き継いだ内容。画面を作るときにだけ使う。
  restored: RestoredIntruder | null
  // 読み込めなかったときは、残っている内容を上書きしない。
  saving: boolean
  token: TokenControl
  onSendToComparer: (message: CompareMessage) => string
}) {
  const [initial] = useState(() => props.restored?.saved.form ?? DEFAULT_INTRUDER_FORM)
  const [attack, setAttack] = useState<AttackType>(initial.attack)
  const [autoPath, setAutoPath] = useState(initial.autoPath)
  const [autoHeaders, setAutoHeaders] = useState(initial.autoHeaders)
  const [mode, setMode] = useState<'single' | 'parallel'>(initial.mode)
  const [threads, setThreads] = useState(initial.threads)
  const [delay, setDelay] = useState(initial.delay)
  const [sets, setSets] = useState<PayloadSet[]>(() => props.restored?.saved.sets ?? [emptyPayloadSet()])
  const [payloadFiles, setPayloadFiles] = useState<string[]>(initial.payloadFiles)
  const [rows, setRows] = useState<AttackRow[]>(() => props.restored?.saved.rows ?? [])
  // 攻撃ごとに変える番号。保存する側が、前の結果を消す合図に使う。
  const [batch, setBatch] = useState(0)
  const [selected, setSelected] = useState(initial.selected)
  const [sort, setSort] = useState<ResultSort>(initial.sort)
  const [show, setShow] = useState<ResultShow>(initial.show)
  const [grepDraft, setGrepDraft] = useState<GrepConfig>(initial.grep)
  const [grep, setGrep] = useState<Grep>(() => {
    const made = createGrep(initial.grep)
    return made.ok ? made.grep : NO_GREP
  })
  const [grepError, setGrepError] = useState<string | null>(null)
  const [grepStopped, setGrepStopped] = useState<string | null>(null)
  const extractorRef = useRef<Extractor | null>(null)
  const [side, setSide] = useState<'request' | 'response'>('response')
  const [running, setRunning] = useState(false)
  const [notice, setNotice] = useState<string | null>(props.restored?.interrupted ? '前回の攻撃は途中で終わっています。結果の無い行は空欄です。Start attack を押すと、最初から送り直します。' : null)
  const [menu, setMenu] = useState<{ x: number; y: number; index: number } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const [scrollTop, setScrollTop] = useState(0)
  const [viewHeight, setViewHeight] = useState(240)
  const requestRef = useRef<HTMLTextAreaElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const fileIndexRef = useRef(0)
  const stopRef = useRef(false)
  const runRef = useRef(0)
  // 別の履歴で画面が置き換わったら、旧画面からの追加送信を止める。
  useLayoutEffect(() => () => {
    stopRef.current = true
    runRef.current += 1
  }, [])

  const { url, requestText } = props
  const form = useMemo<IntruderForm>(
    () => ({ url, requestText, attack, autoPath, autoHeaders, mode, threads, delay, payloadFiles, grep: grep.config, sort, show, selected }),
    [url, requestText, attack, autoPath, autoHeaders, mode, threads, delay, payloadFiles, grep.config, sort, show, selected],
  )
  useIntruderStore(useMemo(() => ({ form, sets, rows, batch }), [form, sets, rows, batch]), props.restored, props.saving)

  const positions = positionCount(props.requestText)
  const setsNeeded = attack === 'sniper' || attack === 'battering-ram' ? 1 : Math.max(positions, 1)
  const usedSets = useMemo(() => Array.from({ length: setsNeeded }, (_, index) => sets[index] ?? emptyPayloadSet()), [sets, setsNeeded])
  const built = useMemo(() => usedSets.map(buildPayloads), [usedSets])
  const done = rows.filter((row) => !row.pending).length
  const chosen = rows[selected] ?? null
  const visible = useMemo(() => arrangeResults(rows, grep, show, sort), [rows, grep, show, sort])
  const grepping = grep.config.match !== '' || grep.config.extract !== ''
  const columns: { key: SortKey; label: string }[] = [
    { key: 'index', label: '#' },
    { key: 'position', label: 'Pos' },
    { key: 'payload', label: 'Payload' },
    { key: 'status', label: 'Status' },
    { key: 'length', label: 'Len' },
    { key: 'durationMs', label: 'Time' },
    ...(grep.config.match ? [{ key: 'matches' as const, label: 'Match' }] : []),
    ...(grep.config.extract ? [{ key: 'extracted' as const, label: 'Extract' }] : []),
  ]
  // 絞り込みで行が減った直後は、スクロール位置が表の終わりを越えていることがある。
  const start = Math.min(visible.length, Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 8))
  const end = Math.max(start, Math.min(visible.length, Math.ceil((scrollTop + viewHeight) / ROW_HEIGHT) + 8))

  // 並び方や条件を変えたら、新しい並びの先頭から見せる。
  useLayoutEffect(() => {
    if (resultsRef.current) resultsRef.current.scrollTop = 0
  }, [sort, show, grep.config])

  useEffect(() => {
    const { config } = grep
    if (!config.extract) return
    const extractor = createExtractor({
      pattern: config.extract,
      worker: new GrepWorker(),
      onValues: (values) => {
        for (const [row, value] of values) grep.put(row, value)
        // 中の値だけが変わったので、入れ物を新しくして表を作り直させる。
        setGrep((current) => (current.config === config ? { ...current } : current))
      },
      onStop: (reason, row) => {
        const at = row ? `#${row.index + 1} の応答で` : ''
        setGrepStopped(
          reason === 'slow'
            ? `Grep extract を止めました。${at}時間がかかりすぎています。(a+)+ のような繰り返しの入れ子を減らしてください。`
            : 'Grep extract を続けられませんでした。もう一度「適用」してください。',
        )
      },
    })
    extractorRef.current = extractor
    return () => {
      extractor.close()
      extractorRef.current = null
    }
    // 値が届くたびに grep は新しくなる。条件が変わったときだけ始め直す。
  }, [grep.config])

  useEffect(() => {
    extractorRef.current?.add(rows)
  }, [rows, grep.config])

  function applyGrep(config: GrepConfig) {
    const made = createGrep(config)
    if (!made.ok) {
      setGrepError(made.error)
      return
    }
    setGrepError(null)
    setGrepStopped(null)
    setGrepDraft(config)
    setGrep(made.grep)
    // 消えた列で並べたままにしない。
    if ((sort?.key === 'matches' && !config.match) || (sort?.key === 'extracted' && !config.extract)) setSort(null)
    if (!config.match && !config.extract) setShow('all')
  }

  function compareRow(index: number) {
    setMenu(null)
    const row = rows[index]
    if (row) setNotice(props.onSendToComparer({ label: `Intruder #${index + 1} ${row.payload} ${row.status ?? ''}`, requestText: row.requestText, responseText: row.responseText }))
  }

  function markSelection() {
    const node = requestRef.current
    if (!node) {
      setNotice('Mark § は Raw 表示で使えます。リクエスト欄の Raw に切り替えてください。')
      return
    }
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

  function autoMark() {
    const result = autoMarkPositions(props.requestText, { path: autoPath, headers: autoHeaders })
    if (result.count === 0) {
      setNotice('マークできる値が見つかりません。クエリ、Cookie、フォーム・JSON・multipart・XML の本文が対象です。パスとヘッダは横のチェックで選べます。')
      return
    }
    // 送るたびに入れ替わる所は、ペイロードの位置にしない。
    const tokenized = `§${TOKEN_MARK}§`
    const skipped = result.text.split(tokenized).length - 1
    props.onChangeRequest(result.text.replaceAll(tokenized, TOKEN_MARK))
    setNotice(`${result.count - skipped} 箇所をマークしました`)
  }

  async function startAttack() {
    const run = runRef.current + 1
    runRef.current = run
    // 確認できないときは送らない。
    const token = props.token.source
    const tokenized = props.requestText.includes(TOKEN_MARK)
    const problem = tokenized ? tokenProblem(token) : null
    if (problem) {
      setNotice(problem)
      return
    }
    const allowed = await window.webproxy?.checkScope(tokenized ? [props.url, token.url] : [props.url]).catch(() => null)
    if (runRef.current !== run) return
    if (tokenized && allowed?.[0] && !allowed[1]) {
      setNotice('トークンの取得元が Scope の外なので送りません。Settings の対象範囲を確認してください。')
      return
    }
    if (!allowed?.[0]) {
      setNotice('Scope の外なので送りません。Settings の対象範囲を確認してください。')
      return
    }
    const plan = attackPlanFromSets(props.requestText, attack, usedSets)
    if (!plan.ok) {
      setNotice(plan.error)
      return
    }
    stopRef.current = false
    setNotice(null)
    // 前の攻撃で Grep が止まっていても、同じ条件で最初から調べる。
    const renewed = createGrep({ ...grep.config })
    if (renewed.ok) setGrep(renewed.grep)
    setGrepStopped(null)
    setSelected(0)
    setBatch((current) => current + 1)
    setRows(
      plan.requests.map((item, index) => ({
        index,
        payload: item.payload,
        position: item.position,
        status: null,
        length: null,
        durationMs: null,
        error: null,
        requestText: item.requestText,
        responseText: '',
        pending: true,
      })),
    )
    setRunning(true)
    let cursor = 0
    const delayMs = clampDelay(delay)
    let tokenFailures = 0
    const workers = mode === 'single' || tokenized ? 1 : Math.min(plan.requests.length, clampThreads(threads))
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
          const result = await window.webproxy?.repeat({ url: props.url, requestText: item.requestText, source: 'intruder', token })
          if (runRef.current !== run) return
          tokenFailures = result?.tokenFailed ? tokenFailures + 1 : 0
          if (tokenFailures >= TOKEN_FAILURE_LIMIT) {
            stopRef.current = true
            setNotice(`トークンを ${TOKEN_FAILURE_LIMIT} 回続けて取れないので止めました。ログインが切れていないか、CSRF token の「取得を試す」で確かめてください。`)
          }
          setRows((current) =>
            current.map((row) =>
              row.index === index
                ? {
                    ...row,
                    pending: false,
                    requestText: result?.sentText ?? row.requestText,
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

  function updateSet(index: number, patch: Partial<PayloadSet>) {
    setSets((current) => {
      const next = current.slice()
      while (next.length <= index) next.push(emptyPayloadSet())
      next[index] = { ...next[index], ...patch }
      return next
    })
  }

  function clearFileName(index: number) {
    setPayloadFiles((current) => {
      if (!current[index]) return current
      const next = current.slice()
      next[index] = ''
      return next
    })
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
    updateSet(index, { type: 'list', text: parsed.text })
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
            <button type="button" onClick={autoMark} disabled={running || !props.requestText.trim()}>
              Auto §
            </button>
            <label className="check" title="URL のパスを / で区切った各部分も付けます">
              <input type="checkbox" checked={autoPath} disabled={running} onChange={(event) => setAutoPath(event.target.checked)} />
              Path
            </label>
            <label className="check" title="Cookie 以外のヘッダの値も付けます。Host、Content-Length などは付けません">
              <input type="checkbox" checked={autoHeaders} disabled={running} onChange={(event) => setAutoHeaders(event.target.checked)} />
              Headers
            </label>
            <button type="button" onClick={() => props.onChangeRequest(props.requestText.replaceAll('§', ''))} disabled={running}>
              Clear §
            </button>
            <TokenButton control={props.token} requestText={props.requestText} />
          </div>
          {props.requestText.includes(TOKEN_MARK) && mode === 'parallel' ? <p className="note">トークンを取り直しながら送るので、Parallel でも 1 件ずつ送ります。</p> : null}
          {props.token.open ? (
            <TokenPanel tool="intruder" control={props.token} message={{ url: props.url, requestText: props.requestText }} areaRef={requestRef} disabled={running} onEditRequest={props.onChangeRequest} />
          ) : null}
          <MessagePane
            text={props.requestText}
            readOnly={false}
            editable
            searchable
            textareaRef={requestRef}
            onChange={props.onChangeRequest}
          />
          <div className="payloads">
            {usedSets.map((set, index) => {
              const result = built[index]
              return (
                <div className="payload-set" key={index}>
                  <div className="payload-head">
                    <span>Payload set {index + 1}</span>
                    <select
                      value={set.type}
                      disabled={running}
                      onChange={(event) => updateSet(index, { type: event.target.value as PayloadType })}
                      aria-label={`Payload set ${index + 1} の種類`}
                    >
                      <option value="list">Simple list</option>
                      <option value="numbers">Numbers</option>
                      <option value="dates">Dates</option>
                    </select>
                    {set.type === 'list' ? (
                      <button type="button" disabled={running} onClick={() => openPayloadFile(index)}>
                        Load file
                      </button>
                    ) : null}
                    <span className={result?.ok ? 'muted' : 'muted payload-error'}>
                      {result?.ok ? `${result.payloads.length} payloads` : result?.error}
                    </span>
                    {set.type === 'list' && payloadFiles[index] ? <span className="muted payload-file">{payloadFiles[index]}</span> : null}
                  </div>
                  {set.type === 'list' ? (
                    <textarea
                      spellCheck={false}
                      value={set.text}
                      disabled={running}
                      onChange={(event) => {
                        updateSet(index, { text: event.target.value })
                        clearFileName(index)
                      }}
                    />
                  ) : set.type === 'dates' ? (
                    <div className="payload-numbers">
                      {(['from', 'to', 'step'] as const).map((field) => (
                        <label key={field}>
                          {field === 'from' ? 'From' : field === 'to' ? 'To' : 'Step'}
                          <input
                            value={set.dates[field]}
                            spellCheck={false}
                            disabled={running}
                            placeholder={field === 'step' ? '1' : 'yyyy-MM-dd'}
                            onChange={(event) => updateSet(index, { dates: { ...set.dates, [field]: event.target.value } })}
                          />
                        </label>
                      ))}
                      <label>
                        Unit
                        <select
                          value={set.dates.unit}
                          disabled={running}
                          onChange={(event) => updateSet(index, { dates: { ...set.dates, unit: event.target.value as DateUnit } })}
                        >
                          {(Object.keys(DATE_UNIT_LABELS) as DateUnit[]).map((unit) => (
                            <option key={unit} value={unit}>
                              {DATE_UNIT_LABELS[unit]}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Format
                        <input
                          value={set.dates.format}
                          spellCheck={false}
                          disabled={running}
                          title="yyyy, yy, MM, M, dd, d が使えます。'T' のように引用符で囲むと、そのまま出ます。"
                          onChange={(event) => updateSet(index, { dates: { ...set.dates, format: event.target.value } })}
                        />
                      </label>
                    </div>
                  ) : (
                    <div className="payload-numbers">
                      {(['from', 'to', 'step', 'minDigits'] as const).map((field) => (
                        <label key={field}>
                          {field === 'minDigits' ? 'Min digits' : field === 'from' ? 'From' : field === 'to' ? 'To' : 'Step'}
                          <input
                            value={set.numbers[field]}
                            inputMode="numeric"
                            spellCheck={false}
                            disabled={running}
                            onChange={(event) => updateSet(index, { numbers: { ...set.numbers, [field]: event.target.value } })}
                          />
                        </label>
                      ))}
                      <label>
                        Base
                        <select
                          value={set.numbers.radix}
                          disabled={running}
                          onChange={(event) => updateSet(index, { numbers: { ...set.numbers, radix: event.target.value === '16' ? '16' : '10' } })}
                        >
                          <option value="10">Decimal</option>
                          <option value="16">Hex</option>
                        </select>
                      </label>
                    </div>
                  )}
                  <div className="payload-steps">
                    {set.steps.map((step, stepIndex) => (
                      <div className="payload-step" key={stepIndex}>
                        <span className="muted">{stepIndex + 1}.</span>
                        <select
                          value={step.kind}
                          disabled={running}
                          onChange={(event) =>
                            updateSet(index, { steps: set.steps.map((item, at) => (at === stepIndex ? { ...item, kind: event.target.value as ProcessingKind } : item)) })
                          }
                        >
                          {(Object.keys(PROCESSING_LABELS) as ProcessingKind[]).map((kind) => (
                            <option key={kind} value={kind}>
                              {PROCESSING_LABELS[kind]}
                            </option>
                          ))}
                        </select>
                        {step.kind === 'prefix' || step.kind === 'suffix' ? (
                          <input
                            value={step.value}
                            spellCheck={false}
                            disabled={running}
                            onChange={(event) =>
                              updateSet(index, { steps: set.steps.map((item, at) => (at === stepIndex ? { ...item, value: event.target.value } : item)) })
                            }
                          />
                        ) : null}
                        <button
                          type="button"
                          disabled={running}
                          aria-label="この変換を削除"
                          onClick={() => updateSet(index, { steps: set.steps.filter((_, at) => at !== stepIndex) })}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      disabled={running}
                      onClick={() => updateSet(index, { steps: [...set.steps, { kind: 'prefix', value: '' }] })}
                    >
                      Add processing
                    </button>
                  </div>
                </div>
              )
            })}
            <input ref={fileInputRef} type="file" hidden onChange={(event) => void onPayloadFile(event)} />
          </div>
        </section>
        <section className="editor">
          <form
            className="filter-bar grep-bar"
            onSubmit={(event) => {
              event.preventDefault()
              applyGrep(grepDraft)
            }}
          >
            <label title="応答に含まれる回数を Match 列に出します。大文字と小文字は区別しません">
              Grep match
              <input className="grep" value={grepDraft.match} spellCheck={false} placeholder="文字列" onChange={(event) => setGrepDraft({ ...grepDraft, match: event.target.value })} />
            </label>
            <label title="最初に一致した値を Extract 列に出します。( ) があれば、1 つ目の中身です。大文字と小文字を区別します">
              Grep extract
              <input className="grep" value={grepDraft.extract} spellCheck={false} placeholder="正規表現" onChange={(event) => setGrepDraft({ ...grepDraft, extract: event.target.value })} />
            </label>
            <button type="submit" disabled={!grepStopped && grepDraft.match === grep.config.match && grepDraft.extract === grep.config.extract}>
              適用
            </button>
            <button type="button" disabled={!grepping && !grepDraft.match && !grepDraft.extract} onClick={() => applyGrep(EMPTY_GREP)}>
              クリア
            </button>
            <label>
              表示
              <select value={show} disabled={!grepping} onChange={(event) => setShow(event.target.value as ResultShow)}>
                <option value="all">すべて</option>
                <option value="hit">一致のみ</option>
                <option value="miss">不一致のみ</option>
              </select>
            </label>
            {show !== 'all' ? (
              <span className="muted">
                {visible.length}/{rows.length} 件
              </span>
            ) : null}
          </form>
          {grepError ? <p className="note">{grepError}</p> : null}
          {grepStopped ? <p className="note">{grepStopped}</p> : null}
          <div
            className="table-wrap results"
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            ref={(node) => {
              resultsRef.current = node
              if (node && node.clientHeight !== viewHeight) setViewHeight(node.clientHeight)
            }}
          >
            <table>
              <thead>
                <tr>
                  {columns.map(({ key, label }) => (
                    <th key={key} aria-sort={sort?.key === key ? (sort.descending ? 'descending' : 'ascending') : undefined}>
                      <button type="button" className="sort" onClick={() => setSort(nextSort(sort, key))}>
                        {label}
                        {sort?.key === key ? (sort.descending ? ' ▼' : ' ▲') : ''}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visible.length === 0 ? (
                  <tr className="empty-row">
                    <td className="empty" colSpan={columns.length}>
                      {rows.length === 0 ? '§ で囲んだ位置に、ペイロードを順に入れて送ります。' : '条件に合う結果はありません。'}
                    </td>
                  </tr>
                ) : (
                  <>
                    <tr className="spacer" aria-hidden="true">
                      <td colSpan={columns.length} style={{ height: start * ROW_HEIGHT }} />
                    </tr>
                    {visible.slice(start, end).map((row) => (
                      <tr key={row.index} className={selected === row.index ? 'selected' : ''} onClick={() => setSelected(row.index)} onContextMenu={(event) => {
                        event.preventDefault()
                        setSelected(row.index)
                        setMenu({ x: event.clientX, y: event.clientY, index: row.index })
                      }}>
                        <td>{row.index + 1}</td>
                        <td>{row.position ?? ''}</td>
                        <td className="url" title={row.payload}>
                          {row.payload}
                        </td>
                        <td>{row.pending ? '…' : row.error === 'stopped' ? '' : row.error ? 'ERR' : (row.status ?? '')}</td>
                        <td>{row.length ?? ''}</td>
                        <td>{row.durationMs === null ? '' : `${row.durationMs}ms`}</td>
                        {grep.config.match ? <td>{grep.read(row).matches ?? ''}</td> : null}
                        {grep.config.extract ? (
                          <td className="url" title={grep.read(row).extracted ?? undefined}>
                            {grep.read(row).extracted === undefined && !row.pending ? (grepStopped ? '未調査' : '…') : grep.read(row).extracted}
                          </td>
                        ) : null}
                      </tr>
                    ))}
                    <tr className="spacer" aria-hidden="true">
                      <td colSpan={columns.length} style={{ height: (visible.length - end) * ROW_HEIGHT }} />
                    </tr>
                  </>
                )}
              </tbody>
            </table>
          </div>
          {menu ? (
            <ContextMenu x={menu.x} y={menu.y} onClose={closeMenu}>
              <button type="button" role="menuitem" disabled={!rows[menu.index]?.responseText} onClick={() => compareRow(menu.index)}>
                Send to Comparer
              </button>
            </ContextMenu>
          ) : null}
          {chosen ? (
            <div className="panel-head">
              <div className="segmented">
                <button className={side === 'request' ? 'active' : ''} type="button" onClick={() => setSide('request')}>
                  Request
                </button>
                <button className={side === 'response' ? 'active' : ''} type="button" onClick={() => setSide('response')}>
                  Response
                </button>
              </div>
              <span className="muted">#{chosen.index + 1}</span>
            </div>
          ) : null}
          {chosen?.error && chosen.error !== 'stopped' ? <p className="note">{chosen.error}</p> : null}
          {chosen && (side === 'request' || !chosen.pending) ? (
            <MessagePane
              text={side === 'request' ? chosen.requestText : chosen.responseText}
              readOnly={false}
              searchable
              resetKey={`${chosen.index}:${side}`}
            />
          ) : (
            <p className="empty-pane">{chosen ? '応答を待っています。' : '結果を選ぶと、ここにリクエストと応答を表示します。'}</p>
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
