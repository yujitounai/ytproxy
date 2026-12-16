import type { BrowserAuthPrompt } from '../shared/types.js'

export type AuthChallenge = Omit<BrowserAuthPrompt, 'id'>

export type AuthReply = {
  username: string | null
  password: string | null
}

type Waiter = (reply: AuthReply) => void

type Bucket = {
  prompt: BrowserAuthPrompt
  waiters: Waiter[]
}

// 同じ領域への要求は 1 つのダイアログにまとめる。答えは待っている要求へ全部返す。
export function createAuthQueue() {
  let nextId = 1
  let showing: string | null = null
  const order: string[] = []
  const buckets = new Map<string, Bucket>()

  function push(challenge: AuthChallenge, waiter: Waiter): BrowserAuthPrompt | null {
    const id = key(challenge)
    let bucket = buckets.get(id)
    if (!bucket) {
      bucket = { prompt: { ...challenge, id: nextId++ }, waiters: [] }
      buckets.set(id, bucket)
      order.push(id)
    }
    bucket.waiters.push(waiter)
    if (showing !== null) return null
    showing = id
    return bucket.prompt
  }

  function current(): BrowserAuthPrompt | null {
    if (!showing) return null
    return buckets.get(showing)?.prompt ?? null
  }

  function settle(promptId: number, reply: AuthReply): { ok: true; next: BrowserAuthPrompt | null } | { ok: false } {
    if (!showing) return { ok: false }
    const bucket = buckets.get(showing)
    if (!bucket || bucket.prompt.id !== promptId) return { ok: false }
    for (const waiter of bucket.waiters) waiter(reply)
    buckets.delete(showing)
    const at = order.indexOf(showing)
    if (at !== -1) order.splice(at, 1)
    showing = order[0] ?? null
    return { ok: true, next: current() }
  }

  // 待っている要求が先に無くなったとき(タブを閉じたなど)に、その分だけ取り除く。
  // 領域に待つ要求が残らなければ、その領域のダイアログも消す。
  function withdraw(waiter: Waiter): { removed: boolean; wasShowing: boolean; next: BrowserAuthPrompt | null } {
    for (const [id, bucket] of buckets) {
      const at = bucket.waiters.indexOf(waiter)
      if (at === -1) continue
      bucket.waiters.splice(at, 1)
      if (bucket.waiters.length > 0) return { removed: true, wasShowing: false, next: current() }
      buckets.delete(id)
      const position = order.indexOf(id)
      if (position !== -1) order.splice(position, 1)
      const wasShowing = showing === id
      if (wasShowing) showing = order[0] ?? null
      return { removed: true, wasShowing, next: current() }
    }
    return { removed: false, wasShowing: false, next: current() }
  }

  function cancelAll(): void {
    const pending = [...buckets.values()]
    buckets.clear()
    order.length = 0
    showing = null
    for (const bucket of pending) {
      for (const waiter of bucket.waiters) waiter({ username: null, password: null })
    }
  }

  return { push, current, settle, withdraw, cancelAll }
}

function key(challenge: AuthChallenge): string {
  return [challenge.isProxy ? 'proxy' : 'origin', challenge.scheme, challenge.host, String(challenge.port), challenge.realm].join('\n')
}
