import { useEffect, useRef, useState } from 'react'
import type { AttackRow } from '@shared/intruder-results'
import { createIntruderTracker, restoreIntruder, type IntruderNow, type SavedIntruder } from '@shared/intruder-saved'

const SAVE_DELAY = 400

export type RestoredIntruder = { saved: SavedIntruder; interrupted: boolean }

export async function loadIntruder(): Promise<RestoredIntruder | null> {
  const api = window.webproxy
  const stored = await api?.loadIntruder()
  if (!api || !stored) return null
  const rows: AttackRow[] = []
  for (;;) {
    const part = await api.loadIntruderRows(rows.length)
    if (part.length === 0) return restoreIntruder(stored, rows)
    rows.push(...part)
  }
}

// 設定と結果を main へ書く。restored は、すでに保存されている内容。
export function useIntruderStore(now: IntruderNow, restored: RestoredIntruder | null, enabled: boolean): void {
  const latest = useRef(now)
  latest.current = now
  const [tracker] = useState(() => createIntruderTracker(restored ? { ...now, rows: savedRows(restored) } : null))
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const alive = useRef(false)

  useEffect(() => {
    if (!enabled || timer.current) return
    const save = async () => {
      const started = latest.current
      try {
        for (let more = true; more && alive.current; ) {
          const step = tracker.next(latest.current)
          if (step) await window.webproxy?.saveIntruder(step.patch)
          more = step?.more ?? false
        }
      } catch {
        tracker.forget()
      }
      // 書いている間に変わった分は、次の変更を待たずに書く。
      timer.current = alive.current && latest.current !== started ? setTimeout(save, SAVE_DELAY) : null
    }
    timer.current = setTimeout(save, SAVE_DELAY)
  }, [enabled, now, tracker])

  useEffect(() => {
    if (!enabled) return
    alive.current = true
    const flush = () => {
      for (let step = tracker.next(latest.current); step; step = step.more ? tracker.next(latest.current) : null) window.webproxy?.flushIntruder(step.patch)
    }
    window.addEventListener('beforeunload', flush)
    return () => {
      // 別のリクエストで画面が置き換わったあとに、古い内容で上書きしない。
      alive.current = false
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      window.removeEventListener('beforeunload', flush)
    }
  }, [enabled, tracker])
}

// 途中で終わった行は「止めた」に直したので、直した結果を書く。
function savedRows({ saved, interrupted }: RestoredIntruder): (AttackRow | undefined)[] {
  return interrupted ? saved.rows.map((row) => (row.error === 'stopped' ? undefined : row)) : saved.rows
}
