// 接続先のオリジンに、実際に送ったリクエスト行のパスとクエリを足す。Copy URL がこの文字列を使う。
export function requestUrl(base: URL, requestText: string): string {
  const line = requestText.split('\n', 1)[0]?.trim() ?? ''
  const first = line.indexOf(' ')
  const last = line.lastIndexOf(' ')
  if (first <= 0 || last <= first) return base.toString()
  const target = line.slice(first + 1, last)
  if (!target || target === '*') return base.toString()
  if (target.startsWith('http://') || target.startsWith('https://')) return target
  const path = target.startsWith('/') ? target : `/${target}`
  return `${base.protocol}//${base.host}${path}`
}
