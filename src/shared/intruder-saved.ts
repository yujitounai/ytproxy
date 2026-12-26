import { emptyPayloadSet, type AttackType, type PayloadSet } from './intruder.js'
import { EMPTY_GREP, type AttackRow, type GrepConfig, type ResultShow, type ResultSort } from './intruder-results.js'

export type IntruderForm = {
  url: string
  requestText: string
  attack: AttackType
  autoPath: boolean
  autoHeaders: boolean
  mode: 'single' | 'parallel'
  threads: string
  delay: string
  payloadFiles: string[]
  grep: GrepConfig
  sort: ResultSort
  show: ResultShow
  selected: number
}

export type SavedIntruder = { form: IntruderForm; sets: PayloadSet[]; rows: AttackRow[] }

// reset は、前の攻撃の結果をすべて消してから rows を書く印。
export type IntruderPatch = { form: IntruderForm | null; sets: PayloadSet[] | null; reset: boolean; rows: AttackRow[] }

// 結果は合計で数百 MB になることがある。一度に渡す量を、この文字数を超えた所で区切る。
export const ROWS_CHUNK = 4 * 1024 * 1024

export const DEFAULT_INTRUDER_FORM: Omit<IntruderForm, 'url' | 'requestText'> = {
  attack: 'sniper',
  autoPath: false,
  autoHeaders: false,
  mode: 'single',
  threads: '5',
  delay: '0',
  payloadFiles: [],
  grep: EMPTY_GREP,
  sort: null,
  show: 'all',
  selected: 0,
}

export function rowSize(row: AttackRow): number {
  return row.requestText.length + row.responseText.length
}

export type IntruderNow = SavedIntruder & { batch: number }

// どこまで書いたかを覚え、変わった分だけを取り出す。batch は攻撃ごとに変わる番号。
export function createIntruderTracker(saved: (Omit<IntruderNow, 'rows'> & { rows: (AttackRow | undefined)[] }) | null) {
  let form = saved?.form ?? null
  let sets = saved?.sets ?? null
  let batch = saved?.batch ?? null
  let rows: (AttackRow | undefined)[] = saved?.rows.slice() ?? []
  return {
    next(now: IntruderNow): { patch: IntruderPatch; more: boolean } | null {
      const reset = batch !== now.batch
      if (reset) rows = []
      const patch: IntruderPatch = { form: form === now.form ? null : now.form, sets: sets === now.sets ? null : now.sets, reset, rows: [] }
      let size = 0
      let more = false
      for (const [index, row] of now.rows.entries()) {
        if (rows[index] === row) continue
        if (size >= ROWS_CHUNK) {
          more = true
          break
        }
        size += rowSize(row)
        rows[index] = row
        patch.rows.push(row)
      }
      ;({ form, sets, batch } = now)
      return patch.form || patch.sets || reset || patch.rows.length > 0 ? { patch, more } : null
    },
    // 書けなかったときは、次にすべてを書き直す。
    forget() {
      form = null
      sets = null
      batch = null
    },
  }
}

export function restoreIntruder(stored: { form: IntruderForm; sets: PayloadSet[] }, rows: AttackRow[]): { saved: SavedIntruder; interrupted: boolean } {
  const blank = emptyPayloadSet()
  return {
    saved: {
      form: { ...DEFAULT_INTRUDER_FORM, ...stored.form },
      sets: stored.sets.map((set) => ({ ...blank, ...set, numbers: { ...blank.numbers, ...set.numbers }, dates: { ...blank.dates, ...set.dates } })),
      // 残りは自動では送らない。Stop で止めたときと同じ表示にする。
      rows: rows.map((row) => (row.pending ? { ...row, pending: false, error: 'stopped' } : row)),
    },
    interrupted: rows.some((row) => row.pending),
  }
}
