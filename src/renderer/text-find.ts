export const FIND_MATCH_LIMIT = 2000

export type TextMatch = { start: number; end: number }

// 表示中の文字列から、大文字小文字を区別せずに一致を集める。正規表現の記号はそのままの文字として探す。
export function findTextMatches(text: string, query: string, limit = FIND_MATCH_LIMIT): { matches: TextMatch[]; capped: boolean } {
  if (!query || limit <= 0) return { matches: [], capped: false }
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  const matches: TextMatch[] = []
  for (const found of text.matchAll(pattern)) {
    if (!found[0]) break
    if (matches.length === limit) return { matches, capped: true }
    const start = found.index ?? 0
    matches.push({ start, end: start + found[0].length })
  }
  return { matches, capped: false }
}
