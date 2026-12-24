import { PLAIN_REGEX, type RegexRunner } from './regex-runner.js'

export type ScopeRule = {
  enabled: boolean
  host: string
  path: string
}

export type ScopeSettings = {
  enabled: boolean
  rules: ScopeRule[]
}

export const EMPTY_SCOPE: ScopeSettings = { enabled: false, rules: [] }

const MAX_RULES = 32
const MAX_PATTERN = 300

export function scopeToStore(scope: ScopeSettings): ScopeSettings {
  return {
    enabled: scope.enabled,
    rules: scope.rules.map((rule) => ({
      enabled: rule.enabled,
      host: storedPattern(rule.host),
      path: storedPattern(rule.path),
    })),
  }
}

export function urlInScope(url: string, scope: ScopeSettings, regex: RegexRunner = PLAIN_REGEX): boolean {
  if (!scope.enabled) return true
  const active = scope.rules.filter((rule) => rule.enabled)
  if (active.length === 0) return false
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  const path = `${parsed.pathname}${parsed.search}`.slice(0, 2048)
  return active.some((rule) => fieldMatches(parsed.hostname, rule.host, 'host', regex) && fieldMatches(path, rule.path, 'path', regex))
}

export function normalizeScope(value: unknown): { ok: true; scope: ScopeSettings } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, scope: EMPTY_SCOPE }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'Scope の形式が正しくありません' }
  const source = value as Record<string, unknown>
  if (typeof source.enabled !== 'boolean') return { ok: false, error: 'Scope の指定が正しくありません' }
  if (!Array.isArray(source.rules)) return { ok: false, error: 'Scope のルールが正しくありません' }
  if (source.rules.length > MAX_RULES) return { ok: false, error: `Scope のルールは ${MAX_RULES} 件までです` }
  const rules: ScopeRule[] = []
  for (const item of source.rules) {
    if (!item || typeof item !== 'object') return { ok: false, error: 'Scope のルールが正しくありません' }
    const rule = item as Record<string, unknown>
    if (typeof rule.enabled !== 'boolean') return { ok: false, error: 'Scope のルールが正しくありません' }
    if (typeof rule.host !== 'string' || typeof rule.path !== 'string') return { ok: false, error: 'Scope のホストとパスは文字列です' }
    if (rule.host.length > MAX_PATTERN || rule.path.length > MAX_PATTERN) {
      return { ok: false, error: `Scope の正規表現は ${MAX_PATTERN} 文字までです` }
    }
    if (!compilable(rule.host) || !compilable(rule.path)) return { ok: false, error: 'Scope の正規表現が正しくありません' }
    rules.push({ enabled: rule.enabled, host: rule.host, path: rule.path })
  }
  return { ok: true, scope: { enabled: source.enabled, rules } }
}

// ホストは全体に一致させる(example.com が evilexample.com や example.com.attacker.net に当たらないように)。
// パスは前方一致や部分一致を書きやすいよう、そのまま部分一致で扱う。
type Compiled = { all: true } | { all: false; test: RegExp | null }
const compiledCache = new Map<string, Compiled>()
const CACHE_LIMIT = 256

function compiledField(pattern: string, kind: 'host' | 'path'): Compiled {
  const key = `${kind}\u0000${pattern}`
  const cached = compiledCache.get(key)
  if (cached) return cached
  const source = regexSource(pattern)
  let compiled: Compiled
  if (source === '') compiled = { all: true }
  else if (source === null) compiled = { all: false, test: null }
  else {
    try {
      compiled = { all: false, test: kind === 'host' ? new RegExp(`^(?:${source})$`, 'i') : new RegExp(source) }
    } catch {
      compiled = { all: false, test: null }
    }
  }
  if (compiledCache.size >= CACHE_LIMIT) compiledCache.clear()
  compiledCache.set(key, compiled)
  return compiled
}

function fieldMatches(value: string, pattern: string, kind: 'host' | 'path', regex: RegexRunner): boolean {
  const compiled = compiledField(pattern, kind)
  if (compiled.all) return true
  return compiled.test ? regex.test(compiled.test, value, { kind: 'scope', pattern }) : false
}

function compilable(pattern: string): boolean {
  return regexSource(pattern) !== null
}

function storedPattern(pattern: string): string {
  return regexSource(pattern) ?? pattern
}

function regexSource(pattern: string): string | null {
  if (pattern.trim() === '') return ''
  try {
    new RegExp(pattern)
    return pattern
  } catch {
    // `*.example.com` のように * を含むだけの指定は、正規表現ではなく任意の文字列として扱う。
    if (![...pattern].some((char) => char === '*' || char === '?')) return null
    return globToRegex(pattern)
  }
}

function globToRegex(pattern: string): string {
  let source = ''
  for (const char of pattern) {
    if (char === '*') source += '.*'
    else if (char === '?') source += '.'
    else if ('\\^$+()[]{}.|'.includes(char)) source += `\\${char}`
    else source += char
  }
  return source
}
