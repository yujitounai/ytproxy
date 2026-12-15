import { describe, expect, it } from 'vitest'
import { findTextMatches } from '../src/renderer/text-find.js'

describe('findTextMatches', () => {
  it('finds every match without treating punctuation as a pattern', () => {
    expect(findTextMatches('AbC abc', 'abc')).toEqual({
      matches: [
        { start: 0, end: 3 },
        { start: 4, end: 7 },
      ],
      capped: false,
    })
    expect(findTextMatches('a.b', '.')).toEqual({ matches: [{ start: 1, end: 2 }], capped: false })
    expect(findTextMatches('§value§', '§').matches).toHaveLength(2)
    expect(findTextMatches('hello', '')).toEqual({ matches: [], capped: false })
    expect(findTextMatches('missing', 'z')).toEqual({ matches: [], capped: false })
  })

  it('stops after the limit only when another match exists', () => {
    expect(findTextMatches('aaaa', 'a', 2)).toEqual({
      matches: [
        { start: 0, end: 1 },
        { start: 1, end: 2 },
      ],
      capped: true,
    })
    expect(findTextMatches('aa', 'a', 2)).toEqual({
      matches: [
        { start: 0, end: 1 },
        { start: 1, end: 2 },
      ],
      capped: false,
    })
  })
})
