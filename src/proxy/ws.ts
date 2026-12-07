import { constants, inflateRawSync } from 'node:zlib'
import type { WebSocketBody } from '../shared/types.js'

// 表示用。これを超えてもフレーム自体は切らずに中継する。
export const WS_TEXT_LIMIT = 64 * 1024
const MAX_PAYLOAD = 16 * 1024 * 1024
// 展開後の上限。圧縮爆弾でメモリを使い切らないようにする。
const INFLATE_LIMIT = 4 * 1024 * 1024
const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff])

type Payload = {
  fin: boolean
  rsv1: boolean
  opcode: number
  mask: Buffer | null
  remaining: number
  index: number
  chunks: Buffer[]
  kept: number
  truncated: boolean
  declared: number
}

type OpenMessage = {
  opcode: number
  compressed: boolean
  chunks: Buffer[]
  length: number
  kept: number
  truncated: boolean
}

export function createFrameParser(onFrame: (frame: WebSocketBody) => void): { push(chunk: Buffer): void } {
  let header = Buffer.alloc(0)
  let payload: Payload | null = null
  let open: OpenMessage | null = null
  let dead = false

  const emitData = (message: OpenMessage) => {
    const joined = Buffer.concat(message.chunks)
    const over = joined.length > WS_TEXT_LIMIT
    onFrame(presentData(message.opcode, over ? joined.subarray(0, WS_TEXT_LIMIT) : joined, message.length, message.truncated || over, message.compressed))
  }

  const finish = (frame: Payload) => {
    const opcode = frame.opcode
    if (opcode === 8 || opcode === 9 || opcode === 10) {
      onFrame(presentControl(opcode, Buffer.concat(frame.chunks), frame.declared, frame.truncated))
      return
    }
    if (opcode !== 0 && opcode !== 1 && opcode !== 2) {
      onFrame({ kind: 'binary', text: `[opcode ${opcode}, ${frame.declared} bytes]`, length: frame.declared, truncated: frame.truncated })
      return
    }
    if (opcode === 0) {
      if (!open) return
      // 断片の合計も表示上限で止める。fin が来ない巨大メッセージでメモリを増やさない。
      for (const piece of frame.chunks) {
        const room = WS_TEXT_LIMIT - open.kept
        if (room <= 0) {
          open.truncated = true
          break
        }
        const kept = piece.length > room ? piece.subarray(0, room) : piece
        open.chunks.push(kept)
        open.kept += kept.length
        if (kept.length < piece.length) open.truncated = true
      }
      open.length += frame.declared
      open.truncated = open.truncated || frame.truncated
      if (frame.fin) {
        const done = open
        open = null
        emitData(done)
      }
      return
    }
    if (open) {
      const done = open
      open = null
      done.truncated = true
      emitData(done)
    }
    if (!frame.fin) {
      open = {
        opcode,
        compressed: frame.rsv1,
        chunks: [...frame.chunks],
        length: frame.declared,
        kept: frame.chunks.reduce((sum, piece) => sum + piece.length, 0),
        truncated: frame.truncated,
      }
      return
    }
    onFrame(presentData(opcode, Buffer.concat(frame.chunks), frame.declared, frame.truncated, frame.rsv1))
  }

  return {
    push(chunk) {
      if (dead || chunk.length === 0) return
      let offset = 0
      while (offset < chunk.length) {
        if (payload) {
          const take = Math.min(payload.remaining, chunk.length - offset)
          absorb(payload, chunk.subarray(offset, offset + take))
          offset += take
          if (payload.remaining === 0) {
            const done = payload
            payload = null
            finish(done)
          }
          continue
        }
        const need = header.length < 2 ? 2 - header.length : headerSize(header) - header.length
        const take = Math.min(Math.max(need, 0), chunk.length - offset)
        if (take === 0) {
          dead = true
          return
        }
        header = Buffer.concat([header, chunk.subarray(offset, offset + take)])
        offset += take
        if (header.length < 2 || header.length < headerSize(header)) {
          if (offset >= chunk.length) return
          continue
        }
        const started = startPayload(header)
        header = Buffer.alloc(0)
        if (!started) {
          dead = true
          return
        }
        if (started.remaining === 0) finish(started)
        else payload = started
      }
    },
  }
}

export type RelaySide = {
  write(chunk: Buffer): boolean
  end(): unknown
  pause(): unknown
  resume(): unknown
  destroy(): unknown
  on(event: 'data', listener: (chunk: Buffer | Uint8Array | string) => void): unknown
  on(event: 'drain', listener: () => void): unknown
  on(event: 'end', listener: () => void): unknown
  on(event: 'close', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

// 受け取ったバイト列はそのまま反対側へ書く。表示用のマスク解除はコピーに対して行う。
export function relayWebSocket(
  client: RelaySide,
  server: RelaySide,
  onMessage: (direction: 'client' | 'server', frame: WebSocketBody) => void,
  pending?: { client?: Buffer; server?: Buffer },
): Promise<void> {
  const clientParser = createFrameParser((frame) => onMessage('client', frame))
  const serverParser = createFrameParser((frame) => onMessage('server', frame))
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve()
    }
    const stop = (side: RelaySide) => {
      try {
        side.destroy()
      } catch {
        // すでに閉じているソケットを壊しても、中継は終わらせる。
      }
    }
    const pipe = (from: RelaySide, to: RelaySide, parser: ReturnType<typeof createFrameParser>) => {
      from.on('data', (chunk) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        safePush(parser, bytes)
        try {
          if (!to.write(bytes)) from.pause()
        } catch {
          stop(from)
          stop(to)
          finish()
        }
      })
      to.on('drain', () => {
        try {
          from.resume()
        } catch {
          finish()
        }
      })
      from.on('end', () => {
        try {
          to.end()
        } catch {
          stop(to)
        }
      })
    }
    pipe(client, server, clientParser)
    pipe(server, client, serverParser)
    client.on('error', () => {
      stop(server)
      finish()
    })
    server.on('error', () => {
      stop(client)
      finish()
    })
    client.on('close', () => {
      stop(server)
      finish()
    })
    server.on('close', () => {
      stop(client)
      finish()
    })
    const clientBlocked = forwardPending(pending?.client, clientParser, server)
    const serverBlocked = forwardPending(pending?.server, serverParser, client)
    if (!clientBlocked) safeResume(client)
    if (!serverBlocked) safeResume(server)
  })
}

function forwardPending(bytes: Buffer | undefined, parser: { push(chunk: Buffer): void }, destination: RelaySide): boolean {
  if (!bytes?.length) return false
  safePush(parser, bytes)
  try {
    return !destination.write(bytes)
  } catch {
    return true
  }
}

// 表示用の解析が失敗しても、中継そのものは止めない。
function safePush(parser: { push(chunk: Buffer): void }, bytes: Buffer): void {
  try {
    parser.push(bytes)
  } catch {
    // 解析できないフレームは表示だけ諦める。
  }
}

function safeResume(side: RelaySide): void {
  try {
    side.resume()
  } catch {
    // 閉じた直後の resume は無視する。
  }
}

function headerSize(header: Buffer): number {
  let size = 2
  const len = header[1] & 0x7f
  if (len === 126) size += 2
  else if (len === 127) size += 8
  if ((header[1] & 0x80) !== 0) size += 4
  return size
}

function startPayload(header: Buffer): Payload | null {
  const fin = (header[0] & 0x80) !== 0
  const rsv1 = (header[0] & 0x40) !== 0
  const opcode = header[0] & 0x0f
  const masked = (header[1] & 0x80) !== 0
  let length = header[1] & 0x7f
  let cursor = 2
  if (length === 126) {
    length = header.readUInt16BE(cursor)
    cursor += 2
  } else if (length === 127) {
    const high = header.readUInt32BE(cursor)
    const low = header.readUInt32BE(cursor + 4)
    cursor += 8
    if (high !== 0 || low > MAX_PAYLOAD) return null
    length = low
  }
  const mask = masked ? Buffer.from(header.subarray(cursor, cursor + 4)) : null
  return {
    fin,
    rsv1,
    opcode,
    mask,
    remaining: length,
    index: 0,
    chunks: [],
    kept: 0,
    truncated: false,
    declared: length,
  }
}

function absorb(mode: Payload, slice: Buffer): void {
  const start = mode.index
  mode.index += slice.length
  mode.remaining -= slice.length
  if (mode.kept >= WS_TEXT_LIMIT) {
    mode.truncated = true
    return
  }
  const room = WS_TEXT_LIMIT - mode.kept
  const piece = Buffer.from(slice.subarray(0, Math.min(room, slice.length)))
  if (mode.mask) {
    for (let index = 0; index < piece.length; index += 1) piece[index] ^= mode.mask[(start + index) % 4]
  }
  mode.chunks.push(piece)
  mode.kept += piece.length
  if (slice.length > piece.length) mode.truncated = true
}

function presentData(opcode: number, payload: Buffer, wireLength: number, truncated: boolean, compressed: boolean): WebSocketBody {
  if (compressed) {
    if (truncated) return { kind: opcode === 2 ? 'binary' : 'text', text: `[compressed ${wireLength} bytes]`, length: wireLength, truncated: true }
    const inflated = inflateMessage(payload)
    if (!inflated) return { kind: opcode === 2 ? 'binary' : 'text', text: `[compressed ${wireLength} bytes]`, length: wireLength, truncated: false }
    const cut = inflated.length > WS_TEXT_LIMIT
    const bytes = cut ? inflated.subarray(0, WS_TEXT_LIMIT) : inflated
    return opcode === 2 ? binaryBody(bytes, inflated.length, cut) : { kind: 'text', text: bytes.toString('utf8'), length: inflated.length, truncated: cut }
  }
  if (opcode === 2) return binaryBody(payload, wireLength, truncated)
  return { kind: 'text', text: payload.toString('utf8'), length: wireLength, truncated }
}

function binaryBody(bytes: Buffer, length: number, truncated: boolean): WebSocketBody {
  const hex = bytes.subarray(0, 24).toString('hex')
  return { kind: 'binary', text: hex ? `[binary ${length} bytes] ${hex}` : `[binary ${length} bytes]`, length, truncated }
}

function presentControl(opcode: number, bytes: Buffer, length: number, truncated: boolean): WebSocketBody {
  if (opcode === 8) {
    if (bytes.length < 2) return { kind: 'close', text: 'close', length, truncated }
    const code = bytes.readUInt16BE(0)
    const reason = bytes.subarray(2).toString('utf8')
    return { kind: 'close', text: reason ? `close ${code} ${reason}` : `close ${code}`, length, truncated }
  }
  const label = opcode === 9 ? 'ping' : 'pong'
  const body = bytes.length > 0 ? ` ${bytes.toString('utf8')}` : ''
  return { kind: label, text: `${label}${body}`, length, truncated }
}

function inflateMessage(payload: Buffer): Buffer | null {
  try {
    // permessage-deflate はメッセージ末尾の空ブロックを外して送る。戻してから sync flush で解く。
    return inflateRawSync(Buffer.concat([payload, DEFLATE_TAIL]), { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: INFLATE_LIMIT })
  } catch {
    return null
  }
}
