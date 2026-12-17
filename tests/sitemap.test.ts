import { describe, expect, it } from 'vitest'
import { groupHistoryByOrigin, mergeSummaries, requestOrigin, requestPath } from '../src/features/sitemap/group.js'
import type { HistorySummary } from '../src/shared/types.js'

function row(id: number, url: string, method = 'GET'): HistorySummary {
  return {
    id,
    source: 'proxy',
    method,
    url,
    status: 200,
    length: 1,
    protocol: 'HTTP/1.1',
    contentType: 'text/html',
    error: null,
    label: '',
    note: '',
  }
}

describe('site map', () => {
  it('separates scheme and non-default port, and sorts paths within a domain', () => {
    expect(requestOrigin('https://example.com/a')).toBe('https://example.com')
    expect(requestOrigin('https://example.com:8443/a')).toBe('https://example.com:8443')
    expect(requestPath('https://example.com/a?x=1')).toBe('/a?x=1')
    expect(requestOrigin('not a url')).toBe('ホスト不明')
    const groups = groupHistoryByOrigin([
      row(1, 'https://b.example/z'),
      row(3, 'https://a.example/b'),
      row(2, 'https://a.example/a'),
      row(4, 'http://a.example/a'),
      row(5, 'https://a.example/a', 'POST'),
    ])
    expect(groups.map((group) => group.origin)).toEqual(['http://a.example', 'https://a.example', 'https://b.example'])
    expect(groups[1]?.requests.map((item) => item.id)).toEqual([5, 2, 3])
  })

  it('replaces an existing exchange and appends a new one', () => {
    const first = row(1, 'https://a.example/')
    const updated = { ...first, status: 204 }
    expect(mergeSummaries([first], [updated, row(2, 'https://a.example/next')]).map((item) => [item.id, item.status])).toEqual([
      [1, 204],
      [2, 200],
    ])
  })
})