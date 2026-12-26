export type HeaderField = { name: string; value: string }

// 編集欄に出せない本文の代わりに入る説明。http.ts の decodeForDisplay が作る。
const BODY_NOTE = /^\[(?:binary body, \d+ bytes|body truncated — [^\n]*|unsupported content-encoding: [^\n]*|\S+ body expands beyond [^\n]*|failed to decode \S+ body|body is \d+ bytes and was not loaded into the editor)\]$/

export function hiddenBody(bodyText: string): boolean {
  return BODY_NOTE.test(bodyText)
}

// 編集欄の文字列を、開始行、ヘッダ、本文に分ける。
export function splitEditorMessage(text: string): { startLine: string; headers: HeaderField[]; bodyText: string } {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const splitAt = normalized.indexOf('\n\n')
  const head = splitAt === -1 ? normalized : normalized.slice(0, splitAt)
  const bodyText = splitAt === -1 ? '' : normalized.slice(splitAt + 2)
  const lines = head.split('\n')
  const startLine = lines[0] ?? ''
  const headers: HeaderField[] = []
  for (const line of lines.slice(1)) {
    if (!line) continue
    if (line.startsWith(' ') || line.startsWith('\t')) {
      const previous = headers[headers.length - 1]
      if (previous) previous.value += ' ' + line.trim()
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim()
    let value = line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (name) headers.push({ name, value })
  }
  return { startLine, headers, bodyText }
}
