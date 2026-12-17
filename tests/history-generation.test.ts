import { describe, expect, it } from 'vitest'
import { belongsToHistory, createHistoryGeneration } from '../src/proxy/history-generation.js'

describe('history generation', () => {
  it('keeps an in-flight exchange on the generation that allocated its id', () => {
    const history = createHistoryGeneration()
    history.note(1)
    history.retire(2)
    history.note(11)
    expect(history.of(1)).toBe(1)
    expect(history.of(11)).toBe(2)
    expect(belongsToHistory(history.of(1), history.current())).toBe(false)
    expect(belongsToHistory(history.of(11), history.current())).toBe(true)
  })

  it('does not move the generation backwards', () => {
    const history = createHistoryGeneration(3)
    history.retire(2)
    expect(history.current()).toBe(3)
    history.retire(4)
    expect(history.current()).toBe(4)
  })
})

it('keeps old ids retired across gaps and multiple clear operations', () => {
  const history = createHistoryGeneration()
  history.note(1)
  history.retire(2)
  history.note(10001)
  history.retire(3)
  history.retire(4)
  history.note(10002)
  for (const id of [1, 10001]) expect(belongsToHistory(history.of(id), history.current())).toBe(false)
  expect(history.of(10002)).toBe(4)
})
