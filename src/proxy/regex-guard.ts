import vm from 'node:vm'
import { PLAIN_REGEX, type RegexRunner, type SlowRule } from '../shared/regex-runner.js'
import { urlInScope, type ScopeSettings } from '../shared/scope.js'

export const REGEX_TIME_LIMIT = 300
const SCOPE_CHUNK = 500

export type RegexGuard = RegexRunner & {
  inScope(url: string, scope: ScopeSettings): boolean
  scopeVerdicts(urls: string[], scope: ScopeSettings): boolean[]
  // 設定が変わったら、止めたルールも最初から試す。
  reset(): void
}

// 制限時間を超えたら、途中で打ち切って done: false を返す。
export function createTimeLimit(limit = REGEX_TIME_LIMIT) {
  const sandbox: { run: (() => unknown) | null } = { run: null }
  const context = vm.createContext(sandbox)
  const script = new vm.Script('run()')
  return <T>(run: () => T): { done: true; value: T } | { done: false } => {
    sandbox.run = run
    try {
      return { done: true, value: script.runInContext(context, { timeout: limit }) as T }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return { done: false }
      throw error
    } finally {
      sandbox.run = null
    }
  }
}

// 正規表現は自分では止まらない。vm の制限時間で打ち切り、そのルールは設定が変わるまで使わない。
// 使い続けると、通信のたびに制限時間まで中継が止まる。
export function createRegexGuard(onSlow: (rule: SlowRule) => void, limit = REGEX_TIME_LIMIT): RegexGuard {
  const timed = createTimeLimit(limit)
  const slow = new Set<string>()
  const keyOf = (pattern: RegExp, rule: SlowRule) => `${rule.kind}\u0000${pattern.flags}\u0000${pattern.source}`

  function guarded<T>(pattern: RegExp, rule: SlowRule, fallback: T, run: () => T): T {
    const key = keyOf(pattern, rule)
    if (slow.has(key)) return fallback
    const result = timed(run)
    if (result.done) return result.value
    slow.add(key)
    onSlow(rule)
    return fallback
  }

  const runner: RegexRunner = {
    test: (pattern, value, rule) => guarded(pattern, rule, false, () => PLAIN_REGEX.test(pattern, value, rule)),
    replace: (pattern, value, replacement, rule) =>
      guarded(pattern, rule, value, () => {
        // 前回打ち切られた g 付きの正規表現でも、先頭から探す。
        pattern.lastIndex = 0
        return PLAIN_REGEX.replace(pattern, value, replacement, rule)
      }),
  }
  const skipSlow: RegexRunner = {
    ...PLAIN_REGEX,
    test: (pattern, value, rule) => !slow.has(keyOf(pattern, rule)) && PLAIN_REGEX.test(pattern, value, rule),
  }

  return {
    ...runner,
    inScope: (url, scope) => urlInScope(url, scope, runner),
    scopeVerdicts(urls, scope) {
      const verdicts: boolean[] = []
      for (let at = 0; at < urls.length; at += SCOPE_CHUNK) {
        const chunk = urls.slice(at, at + SCOPE_CHUNK)
        // ふだんはまとめて 1 回で済ませる。時間を超えたら、遅いルールを見つけるために 1 件ずつ調べ直す。
        const quick = timed(() => chunk.map((url) => urlInScope(url, scope, skipSlow)))
        verdicts.push(...(quick.done ? quick.value : chunk.map((url) => urlInScope(url, scope, runner))))
      }
      return verdicts
    },
    reset: () => slow.clear(),
  }
}
