import type { Socket } from 'node:net'

const HANDSHAKE_TIMEOUT_MS = 15_000

// CONNECT の直後に届く ClientHello から、クライアントが提示した ALPN を読む。
// ブラウザは、HTTP/2 の WebSocket に対応していない相手へは http/1.1 だけを提示する。
export function readClientHelloRecord(socket: Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('client TLS timeout'))
    }, HANDSHAKE_TIMEOUT_MS)
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const onClose = () => {
      cleanup()
      reject(new Error('client closed before TLS hello'))
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    const onData = (chunk: Buffer) => {
      chunks.push(chunk)
      const all = Buffer.concat(chunks)
      if (all.length < 5) return
      const needed = 5 + all.readUInt16BE(3)
      if (all.length < needed) return
      cleanup()
      socket.pause()
      const rest = all.subarray(needed)
      if (rest.length) socket.unshift(rest)
      resolve(Buffer.from(all.subarray(0, needed)))
    }
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
    // CONNECT を読んだ時点でソケットは止まっている。data を受け取るために流す。
    socket.resume()
  })
}

export function alpnFromClientHello(record: Buffer): string[] | null {
  if (record.length < 5 || record[0] !== 22) return null
  const handshake = record.subarray(5)
  if (handshake.length < 4 || handshake[0] !== 1) return null
  let offset = 4 + 2 + 32
  if (handshake.length < offset + 1) return null
  const sessionLength = handshake[offset]
  offset += 1 + sessionLength
  if (handshake.length < offset + 2) return null
  const cipherLength = handshake.readUInt16BE(offset)
  offset += 2 + cipherLength
  if (handshake.length < offset + 1) return null
  const compressionLength = handshake[offset]
  offset += 1 + compressionLength
  if (handshake.length < offset + 2) return null
  const extensionsLength = handshake.readUInt16BE(offset)
  offset += 2
  const extensionsEnd = Math.min(handshake.length, offset + extensionsLength)
  while (offset + 4 <= extensionsEnd) {
    const type = handshake.readUInt16BE(offset)
    const length = handshake.readUInt16BE(offset + 2)
    offset += 4
    if (offset + length > handshake.length) return null
    if (type === 16) return parseAlpnList(handshake.subarray(offset, offset + length))
    offset += length
  }
  return []
}

function parseAlpnList(data: Buffer): string[] {
  if (data.length < 2) return []
  const end = Math.min(data.length, 2 + data.readUInt16BE(0))
  const protocols: string[] = []
  let offset = 2
  while (offset < end) {
    const size = data[offset]
    offset += 1
    if (size === undefined || offset + size > end) break
    protocols.push(data.subarray(offset, offset + size).toString('ascii'))
    offset += size
  }
  return protocols
}
