// 通信 ID は、払い出したときの履歴世代に属する。世代を進めたあとに届く更新は、新しい履歴へ書かない。
export function createHistoryGeneration(start = 1) {
  let current = normalize(start)
  const born = new Map<number, number>()
  return {
    current: () => current,
    note(id: number): void {
      if (!born.has(id)) born.set(id, current)
    },
    of(id: number): number {
      return born.get(id) ?? current
    },
    retire(generation: number): void {
      const next = normalize(generation)
      if (next > current) current = next
    },
  }
}

export function belongsToHistory(eventGeneration: number | undefined, current: number): boolean {
  return eventGeneration === current
}

function normalize(value: number): number {
  return Number.isInteger(value) && value >= 1 ? value : 1
}
