import type { SlowRule } from '@shared/regex-runner'
import type { ScopeSettings } from '@shared/scope'
import type { HistorySummary } from '@shared/types'
import { useCallback, useEffect, useRef, useState } from 'react'

// 画面で Scope の正規表現を動かすと、遅い式で画面が固まる。判定は時間の制限がある main に頼む。
export function useScopeCheck(history: HistorySummary[], scope: ScopeSettings, slowRules: SlowRule[], active: boolean): (url: string) => boolean {
  const key = JSON.stringify([scope, slowRules])
  const [known, setKnown] = useState<{ key: string; urls: Map<string, boolean> }>({ key: '', urls: new Map() })
  const asked = useRef<{ key: string; urls: Set<string> }>({ key: '', urls: new Set() })
  const needed = active && scope.enabled

  useEffect(() => {
    const check = window.webproxy?.checkScope
    if (!needed || !check) return
    if (asked.current.key !== key) asked.current = { key, urls: new Set() }
    const batch = asked.current
    const missing = [...new Set(history.map((item) => item.url))].filter((url) => !batch.urls.has(url))
    if (missing.length === 0) return
    for (const url of missing) batch.urls.add(url)
    void check(missing)
      .then((verdicts) => {
        // 待っている間に Scope が変わっていたら、古い答えは使わない。
        if (asked.current !== batch) return
        setKnown((current) => {
          const urls = new Map(current.key === key ? current.urls : [])
          missing.forEach((url, index) => urls.set(url, verdicts[index] === true))
          return { key, urls }
        })
      })
      .catch(() => {
        for (const url of missing) batch.urls.delete(url)
      })
  }, [history, needed, key])

  return useCallback((url: string) => !scope.enabled || (known.key === key && known.urls.get(url) === true), [scope.enabled, known, key])
}
