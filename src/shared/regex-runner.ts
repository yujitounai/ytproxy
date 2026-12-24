// 利用者が設定に書いた正規表現。どのルールを止めたかを知らせるときに使う。
export type SlowRule = { kind: 'scope' | 'replace'; pattern: string }

export type RegexRunner = {
  test(pattern: RegExp, value: string, rule: SlowRule): boolean
  replace(pattern: RegExp, value: string, replacement: string, rule: SlowRule): string
}

// 時間の制限なし。通信を扱う所では src/proxy/regex-guard.ts を使う。
export const PLAIN_REGEX: RegexRunner = {
  test: (pattern, value) => pattern.test(value),
  replace: (pattern, value, replacement) => value.replace(pattern, replacement),
}
