import { randomBytes } from 'node:crypto'
import { accessSync, constants, lstatSync, readFileSync, statSync } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { LOG_FILE_LIMIT as FILE_LIMIT, readProxyLogData, writeProxyLog } from '../main/log-file.js'
import { deliverRequest } from '../proxy/server.js'
import { createRegexGuard } from '../proxy/regex-guard.js'
import { normalizeScope, type ScopeSettings } from '../shared/scope.js'
import type { ExchangeDetail } from '../shared/types.js'
import { LogError } from './log-summary.js'

const REQUEST_LIMIT = 8 * 1024 * 1024

export type SendOnceInput = {
  url: string
  requestPath: string
  logPath: string
  scopePath: string
  insecure: boolean
}

export async function sendOnce(input: SendOnceInput): Promise<{ exit: 0 | 1; data: ExchangeDetail & { log: string } }> {
  const target = parseHttpUrl(input.url)
  const scope = readScope(input.scopePath)
  let slowPattern: string | null = null
  const guard = createRegexGuard((rule) => {
    slowPattern ??= rule.pattern
  })
  const allowed = guard.inScope(target.toString(), scope)
  if (!allowed && slowPattern !== null) throw new LogError('SCOPE_TIMEOUT', `Scope の正規表現「${slowPattern}」に時間がかかりすぎるため、対象か判定できません。送っていません`)
  if (!allowed) throw new LogError('OUT_OF_SCOPE', 'Scope の外なので送りません')
  const requestText = readRequest(input.requestPath)
  // 先に排他を確保する。競合した呼び出しは通信を開始しない。
  const lockPath = input.logPath + '.lock'
  const lock = await open(lockPath, 'wx', 0o600).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'EEXIST') throw new LogError('LOG_BUSY', `ログが使用中です。送信していません。異常終了の跡なら ${lockPath} を消してください`)
    throw new LogError('LOG_WRITE_FAILED', 'ログの保存先を確保できません。送信していません')
  })
  try {
    try {
      const targetFile = lstatSync(input.logPath, { throwIfNoEntry: false })
      if (targetFile) {
        if (!targetFile.isFile()) throw new Error()
        accessSync(input.logPath, constants.W_OK)
      }
    } catch {
      throw new LogError('LOG_WRITE_FAILED', 'ログに書き込めません。送信していません')
    }
    const existing = await readLog(input.logPath)
    const id = nextId(existing?.items ?? [])
    if (!Number.isSafeInteger(id)) throw new LogError('INVALID_ID', '履歴IDの上限に達しました')
    const detail = await deliverRequest({
      url: target.toString(),
      requestText,
      rejectUnauthorized: !input.insecure,
    })
    const saved = { ...detail, id }
    try {
      await appendLog(input.logPath, existing, saved)
    } catch {
      throw new LogSaveError({ ...detail, id: null, log: input.logPath, persisted: false })
    }
    return { exit: saved.error ? 1 : 0, data: { ...saved, log: input.logPath } }
  } finally {
    const cleanup = await Promise.allSettled([lock.close(), rm(lockPath)])
    if (cleanup.some(result => result.status === 'rejected')) console.error('ログのロック解除に失敗しました')
  }
}

export class LogSaveError extends LogError {
  constructor(public data: Omit<ExchangeDetail, 'id'> & { id: null; log: string; persisted: false }) {
    super('LOG_WRITE_FAILED', '送信処理後にログを保存できませんでした。自動再送しないでください')
  }
}

function parseHttpUrl(value: string): URL {
  let target: URL
  try {
    target = new URL(value)
  } catch {
    throw new LogError('INVALID_URL', 'URL が不正です')
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new LogError('INVALID_URL', 'http と https だけ送れます')
  return target
}

function readScope(filePath: string): ScopeSettings {
  const text = readTextFile(filePath, FILE_LIMIT)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new LogError('INVALID_SCOPE', 'Scope の形式が正しくありません')
  }
  const scope = normalizeScope(parsed)
  if (!scope.ok) throw new LogError('INVALID_SCOPE', scope.error)
  return scope.scope
}

function readRequest(filePath: string): string {
  return readTextFile(filePath, REQUEST_LIMIT).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function readTextFile(filePath: string, limit: number): string {
  const stat = statSync(filePath, { throwIfNoEntry: false })
  if (!stat) throw new LogError('FILE_NOT_FOUND', 'ファイルがありません')
  if (!stat.isFile()) throw new LogError('INVALID_FILE', '通常ファイルを指定してください')
  if (stat.size > limit) throw new LogError('FILE_TOO_LARGE', 'ファイルが大きすぎます')
  return readFileSync(filePath, 'utf8')
}

async function readLog(filePath: string): Promise<{ savedAt: string | null; items: ExchangeDetail[] } | null> {
  const stat = statSync(filePath, { throwIfNoEntry: false })
  if (!stat) return null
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

async function appendLog(
  filePath: string,
  existing: { savedAt: string | null; items: ExchangeDetail[] } | null,
  detail: ExchangeDetail,
): Promise<ExchangeDetail> {
  const ext = extname(filePath)
  const tmp = join(dirname(filePath), `.${basename(filePath, ext)}.${process.pid}.${randomBytes(4).toString('hex')}${ext || '.json'}`)
  try {
    await writeProxyLog(tmp, [...(existing?.items ?? []), detail], new Date().toISOString())
    if (statSync(tmp).size > FILE_LIMIT) throw new Error('ログのサイズ上限を超えました')
    await rename(tmp, filePath)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
  return detail
}
