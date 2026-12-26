import type { RepeatResult } from './types.js'

export const REPEATER_SEND_LIMIT = 50
export const DEFAULT_REPEATER_URL = 'https://example.com/'
export const DEFAULT_REPEATER_REQUEST = 'GET / HTTP/1.1\nHost: example.com\nAccept: */*\n'

type Message = { url: string; requestText: string }

// 送った内容と、その応答。result が null の間は応答待ち。
export type RepeaterSend = Message & { id: number; result: RepeatResult | null }

export type RepeaterTab = {
  id: number
  sends: RepeaterSend[]
  // 開いている送信。null なら、まだ送っていない編集(draft)を開いている。
  at: number | null
  // base は編集の元にした送信。編集中も、その応答を出しておく。
  draft: (Message & { base: number | null }) | null
}

export type RepeaterState = { tabs: RepeaterTab[]; activeId: number; nextId: number }

export type RepeaterAction =
  | { type: 'restore'; state: RepeaterState }
  | ({ type: 'open' } & Message)
  | { type: 'add' }
  | { type: 'select'; tabId: number }
  | { type: 'close'; tabId: number }
  | { type: 'edit'; tabId: number; url?: string; requestText?: string }
  | ({ type: 'send'; tabId: number; sendId: number } & Message)
  | { type: 'settle'; sendId: number; result: RepeatResult }
  | { type: 'move'; tabId: number; step: -1 | 1 }

export function createRepeaterState(): RepeaterState {
  return { tabs: [blankTab(1)], activeId: 1, nextId: 2 }
}

export function repeaterReducer(state: RepeaterState, action: RepeaterAction): RepeaterState {
  switch (action.type) {
    case 'restore':
      return joinRestored(action.state, state)
    case 'open': {
      const draft = { url: action.url, requestText: action.requestText, base: null }
      const active = activeTab(state)
      // 手を付けていない初期タブは、空のまま残さずに使う。
      if (untouched(active)) return updateTab(state, active.id, (tab) => ({ ...tab, draft }))
      return addTab(state, { ...blankTab(state.nextId), draft })
    }
    case 'add':
      return addTab(state, blankTab(state.nextId))
    case 'select':
      return state.tabs.some((tab) => tab.id === action.tabId) ? { ...state, activeId: action.tabId } : state
    case 'close': {
      const index = state.tabs.findIndex((tab) => tab.id === action.tabId)
      if (index < 0) return state
      const tabs = state.tabs.filter((tab) => tab.id !== action.tabId)
      if (tabs.length === 0) return addTab({ ...state, tabs }, blankTab(state.nextId))
      if (state.activeId !== action.tabId) return { ...state, tabs }
      return { ...state, tabs, activeId: tabs[Math.min(index, tabs.length - 1)]!.id }
    }
    case 'edit':
      return updateTab(state, action.tabId, (tab) => {
        const now = currentMessage(tab)
        const url = action.url ?? now.url
        const requestText = action.requestText ?? now.requestText
        if (url === now.url && requestText === now.requestText) return tab
        return { ...tab, at: null, draft: { url, requestText, base: shownSend(tab)?.id ?? null } }
      })
    case 'send':
      return updateTab(state, action.tabId, (tab) => ({
        ...tab,
        sends: [...tab.sends, { id: action.sendId, url: action.url, requestText: action.requestText, result: null }].slice(-REPEATER_SEND_LIMIT),
        at: action.sendId,
        draft: null,
      }))
    case 'settle': {
      // 待っている間にタブが閉じられていれば、どこにも書かない。
      const owner = state.tabs.find((tab) => tab.sends.some((send) => send.id === action.sendId))
      if (!owner) return state
      return updateTab(state, owner.id, (tab) => ({
        ...tab,
        sends: tab.sends.map((send) => (send.id === action.sendId ? { ...send, result: action.result } : send)),
      }))
    }
    case 'move':
      return updateTab(state, action.tabId, (tab) => {
        if (!canMove(tab, action.step)) return tab
        return { ...tab, at: tab.sends[position(tab) + action.step]?.id ?? null }
      })
  }
}

export function activeTab(state: RepeaterState): RepeaterTab {
  return state.tabs.find((tab) => tab.id === state.activeId) ?? state.tabs[0]!
}

export function currentMessage(tab: RepeaterTab): Message {
  const message = tab.sends.find((send) => send.id === tab.at) ?? tab.draft
  return { url: message?.url ?? '', requestText: message?.requestText ?? '' }
}

// 応答欄に出す送信。
export function shownSend(tab: RepeaterTab): RepeaterSend | null {
  const id = tab.at ?? tab.draft?.base ?? null
  return tab.sends.find((send) => send.id === id) ?? null
}

export function isPending(tab: RepeaterTab): boolean {
  return tab.sends.some((send) => send.result === null)
}

// 未送信の編集は、最後の送信の次にあるものとして数える。
export function position(tab: RepeaterTab): number {
  const index = tab.sends.findIndex((send) => send.id === tab.at)
  return index < 0 ? tab.sends.length : index
}

export function canMove(tab: RepeaterTab, step: -1 | 1): boolean {
  const next = position(tab) + step
  return next >= 0 && next < tab.sends.length + (tab.draft ? 1 : 0)
}

export function tabLabel(tab: RepeaterTab): string {
  const { url } = currentMessage(tab)
  try {
    return `${tab.id} ${new URL(url).host}`
  } catch {
    return String(tab.id)
  }
}

function blankTab(id: number): RepeaterTab {
  return { id, sends: [], at: null, draft: { url: DEFAULT_REPEATER_URL, requestText: DEFAULT_REPEATER_REQUEST, base: null } }
}

// 読み込みを待つ間に開いたり編集したりしたタブは、戻したタブの後ろに残す。番号は重ならないように付け直す。
function joinRestored(restored: RepeaterState, current: RepeaterState): RepeaterState {
  return current.tabs
    .filter((tab) => !untouched(tab))
    .reduce((state, tab) => {
      const id = state.nextId
      return { tabs: [...state.tabs, { ...tab, id }], activeId: tab.id === current.activeId ? id : state.activeId, nextId: id + 1 }
    }, restored)
}

function untouched(tab: RepeaterTab): boolean {
  return tab.sends.length === 0 && tab.draft?.url === DEFAULT_REPEATER_URL && tab.draft.requestText === DEFAULT_REPEATER_REQUEST
}

function addTab(state: RepeaterState, tab: RepeaterTab): RepeaterState {
  return { tabs: [...state.tabs, tab], activeId: tab.id, nextId: tab.id + 1 }
}

function updateTab(state: RepeaterState, id: number, change: (tab: RepeaterTab) => RepeaterTab): RepeaterState {
  return { ...state, tabs: state.tabs.map((tab) => (tab.id === id ? change(tab) : tab)) }
}
