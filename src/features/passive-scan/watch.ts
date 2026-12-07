import type { ExchangeDetail, PassiveFinding } from '../../shared/types.js'
import { scanExchange } from './scan.js'

const STORE_LIMIT = 2000
const DRAIN_BUDGET_MS = 8
const PENDING_LIMIT = 500

export function createPassiveWatch(options: {
  enabled: () => boolean
  entries: () => Generator<ExchangeDetail> | undefined
  publish: (exchangeId: number, findings: PassiveFinding[]) => void
}) {
  let nextId = 1
  let generation = 0
  const seen = new Set<number>()
  const byExchange = new Map<number, PassiveFinding[]>()
  // dedupeKey ごとに、それを持つ通信 ID を引けるようにする。通信数に比例した走査を避ける。
  const keyOwners = new Map<string, Set<number>>()
  const order: number[] = []
  // 通信ごとの最新の詳細だけ溜めて、UI を止めないよう小分けに走査する。
  const pending = new Map<number, ExchangeDetail>()
  let draining = false

  function unindex(id: number): void {
    for (const item of byExchange.get(id) ?? []) {
      if (!item.dedupeKey) continue
      const owners = keyOwners.get(item.dedupeKey)
      owners?.delete(id)
      if (owners && owners.size === 0) keyOwners.delete(item.dedupeKey)
    }
  }

  function index(id: number, items: PassiveFinding[]): void {
    for (const item of items) {
      if (!item.dedupeKey) continue
      let owners = keyOwners.get(item.dedupeKey)
      if (!owners) {
        owners = new Set()
        keyOwners.set(item.dedupeKey, owners)
      }
      owners.add(id)
    }
  }

  function removeExchange(id: number): void {
    unindex(id)
    byExchange.delete(id)
    const position = order.indexOf(id)
    if (position >= 0) order.splice(position, 1)
  }

  function replace(detail: ExchangeDetail, fresh: boolean): Map<number, PassiveFinding[]> | null {
    if (!fresh && seen.has(detail.id)) return null
    seen.add(detail.id)
    const scanned = scanExchange(detail).map((hit) => ({ ...hit, id: nextId++ }))
    removeExchange(detail.id)
    const { kept, updated } = keepNewest(detail.id, scanned)
    if (kept.length > 0) {
      order.unshift(detail.id)
      byExchange.set(detail.id, kept)
      index(detail.id, kept)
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
      const key = finding.dedupeKey
      if (!key) {
        kept.push(finding)
        continue
      }
      let newer = false
      for (const id of [...(keyOwners.get(key) ?? [])]) {
        if (id > detailId) {
          newer = true
          continue
        }
        const items = byExchange.get(id) ?? []
        const next = items.filter((item) => item.dedupeKey !== key)
        if (next.length === 0) removeExchange(id)
        else {
          unindex(id)
          byExchange.set(id, next)
          index(id, next)
        }
        updated.set(id, next)
      }
      if (!newer && !kept.some((item) => item.dedupeKey === key)) kept.push(finding)
    }
    return { kept, updated }
  }

  function trim(): void {
    let total = 0
    for (const items of byExchange.values()) total += items.length
    while (total > STORE_LIMIT && order.length > 1) {
      const oldest = order.pop()
      if (oldest === undefined) break
      total -= byExchange.get(oldest)?.length ?? 0
      unindex(oldest)
      byExchange.delete(oldest)
    }
    const newest = order[0]
    const items = newest === undefined ? undefined : byExchange.get(newest)
    if (newest !== undefined && items && items.length > STORE_LIMIT) {
      unindex(newest)
      items.length = STORE_LIMIT
      index(newest, items)
    }
  }

  function drain(): void {
    draining = false
    const started = Date.now()
    const current = generation
    while (pending.size > 0 && Date.now() - started < DRAIN_BUDGET_MS) {
      const [id, detail] = pending.entries().next().value as [number, ExchangeDetail]
      pending.delete(id)
      if (!options.enabled()) {
        pending.clear()
        return
      }
      try {
        const updated = replace(detail, true)
        if (updated) publishAll(updated)
      } catch (error) {
        console.error('[passive-scan]', error)
      }
      if (current !== generation) return
    }
    if (pending.size > 0) schedule()
  }

  function schedule(): void {
    if (draining) return
    draining = true
    setImmediate(drain)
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
      keyOwners.clear()
      pending.clear()
      order.length = 0
    },
    setEnabled(enabled: boolean) {
      generation += 1
      pending.clear()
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
      // 応答がまだ無い途中経過は走査しない。完了した通信(または失敗)だけを見る。
      if (detail.status === null && !detail.error) return
      pending.delete(detail.id)
      pending.set(detail.id, detail)
      while (pending.size > PENDING_LIMIT) {
        const oldest = pending.keys().next().value
        if (oldest === undefined) break
        pending.delete(oldest)
      }
      schedule()
    },
  }

  function publishAll(updated: Map<number, PassiveFinding[]>): void {
    for (const [id, findings] of updated) options.publish(id, findings)
  }
}
