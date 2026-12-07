import type { HistorySummary } from '../../shared/types.js'

export type OriginGroup = {
  origin: string
  requests: HistorySummary[]
}

export function requestOrigin(url: string): string {
  try {
    const parsed = new URL(url)
    if (!parsed.hostname) return 'ホスト不明'
    return parsed.origin
  } catch {
    return 'ホスト不明'
  }
}

export function requestPath(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.pathname}${parsed.search}` || '/'
  } catch {
    return url || '/'
  }
}

export function groupHistoryByOrigin(items: HistorySummary[]): OriginGroup[] {
  const groups = new Map<string, HistorySummary[]>()
  for (const item of items) {
    const origin = requestOrigin(item.url)
    const list = groups.get(origin)
    if (list) list.push(item)
    else groups.set(origin, [item])
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([origin, requests]) => ({
      origin,
      requests: requests.slice().sort((left, right) => {
        const path = requestPath(left.url).localeCompare(requestPath(right.url))
        if (path !== 0) return path
        return right.id - left.id
      }),
    }))
}

export function mergeSummaries(current: HistorySummary[], incoming: HistorySummary[]): HistorySummary[] {
  let next = current
  for (const item of incoming) {
    const index = next.findIndex((entry) => entry.id === item.id)
    if (index >= 0) {
      if (next === current) next = current.slice()
      next[index] = item
      continue
    }
    if (next === current) next = current.slice()
    next.push(item)
  }
  return next
}
