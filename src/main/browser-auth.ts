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

  function cancelAll(): void {
    const pending = [...buckets.values()]
    buckets.clear()
    order.length = 0
    showing = null
    for (const bucket of pending) {
      for (const waiter of bucket.waiters) waiter({ username: null, password: null })
    }
  }

  return { push, current, settle, cancelAll }
}

function key(challenge: AuthChallenge): string {
  return [challenge.isProxy ? 'proxy' : 'origin', challenge.scheme, challenge.host, String(challenge.port), challenge.realm].join('\n')
}
