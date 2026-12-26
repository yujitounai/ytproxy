import type { MatchReplaceRule } from '../shared/match-replace.js'
import type { ScopeSettings } from '../shared/scope.js'
import type { SendGroupItem, SendGroupMode, SendGroupResponse } from '../shared/group-send.js'
import type { RepeatResult, RepeatSource } from '../shared/types.js'
import type { CertificateAuthority } from './certs.js'
import { startProxy, type ProxyController } from './server.js'

type ParentPort = {
  on(event: 'message', listener: (event: { data?: unknown } | unknown) => void): void
  postMessage(message: unknown): void
}

type Inbound =
  | { type: 'start'; host?: string; port?: number; ca: CertificateAuthority; rejectUnauthorized?: boolean; startId?: number; historyGeneration?: number }
  | { type: 'rebind'; host: string; port: number; rejectUnauthorized: boolean }
  | { type: 'intercept'; requests: boolean; responses: boolean }
  | { type: 'tools'; scope: ScopeSettings; rules: MatchReplaceRule[] }
  | { type: 'decide'; id: number; direction: 'request' | 'response'; action: 'forward' | 'drop'; text?: string }
  | { type: 'release'; token: number; overrides?: Array<{ id: number; direction: 'request' | 'response'; text?: string }> }
  | { type: 'repeat'; token: number; url: string; requestText: string; source?: RepeatSource }
  | { type: 'group-send'; token: number; mode: SendGroupMode; items: SendGroupItem[] }
  | { type: 'close' }
  | { type: 'retire-history'; generation: number; next: number }

const parent = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort
let proxy: ProxyController | null = null
let ca: CertificateAuthority | null = null
let carriedId = 1
let carriedGeneration = 1
let current = { host: '127.0.0.1', port: 8080, rejectUnauthorized: true }

parent?.on('message', (event) => {
  const data = event && typeof event === 'object' && 'data' in event ? event.data : event
  void handle(data as Inbound)
})

async function handle(message: Inbound): Promise<void> {
  try {
    if (message.type === 'retire-history') {
      if (Number.isInteger(message.next) && message.next > carriedId) carriedId = message.next
      proxy?.advanceId(message.next)
      if (Number.isInteger(message.generation) && message.generation > carriedGeneration) carriedGeneration = message.generation
      proxy?.retireHistory(carriedGeneration)
      parent?.postMessage({ type: 'history-retired', generation: carriedGeneration })
      return
    }
    if (message.type === 'start') {
      ca = message.ca
      const startId = message.startId
      if (typeof startId === 'number' && Number.isInteger(startId) && startId > carriedId) carriedId = startId
      const generation = message.historyGeneration
      if (typeof generation === 'number' && Number.isInteger(generation) && generation > carriedGeneration) carriedGeneration = generation
      await bind(
        {
          host: message.host ?? '127.0.0.1',
          port: message.port ?? 8080,
          rejectUnauthorized: message.rejectUnauthorized !== false,
        },
        false,
      )
      return
    }
    if (message.type === 'rebind') {
      if (!ca) return
      await bind(
        { host: message.host, port: message.port, rejectUnauthorized: message.rejectUnauthorized },
        true,
      )
      return
    }
    if (!proxy) return
    if (message.type === 'intercept') proxy.setIntercept({ requests: message.requests, responses: message.responses })
    if (message.type === 'tools' && message.scope && Array.isArray(message.rules)) {
      proxy.setTools({ scope: message.scope, rules: message.rules })
    }
    if (message.type === 'decide') proxy.decide(message.id, message.direction, message.action, message.text)
    if (message.type === 'release') {
      const keys = proxy.release(message.overrides)
      parent?.postMessage({ type: 'released', token: message.token, keys })
    }
    if (message.type === 'repeat') {
      let result: RepeatResult
      try {
        result = await proxy.repeat({ url: message.url, requestText: message.requestText, source: message.source })
      } catch (error) {
        // 送信側の失敗でプロキシ全体を fatal にせず、呼び出し元へエラーとして返す。
        result = {
          ok: false,
          protocol: '',
          status: null,
          responseText: '',
          error: error instanceof Error ? error.message : 'repeat failed',
          durationMs: 0,
        }
      }
      parent?.postMessage({ type: 'repeat-result', token: message.token, result })
    }
    if (message.type === 'group-send') {
      let result: SendGroupResponse
      try {
        result = await proxy.sendGroup({ mode: message.mode, items: message.items })
      } catch (error) {
        result = { ok: false, error: error instanceof Error ? error.message : 'group send failed', results: [] }
      }
      parent?.postMessage({ type: 'group-result', token: message.token, result })
    }
    if (message.type === 'close') await proxy.close()
  } catch (error) {
    parent?.postMessage({ type: 'fatal', message: error instanceof Error ? error.message : 'proxy failed' })
  }
}

async function bind(next: { host: string; port: number; rejectUnauthorized: boolean }, restore: boolean): Promise<void> {
  if (!ca) return
  if (proxy) {
    // 待受を作り直しても ID を 1 に戻さない。履歴の上書きや傍受キーの衝突を防ぐ。
    carriedId = Math.max(carriedId, proxy.nextId())
    await proxy.close()
    proxy = null
  }
  try {
    proxy = await startProxy({ ...next, ca, startId: carriedId, historyGeneration: carriedGeneration })
    proxy.advanceId(carriedId)
    proxy.retireHistory(carriedGeneration)
    proxy.on((event) => parent?.postMessage(event))
    current = next
    parent?.postMessage({ type: 'ready', port: proxy.port, host: next.host, restored: false })
  } catch (error) {
    if (!restore) throw error
    proxy = await startProxy({ ...current, ca, startId: carriedId, historyGeneration: carriedGeneration })
    proxy.advanceId(carriedId)
    proxy.retireHistory(carriedGeneration)
    proxy.on((event) => parent?.postMessage(event))
    const detail = error instanceof Error ? error.message : 'bind failed'
    parent?.postMessage({
      type: 'ready',
      port: proxy.port,
      host: current.host,
      restored: true,
      message: `待受を変更できませんでした (${detail})。以前の待受を続けます。`,
    })
  }
}
