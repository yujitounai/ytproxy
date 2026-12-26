import { useEffect, useRef, useState } from 'react'
import type { MatchReplaceRule } from '@shared/match-replace'
import type { ScopeRule } from '@shared/scope'
import { normalizeRules } from '@shared/match-replace'
import { normalizeScope, scopeToStore } from '@shared/scope'
import { DEFAULT_SETTINGS, isLoopbackAddress, normalizeSettings, type ProxySettings } from '@shared/settings'
import type { AppState, InterceptSettings } from '@shared/types'

export function SettingsView(props: {
  state: AppState
  onApply: (settings: ProxySettings, options?: { toolsOnly?: boolean }) => Promise<void>
  onIntercept: (settings: InterceptSettings) => void
  onPassiveScan: (enabled: boolean) => void
  onHistorySplit: (enabled: boolean) => void
  onKeepWork: (keep: boolean) => Promise<void>
}) {
  const [host, setHost] = useState(props.state.host)
  const [port, setPort] = useState(String(props.state.preferredPort))
  const [verifyUpstream, setVerifyUpstream] = useState(props.state.verifyUpstream)
  const [scopeEnabled, setScopeEnabled] = useState(props.state.scope?.enabled ?? false)
  const [scopeRules, setScopeRules] = useState<ScopeRule[]>(props.state.scope?.rules ?? [])
  const [rules, setRules] = useState<MatchReplaceRule[]>(props.state.rules ?? [])
  const [applying, setApplying] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [switchingWork, setSwitchingWork] = useState(false)
  const [workNote, setWorkNote] = useState<string | null>(null)
  const [toolsNote, setToolsNote] = useState<string | null>(null)
  // 最後に保存した(または読み込んだ)Scope と置換ルール。同じ内容なら保存しない。
  const toolsKey = (enabled: boolean, scopeList: ScopeRule[], ruleList: MatchReplaceRule[]) => JSON.stringify({ enabled, scopeList, ruleList })
  const savedTools = useRef(toolsKey(props.state.scope?.enabled ?? false, props.state.scope?.rules ?? [], props.state.rules ?? []))
  const propsRef = useRef(props)
  propsRef.current = props
  const preview = normalizeSettings({
    host,
    port,
    verifyUpstream,
    interceptRequests: props.state.interceptRequests,
    interceptResponses: props.state.interceptResponses,
    passiveScan: props.state.passiveScan,
    historySplit: props.state.historySplit,
    scope: { enabled: scopeEnabled, rules: scopeRules },
    rules: rules.filter((rule) => rule.match.trim() !== ''),
  })
  const exposed = preview.ok && !isLoopbackAddress(preview.settings.host)

  useEffect(() => {
    const key = toolsKey(scopeEnabled, scopeRules, rules)
    if (key === savedTools.current) return
    const scope = normalizeScope({ enabled: scopeEnabled, rules: scopeRules })
    const readyRules = rules.filter((rule) => rule.match.trim() !== '')
    const parsedRules = normalizeRules(readyRules)
    if (!scope.ok) {
      setToolsNote(scope.error)
      return
    }
    if (!parsedRules.ok) {
      setToolsNote(parsedRules.error)
      return
    }
    const handle = setTimeout(() => {
      // toolsOnly なので、待受アドレスや Intercept は送っても main が捨てる。
      const live = propsRef.current
      void live
        .onApply(
          {
            host: live.state.host,
            port: live.state.preferredPort,
            verifyUpstream: live.state.verifyUpstream,
            interceptRequests: live.state.interceptRequests,
            interceptResponses: live.state.interceptResponses,
            passiveScan: live.state.passiveScan,
            historySplit: live.state.historySplit,
            scope: scopeToStore(scope.scope),
            rules: parsedRules.rules,
          },
          { toolsOnly: true },
        )
        .then(() => {
          savedTools.current = key
          setToolsNote('保存しました')
        })
        .catch((error: unknown) => setToolsNote(error instanceof Error ? error.message : '保存できませんでした'))
    }, 300)
    return () => clearTimeout(handle)
  }, [scopeEnabled, scopeRules, rules])

  async function apply() {
    setApplying(true)
    setMessage(null)
    try {
      await props.onApply({
        host,
        port: Number(port),
        verifyUpstream,
        interceptRequests: props.state.interceptRequests,
        interceptResponses: props.state.interceptResponses,
        passiveScan: props.state.passiveScan,
        historySplit: props.state.historySplit,
        scope: scopeToStore({ enabled: scopeEnabled, rules: scopeRules }),
        rules: rules.filter((rule) => rule.match.trim() !== ''),
      })
      savedTools.current = toolsKey(scopeEnabled, scopeRules, rules)
      setMessage('適用しました')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '設定を適用できませんでした')
    } finally {
      setApplying(false)
    }
  }

  async function changeKeepWork(keep: boolean) {
    setSwitchingWork(true)
    setWorkNote(null)
    try {
      await props.onKeepWork(keep)
    } catch (error) {
      setWorkNote(error instanceof Error ? error.message : '切り替えられませんでした')
    } finally {
      setSwitchingWork(false)
    }
  }

  async function restoreDefaults() {
    setHost(DEFAULT_SETTINGS.host)
    setPort(String(DEFAULT_SETTINGS.port))
    setVerifyUpstream(DEFAULT_SETTINGS.verifyUpstream)
    setScopeEnabled(DEFAULT_SETTINGS.scope.enabled)
    setScopeRules(DEFAULT_SETTINGS.scope.rules)
    setRules(DEFAULT_SETTINGS.rules)
    setApplying(true)
    setMessage(null)
    try {
      await props.onApply(DEFAULT_SETTINGS)
      savedTools.current = toolsKey(DEFAULT_SETTINGS.scope.enabled, DEFAULT_SETTINGS.scope.rules, DEFAULT_SETTINGS.rules)
      setMessage('デフォルトに戻しました')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '設定を適用できませんでした')
    } finally {
      setApplying(false)
    }
  }

  return (
    <form
      className="settings"
      onSubmit={(event) => {
        event.preventDefault()
        void apply()
      }}
    >
      <h2>Settings</h2>
      <label>
        Listen address
        <input value={host} onChange={(event) => setHost(event.target.value)} spellCheck={false} autoCapitalize="off" />
      </label>
      <label>
        Listen port
        <input value={port} onChange={(event) => setPort(event.target.value)} inputMode="numeric" spellCheck={false} />
      </label>
      {exposed ? <p className="note">このアドレスは同じ Mac の外からも接続できます。</p> : null}
      <p className="note">
        {props.state.port === null
          ? '待受を開始しています。'
          : props.state.port === props.state.preferredPort
            ? `現在の待受は ${formatEndpoint(props.state.host, props.state.port)} です。`
            : `現在の待受は ${formatEndpoint(props.state.host, props.state.port)} です。指定した ${props.state.preferredPort} が使用中のため、空いているポートを使っています。`}
      </p>
      <label className="check">
        <input type="checkbox" checked={verifyUpstream} onChange={(event) => setVerifyUpstream(event.target.checked)} />
        Verify upstream certificates
      </label>
      <div className="actions">
        <button className="primary" type="submit" disabled={applying}>
          Apply
        </button>
        <button type="button" disabled={applying} onClick={() => void restoreDefaults()}>
          Restore defaults
        </button>
      </div>
      {message ? <p className="note">{message}</p> : null}
      <h2>他のブラウザ</h2>
      <p className="note">
        使いたいブラウザのプロキシを、上の待受アドレスとポートに向けます。そのブラウザで http://ytproxy/ を開くと、CA 証明書をダウンロードできます。秘密鍵は配りません。OS の証明書ストアには自動では入りません。
      </p>
      <h2>パッシブスキャン</h2>
      <label className="check">
        <input type="checkbox" checked={props.state.passiveScan} onChange={(event) => props.onPassiveScan(event.target.checked)} />
        履歴に残った通信からキーとヘッダの問題を探す
      </label>
      <p className="note">
        オフのときは新しい通信を見ません。オンにすると、すでに履歴にある通信も見ます。結果は Passive scan に出ます。新しいリクエストは出しません。
      </p>
      <h2>作業の引き継ぎ</h2>
      <label className="check">
        <input
          type="checkbox"
          checked={props.state.work.mode !== 'off'}
          disabled={switchingWork || props.state.work.mode === 'busy'}
          onChange={(event) => void changeKeepWork(event.target.checked)}
        />
        履歴、Repeater、Intruder を次回の起動に引き継ぐ
      </label>
      <p className="note">
        オンの間は、履歴、WebSocket のメッセージ、Repeater のタブと送信、Intruder の設定と結果、CSRF トークンの設定を、この Mac のアプリのデータフォルダに残します。Cookie やトークンも暗号化せずに残ります。オフにすると残したファイルを消し、今の作業は終了するまで使えます。
      </p>
      {workNote ? <p className="note">{workNote}</p> : null}
      <h2>履歴</h2>
      <label className="check">
        <input type="checkbox" checked={props.state.historySplit} onChange={(event) => props.onHistorySplit(event.target.checked)} />
        リクエストとレスポンスを同時に表示
      </label>
      <p className="note">オフのときはどちらか一方を選びます。オンにすると、履歴の右側で上下に並べます。境目をドラッグすると高さを変えられます。</p>
      <h2>Intercept</h2>
      <label className="check">
        <input
          type="checkbox"
          checked={props.state.interceptRequests}
          onChange={(event) => props.onIntercept({ requests: event.target.checked, responses: props.state.interceptResponses })}
        />
        Intercept requests
      </label>
      <label className="check">
        <input
          type="checkbox"
          checked={props.state.interceptResponses}
          onChange={(event) => props.onIntercept({ requests: props.state.interceptRequests, responses: event.target.checked })}
        />
        Intercept responses
      </label>
      <p className="note">
        Intercept はすぐに切り替わり、次回の起動にも残ります。履歴の同時表示、Scope、Match & Replace も入力すると保存されます。待受アドレス、ポート、証明書の検証は Apply で反映します。Restore defaults は 127.0.0.1:8080、証明書の検証あり、Intercept オフ、履歴は一方だけ、Scope と置換なしに戻します。
      </p>
      <h2>Scope</h2>
      <label className="check">
        <input type="checkbox" checked={scopeEnabled} onChange={(event) => setScopeEnabled(event.target.checked)} />
        対象範囲だけを Intercept と Intruder と履歴の絞り込みに使う
      </label>
      <div className="rule-list">
        {scopeRules.map((rule, index) => (
          <div className="rule-row scope-row" key={index}>
            <input
              type="checkbox"
              checked={rule.enabled}
              aria-label={`Scope ${index + 1}`}
              onChange={(event) => updateScope(index, { ...rule, enabled: event.target.checked })}
            />
            <input
              value={rule.host}
              aria-label={`Scope host ${index + 1}`}
              placeholder="host regex"
              spellCheck={false}
              onChange={(event) => updateScope(index, { ...rule, host: event.target.value })}
            />
            <input
              value={rule.path}
              aria-label={`Scope path ${index + 1}`}
              placeholder="path regex"
              spellCheck={false}
              onChange={(event) => updateScope(index, { ...rule, path: event.target.value })}
            />
            <button type="button" onClick={() => setScopeRules(scopeRules.filter((_, ruleIndex) => ruleIndex !== index))}>
              Remove
            </button>
          </div>
        ))}
      </div>
      <button type="button" onClick={() => setScopeRules([...scopeRules, { enabled: true, host: '', path: '' }])}>
        Add scope rule
      </button>
      <p className="note">
        有効なルールのどれかに一致した URL だけが対象です。ホストは全体に一致させ(example.com は evilexample.com に一致しません)、大文字小文字を区別しません。パスは一部が一致すれば対象で、大文字小文字を区別します。空欄の項目は制限しません。`*` は任意の文字列です。変更すると自動で保存します。Scope がオフのときはすべての URL が対象です。
        {toolsNote ? ` ${toolsNote}` : ''}
      </p>
      <h2>Match & Replace</h2>
      <div className="rule-list">
        {rules.map((rule, index) => (
          <div className="rule-row" key={index}>
            <input
              type="checkbox"
              checked={rule.enabled}
              aria-label={`Rule ${index + 1}`}
              onChange={(event) => updateRule(index, { ...rule, enabled: event.target.checked })}
            />
            <select
              aria-label={`Rule direction ${index + 1}`}
              value={rule.direction}
              onChange={(event) => updateRule(index, { ...rule, direction: event.target.value === 'response' ? 'response' : 'request' })}
            >
              <option value="request">Request</option>
              <option value="response">Response</option>
            </select>
            <select
              aria-label={`Rule part ${index + 1}`}
              value={rule.part}
              onChange={(event) => updateRule(index, { ...rule, part: event.target.value === 'body' ? 'body' : 'header' })}
            >
              <option value="header">Header</option>
              <option value="body">Body</option>
            </select>
            <input
              value={rule.match}
              aria-label={`Rule match ${index + 1}`}
              placeholder="match regex"
              spellCheck={false}
              onChange={(event) => updateRule(index, { ...rule, match: event.target.value })}
            />
            <input
              value={rule.replace}
              aria-label={`Rule replace ${index + 1}`}
              placeholder="replace"
              spellCheck={false}
              onChange={(event) => updateRule(index, { ...rule, replace: event.target.value })}
            />
            <button type="button" onClick={() => setRules(rules.filter((_, ruleIndex) => ruleIndex !== index))}>
              Remove
            </button>
          </div>
        ))}
      </div>
      <button
        type="button"
        onClick={() => setRules([...rules, { enabled: true, direction: 'request', part: 'header', match: '', replace: '' }])}
      >
        Add rule
      </button>
      <p className="note">
        有効なルールを上から順に、Intercept の前に適用します。Intercept がオフでも動きます。正規表現は大文字小文字を区別し、`^` と `$` は行頭と行末に一致し、`$1` でグループを使えます。ヘッダのルールは開始行(`GET / HTTP/1.1` など)も対象です。ヘッダだけのルールは応答をストリームのまま流しますが、本文のルールは text、JSON、XML、JavaScript などの応答を最後まで読んでから置換します(SSE と、それ以外のバイナリは置換しません)。履歴には置換後の内容が残ります。本文を変えたときだけ Content-Length を付け直し、Content-Encoding と Transfer-Encoding を外します。8MB を超える本文は置換しません。
      </p>
    </form>
  )

  function updateScope(index: number, rule: ScopeRule) {
    setScopeRules(scopeRules.map((current, ruleIndex) => (ruleIndex === index ? rule : current)))
  }

  function updateRule(index: number, rule: MatchReplaceRule) {
    setRules(rules.map((current, ruleIndex) => (ruleIndex === index ? rule : current)))
  }
}

function formatEndpoint(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}
