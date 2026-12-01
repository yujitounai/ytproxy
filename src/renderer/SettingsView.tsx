import { useState } from 'react'
import { DEFAULT_SETTINGS, isLoopbackAddress, normalizeSettings } from '@shared/settings'
import type { AppState, InterceptSettings } from '@shared/types'

export function SettingsView(props: {
  state: AppState
  onApply: (settings: {
    host: string
    port: string
    verifyUpstream: boolean
    interceptRequests: boolean
    interceptResponses: boolean
  }) => Promise<void>
  onIntercept: (settings: InterceptSettings) => void
}) {
  const [host, setHost] = useState(props.state.host)
  const [port, setPort] = useState(String(props.state.preferredPort))
  const [verifyUpstream, setVerifyUpstream] = useState(props.state.verifyUpstream)
  const [applying, setApplying] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const preview = normalizeSettings({
    host,
    port,
    verifyUpstream,
    interceptRequests: props.state.interceptRequests,
    interceptResponses: props.state.interceptResponses,
  })
  const exposed = preview.ok && !isLoopbackAddress(preview.settings.host)

  async function apply() {
    setApplying(true)
    setMessage(null)
    try {
      await props.onApply({
        host,
        port,
        verifyUpstream,
        interceptRequests: props.state.interceptRequests,
        interceptResponses: props.state.interceptResponses,
      })
      setMessage('適用しました')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '設定を適用できませんでした')
    } finally {
      setApplying(false)
    }
  }

  async function restoreDefaults() {
    setHost(DEFAULT_SETTINGS.host)
    setPort(String(DEFAULT_SETTINGS.port))
    setVerifyUpstream(DEFAULT_SETTINGS.verifyUpstream)
    setApplying(true)
    setMessage(null)
    try {
      await props.onApply({
        host: DEFAULT_SETTINGS.host,
        port: String(DEFAULT_SETTINGS.port),
        verifyUpstream: DEFAULT_SETTINGS.verifyUpstream,
        interceptRequests: DEFAULT_SETTINGS.interceptRequests,
        interceptResponses: DEFAULT_SETTINGS.interceptResponses,
      })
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
        Intercept はすぐに切り替わり、次回の起動にも残ります。待受アドレス、ポート、証明書の検証は Apply で反映します。Restore defaults は 127.0.0.1:8080、証明書の検証あり、Intercept オフに戻します。
      </p>
    </form>
  )
}

function formatEndpoint(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}
