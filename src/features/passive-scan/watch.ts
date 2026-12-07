import type { ExchangeDetail, PassiveFinding } from '../../shared/types.js'
import { scanExchange } from './scan.js'

const STORE_LIMIT = 2000

export function createPassiveWatch(options: {
  enabled: () => boolean
  entries: () => Generator<ExchangeDetail> | undefined
  publish: (exchangeId: number, findings: PassiveFinding[]) => void
}) {
  let nextId = 1
  let generation = 0
  const seen = new Set<number>()
  const byExchange = new Map<number, PassiveFinding[]>()
  const order: number[] = []

  function replace(detail: ExchangeDetail, fresh: boolean): Map<number, PassiveFinding[]> | null {
    if (!fresh && seen.has(detail.id)) return null
    seen.add(detail.id)
    const scanned = scanExchange(detail).map((hit) => ({ ...hit, id: nextId++ }))
    const existing = order.indexOf(detail.id)
    if (existing >= 0) order.splice(existing, 1)
    byExchange.delete(detail.id)
    const { kept, updated } = keepNewest(detail.id, scanned)
    if (kept.length === 0) byExchange.delete(detail.id)
    else {
      order.unshift(detail.id)
      byExchange.set(detail.id, kept)
    }
    trim()
    updated.set(detail.id, byExchange.get(detail.id) ?? [])
    return updated
  }

  // 同じホストの同じヘッダ問題は、新しい通信の 1 件だけ残す。
  function keepNewest(detailId: number, findings: PassiveFinding[]): { kept: PassiveFinding[]; updated: Map<number, PassiveFinding[]> } {
    const updated = new Map<number, PassiveFinding[]>()
    const kept: PassiveFinding[] = []
    for (const finding of findings) {
      if (!finding.dedupeKey) {
        kept.push(finding)
        continue
      }
      let newer = false
      for (const id of [...byExchange.keys()]) {
        const items = byExchange.get(id) ?? []
        if (!items.some((item) => item.dedupeKey === finding.dedupeKey)) continue
        if (id > detailId) {
          newer = true
          continue
        }
        const next = items.filter((item) => item.dedupeKey !== finding.dedupeKey)
        if (next.length === 0) {
          byExchange.delete(id)
          const index = order.indexOf(id)
          if (index >= 0) order.splice(index, 1)
        } else byExchange.set(id, next)
        updated.set(id, next)
      }
      if (!newer && !kept.some((item) => item.dedupeKey === finding.dedupeKey)) kept.push(finding)
    }
    return { kept, updated }
  }

  function trim(): void {
    const count = () => {
      let total = 0
      for (const items of byExchange.values()) total += items.length
      return total
    }
    let total = count()
    while (total > STORE_LIMIT && order.length > 1) {
      const oldest = order.pop()
      if (oldest === undefined) break
      total -= byExchange.get(oldest)?.length ?? 0
      byExchange.delete(oldest)
    }
    const newest = order[0]
    const items = newest === undefined ? undefined : byExchange.get(newest)
    if (items && items.length > STORE_LIMIT) items.length = STORE_LIMIT
  }

  function list(): PassiveFinding[] {
    const all: PassiveFinding[] = []
    for (const id of order) {
      const items = byExchange.get(id)
      if (items) all.push(...items)
    }
    return all
  }

  return {
    list,
    clear() {
      generation += 1
      seen.clear()
      byExchange.clear()
      order.length = 0
    },
    setEnabled(enabled: boolean) {
      generation += 1
      if (!enabled) return
      const current = generation
      const iterator = options.entries()
      if (!iterator) return
      const step = () => {
        if (current !== generation || !options.enabled()) {
          iterator.return(undefined)
          return
        }
        try {
          const next = iterator.next()
          if (next.done) return
          const updated = replace(next.value, false)
          if (updated) publishAll(updated)
        } catch {
          iterator.return(undefined)
          return
        }
        setImmediate(step)
      }
      setImmediate(step)
    },
    observe(detail: ExchangeDetail) {
      if (!options.enabled()) return
      const updated = replace(detail, true)
      if (updated) publishAll(updated)
    },
  }

  function publishAll(updated: Map<number, PassiveFinding[]>): void {
    for (const [id, findings] of updated) options.publish(id, findings)
  }
}
