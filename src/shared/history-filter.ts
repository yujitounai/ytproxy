import { urlInScope, type ScopeSettings } from './scope.js'
import type { HistoryLabel, HistorySummary } from './types.js'

export type HistoryFilter = {
  scopeOnly: boolean
  method: string
  status: string
  extension: string
  mime: string
  label: '' | HistoryLabel | 'none'
}

export function matchesSummary(item: HistorySummary, filter: HistoryFilter, scope: ScopeSettings): boolean {
  if (filter.scopeOnly && !urlInScope(item.url, scope)) return false
  if (filter.label === 'none') {
    if (item.label) return false
  } else if (filter.label && item.label !== filter.label) return false
  if (!includesToken(item.method.toLowerCase(), tokens(filter.method))) return false
  if (!statusMatches(item.status, filter.status)) return false
  if (!extensionMatches(item.url, filter.extension)) return false
  const mime = filter.mime.trim().toLowerCase()
  if (mime && !(item.contentType ?? '').toLowerCase().includes(mime)) return false
  return true
}

function tokens(value: string): string[] {
  return value
    .split(/[\s,]+/)
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean)
}

function includesToken(value: string, expected: string[]): boolean {
  if (expected.length === 0) return true
  return expected.some((token) => value === token)
}

function statusMatches(status: number | null, spec: string): boolean {
  const expected = tokens(spec)
  if (expected.length === 0) return true
  if (status === null) return false
  return expected.some((token) => {
    if (/^[1-5]xx$/.test(token)) return Math.floor(status / 100) === Number(token[0])
    if (/^\d{3}$/.test(token)) return status === Number(token)
    return false
  })
}

function extensionMatches(url: string, spec: string): boolean {
  const expected = tokens(spec).map((token) => token.replace(/^\./, ''))
  if (expected.length === 0) return true
  return expected.includes(extensionOf(url))
}

function extensionOf(url: string): string {
  try {
    const path = new URL(url).pathname
    const base = path.slice(path.lastIndexOf('/') + 1)
    const dot = base.lastIndexOf('.')
    if (dot <= 0) return ''
    return base.slice(dot + 1).toLowerCase()
  } catch {
    return ''
  }
}
