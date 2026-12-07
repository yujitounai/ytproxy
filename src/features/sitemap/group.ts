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
  // origin と path は比較のたびに URL を解析しないよう、1 件ずつ 1 回だけ求める。
  const groups = new Map<string, Array<{ item: HistorySummary; path: string }>>()
  for (const item of items) {
    const origin = requestOrigin(item.url)
    const entry = { item, path: requestPath(item.url) }
    const list = groups.get(origin)
    if (list) list.push(entry)
    else groups.set(origin, [entry])
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([origin, entries]) => ({
      origin,
      requests: entries
        .sort((left, right) => {
          const path = left.path.localeCompare(right.path)
          if (path !== 0) return path
          return right.item.id - left.item.id
        })
        .map((entry) => entry.item),
    }))
}

export function mergeSummaries(current: HistorySummary[], incoming: HistorySummary[]): HistorySummary[] {
  if (incoming.length === 0) return current
  // 位置を Map で引く。大きな履歴の取り込みでも件数の積にならない。
  const positions = new Map<number, number>()
  current.forEach((entry, index) => positions.set(entry.id, index))
  const next = current.slice()
  for (const item of incoming) {
    const index = positions.get(item.id)
    if (index !== undefined) {
      next[index] = item
      continue
    }
    positions.set(item.id, next.length)
    next.push(item)
  }
  return next
}
