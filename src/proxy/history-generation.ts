// 通信 ID は、払い出したときの履歴世代に属する。世代を進めたあとに届く更新は、新しい履歴へ書かない。
export function createHistoryGeneration(start = 1) {
  let current = normalize(start)
  // ID は単調増加する。現世代への所属判定には直前の境界だけで足りる。
  let highest = 0
  let retiredThrough = 0
  let retiredGeneration = 0
  return {
    current: () => current,
    note(id: number): void {
      highest = Math.max(highest, id)
    },
    of(id: number): number {
      return id <= retiredThrough ? retiredGeneration : current
    },
    retire(generation: number): void {
      const next = normalize(generation)
      if (next <= current) return
      retiredThrough = highest
      retiredGeneration = current
      current = next
    },
  }
}

export function belongsToHistory(eventGeneration: number | undefined, current: number): boolean {
  return eventGeneration === current
}

function normalize(value: number): number {
  return Number.isInteger(value) && value >= 1 ? value : 1
}
