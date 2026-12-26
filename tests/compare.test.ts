import { describe, expect, it } from 'vitest'
import { compareTexts, indentJson, type Comparison } from '../src/shared/compare.js'

const side = (result: Comparison, key: 'left' | 'right') =>
  result.rows
    .filter((row) => row[key] !== null)
    .map((row) => (row.same ? row.text : row[key === 'left' ? 'leftParts' : 'rightParts'].map((part) => part.text).join('')))
    .join('\n')
const hits = (result: Comparison, key: 'leftParts' | 'rightParts') =>
  result.rows.flatMap((row) => (row.same ? [] : row[key].filter((part) => part.hit !== null).map((part) => part.text)))
const numbers = (result: Comparison, key: 'left' | 'right') => result.rows.map((row) => row[key]).filter((value) => value !== null)

function check(left: string, right: string): Comparison {
  const result = compareTexts(left, right)
  expect(side(result, 'left')).toBe(left)
  expect(side(result, 'right')).toBe(right)
  expect(numbers(result, 'left')).toEqual(left.split('\n').map((_, index) => index + 1))
  expect(numbers(result, 'right')).toEqual(right.split('\n').map((_, index) => index + 1))
  return result
}

describe('compareTexts', () => {
  it('marks only the words that changed', () => {
    const result = check('HTTP/1.1 200 OK\nX: 1\n\nHello admin, id 5', 'HTTP/1.1 200 OK\nX: 1\n\nHello guest, id 5')
    expect(hits(result, 'leftParts')).toEqual(['admin'])
    expect(hits(result, 'rightParts')).toEqual(['guest'])
    expect(result.count).toBe(1)
    expect(result.similarity).toBeLessThan(1)
    const line = (first: string, last: string) => `<p>${first}</p>${'<li>x</li>'.repeat(200)}<p>${last}</p>`
    expect(hits(check(line('one', 'two'), line('1', '2')), 'rightParts')).toEqual(['1', '2'])
    expect(check('a\nb', 'a\nb')).toMatchObject({ count: 0, similarity: 1, rough: false })
    expect(check('', 'a').count).toBe(1)
  })

  it('pairs similar lines when lines are added next to them', () => {
    const result = check('Date: Mon 10:00\nServer: x', 'Set-Cookie: sid=abc\nX-Role: guest\nDate: Mon 10:01\nServer: x')
    expect(hits(result, 'leftParts')).toEqual(['00'])
    expect(hits(result, 'rightParts')).toEqual(['Set-Cookie: sid=abc', 'X-Role: guest', '01'])
    // 続けて増えた 2 行は 1 か所。
    expect(result.count).toBe(2)
  })

  it('rebuilds both sides for random edits', () => {
    let seed = 7
    const next = (limit: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % limit
    for (let round = 0; round < 300; round += 1) {
      const make = () => Array.from({ length: next(12) }, () => ['a b', 'a c', 'x', '', 'あ𠮷い', 'k: 1, 2'][next(6)]).join('\n')
      const left = make()
      const right = make()
      const result = check(left, right)
      expect(result.count === 0).toBe(left === right)
      expect(result.similarity).toBeGreaterThanOrEqual(0)
      expect(result.similarity === 1).toBe(left === right)
    }
  })

  it('gives up on details instead of running long', () => {
    const lines = (tag: string) => Array.from({ length: 20_000 }, (_, index) => `${tag} ${index} ${tag}`).join('\n')
    const started = Date.now()
    expect(check(lines('a'), lines('b')).rough).toBe(true)
    const partly = (tag: string) => Array.from({ length: 20_000 }, (_, index) => (index % 4 === 0 ? `${tag} ${index}` : `same ${index}`)).join('\n')
    const rough = check(partly('a'), partly('b'))
    expect(rough).toMatchObject({ rough: true, count: 5000 })
    expect(rough.rows.filter((row) => row.same)).toHaveLength(15_000)
    const words = (step: number) => Array.from({ length: 80_000 }, (_, index) => (index * step) % 97).join(' ')
    expect(check(words(3), words(5)).rough).toBe(true)
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

describe('indentJson', () => {
  it('changes only the white space', () => {
    expect(indentJson('{"id":9007199254740993,"id":1.0,"a":[],"b":{},"c":["x, {y}: \\"z\\"",null]}')).toBe(
      '{\n  "id": 9007199254740993,\n  "id": 1.0,\n  "a": [],\n  "b": {},\n  "c": [\n    "x, {y}: \\"z\\"",\n    null\n  ]\n}',
    )
    expect(indentJson('<p>{}</p>')).toBe('<p>{}</p>')
    const deep = `${'['.repeat(5000)}${']'.repeat(5000)}`
    expect(indentJson(deep)).toBe(deep)
  })
})
