import type { CertificateAuthority } from './certs.js'
import { startProxy, type ProxyController } from './server.js'
import type { RepeatResult } from '../shared/types.js'

type ParentPort = {
  on(event: 'message', listener: (event: { data?: unknown } | unknown) => void): void
  postMessage(message: unknown): void
}

type Inbound =
  | { type: 'start'; port?: number; ca: CertificateAuthority; rejectUnauthorized?: boolean }
  | { type: 'intercept'; requests: boolean; responses: boolean }
  | { type: 'decide'; id: number; direction: 'request' | 'response'; action: 'forward' | 'drop'; text?: string }
  | { type: 'release'; token: number; overrides?: Array<{ id: number; direction: 'request' | 'response'; text?: string }> }
  | { type: 'repeat'; token: number; url: string; requestText: string }
  | { type: 'close' }

const parent = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort
let proxy: ProxyController | null = null

parent?.on('message', (event) => {
  const data = event && typeof event === 'object' && 'data' in event ? event.data : event
  void handle(data as Inbound)
})

async function handle(message: Inbound): Promise<void> {
  try {
    if (message.type === 'start') {
      proxy = await startProxy({
        port: message.port ?? 8080,
        ca: message.ca,
        rejectUnauthorized: message.rejectUnauthorized !== false,
      })
      proxy.on((event) => parent?.postMessage(event))
      parent?.postMessage({ type: 'ready', port: proxy.port })
      return
    }
    if (!proxy) return
    if (message.type === 'intercept') proxy.setIntercept({ requests: message.requests, responses: message.responses })
    if (message.type === 'decide') proxy.decide(message.id, message.direction, message.action, message.text)
    if (message.type === 'release') {
      const keys = proxy.release(message.overrides)
      parent?.postMessage({ type: 'released', token: message.token, keys })
    }
    if (message.type === 'repeat') {
      const result: RepeatResult = await proxy.repeat({ url: message.url, requestText: message.requestText })
      parent?.postMessage({ type: 'repeat-result', token: message.token, result })
    }
    if (message.type === 'close') await proxy.close()
  } catch (error) {
    parent?.postMessage({ type: 'fatal', message: error instanceof Error ? error.message : 'proxy failed' })
  }
}
