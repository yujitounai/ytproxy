// hit は違いの番号。左右で対になる部分は同じ番号を持つ。null なら左右で同じ。
export type ComparePart = { text: string; hit: number | null }

export type CompareRow =
  | { same: true; left: number; right: number; text: string }
  // 片側にしか無い行は、もう一方の行番号が null。
  | { same: false; left: number | null; right: number | null; leftParts: ComparePart[]; rightParts: ComparePart[] }

// rough は、違いが多すぎて細かく調べるのをやめた印。similarity は 0 から 1。
export type Comparison = { rows: CompareRow[]; count: number; rough: boolean; similarity: number }

type Change = { a: number; aEnd: number; b: number; bEnd: number }
type Budget = { left: number; rough: boolean }

// 画面と同じスレッドで動くので、手数と記憶域に上限を置く。
const STEP_BUDGET = 40_000_000
const EDIT_LIMIT = 3000
const PAIR_LIMIT = 10_000
const CLOSE_ENOUGH = 0.3
const CLOSENESS_CHARS = 2000
const TOKEN = /[A-Za-z0-9_]+|\s+|./gsu
const JSON_DEPTH_LIMIT = 100

export function compareTexts(left: string, right: string): Comparison {
  const a = left.split('\n')
  const b = right.split('\n')
  const budget: Budget = { left: STEP_BUDGET, rough: false }
  const rows: CompareRow[] = []
  let count = 0
  let shared = 0
  let at = 0

  const pushSame = (until: number, shift: number) => {
    for (; at < until; at += 1) {
      const text = a[at]!
      rows.push({ same: true, left: at + 1, right: at + shift + 1, text })
      shared += text.length + 1
    }
  }

  let shift = 0
  for (const change of findChanges(a, b, budget)) {
    pushSame(change.a, shift)
    // 続けて丸ごと違う行は、まとめて 1 か所と数える。
    let wholeId: number | null = null
    for (const [i, j] of pairLines(a, b, change)) {
      const before = i === null ? null : a[i]!
      const after = j === null ? null : b[j]!
      // 細かく調べるのをやめた範囲には、同じ行も混じる。
      if (before !== null && before === after) {
        wholeId = null
        rows.push({ same: true, left: i! + 1, right: j! + 1, text: before })
        shared += before.length + 1
        continue
      }
      // 1 行どうしなら、先頭と末尾が違っていても中身を比べる。圧縮された HTML は 1 行で全体になる。
      const alone = change.aEnd - change.a === 1 && change.bEnd - change.b === 1
      const inner = before !== null && after !== null && (alone || closeness(before, after) >= CLOSE_ENOUGH) ? compareLine(before, after, count, budget) : null
      if (inner) {
        wholeId = null
        rows.push({ same: false, left: i! + 1, right: j! + 1, leftParts: inner.left, rightParts: inner.right })
        count = inner.count
        shared += inner.shared + 1
        continue
      }
      wholeId ??= count++
      rows.push({
        same: false,
        left: i === null ? null : i + 1,
        right: j === null ? null : j + 1,
        leftParts: before === null ? [] : [{ text: before, hit: wholeId }],
        rightParts: after === null ? [] : [{ text: after, hit: wholeId }],
      })
    }
    at = change.aEnd
    shift = change.bEnd - change.aEnd
  }
  pushSame(a.length, shift)
  return { rows, count, rough: budget.rough, similarity: (2 * shared) / (left.length + right.length + 2) }
}

// 行の中の違い。同じ部分がほとんど無ければ、細かく刻まず null を返す。
function compareLine(before: string, after: string, firstId: number, budget: Budget) {
  const x = before.match(TOKEN) ?? []
  const y = after.match(TOKEN) ?? []
  const left: ComparePart[] = []
  const right: ComparePart[] = []
  let count = firstId
  let shared = 0
  let at = 0
  const keep = (until: number) => {
    const text = x.slice(at, until).join('')
    if (!text) return
    left.push({ text, hit: null })
    right.push({ text, hit: null })
    shared += text.length
  }
  for (const change of findChanges(x, y, budget)) {
    keep(change.a)
    if (change.a < change.aEnd) left.push({ text: x.slice(change.a, change.aEnd).join(''), hit: count })
    if (change.b < change.bEnd) right.push({ text: y.slice(change.b, change.bEnd).join(''), hit: count })
    count += 1
    at = change.aEnd
  }
  keep(x.length)
  return shared < Math.max(before.length, after.length) * CLOSE_ENOUGH ? null : { left, right, count, shared }
}

// JSON なら字下げを揃える。JSON.parse で作り直すと大きな数値や重複したキーが変わるので、空白だけを付け直す。
export function indentJson(text: string): string {
  try {
    JSON.parse(text)
  } catch {
    return text
  }
  let out = ''
  let depth = 0
  let opened = false
  const line = () => `\n${'  '.repeat(depth)}`
  for (const [token] of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s{}[\],:"]+/g)) {
    if (token === '}' || token === ']') {
      depth -= 1
      out += opened ? token : line() + token
      opened = false
      continue
    }
    if (opened) out += line()
    opened = token === '{' || token === '['
    if (opened) depth += 1
    // 入れ子が深いと、字下げだけで巨大になる。
    if (depth > JSON_DEPTH_LIMIT) return text
    out += token === ',' ? token + line() : token === ':' ? ': ' : token
  }
  return out
}

function findChanges(a: string[], b: string[], budget: Budget): Change[] {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let aEnd = a.length
  let bEnd = b.length
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1
    bEnd -= 1
  }
  if (start === aEnd && start === bEnd) return []
  const whole = [{ a: start, aEnd, b: start, bEnd }]
  if (start === aEnd || start === bEnd) return whole
  // 長い文字列どうしを何度も比べないよう、番号に置き換える。
  const ids = new Map<string, number>()
  const number = (text: string) => {
    const known = ids.get(text)
    if (known !== undefined) return known
    ids.set(text, ids.size)
    return ids.size - 1
  }
  const found = shortestEdit(a.slice(start, aEnd).map(number), b.slice(start, bEnd).map(number), budget)
  if (!found) {
    budget.rough = true
    return whole
  }
  return found.map((item) => ({ a: item.a + start, aEnd: item.aEnd + start, b: item.b + start, bEnd: item.bEnd + start }))
}

// Myers の差分。上限を超えたら null。
function shortestEdit(a: number[], b: number[], budget: Budget): Change[] | null {
  const n = a.length
  const m = b.length
  const limit = Math.min(n + m, EDIT_LIMIT)
  const mid = limit + 1
  const reach = new Int32Array(2 * limit + 3)
  const trace: Int32Array[] = []
  for (let d = 0; d <= limit; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      const from = k === -d || (k !== d && reach[mid + k - 1]! < reach[mid + k + 1]!) ? reach[mid + k + 1]! : reach[mid + k - 1]! + 1
      let x = from
      while (x < n && x - k < m && a[x] === b[x - k]) x += 1
      reach[mid + k] = x
      budget.left -= x - from + 1
      if (x >= n && x - k >= m) return walkBack(trace, n, m)
    }
    if (budget.left < 0) return null
    trace.push(reach.slice(mid - d, mid + d + 1))
  }
  return null
}

function walkBack(trace: Int32Array[], n: number, m: number): Change[] {
  const steps: Change[] = []
  let x = n
  let y = m
  for (let d = trace.length; d > 0; d -= 1) {
    const reach = trace[d - 1]!
    const at = (k: number) => reach[k + d - 1]!
    const k = x - y
    const inserted = k === -d || (k !== d && at(k - 1) < at(k + 1))
    const fromX = inserted ? at(k + 1) : at(k - 1)
    const fromY = fromX - (inserted ? k + 1 : k - 1)
    steps.push({ a: fromX, aEnd: inserted ? fromX : fromX + 1, b: fromY, bEnd: inserted ? fromY + 1 : fromY })
    x = fromX
    y = fromY
  }
  const changes: Change[] = []
  for (const step of steps.reverse()) {
    const last = changes.at(-1)
    if (last && last.aEnd === step.a && last.bEnd === step.b) {
      last.aEnd = step.aEnd
      last.bEnd = step.bEnd
    } else changes.push(step)
  }
  return changes
}

// 変わった行どうしを、似ているものが並ぶように組にする。行が増減しても、隣の行とずれて比べない。
function pairLines(a: string[], b: string[], change: Change): [number | null, number | null][] {
  const rows = change.aEnd - change.a
  const columns = change.bEnd - change.b
  const zip = (aFrom: number, aTo: number, bFrom: number, bTo: number): [number | null, number | null][] =>
    Array.from({ length: Math.max(aTo - aFrom, bTo - bFrom) }, (_, index) => [
      aFrom + index < aTo ? aFrom + index : null,
      bFrom + index < bTo ? bFrom + index : null,
    ])
  if (rows * columns > PAIR_LIMIT || rows === 0 || columns === 0) return zip(change.a, change.aEnd, change.b, change.bEnd)

  const width = columns + 1
  const score = new Float64Array((rows + 1) * width)
  const close = new Float64Array(rows * columns)
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      const value = closeness(a[change.a + i]!, b[change.b + j]!)
      close[i * columns + j] = value >= CLOSE_ENOUGH ? value : 0
      score[i * width + j] = Math.max(score[(i + 1) * width + j]!, score[i * width + j + 1]!, close[i * columns + j]! + score[(i + 1) * width + j + 1]!)
    }
  }
  const pairs: [number | null, number | null][] = []
  let i = 0
  let j = 0
  let aFrom = 0
  let bFrom = 0
  const flush = () => pairs.push(...zip(change.a + aFrom, change.a + i, change.b + bFrom, change.b + j))
  while (i < rows && j < columns) {
    const value = close[i * columns + j]!
    if (value > 0 && score[i * width + j] === value + score[(i + 1) * width + j + 1]!) {
      flush()
      pairs.push([change.a + i, change.b + j])
      i += 1
      j += 1
      aFrom = i
      bFrom = j
    } else if (score[(i + 1) * width + j]! >= score[i * width + j + 1]!) i += 1
    else j += 1
  }
  i = rows
  j = columns
  flush()
  return pairs
}

// 先頭と末尾がどれだけ揃っているか。行を組にする目安に使う。
function closeness(left: string, right: string): number {
  const a = left.trim()
  const b = right.trim()
  const length = Math.min(a.length, b.length, CLOSENESS_CHARS)
  const longest = Math.min(Math.max(a.length, b.length), CLOSENESS_CHARS)
  if (longest === 0) return 1
  let head = 0
  while (head < length && a[head] === b[head]) head += 1
  let tail = 0
  while (tail < length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1
  return (head + tail) / longest
}
