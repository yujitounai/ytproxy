import { accessSync, constants, lstatSync, statSync } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { loadCertificateAuthority } from '../main/ca.js'
import { LOG_FILE_LIMIT as FILE_LIMIT, readProxyLogData } from '../main/log-file.js'
import { readSettings } from '../main/settings-file.js'
import { startProxy, type ProxyController } from '../proxy/server.js'
import { DEFAULT_SETTINGS, isLoopbackAddress, normalizeSettings } from '../shared/settings.js'
import type { ExchangeDetail } from '../shared/types.js'
import { appendableLog, openLogAppender, type LogAppender } from './log-append.js'
import { LogError } from './log-summary.js'

export type ListenInput = {
  logPath: string
  host?: string
  port?: number
  insecure: boolean
  allowRemote: boolean
  caDir?: string
}

export type ListenReady = {
  host: string
  port: number
  log: string
  caCert: string
}

export function ytProxyDataDir(): string {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'ytProxy')
  if (process.platform === 'win32') return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'ytProxy')
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'ytProxy')
}

export async function listenAndRecord(
  input: ListenInput,
  control: { signal?: AbortSignal; onReady: (ready: ListenReady) => void },
): Promise<void> {
  const caDir = input.caDir ?? ytProxyDataDir()
  const saved = readSettings(join(caDir, 'settings.json'))
  const bind = bindAddress(input.host ?? saved.host, input.port ?? saved.port)
  if (!isLoopbackAddress(bind.host) && !input.allowRemote) {
    throw new LogError('REMOTE_BIND', 'ループバック以外で待つときは --allow-remote が必要です')
  }

  appendableLog(input.logPath)

  const lockPath = input.logPath + '.lock'
  const lock = await open(lockPath, 'wx', 0o600).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'EEXIST') throw new LogError('LOG_BUSY', `ログが使用中です。待受を始めていません。異常終了の跡なら ${lockPath} を消してください`)
    throw new LogError('LOG_WRITE_FAILED', 'ログの保存先を確保できません。待受を始めていません')
  })

  let proxy: ProxyController | null = null
  let appender: LogAppender | null = null
  const stop = new AbortController()
  const onStop = () => stop.abort()
  control.signal?.addEventListener('abort', onStop)
  process.on('SIGINT', onStop)
  process.on('SIGTERM', onStop)
  try {
    if (control.signal?.aborted) return
    ensureWritable(input.logPath)
    const existing = await readLog(input.logPath)
    const startId = nextId(existing?.items ?? [])
    if (!Number.isSafeInteger(startId)) throw new LogError('INVALID_ID', '履歴IDの上限に達しました')
    try {
      appender = await openLogAppender(input.logPath, existing?.items ?? [])
    } catch {
      throw new LogError('LOG_WRITE_FAILED', 'ログに書き込めません。待受を始めていません')
    }
    const sink = appender

    const ca = await loadCertificateAuthority(caDir)
    try {
      proxy = await startProxy({
        host: bind.host,
        port: bind.port,
        ca,
        rejectUnauthorized: input.insecure ? false : saved.verifyUpstream,
        startId,
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'bind failed'
      throw new LogError('BIND_FAILED', `待受を開始できませんでした (${detail})`)
    }
    // Intercept は画面が無いと止められないので、記録中は流したままにする。
    proxy.setTools({ scope: saved.scope, rules: saved.rules })

    let chain = Promise.resolve()
    let writeError: LogError | null = null
    let full = false
    proxy.on((event) => {
      if (event.type === 'rule-stopped') {
        console.error(`Match & Replace の正規表現「${event.rule.pattern}」に時間がかかりすぎるため、このルールを止めました。通信は置換せずに流します`)
        return
      }
      if (event.type !== 'exchange') return
      const detail = event.detail
      // 1 件ずつ足す。書き込みが遅れても順序は保つ。
      chain = chain.then(async () => {
        if (writeError || full) return
        try {
          if ((await sink.append(detail)) === 'full') {
            full = true
            console.error('ログが 64 MiB に達したため、以降は記録しません。プロキシは動いたままです')
          }
        } catch {
          writeError = new LogError('LOG_WRITE_FAILED', '通信をログへ保存できませんでした')
          stop.abort()
        }
      })
    })

    control.onReady({
      host: bind.host,
      port: proxy.port,
      log: input.logPath,
      caCert: join(caDir, 'ca-cert.pem'),
    })

    await waitForStop(stop.signal)
    await proxy.close()
    proxy = null
    await chain
    if (writeError) throw writeError
  } finally {
    control.signal?.removeEventListener('abort', onStop)
    process.off('SIGINT', onStop)
    process.off('SIGTERM', onStop)
    if (proxy) await proxy.close().catch(() => {})
    if (appender) await appender.close().catch(() => console.error('ログを閉じられませんでした'))
    const cleanup = await Promise.allSettled([lock.close(), rm(lockPath)])
    if (cleanup.some((result) => result.status === 'rejected')) console.error('ログのロック解除に失敗しました')
  }
}

function bindAddress(host: string, port: number): { host: string; port: number } {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new LogError('INVALID_ARGUMENT', 'ポートは 0 から 65535 の整数です')
  // 設定の検証は 1 以上なので、空きポート指定の 0 だけ別に通す。
  const checked = normalizeSettings({ ...DEFAULT_SETTINGS, host, port: port === 0 ? 1 : port })
  if (!checked.ok) throw new LogError('INVALID_ARGUMENT', checked.error)
  return { host: checked.settings.host, port }
}

function ensureWritable(filePath: string): void {
  try {
    const targetFile = lstatSync(filePath, { throwIfNoEntry: false })
    if (!targetFile) return
    if (!targetFile.isFile()) throw new Error()
    accessSync(filePath, constants.W_OK)
  } catch {
    throw new LogError('LOG_WRITE_FAILED', 'ログに書き込めません。待受を始めていません')
  }
}

async function readLog(filePath: string): Promise<{ savedAt: string | null; items: ExchangeDetail[] } | null> {
  const stat = statSync(filePath, { throwIfNoEntry: false })
  if (!stat || (stat.isFile() && stat.size === 0)) return null
  if (!stat.isFile()) throw new LogError('INVALID_FILE', '通常ファイルを指定してください')
  if (stat.size > FILE_LIMIT) throw new LogError('FILE_TOO_LARGE', '64 MiB を超えるログは対象外です')
  const data = await readProxyLogData(filePath)
  const ids = new Set<number>()
  for (const item of data.items) {
    if (!Number.isSafeInteger(item.id) || item.id < 1 || ids.has(item.id)) throw new LogError('INVALID_ID', '履歴IDが不正または重複しています')
    ids.add(item.id)
  }
  return data
}

function nextId(items: ExchangeDetail[]): number {
  const max = items.reduce((highest, item) => Math.max(highest, item.id), 0)
  return max + 1
}

function waitForStop(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
}
