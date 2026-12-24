import { describe, expect, it } from 'vitest'
import {
  activeTab, canMove, createRepeaterState, currentMessage, isPending, position, REPEATER_SEND_LIMIT, repeaterReducer, shownSend,
  type RepeaterAction, type RepeaterState,
} from '../src/shared/repeater-tabs.js'
import type { RepeatResult } from '../src/shared/types.js'

const run = (state: RepeaterState, ...actions: RepeaterAction[]) => actions.reduce(repeaterReducer, state)
const result = (responseText: string): RepeatResult => ({ ok: true, protocol: 'HTTP/1.1', status: 200, responseText, error: null, durationMs: 1 })
const open = (name: string): RepeaterAction => ({ type: 'open', url: `https://${name}.test/`, requestText: name })
const send = (tabId: number, sendId: number, text: string): RepeaterAction => ({ type: 'send', tabId, sendId, url: 'https://a.test/', requestText: text })
const settle = (sendId: number, text: string): RepeaterAction => ({ type: 'settle', sendId, result: result(text) })
const text = (state: RepeaterState) => currentMessage(activeTab(state)).requestText
const response = (state: RepeaterState) => shownSend(activeTab(state))?.result?.responseText

describe('repeater tabs', () => {
  it('uses the untouched first tab, then opens a new tab without replacing an edited one', () => {
    let state = run(createRepeaterState(), open('a'))
    expect(state.tabs).toHaveLength(1)
    state = run(state, { type: 'edit', tabId: 1, requestText: 'edited' }, open('b'))
    expect(state.tabs.map((tab) => currentMessage(tab).requestText)).toEqual(['edited', 'b'])
    expect(state.activeId).toBe(2)
  })

  it('selects a neighbour on close, keeps another active tab, and never runs out of tabs', () => {
    let state = run(createRepeaterState(), open('a'), open('b'), open('c'), { type: 'select', tabId: 2 }, { type: 'close', tabId: 2 })
    expect(state.activeId).toBe(3)
    state = run(state, { type: 'close', tabId: 1 })
    expect(state.activeId).toBe(3)
    state = run(state, { type: 'close', tabId: 3 })
    expect(state.tabs.map((tab) => tab.id)).toEqual([4])
    expect(state.activeId).toBe(4)
  })

  it('writes a late response to the tab that sent it, and drops it when that tab is closed', () => {
    let state = run(createRepeaterState(), open('a'), send(1, 1, 'a'), open('b'), send(2, 2, 'b'), settle(1, 'for a'))
    expect(response(state)).toBeUndefined()
    expect(isPending(activeTab(state))).toBe(true)
    expect(response(run(state, { type: 'select', tabId: 1 }))).toBe('for a')
    state = run(state, { type: 'close', tabId: 2 })
    expect(run(state, settle(2, 'late'))).toBe(state)
  })
})

describe('repeater send history', () => {
  const two = run(createRepeaterState(), send(1, 1, 'one'), settle(1, 'r1'), send(1, 2, 'two'), settle(2, 'r2'))

  it('moves between sends together with their responses', () => {
    expect([text(two), response(two)]).toEqual(['two', 'r2'])
    expect(canMove(activeTab(two), 1)).toBe(false)
    const back = run(two, { type: 'move', tabId: 1, step: -1 })
    expect([text(back), response(back), position(activeTab(back))]).toEqual(['one', 'r1', 0])
    expect(run(back, { type: 'move', tabId: 1, step: -1 }).tabs).toEqual(back.tabs)
  })

  it('keeps an unsent edit while older sends are viewed, and leaves the sent text as it was', () => {
    const edited = run(two, { type: 'edit', tabId: 1, requestText: 'draft' })
    expect([text(edited), response(edited)]).toEqual(['draft', 'r2'])
    const back = run(edited, { type: 'move', tabId: 1, step: -1 })
    expect(text(back)).toBe('two')
    const again = run(back, { type: 'move', tabId: 1, step: 1 })
    expect([text(again), response(again)]).toEqual(['draft', 'r2'])
  })

  it('shows the response when the request was edited while waiting', () => {
    const state = run(createRepeaterState(), send(1, 1, 'one'), { type: 'edit', tabId: 1, requestText: 'next' }, settle(1, 'r1'))
    expect([text(state), response(state)]).toEqual(['next', 'r1'])
  })

  it('appends after the newest send when an older one is sent again', () => {
    const state = run(two, { type: 'move', tabId: 1, step: -1 }, send(1, 3, 'one'))
    expect(activeTab(state).sends.map((item) => item.requestText)).toEqual(['one', 'two', 'one'])
    expect(position(activeTab(state))).toBe(2)
  })

  it('drops the oldest sends past the limit', () => {
    let state = createRepeaterState()
    for (let id = 1; id <= REPEATER_SEND_LIMIT + 2; id += 1) state = run(state, send(1, id, String(id)), settle(id, 'r'))
    expect(activeTab(state).sends).toHaveLength(REPEATER_SEND_LIMIT)
    expect(activeTab(state).sends[0]?.id).toBe(3)
  })
})
