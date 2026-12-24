export type AttackResult = {
  index: number
  payload: string
  position: number | null
  status: number | null
  length: number | null
  durationMs: number | null
  responseText: string
  pending: boolean
}

// 空文字の条件は使わない。
export type GrepConfig = { match: string; extract: string }

// matches は文字列の出現数、extracted は抜き出した値。条件が無い、または応答前なら null。
export type GrepValue = { matches: number | null; extracted: string | null }

export type Grep = { config: GrepConfig; read: (row: AttackResult) => GrepValue }

export type ResultShow = 'all' | 'hit' | 'miss'
export type SortKey = 'index' | 'position' | 'payload' | 'status' | 'length' | 'durationMs' | 'matches' | 'extracted'
export type ResultSort = { key: SortKey; descending: boolean } | null

export const EMPTY_GREP: GrepConfig = { match: '', extract: '' }
export const EXTRACT_LIMIT = 500

const NOTHING: GrepValue = { matches: null, extracted: null }
const collator = new Intl.Collator('ja', { numeric: true })

export function createGrep(config: GrepConfig): { ok: true; grep: Grep } | { ok: false; error: string } {
  let pattern: RegExp | null = null
  try {
    if (config.extract) pattern = new RegExp(config.extract, 'm')
  } catch {
    return { ok: false, error: 'Grep extract の正規表現が正しくありません' }
  }
  const needle = config.match.toLowerCase()
  // 1 件届くたびに表を作り直すので、変わっていない行の応答は調べ直さない。
  const known = new WeakMap<AttackResult, GrepValue>()
  const read = (row: AttackResult): GrepValue => {
    if (row.pending || (!needle && !pattern)) return NOTHING
    const cached = known.get(row)
    if (cached) return cached
    const found = pattern?.exec(row.responseText)
    const value = {
      matches: needle ? countText(row.responseText.toLowerCase(), needle) : null,
      // ( ) があれば 1 つ目の中身、無ければ一致した全体。
      extracted: found ? (found.length > 1 ? (found[1] ?? '') : found[0]).slice(0, EXTRACT_LIMIT) : null,
    }
    known.set(row, value)
    return value
  }
  return { ok: true, grep: { config, read } }
}

export function arrangeResults<Row extends AttackResult>(rows: Row[], grep: Grep, show: ResultShow, sort: ResultSort): Row[] {
  const { match, extract } = grep.config
  const filtering = show !== 'all' && (match !== '' || extract !== '')
  const kept = filtering
    ? rows.filter((row) => {
        if (row.pending) return false
        const value = grep.read(row)
        const hit = (!match || (value.matches ?? 0) > 0) && (!extract || value.extracted !== null)
        return hit === (show === 'hit')
      })
    : rows
  if (!sort) return kept
  const valueOf = (row: Row) => (sort.key === 'matches' || sort.key === 'extracted' ? grep.read(row)[sort.key] : row[sort.key])
  return kept
    .map((row) => ({ row, value: valueOf(row) }))
    .sort((a, b) => {
      // 値の無い行は、昇順でも降順でも後ろに置く。
      if (a.value === null || b.value === null) return Number(a.value === null) - Number(b.value === null) || a.row.index - b.row.index
      const order = typeof a.value === 'number' && typeof b.value === 'number' ? a.value - b.value : collator.compare(String(a.value), String(b.value))
      return (sort.descending ? -order : order) || a.row.index - b.row.index
    })
    .map((item) => item.row)
}

// 昇順、降順、送った順の順に切り替える。
export function nextSort(current: ResultSort, key: SortKey): ResultSort {
  if (current?.key !== key) return { key, descending: false }
  return current.descending ? null : { key, descending: true }
}

function countText(text: string, needle: string): number {
  let count = 0
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) count += 1
  return count
}
