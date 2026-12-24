import type { AttackResult } from '@shared/intruder-results'

// 1 件の応答にかけてよい時間。超えたら、残りも調べずに止める。
export const EXTRACT_TIME_LIMIT = 300
const FLUSH_INTERVAL = 100

type Reply = { ready: true } | { value: string | null }

export type ExtractWorker = {
  postMessage(message: { pattern: string } | { text: string }): void
  terminate(): void
  onmessage: ((event: MessageEvent<Reply>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
}

export type Extractor = { add(rows: AttackResult[]): void; close(): void }

export function createExtractor(input: {
  pattern: string
  worker: ExtractWorker
  onValues: (values: [AttackResult, string | null][]) => void
  onStop: (reason: 'slow' | 'failed', row: AttackResult | null) => void
}): Extractor {
  const { worker } = input
  const seen = new WeakSet<AttackResult>()
  const queue: AttackResult[] = []
  let next = 0
  let current: AttackResult | null = null
  let ready = false
  let closed = false
  let limit: ReturnType<typeof setTimeout> | undefined
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let found: [AttackResult, string | null][] = []

  function flush() {
    clearTimeout(flushTimer)
    flushTimer = undefined
    if (found.length === 0) return
    const values = found
    found = []
    input.onValues(values)
  }

  function close() {
    closed = true
    clearTimeout(limit)
    clearTimeout(flushTimer)
    worker.terminate()
  }

  function stop(reason: 'slow' | 'failed') {
    if (closed) return
    const row = current
    flush()
    close()
    input.onStop(reason, row)
  }

  // 1 件ずつ渡す。どの応答で時間を超えたかが分かり、待ち時間も 1 件ごとに測れる。
  function pump() {
    if (closed || !ready || current) return
    const row = queue[next]
    if (!row) {
      queue.length = 0
      next = 0
      flush()
      return
    }
    next += 1
    current = row
    // 画面側が忙しいと、届いている返事より先に時間切れの処理が動く。一度だけ順番を譲ってから止める。
    limit = setTimeout(() => {
      limit = setTimeout(() => stop('slow'), 20)
    }, EXTRACT_TIME_LIMIT)
    worker.postMessage({ text: row.responseText })
  }

  worker.onmessage = (event) => {
    if (closed) return
    if ('ready' in event.data) {
      ready = true
    } else if (current) {
      clearTimeout(limit)
      found.push([current, event.data.value])
      current = null
      flushTimer ??= setTimeout(flush, FLUSH_INTERVAL)
    }
    pump()
  }
  worker.onerror = () => stop('failed')
  worker.postMessage({ pattern: input.pattern })

  return {
    add(rows) {
      if (closed) return
      for (const row of rows) {
        if (row.pending || seen.has(row)) continue
        seen.add(row)
        queue.push(row)
      }
      pump()
    },
    close,
  }
}
