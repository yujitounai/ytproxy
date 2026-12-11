import { normalizeRules, type MatchReplaceRule } from './match-replace.js'
import { EMPTY_SCOPE, normalizeScope, type ScopeSettings } from './scope.js'

export type ProxySettings = {
  host: string
  port: number
  verifyUpstream: boolean
  interceptRequests: boolean
  interceptResponses: boolean
  scope: ScopeSettings
  rules: MatchReplaceRule[]
  passiveScan: boolean
  historySplit: boolean
}

export const DEFAULT_SETTINGS: ProxySettings = {
  host: '127.0.0.1',
  port: 8080,
  verifyUpstream: true,
  interceptRequests: false,
  interceptResponses: false,
  scope: EMPTY_SCOPE,
  rules: [],
  passiveScan: false,
  historySplit: false,
}

export function normalizeSettings(input: unknown): { ok: true; settings: ProxySettings } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') return { ok: false, error: '設定の形式が正しくありません' }
  const source = input as Record<string, unknown>
  const host = normalizeHost(source.host)
  if (typeof host !== 'string') return host
  const port = normalizePort(source.port)
  if (typeof port !== 'number') return port
  const verifyUpstream = normalizeFlag(source.verifyUpstream, '上流の証明書の検証')
  if (typeof verifyUpstream !== 'boolean') return verifyUpstream
  const interceptRequests = normalizeFlag(source.interceptRequests, 'Intercept requests')
  if (typeof interceptRequests !== 'boolean') return interceptRequests
  const interceptResponses = normalizeFlag(source.interceptResponses, 'Intercept responses')
  if (typeof interceptResponses !== 'boolean') return interceptResponses
  const scope = normalizeScope(source.scope)
  if (!scope.ok) return scope
  const rules = normalizeRules(source.rules)
  if (!rules.ok) return rules
  const passiveScan = source.passiveScan === undefined ? false : normalizeFlag(source.passiveScan, 'パッシブスキャン')
  if (typeof passiveScan !== 'boolean') return passiveScan
  const historySplit = source.historySplit === undefined ? false : normalizeFlag(source.historySplit, '履歴の同時表示')
  if (typeof historySplit !== 'boolean') return historySplit
  return {
    ok: true,
    settings: { host, port, verifyUpstream, interceptRequests, interceptResponses, scope: scope.scope, rules: rules.rules, passiveScan, historySplit },
  }
}

export function isLoopbackAddress(host: string): boolean {
  if (host === '::1') return true
  if (!isIpv4(host)) return false
  return host.startsWith('127.')
}

export function proxyRule(host: string, port: number): string {
  const target = host === '0.0.0.0' || host === '::' || host === '::0' ? '127.0.0.1' : host
  return target.includes(':') ? `http://[${target}]:${port}` : `http://${target}:${port}`
}

function normalizeHost(value: unknown): string | { ok: false; error: string } {
  if (typeof value !== 'string' || value.trim() === '') return { ok: false, error: '待受 IP アドレスを入力してください' }
  const host = value.trim().replace(/^\[|\]$/g, '')
  if (!isIpAddress(host)) return { ok: false, error: '待受 IP アドレスが正しくありません' }
  return host
}

function normalizePort(value: unknown): number | { ok: false; error: string } {
  const port = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : Number.NaN
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'ポートは 1 から 65535 の整数です' }
  return port
}

function normalizeFlag(value: unknown, label: string): boolean | { ok: false; error: string } {
  if (typeof value === 'boolean') return value
  return { ok: false, error: `${label} の指定が正しくありません` }
}

function isIpAddress(value: string): boolean {
  return isIpv4(value) || isIpv6(value)
}

function isIpv4(value: string): boolean {
  const parts = value.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
}

function isIpv6(value: string): boolean {
  let address = value
  const zone = address.indexOf('%')
  if (zone !== -1) address = address.slice(0, zone)
  if (address.includes('.')) {
    const last = address.lastIndexOf(':')
    const v4 = address.slice(last + 1)
    if (!isIpv4(v4)) return false
    const numbers = v4.split('.').map(Number)
    const high = ((numbers[0] << 8) | numbers[1]).toString(16)
    const low = ((numbers[2] << 8) | numbers[3]).toString(16)
    address = `${address.slice(0, last)}:${high}:${low}`
  }
  const halves = address.split('::')
  if (halves.length > 2) return false
  const hex = /^[0-9a-fA-F]{1,4}$/
  const groups = (part: string) => (part === '' ? [] : part.split(':'))
  if (halves.length === 1) {
    const all = groups(address)
    return all.length === 8 && all.every((group) => hex.test(group))
  }
  const head = groups(halves[0] ?? '')
  const tail = groups(halves[1] ?? '')
  if (head.some((group) => !hex.test(group)) || tail.some((group) => !hex.test(group))) return false
  return head.length + tail.length < 8
}
