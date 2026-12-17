import { requestUrl } from './request-url.js'

export const SEND_GROUP_LIMIT = 20

export type SendGroupMode = 'separate' | 'single' | 'single-packet'

export type SendGroupItem = {
  url: string
  requestText: string
}

export type SendGroupResult = {
  ok: boolean
  status: number | null
  length: number | null
  durationMs: number
  protocol: string
  responseText: string
  error: string | null
}

export type SendGroupResponse = {
  ok: boolean
  error: string | null
  results: SendGroupResult[]
}

export type GroupPlanItem = {
  url: string
  requestText: string
  method: string
  host: string
  port: number
  secure: boolean
  wire: 'h1' | 'h2'
}

// 並べた順を、送れる形かどうかだけ見る。接続はここでは開かない。
export function prepareGroup(items: SendGroupItem[], mode: SendGroupMode): { ok: true; items: GroupPlanItem[] } | { ok: false; error: string } {
  if (!Array.isArray(items) || items.length === 0) return { ok: false, error: 'リクエストを 1 件以上並べてください' }
  if (items.length > SEND_GROUP_LIMIT) return { ok: false, error: `一度に送れるのは ${SEND_GROUP_LIMIT} 件までです` }
  const planned: GroupPlanItem[] = []
  for (const [index, item] of items.entries()) {
    const parsed = planItem(item)
    if (!parsed.ok) return { ok: false, error: items.length > 1 ? `${index + 1} 件目: ${parsed.error}` : parsed.error }
    planned.push(parsed.item)
  }
  if (mode === 'single' || mode === 'single-packet') {
    const first = planned[0]
    if (!first) return { ok: false, error: 'リクエストを 1 件以上並べてください' }
    const mixed = planned.some((item) => item.secure !== first.secure || item.host !== first.host || item.port !== first.port || item.wire !== first.wire)
    if (mixed) return { ok: false, error: 'Single connection と Single-packet attack は、同じ宛先と同じ HTTP の版にしてください' }
  }
  return { ok: true, items: planned }
}

function planItem(item: SendGroupItem): { ok: true; item: GroupPlanItem } | { ok: false; error: string } {
  if (!item || typeof item.url !== 'string' || typeof item.requestText !== 'string') return { ok: false, error: 'リクエストが不正です' }
  let target: URL
  try {
    target = new URL(item.url)
  } catch {
    return { ok: false, error: 'URL が不正です' }
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return { ok: false, error: 'http と https だけ送れます' }
  const line = item.requestText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n', 1)[0]?.trim() ?? ''
  const first = line.indexOf(' ')
  const last = line.lastIndexOf(' ')
  if (first <= 0 || last <= first) return { ok: false, error: 'リクエスト行が不正です' }
  const version = line.slice(last + 1).trim().toUpperCase()
  const wire = version === 'HTTP/2' || version === 'HTTP/2.0' ? 'h2' : version === 'HTTP/1.1' || version === 'HTTP/1.0' ? 'h1' : null
  if (!wire) return { ok: false, error: 'HTTP/1.0、HTTP/1.1、HTTP/2 だけ送れます' }
  const secure = target.protocol === 'https:'
  if (!secure && wire === 'h2') return { ok: false, error: '平文では HTTP/2 を送れません' }
  return {
    ok: true,
    item: {
      url: requestUrl(target, item.requestText),
      requestText: item.requestText,
      method: line.slice(0, first),
      host: target.hostname,
      port: Number(target.port || (secure ? 443 : 80)),
      secure,
      wire,
    },
  }
}
