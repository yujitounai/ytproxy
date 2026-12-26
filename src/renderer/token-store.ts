import { EMPTY_TOKEN, type TokenSource } from '../shared/token.js'

export type TokenSnapshot = { source: TokenSource; ready: boolean }

export type TokenStore = {
  subscribe(listener: () => void): () => void
  snapshot(): TokenSnapshot
  change(patch: Partial<TokenSource>): void
  // 引き継いだ設定を読み終わるまで待って返す。
  read(): Promise<TokenSource>
}

export function createTokenStore(deps: { load: () => Promise<TokenSource | null>; save: (source: TokenSource) => void }): TokenStore {
  const listeners = new Set<() => void>()
  let current: TokenSnapshot = { source: EMPTY_TOKEN, ready: false }
  let early: Partial<TokenSource> | null = null

  function show(next: TokenSnapshot): void {
    current = next
    for (const listener of listeners) listener()
  }

  const loaded = deps
    .load()
    .catch((cause: unknown) => {
      console.error('[token]', cause)
      return null
    })
    .then((stored) => {
      show({ source: { ...(stored ?? EMPTY_TOKEN), ...early }, ready: true })
      if (early) deps.save(current.source)
    })

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    snapshot: () => current,
    change(patch) {
      // 読み終わる前の変更は、変えた項目だけを後で重ねる。初期値で保存済みの設定を消さない。
      if (!current.ready) early = { ...early, ...patch }
      show({ ...current, source: { ...current.source, ...patch } })
      if (current.ready) deps.save(current.source)
    },
    read: () => loaded.then(() => current.source),
  }
}
