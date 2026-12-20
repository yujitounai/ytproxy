import { useEffect, useState } from 'react'
import type { BrowserTab } from '@shared/types'

export function BrowserChrome() {
  const [tabs, setTabs] = useState<BrowserTab[]>([])
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)
  const active = tabs.find((tab) => tab.active) ?? tabs[0]
  const currentUrl = active?.url && active.url !== 'about:blank' ? active.url : ''

  useEffect(() => {
    const api = window.webproxy
    if (!api) return
    const unsub = api.onEvent((event) => {
      if (event.type === 'browser-tabs') setTabs(event.tabs)
    })
    void api.getTabs().then(setTabs)
    return unsub
  }, [])

  useEffect(() => {
    setEditing(false)
    setDraft(currentUrl)
  }, [active?.id])

  useEffect(() => {
    // 入力中だけ、打っている文字を残す。送信後やリダイレクト後は、今のページの URL に合わせる。
    if (editing) return
    setDraft(currentUrl)
  }, [currentUrl])

  function go(url: string) {
    void window.webproxy?.browser({ type: 'navigate', url })
  }

  return (
    <header className="browser-chrome">
      <div className="tab-row">
        {tabs.map((tab) => (
          <div key={tab.id} className={tab.active ? 'tab active' : 'tab'}>
            <button type="button" className="tab-title" onClick={() => void window.webproxy?.browser({ type: 'select-tab', id: tab.id })}>
              {tab.title || 'New Tab'}
            </button>
            <button type="button" className="tab-close" onClick={() => void window.webproxy?.browser({ type: 'close-tab', id: tab.id })} aria-label="タブを閉じる">
              ×
            </button>
          </div>
        ))}
        <button type="button" className="tab-add" onClick={() => void window.webproxy?.browser({ type: 'new-tab' })}>
          +
        </button>
      </div>
      <form
        className="omnibox"
        onSubmit={(event) => {
          event.preventDefault()
          setEditing(false)
          go(draft)
        }}
      >
        <button type="button" onClick={() => void window.webproxy?.browser({ type: 'back' })} aria-label="戻る">
          ←
        </button>
        <button type="button" onClick={() => void window.webproxy?.browser({ type: 'forward' })} aria-label="進む">
          →
        </button>
        <button type="button" onClick={() => void window.webproxy?.browser({ type: 'reload' })} aria-label="再読み込み">
          ↻
        </button>
        <input
          id="browser-url"
          value={draft}
          spellCheck={false}
          placeholder="https://"
          onChange={(event) => {
            setEditing(true)
            setDraft(event.target.value)
          }}
          onBlur={() => {
            setEditing(false)
            setDraft(currentUrl)
          }}
        />
        <button type="button" onClick={() => void window.webproxy?.browser({ type: 'devtools' })}>
          DevTools
        </button>
        <button type="button" onClick={() => void window.webproxy?.browser({ type: 'clear-storage' })}>
          Clear
        </button>
      </form>
    </header>
  )
}
