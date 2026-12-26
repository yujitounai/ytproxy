export function prettyText(text: string): string {
  const splitAt = text.indexOf('\n\n')
  if (splitAt < 0) return text
  const body = text.slice(splitAt + 2)
  try {
    return `${text.slice(0, splitAt)}\n\n${JSON.stringify(JSON.parse(body), null, 2)}`
  } catch {
    return text
  }
}

export function hexText(text: string): string {
  return hexBytes(new TextEncoder().encode(text))
}

export function hexBytes(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  const lines: string[] = []
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const slice = bytes.slice(offset, offset + 16)
    const hex = [...slice].map((byte) => byte.toString(16).padStart(2, '0')).join(' ')
    const ascii = [...slice].map((byte) => (byte >= 32 && byte < 127 ? String.fromCharCode(byte) : '.')).join('')
    lines.push(`${offset.toString(16).padStart(8, '0')}  ${hex.padEnd(47, ' ')}  ${ascii}`)
  }
  return lines.join('\n')
}
