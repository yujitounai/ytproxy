import type { ExchangeDetail, PassiveFinding } from '../../shared/types.js'
import { scanHeaders } from './headers.js'

export type PassiveHit = Omit<PassiveFinding, 'id'>

const MATCH_LIMIT = 8
const MATCH_TEXT_LIMIT = 180
const SNIPPET_RADIUS = 36

// 既知の鍵の形だけを見る。プライベート IP や "Credentials" という単語は候補にしない。
const PATTERNS: { name: string; source: string }[] = [
  { name: 'AWS アクセスキー', source: 'AKIA[0-9A-Z]{16}' },
  { name: 'Google API キー', source: 'AIza[0-9A-Za-z\\-_]{35}' },
  { name: 'Slack トークン', source: 'xoxp-[0-9]{13}-[0-9]{13}-[0-9]{13}-[A-Za-z0-9_]{32}' },
  { name: '秘密鍵', source: '-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----' },
  { name: 'GitHub トークン', source: '(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{8,128}@github\\.com' },
  { name: 'JSON Web Token', source: 'eyJ[A-Za-z0-9_-]{10,400}\\.eyJ[A-Za-z0-9_-]{10,400}\\.[A-Za-z0-9_-]{10,400}' },
  { name: 'Yahoo! JAPAN Client ID', source: 'dj0[A-Za-z0-9]{52}-' },
  { name: 'Stripe API キー', source: 'sk_(?:live|test|rk_live)_[0-9a-zA-Z]{24,}' },
  { name: 'SendGrid API キー', source: 'SG\\.[0-9A-Za-z_-]{22}\\.[0-9A-Za-z_-]{43}' },
  { name: 'OpenAI API キー', source: 'sk-(?:proj-[A-Za-z0-9_-]{40,}|[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})' },
]

export function scanExchange(detail: ExchangeDetail): PassiveHit[] {
  const hits: PassiveHit[] = []
  collect(hits, detail, 'request', detail.requestText)
  collect(hits, detail, 'response', detail.responseText)
  hits.push(...scanHeaders(detail))
  return hits
}

function collect(hits: PassiveHit[], detail: ExchangeDetail, side: 'request' | 'response', text: string): void {
  if (!text) return
  for (const pattern of PATTERNS) {
    const regex = new RegExp(pattern.source, 'g')
    let found = 0
    let match: RegExpExecArray | null
    while ((match = regex.exec(text)) !== null) {
      if (match[0] === '') {
        regex.lastIndex += 1
        continue
      }
      const value = match[0].slice(0, MATCH_TEXT_LIMIT)
      const at = match.index
      hits.push({
        exchangeId: detail.id,
        url: detail.url,
        method: detail.method,
        side,
        name: pattern.name,
        match: value,
        snippet: snippet(text, at, match[0].length),
      })
      found += 1
      if (found >= MATCH_LIMIT) break
    }
  }
}

function snippet(text: string, at: number, length: number): string {
  const start = Math.max(0, at - SNIPPET_RADIUS)
  const end = Math.min(text.length, at + length + SNIPPET_RADIUS)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end).replace(/\s+/g, ' ')}${suffix}`
}
