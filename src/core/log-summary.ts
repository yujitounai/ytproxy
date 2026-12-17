import { statSync } from 'node:fs'
import { LOG_FILE_LIMIT, proxyLogFormat, readProxyLogData } from '../main/log-file.js'
import { historyLabel, historyNote } from '../shared/types.js'

export class LogError extends Error {
  constructor(public code: string, message: string) {
    super(message)
  }
}

type Row = {
  id: number
  method: string
  status: number | null
  length: number | null
  durationMs: number | null
  protocol: string
  source: string
  failed: boolean
  label: string
  note: string
}

export type LogQuery = {
  action: 'info' | 'stats' | 'list' | 'show'
  file: string
  id?: number
  limit: number
  offset: number
  method?: string
  status?: number
  fields?: string[]
}

export const columns = ['id', 'method', 'status', 'length', 'durationMs', 'protocol', 'source', 'failed', 'label', 'note'] as const satisfies readonly (keyof Row)[]

function countBy(rows: Row[], key: 'method' | 'status') {
  const counts: Record<string, number> = Object.create(null)
  for (const row of rows) {
    const value = String(row[key] ?? 'unknown')
    counts[value] = (counts[value] ?? 0) + 1
  }
  return counts
}

export async function queryLog(q: LogQuery) {
  const stat = statSync(q.file, { throwIfNoEntry: false })
  if (!stat) throw new LogError('FILE_NOT_FOUND', 'ログファイルがありません')
  if (!stat.isFile()) throw new LogError('INVALID_FILE', '通常ファイルを指定してください')
  // GUI と同じリーダーは全件をメモリに展開するため、読み込み前に制限する。
  if (stat.size > LOG_FILE_LIMIT) throw new LogError('FILE_TOO_LARGE', '64 MiB を超えるログは対象外です')
  const { items, savedAt } = await readProxyLogData(q.file)
  const ids = new Set<number>()
  const rows: Row[] = []
  const messages = new Map<number, { url: string; requestText: string; responseText: string; error: string | null }>()
  for (const item of items) {
    if (!Number.isSafeInteger(item.id) || ids.has(item.id)) throw new LogError('INVALID_ID', '履歴IDが不正または重複しています')
    ids.add(item.id)
    messages.set(item.id, { url: item.url, requestText: item.requestText, responseText: item.responseText, error: item.error })
    // 一覧と集計には、URL、ヘッダー、本文、エラーの原文を出さない。
    const method = /^(GET|HEAD|POST|PUT|DELETE|CONNECT|OPTIONS|TRACE|PATCH)$/.test(item.method) ? item.method : 'OTHER'
    if (q.method && method !== q.method) continue
    if (q.status !== undefined && item.status !== q.status) continue
    const { id, status, length, durationMs, source } = item
    const protocol = /^(HTTP\/(1\.0|1\.1|2|2\.0|3)|WebSocket)$/.test(item.protocol) ? item.protocol : 'OTHER'
    rows.push({
      id,
      method,
      status,
      length,
      durationMs,
      source,
      protocol,
      failed: item.error !== null,
      label: historyLabel(item.label),
      note: historyNote(item.note),
    })
  }
  const total = rows.length
  if (q.action === 'info') return { data: { format: proxyLogFormat(q.file), bytes: stat.size, savedAt, total } }
  if (q.action === 'stats') return { data: { total, byMethod: countBy(rows, 'method'), byStatus: countBy(rows, 'status'), failed: rows.filter(r => r.failed).length } }
  const project = (row: Row) => Object.fromEntries(columns.filter(key => !q.fields || q.fields.includes(key)).map(key => [key, row[key]]))
  if (q.action === 'show') {
    const row = rows.find(r => r.id === q.id)
    const message = q.id === undefined ? undefined : messages.get(q.id)
    if (!row || !message) throw new LogError('LOG_NOT_FOUND', '指定された履歴がありません')
    return { data: { ...project(row), ...message } }
  }
  const { offset, limit } = q
  const data = rows.slice(offset, offset + limit).map(project)
  return { data, meta: { total, offset, limit, hasMore: offset + data.length < total } }
}
