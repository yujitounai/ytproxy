import { describe, expect, it } from 'vitest'
import { matchesSummary } from '../src/shared/history-filter.js'
import { applyMatchReplace } from '../src/shared/match-replace.js'
import { normalizeScope, urlInScope, type ScopeSettings } from '../src/shared/scope.js'
import { normalizeSettings } from '../src/shared/settings.js'
import { contentTypeOf, type HistorySummary } from '../src/shared/types.js'

const openScope: ScopeSettings = { enabled: false, rules: [] }

function row(extra: Partial<HistorySummary> = {}): HistorySummary {
  return {
    id: 1,
    source: 'proxy',
    method: 'GET',
    url: 'https://example.com/app/main.js?x=1',
    status: 200,
    length: 10,
    protocol: 'HTTP/1.1',
    contentType: 'text/javascript; charset=utf-8',
    error: null,
    label: '',
    note: '',
    ...extra,
  }
}

describe('scope', () => {
  it('treats a disabled scope as everything and an enabled scope as an include list', () => {
    const scope: ScopeSettings = { enabled: true, rules: [{ enabled: true, host: '^example\\.com$', path: '/app' }] }
    expect(urlInScope('https://example.com/app/main.js', openScope)).toBe(true)
    expect(urlInScope('https://example.com/app/main.js', scope)).toBe(true)
    expect(urlInScope('https://EXAMPLE.com/app', scope)).toBe(true)
    expect(urlInScope('https://example.com/other', scope)).toBe(false)
    expect(urlInScope('https://other.example/app', scope)).toBe(false)
    expect(urlInScope('https://example.com/app', { enabled: true, rules: [] })).toBe(false)
    expect(urlInScope('https://a.example.com/app', { enabled: true, rules: [{ enabled: true, host: '*.example.com', path: '' }] })).toBe(true)
    expect(urlInScope('https://example.org/app', { enabled: true, rules: [{ enabled: true, host: '*.example.com', path: '' }] })).toBe(false)
    expect(normalizeScope({ enabled: true, rules: [{ enabled: true, host: '*.example.com', path: '' }] }).ok).toBe(true)
    expect(urlInScope('not a url', scope)).toBe(false)
  })

  it('matches the host as a whole, not as a substring', () => {
    const scope: ScopeSettings = { enabled: true, rules: [{ enabled: true, host: 'example.com', path: '' }] }
    expect(urlInScope('https://example.com/', scope)).toBe(true)
    expect(urlInScope('https://evilexample.com/', scope)).toBe(false)
    expect(urlInScope('https://example.com.attacker.net/', scope)).toBe(false)
    const glob: ScopeSettings = { enabled: true, rules: [{ enabled: true, host: '*.example.com', path: '' }] }
    expect(urlInScope('https://a.example.com/', glob)).toBe(true)
    expect(urlInScope('https://a.example.com.attacker.net/', glob)).toBe(false)
  })

  it('rejects a scope rule whose regular expression does not compile', () => {
    expect(normalizeScope({ enabled: true, rules: [{ enabled: true, host: '(', path: '' }] }).ok).toBe(false)
  })
})

describe('match and replace', () => {
  const message = 'GET / HTTP/1.1\nHost: example.com\nUser-Agent: curl\n\nhello'

  it('replaces a header without touching the body, and a body without touching the headers', () => {
    const header = applyMatchReplace(message, 'request', [{ enabled: true, direction: 'request', part: 'header', match: 'User-Agent: curl', replace: 'User-Agent: ytProxy' }], true)
    expect(header.headerChanged).toBe(true)
    expect(header.bodyChanged).toBe(false)
    expect(header.text).toContain('User-Agent: ytProxy')
    expect(header.text.endsWith('\n\nhello')).toBe(true)
    const body = applyMatchReplace(message, 'request', [{ enabled: true, direction: 'request', part: 'body', match: 'hello', replace: 'bye' }], true)
    expect(body.bodyChanged).toBe(true)
    expect(body.text).toContain('User-Agent: curl')
    expect(body.text.endsWith('\n\nbye')).toBe(true)
  })

  it('lets ^ and $ match a single header line', () => {
    const result = applyMatchReplace(message, 'request', [{ enabled: true, direction: 'request', part: 'header', match: '^User-Agent: .*$', replace: 'User-Agent: x' }], true)
    expect(result.text).toContain('\nUser-Agent: x\n')
  })

  it('leaves the other direction and a non-editable body alone', () => {
    const rules = [{ enabled: true, direction: 'response' as const, part: 'body' as const, match: 'hello', replace: 'bye' }]
    expect(applyMatchReplace(message, 'request', rules, true).changed).toBe(false)
    const locked = applyMatchReplace(message, 'response', rules, false)
    expect(locked.changed).toBe(false)
    expect(locked.text.endsWith('\n\nhello')).toBe(true)
  })

  it('rejects an empty or invalid pattern when saving settings', () => {
    const base = { host: '127.0.0.1', port: 8080, verifyUpstream: true, interceptRequests: false, interceptResponses: false }
    expect(normalizeSettings({ ...base, rules: [{ enabled: true, direction: 'request', part: 'header', match: '', replace: 'x' }] }).ok).toBe(false)
    expect(normalizeSettings({ ...base, rules: [{ enabled: true, direction: 'request', part: 'header', match: '(', replace: 'x' }] }).ok).toBe(false)
  })
})

describe('history filter', () => {
  const filter = { scopeOnly: false, method: '', status: '', extension: '', mime: '', label: '' as const }

  it('matches method, status class, extension, and mime', () => {
    expect(matchesSummary(row(), { ...filter, method: 'get, POST' }, (url) => urlInScope(url, openScope))).toBe(true)
    expect(matchesSummary(row(), { ...filter, method: 'POST' }, (url) => urlInScope(url, openScope))).toBe(false)
    expect(matchesSummary(row(), { ...filter, status: '2xx' }, (url) => urlInScope(url, openScope))).toBe(true)
    expect(matchesSummary(row(), { ...filter, status: '404' }, (url) => urlInScope(url, openScope))).toBe(false)
    expect(matchesSummary(row(), { ...filter, extension: '.js, css' }, (url) => urlInScope(url, openScope))).toBe(true)
    expect(matchesSummary(row(), { ...filter, extension: 'png' }, (url) => urlInScope(url, openScope))).toBe(false)
    expect(matchesSummary(row(), { ...filter, mime: 'javascript' }, (url) => urlInScope(url, openScope))).toBe(true)
    expect(matchesSummary(row({ status: null }), { ...filter, status: '200' }, (url) => urlInScope(url, openScope))).toBe(false)
  })

  it('can hide urls outside the enabled scope', () => {
    const scope: ScopeSettings = { enabled: true, rules: [{ enabled: true, host: '^kept\\.example$', path: '' }] }
    expect(matchesSummary(row({ url: 'https://kept.example/' }), { ...filter, scopeOnly: true }, (url) => urlInScope(url, scope))).toBe(true)
    expect(matchesSummary(row(), { ...filter, scopeOnly: true }, (url) => urlInScope(url, scope))).toBe(false)
    expect(matchesSummary(row(), { ...filter, scopeOnly: true }, (url) => urlInScope(url, openScope))).toBe(true)
  })

  it('filters by color label', () => {
    expect(matchesSummary(row({ label: 'red' }), { ...filter, label: 'red' }, (url) => urlInScope(url, openScope))).toBe(true)
    expect(matchesSummary(row({ label: 'blue' }), { ...filter, label: 'red' }, (url) => urlInScope(url, openScope))).toBe(false)
    expect(matchesSummary(row(), { ...filter, label: 'none' }, (url) => urlInScope(url, openScope))).toBe(true)
    expect(matchesSummary(row({ label: 'red' }), { ...filter, label: 'none' }, (url) => urlInScope(url, openScope))).toBe(false)
  })

  it('reads the content type from the response header block', () => {
    expect(contentTypeOf('HTTP/1.1 200 OK\nContent-Type: application/json\n\n{"ok":true}')).toBe('application/json')
    expect(contentTypeOf('HTTP/1.1 200 OK\n\nno type')).toBe('')
    expect(contentTypeOf('HTTP/1.1 200 OK\nContent-Type:\nX-Other: 1\n\n')).toBe('')
  })
})
