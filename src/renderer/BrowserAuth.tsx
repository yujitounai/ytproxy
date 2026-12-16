import { useEffect, useState, type FormEvent } from 'react'
import type { BrowserAuthPrompt } from '@shared/types'

export function BrowserAuth() {
  const [prompt, setPrompt] = useState<BrowserAuthPrompt | null>(null)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const api = window.webproxy
    if (!api) return
    let live = true
    void api.currentBrowserAuth().then((current) => {
      if (live && current) setPrompt(current)
    })
    const unsubscribe = api.onEvent((event) => {
      if (event.type !== 'browser-auth') return
      setPrompt(event.prompt)
      setUsername('')
      setPassword('')
      setBusy(false)
    })
    return () => {
      live = false
      unsubscribe()
    }
  }, [])

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!prompt || busy) return
    setBusy(true)
    void window.webproxy?.replyBrowserAuth({ id: prompt.id, username, password })
  }

  function cancel() {
    if (!prompt || busy) return
    setBusy(true)
    void window.webproxy?.replyBrowserAuth({ id: prompt.id, cancel: true })
  }

  if (!prompt) return <p className="empty-pane">認証を待っています。</p>

  return (
    <form className="browser-auth" onSubmit={submit}>
      <h2>サインイン</h2>
      <p>
        {prompt.isProxy ? `プロキシ (${targetOf(prompt)})` : targetOf(prompt)} が {schemeLabel(prompt.scheme)} 認証を求めています。
      </p>
      {prompt.realm ? <p>領域: {prompt.realm}</p> : null}
      {!prompt.isProxy && prompt.url.toLowerCase().startsWith('http://') ? (
        <p className="note">この接続は暗号化されていません。入力した内容は、そのまま平文で送られます。</p>
      ) : null}
      <label>
        ユーザー名
        <input value={username} autoFocus spellCheck={false} autoComplete="off" disabled={busy} onChange={(event) => setUsername(event.target.value)} />
      </label>
      <label>
        パスワード
        <input
          type="password"
          value={password}
          spellCheck={false}
          autoComplete="off"
          disabled={busy}
          onChange={(event) => setPassword(event.target.value)}
        />
      </label>
      <div className="actions">
        <button type="button" disabled={busy} onClick={cancel}>
          キャンセル
        </button>
        <button className="primary" type="submit" disabled={busy}>
          サインイン
        </button>
      </div>
    </form>
  )
}

function targetOf(prompt: BrowserAuthPrompt): string {
  const host = prompt.host.includes(':') && !prompt.host.startsWith('[') ? `[${prompt.host}]` : prompt.host
  if (prompt.port === 80 || prompt.port === 443) return host
  return `${host}:${prompt.port}`
}

function schemeLabel(scheme: string): string {
  if (scheme.toLowerCase() === 'basic') return 'Basic'
  return scheme || 'Basic'
}
