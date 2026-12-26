import { useEffect, useRef, useState, type Dispatch, type RefObject } from 'react'
import { lastSendId, repeaterPatch, restoreRepeater } from '@shared/repeater-saved'
import type { RepeaterAction, RepeaterState } from '@shared/repeater-tabs'

const SAVE_DELAY = 400

// タブと送信を main へ書き、画面を開き直したときに戻す。
export function useRepeaterStore(state: RepeaterState, dispatch: Dispatch<RepeaterAction>, sendId: RefObject<number>): void {
  // 読み込めるまでは書かない。空の初期状態で、残っている作業を上書きしないため。
  const [ready, setReady] = useState(false)
  const latest = useRef(state)
  latest.current = state
  const saved = useRef<RepeaterState | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    let active = true
    void window.webproxy
      ?.loadRepeater()
      .then((stored) => {
        if (!active) return
        const restored = stored ? restoreRepeater(stored) : null
        if (restored) {
          sendId.current = Math.max(sendId.current, lastSendId(restored))
          dispatch({ type: 'restore', state: restored })
          // 戻した分はもう保存されている。
          saved.current = restored
        }
        setReady(true)
      })
      .catch((cause: unknown) => console.error('[repeater]', cause))
    return () => {
      active = false
    }
  }, [dispatch, sendId])

  useEffect(() => {
    if (!ready || timer.current) return
    timer.current = setTimeout(() => {
      timer.current = null
      const next = latest.current
      const patch = repeaterPatch(saved.current, next)
      if (!patch) return
      saved.current = next
      window.webproxy?.saveRepeater(patch).catch(() => {
        // 書けなかった分が抜けないように、次は全部を書く。
        saved.current = null
      })
    }, SAVE_DELAY)
  }, [ready, state])

  useEffect(() => {
    if (!ready) return
    const flush = () => {
      const patch = repeaterPatch(saved.current, latest.current)
      if (patch) window.webproxy?.flushRepeater(patch)
      saved.current = latest.current
    }
    window.addEventListener('beforeunload', flush)
    return () => window.removeEventListener('beforeunload', flush)
  }, [ready])
}
