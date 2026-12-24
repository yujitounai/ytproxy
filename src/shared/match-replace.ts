import { PLAIN_REGEX, type RegexRunner } from './regex-runner.js'

export type MatchReplaceRule = {
  enabled: boolean
  direction: 'request' | 'response'
  part: 'header' | 'body'
  match: string
  replace: string
}

export type RewriteResult = {
  text: string
  changed: boolean
  headerChanged: boolean
  bodyChanged: boolean
}

const MAX_RULES = 32
const MAX_PATTERN = 300
const MAX_REPLACE = 4000

export function rulesFor(rules: MatchReplaceRule[], direction: 'request' | 'response'): MatchReplaceRule[] {
  return rules.filter((rule) => rule.enabled && rule.direction === direction)
}

export function applyMatchReplace(
  text: string,
  direction: 'request' | 'response',
  rules: MatchReplaceRule[],
  editBody: boolean,
  regex: RegexRunner = PLAIN_REGEX,
): RewriteResult {
  const splitAt = text.indexOf('\n\n')
  let head = splitAt === -1 ? text : text.slice(0, splitAt)
  let body = splitAt === -1 ? '' : text.slice(splitAt + 2)
  let headerChanged = false
  let bodyChanged = false
  for (const rule of rulesFor(rules, direction)) {
    if (rule.part === 'header') {
      const next = replacePart(head, rule, regex)
      if (next !== head) {
        head = next
        headerChanged = true
      }
      continue
    }
    if (!editBody) continue
    const next = replacePart(body, rule, regex)
    if (next !== body) {
      body = next
      bodyChanged = true
    }
  }
  const nextText = splitAt === -1 && !bodyChanged ? head : `${head}\n\n${body}`
  return { text: nextText, changed: headerChanged || bodyChanged, headerChanged, bodyChanged }
}

export function normalizeRules(value: unknown): { ok: true; rules: MatchReplaceRule[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, rules: [] }
  if (!Array.isArray(value)) return { ok: false, error: 'Match & Replace の形式が正しくありません' }
  if (value.length > MAX_RULES) return { ok: false, error: `Match & Replace は ${MAX_RULES} 件までです` }
  const rules: MatchReplaceRule[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') return { ok: false, error: 'Match & Replace のルールが正しくありません' }
    const rule = item as Record<string, unknown>
    if (typeof rule.enabled !== 'boolean') return { ok: false, error: 'Match & Replace のルールが正しくありません' }
    if (rule.direction !== 'request' && rule.direction !== 'response') return { ok: false, error: 'Match & Replace の向きが正しくありません' }
    if (rule.part !== 'header' && rule.part !== 'body') return { ok: false, error: 'Match & Replace の対象が正しくありません' }
    if (typeof rule.match !== 'string' || typeof rule.replace !== 'string') return { ok: false, error: 'Match & Replace の文字列が正しくありません' }
    if (rule.match.trim() === '') return { ok: false, error: 'Match & Replace の検索パターンを入力してください' }
    if (rule.match.length > MAX_PATTERN) return { ok: false, error: `Match & Replace の正規表現は ${MAX_PATTERN} 文字までです` }
    if (rule.replace.length > MAX_REPLACE) return { ok: false, error: `Match & Replace の置換文字列は ${MAX_REPLACE} 文字までです` }
    try {
      new RegExp(rule.match)
    } catch {
      return { ok: false, error: 'Match & Replace の正規表現が正しくありません' }
    }
    rules.push({
      enabled: rule.enabled,
      direction: rule.direction,
      part: rule.part,
      match: rule.match,
      replace: rule.replace,
    })
  }
  return { ok: true, rules }
}

const patternCache = new Map<string, RegExp | null>()

function compiledPattern(match: string): RegExp | null {
  const cached = patternCache.get(match)
  if (cached !== undefined) return cached
  let pattern: RegExp | null
  try {
    // m を付けるので、^ と $ は行頭と行末に当たる(ヘッダの 1 行を狙いやすい)。
    pattern = new RegExp(match, 'gm')
  } catch {
    pattern = null
  }
  if (patternCache.size >= 256) patternCache.clear()
  patternCache.set(match, pattern)
  return pattern
}

function replacePart(value: string, rule: MatchReplaceRule, regex: RegexRunner): string {
  const pattern = compiledPattern(rule.match)
  if (!pattern) return value
  return regex.replace(pattern, value, rule.replace, { kind: 'replace', pattern: rule.match })
}
