export type HeaderField = { name: string; value: string }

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
