import { extractValue } from '@shared/intruder-results'

// 正規表現は途中で止められない。画面とは別のスレッドで動かし、遅いときはこのスレッドごと捨てる。
let pattern: RegExp | null = null

self.onmessage = (event: MessageEvent<{ pattern: string } | { text: string }>) => {
  if ('pattern' in event.data) {
    pattern = new RegExp(event.data.pattern, 'm')
    self.postMessage({ ready: true })
    return
  }
  self.postMessage({ value: pattern ? extractValue(pattern, event.data.text) : null })
}
