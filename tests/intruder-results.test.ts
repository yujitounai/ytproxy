import { describe, expect, it } from 'vitest'
import { arrangeResults, createGrep, extractValue, EXTRACT_LIMIT, nextSort, type AttackResult, type Grep } from '../src/shared/intruder-results.js'

function row(index: number, patch: Partial<AttackResult> = {}): AttackResult {
  return { index, payload: String(index), position: 1, status: 200, length: 10, durationMs: 5, responseText: '', pending: false, ...patch }
}

function grepOf(match: string, extract = ''): Grep {
  const made = createGrep({ match, extract })
  if (!made.ok) throw new Error(made.error)
  return made.grep
}

// 別スレッドで調べ終えた状態にする。
function examined(rows: AttackResult[], match: string, extract: string): Grep {
  const grep = grepOf(match, extract)
  for (const item of rows) if (!item.pending) grep.put(item, extractValue(new RegExp(extract, 'm'), item.responseText))
  return grep
}

const order = (rows: AttackResult[]) => rows.map((item) => item.index)

describe('Intruder grep', () => {
  it('counts a string without regard to case, and treats it literally', () => {
    expect(grepOf('error').read(row(0, { responseText: 'Error: ERROR, error' })).matches).toBe(3)
    expect(grepOf('a.c').read(row(0, { responseText: 'abc a.c' })).matches).toBe(1)
    expect(grepOf('x').read(row(0, { responseText: 'none' })).matches).toBe(0)
  })

  it('extracts the first group, or the whole match without a group', () => {
    const item = row(0, { responseText: 'HTTP/1.1 302 Found\nLocation: /home\n\nid=42' })
    expect(extractValue(/^Location: (.+)$/m, item.responseText)).toBe('/home')
    expect(extractValue(/id=\d+/m, item.responseText)).toBe('id=42')
    expect(extractValue(/missing/m, item.responseText)).toBeNull()
    expect(extractValue(/(x)?id/m, item.responseText)).toBe('')
    expect(extractValue(/y+/m, 'y'.repeat(9999))).toHaveLength(EXTRACT_LIMIT)
  })

  it('reports a broken pattern and leaves pending rows empty', () => {
    expect(createGrep({ match: '', extract: '(' })).toMatchObject({ ok: false })
    expect(grepOf('a', 'a').read(row(0, { pending: true, responseText: 'a' }))).toEqual({ matches: null, extracted: undefined })
  })

  it('reads each response only once', () => {
    let reads = 0
    const item = row(0)
    Object.defineProperty(item, 'responseText', { get: () => { reads += 1; return 'abc' } })
    const grep = grepOf('b')
    grep.read(item)
    grep.read(item)
    expect(reads).toBe(1)
  })
})

describe('Intruder result order', () => {
  it('sorts both ways, keeps ties in send order and rows without a value last', () => {
    const rows = [row(0, { length: 30 }), row(1, { length: null }), row(2, { length: 10 }), row(3, { length: 30 })]
    expect(order(arrangeResults(rows, grepOf(''), 'all', { key: 'length', descending: false }))).toEqual([2, 0, 3, 1])
    expect(order(arrangeResults(rows, grepOf(''), 'all', { key: 'length', descending: true }))).toEqual([0, 3, 2, 1])
    expect(order(rows)).toEqual([0, 1, 2, 3])
  })

  it('compares numbers inside payloads and extracted values as numbers', () => {
    const rows = ['id10', 'id9', 'id100'].map((payload, index) => row(index, { payload, responseText: `n=${payload.slice(2)}` }))
    expect(order(arrangeResults(rows, grepOf(''), 'all', { key: 'payload', descending: false }))).toEqual([1, 0, 2])
    expect(order(arrangeResults(rows, examined(rows, '', 'n=(\\d+)'), 'all', { key: 'extracted', descending: true }))).toEqual([2, 0, 1])
  })

  it('shows hits or misses, needs both conditions for a hit, and hides pending rows', () => {
    const rows = [row(0, { responseText: 'ok id=1' }), row(1, { responseText: 'ok' }), row(2, { responseText: 'ng' }), row(3, { pending: true })]
    expect(order(arrangeResults(rows, grepOf('ok'), 'hit', null))).toEqual([0, 1])
    expect(order(arrangeResults(rows, grepOf('ok'), 'miss', null))).toEqual([2])
    expect(order(arrangeResults(rows, examined(rows, 'ok', 'id=\\d'), 'hit', null))).toEqual([0])
    const unread = grepOf('', 'id=\\d')
    expect(arrangeResults(rows, unread, 'hit', null)).toEqual([])
    expect(arrangeResults(rows, unread, 'miss', null)).toEqual([])
    expect(arrangeResults(rows, grepOf(''), 'hit', null)).toBe(rows)
  })

  it('cycles ascending, descending and send order', () => {
    const first = nextSort(null, 'status')
    const second = nextSort(first, 'status')
    expect([first, second, nextSort(second, 'status')]).toEqual([{ key: 'status', descending: false }, { key: 'status', descending: true }, null])
    expect(nextSort(second, 'length')).toEqual({ key: 'length', descending: false })
  })
})
