import { describeRequest, parseHead, splitRequestLine } from './http.js'

const HOST = 'ytproxy'

// 他のブラウザがプロキシ経由で開く案内ページ。秘密鍵は含めない。
export function certificateResponse(head: Buffer, certPem: string): Buffer | null {
  let parsed: ReturnType<typeof parseHead>
  try {
    parsed = parseHead(head)
  } catch {
    return null
  }
  const request = splitRequestLine(parsed.startLine)
  if (request.target.startsWith('https://')) return null
  const described = describeRequest(request.target, parsed.headers, false, '', 80)
  if (described.host.toLowerCase() !== HOST) return null
  const method = request.method.toUpperCase()
  const path = new URL(described.url).pathname
  if (method !== 'GET' && method !== 'HEAD') return response(405, 'Method Not Allowed', 'text/plain; charset=utf-8', Buffer.from('GET か HEAD だけ受け取れます\n'), { Allow: 'GET, HEAD' }, method)
  if (path === '/' ) return response(200, 'OK', 'text/html; charset=utf-8', Buffer.from(PAGE), {}, method)
  if (path === '/cert') {
    return response(200, 'OK', 'application/x-x509-ca-cert', pemToDer(certPem), { 'Content-Disposition': 'attachment; filename="ytproxy-ca.cer"' }, method)
  }
  if (path === '/cert.pem') {
    const pem = certPem.endsWith('\n') ? certPem : `${certPem}\n`
    return response(200, 'OK', 'application/x-pem-file', Buffer.from(pem), { 'Content-Disposition': 'attachment; filename="ytproxy-ca.pem"' }, method)
  }
  return response(404, 'Not Found', 'text/plain; charset=utf-8', Buffer.from('http://ytproxy/ を開いてください\n'), {}, method)
}

export function pemToDer(pem: string): Buffer {
  const body = pem.replace(/-----BEGIN CERTIFICATE-----/g, '').replace(/-----END CERTIFICATE-----/g, '').replace(/\s+/g, '')
  return Buffer.from(body, 'base64')
}

function response(status: number, reason: string, type: string, body: Buffer, extra: Record<string, string>, method: string): Buffer {
  const lines = [
    `HTTP/1.1 ${status} ${reason}`,
    `Content-Type: ${type}`,
    `Content-Length: ${body.length}`,
    'Connection: close',
    'Cache-Control: no-store',
    ...Object.entries(extra).map(([name, value]) => `${name}: ${value}`),
    '',
    '',
  ]
  const head = Buffer.from(lines.join('\r\n'))
  return method === 'HEAD' ? head : Buffer.concat([head, body])
}

const PAGE = `<!DOCTYPE html>
<meta charset="utf-8">
<title>ytProxy CA</title>
<h1>ytProxy の CA 証明書</h1>
<p>このブラウザで HTTPS を見るには、CA 証明書を読み込みます。</p>
<p><a href="/cert">CA 証明書をダウンロード</a>（ytproxy-ca.cer）</p>
<p><a href="/cert.pem">PEM 形式</a>（ytproxy-ca.pem）</p>
<p>秘密鍵は配りません。OS の証明書ストアには自動では入りません。使うブラウザにだけ読み込んでください。</p>
`
