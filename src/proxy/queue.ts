import type { Readable } from 'node:stream'

const HIGH_WATER = 1024 * 1024
const LOW_WATER = 256 * 1024

export class ByteQueue {
  private buf: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  private ended = false
  private paused = false
  private failure: Error | null = null
  private waiters: Array<() => void> = []
  private readonly onData = (chunk: Buffer | string) => {
    const next = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    this.buf = this.buf.length === 0 ? next : Buffer.concat([this.buf, next])
    if (!this.paused && this.buf.length > HIGH_WATER) {
      this.paused = true
      this.source.pause()
    }
    this.wake()
  }
  private readonly onFinished = () => {
    if (this.ended) return
    this.ended = true
    this.wake()
  }
  private readonly onError = (error: Error) => {
    this.failure = error instanceof Error ? error : new Error('socket error')
    this.onFinished()
  }

  constructor(private readonly source: Readable) {
    source.on('data', this.onData)
    source.on('end', this.onFinished)
    source.on('close', this.onFinished)
    source.on('error', this.onError)
  }

  unread(chunk: Buffer): void {
    if (chunk.length === 0) return
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([chunk, this.buf])
  }

  detach(): Buffer {
    this.source.off('data', this.onData)
    this.source.off('end', this.onFinished)
    this.source.off('close', this.onFinished)
    this.source.off('error', this.onError)
    if (this.source.listenerCount('error') === 0) this.source.on('error', () => {})
    this.source.pause()
    const rest = this.buf
    this.buf = Buffer.alloc(0)
    this.ended = true
    this.wake()
    return rest
  }

  private wake(): void {
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter()
  }

  private async wait(): Promise<void> {
    if (this.ended) return
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve)
    })
  }

  private consume(size: number): Buffer {
    const out = Buffer.from(this.buf.subarray(0, size))
    this.buf = Buffer.from(this.buf.subarray(size))
    if (this.paused && this.buf.length < LOW_WATER) {
      this.paused = false
      this.source.resume()
    }
    return out
  }

  async readHeaderBlock(max = 256 * 1024): Promise<Buffer> {
    const separator = Buffer.from('\r\n\r\n')
    for (;;) {
      const index = this.buf.indexOf(separator)
      if (index !== -1) {
        if (index > max) throw new Error('headers too large')
        const head = this.consume(index)
        this.consume(4)
        return head
      }
      if (this.buf.length > max) throw new Error('headers too large')
      if (this.ended) this.failIfEnded()
      await this.wait()
    }
  }

  async readLine(max = 64 * 1024): Promise<Buffer> {
    const separator = Buffer.from('\r\n')
    for (;;) {
      const index = this.buf.indexOf(separator)
      if (index !== -1) {
        if (index > max) throw new Error('line too long')
        const line = this.consume(index)
        this.consume(2)
        return line
      }
      if (this.buf.length > max) throw new Error('line too long')
      if (this.ended) this.failIfEnded()
      await this.wait()
    }
  }

  async readExact(size: number): Promise<Buffer> {
    if (size === 0) return Buffer.alloc(0)
    for (;;) {
      if (this.buf.length >= size) return this.consume(size)
      if (this.ended) this.failIfEnded()
      await this.wait()
    }
  }

  async readSome(max: number): Promise<Buffer | null> {
    for (;;) {
      if (this.buf.length > 0) return this.consume(Math.min(max, this.buf.length))
      if (this.ended) {
        if (this.failure) throw this.failure
        return null
      }
      await this.wait()
    }
  }

  private failIfEnded(): never {
    throw this.failure ?? new Error('unexpected EOF')
  }
}
