import type { RepeaterSend, RepeaterState, RepeaterTab } from './repeater-tabs.js'

type SavedTab = Pick<RepeaterTab, 'id' | 'at' | 'draft'>
type SavedSend = { tabId: number; send: RepeaterSend }
type SavedOrder = { order: number[]; activeId: number; nextId: number }

// 前に保存した状態から変わった分。応答は大きいので、1 文字の編集で全部を書き直さない。
export type RepeaterPatch = SavedOrder & { tabs: Array<SavedTab & { sendIds: number[] }>; sends: SavedSend[] }
export type StoredRepeater = SavedOrder & { tabs: SavedTab[]; sends: SavedSend[] }

const UNFINISHED = '応答を受け取る前に、画面が閉じたかアプリが終了しました'

// prev が null なら、すべてを書く。変わっていなければ null。
export function repeaterPatch(prev: RepeaterState | null, next: RepeaterState): RepeaterPatch | null {
  if (prev === next) return null
  const before = new Map(prev?.tabs.map((tab) => [tab.id, tab]))
  const changed = next.tabs.filter((tab) => before.get(tab.id) !== tab)
  return {
    order: next.tabs.map((tab) => tab.id),
    activeId: next.activeId,
    nextId: next.nextId,
    tabs: changed.map((tab) => ({ id: tab.id, at: tab.at, draft: tab.draft, sendIds: tab.sends.map((send) => send.id) })),
    sends: changed.flatMap((tab) => {
      const old = new Set(before.get(tab.id)?.sends)
      return tab.sends.filter((send) => !old.has(send)).map((send) => ({ tabId: tab.id, send }))
    }),
  }
}

export function restoreRepeater(stored: StoredRepeater): RepeaterState | null {
  const tabs = stored.order.flatMap((id): RepeaterTab[] => {
    const tab = stored.tabs.find((item) => item.id === id)
    if (!tab) return []
    const sends = stored.sends
      .filter((item) => item.tabId === id)
      // 応答を待っていた相手はもういない。待ち続けて Send を押せなくならないようにする。
      .map(({ send }) => (send.result ? send : { ...send, result: { ok: false, protocol: '', status: null, responseText: '', error: UNFINISHED, durationMs: 0 } }))
    const at = sends.some((send) => send.id === tab.at) ? tab.at : tab.draft ? null : (sends.at(-1)?.id ?? null)
    if (at === null && !tab.draft) return []
    return [{ id, sends, at, draft: tab.draft }]
  })
  if (tabs.length === 0) return null
  return {
    tabs,
    activeId: tabs.some((tab) => tab.id === stored.activeId) ? stored.activeId : tabs[0]!.id,
    nextId: Math.max(stored.nextId, ...tabs.map((tab) => tab.id + 1)),
  }
}

export function lastSendId(state: RepeaterState): number {
  return state.tabs.reduce((max, tab) => tab.sends.reduce((top, send) => Math.max(top, send.id), max), 0)
}
