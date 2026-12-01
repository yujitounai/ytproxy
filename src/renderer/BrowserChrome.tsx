import { useEffect, useState } from 'react'
import type { BrowserTab } from '@shared/types'

export function BrowserChrome() {
  const [tabs, setTabs] = useState<BrowserTab[]>([])
  const [draft, setDraft] = useState('')
  const active = tabs.find((tab) => tab.active) ?? tabs[0]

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
    if (document.activeElement?.id === 'browser-url') return
    setDraft(active?.url && active.url !== 'about:blank' ? active.url : '')
  }, [active?.id, active?.url])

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
          onChange={(event) => setDraft(event.target.value)}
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
