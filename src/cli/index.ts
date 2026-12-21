import { parseArgs } from 'node:util'
import { listenAndRecord, type ListenInput } from '../core/listen.js'
import { columns, LogError, queryLog, type LogQuery } from '../core/log-summary.js'
import { LogSaveError, sendOnce, type SendOnceInput } from '../core/send-once.js'

const commands = {
  info: 'log info --file FILE',
  list: 'log list --file FILE [--method METHOD] [--status CODE] [--limit N] [--offset N] [--fields a,b]',
  show: 'log show ID --file FILE [--fields a,b]',
  stats: 'log stats --file FILE [--method METHOD] [--status CODE]',
  send: 'send --url URL --request FILE --log FILE --scope FILE [--insecure]',
  listen: 'listen --log FILE [--host IP] [--port N] [--insecure] [--allow-remote] [--ca-dir DIR]',
}
const help = { commands, fields: columns, output: 'json', defaultLimit: 20, maxLimit: 500, maxFileMiB: 64 }

function integer(value: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) throw new Error()
  return n
}

function parse(args: string[]): LogQuery | SendOnceInput | ListenInput | typeof help | 'version' {
  const { values: v, positionals: [group, action, ...rest] } = parseArgs({
    args, allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' }, 'help-json': { type: 'boolean' },
      version: { type: 'boolean' }, json: { type: 'boolean' }, insecure: { type: 'boolean' },
      file: { type: 'string' }, limit: { type: 'string' }, offset: { type: 'string' },
      fields: { type: 'string' }, method: { type: 'string' }, status: { type: 'string' },
      url: { type: 'string' }, request: { type: 'string' }, log: { type: 'string' }, scope: { type: 'string' },
      host: { type: 'string' }, port: { type: 'string' }, 'ca-dir': { type: 'string' }, 'allow-remote': { type: 'boolean' },
    },
  })
  if (v.version) return 'version'
  if (!args.length || v.help || v['help-json'] || (group === 'commands' && !action)) return help
  if (group === 'send') {
    if (action || rest.length || !v.url || !v.request || !v.log || !v.scope) throw new Error()
    if (v.file || v.limit !== undefined || v.offset !== undefined || v.fields || v.method || v.status) throw new Error()
    if (v.host || v.port !== undefined || v['ca-dir'] || v['allow-remote']) throw new Error()
    return { url: v.url, requestPath: v.request, logPath: v.log, scopePath: v.scope, insecure: v.insecure === true }
  }
  if (group === 'listen') {
    if (action || rest.length || !v.log) throw new Error()
    if (v.file || v.limit !== undefined || v.offset !== undefined || v.fields || v.method || v.status) throw new Error()
    if (v.url || v.request || v.scope) throw new Error()
    return {
      logPath: v.log,
      host: v.host,
      port: v.port === undefined ? undefined : integer(v.port, 0, 65535),
      insecure: v.insecure === true,
      allowRemote: v['allow-remote'] === true,
      caDir: v['ca-dir'],
    }
  }
  if (v.url || v.request || v.log || v.scope || v.insecure || v.host || v.port !== undefined || v['ca-dir'] || v['allow-remote']) throw new Error()
  if (group !== 'log' || !v.file || !['info', 'list', 'show', 'stats'].includes(action)) throw new Error()
  if (rest.length !== (action === 'show' ? 1 : 0)) throw new Error()
  if (action !== 'list' && (v.limit !== undefined || v.offset !== undefined)) throw new Error()
  if (action !== 'list' && action !== 'stats' && (v.method !== undefined || v.status !== undefined)) throw new Error()
  const fields = v.fields?.split(',')
  if (fields && (!['list', 'show'].includes(action) || fields.some(f => !columns.some(c => c === f)))) throw new Error()
  if (v.method !== undefined && !/^[a-z]+$/i.test(v.method)) throw new Error()
  return {
    action: action as LogQuery['action'], file: v.file, fields, method: v.method?.toUpperCase(),
    id: action === 'show' ? integer(rest[0], 1) : undefined,
    status: v.status === undefined ? undefined : integer(v.status, 100, 599),
    limit: integer(v.limit ?? '20', 1, help.maxLimit), offset: integer(v.offset ?? '0', 0),
  }
}

export type CliIo = {
  write(text: string): void
  signal?: AbortSignal
}

export async function run(args: string[], version: string, io: CliIo = { write: (text) => process.stdout.write(text) }) {
  let input: ReturnType<typeof parse>
  try {
    input = parse(args)
  } catch {
    return { exit: 2, body: { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'ytproxy --help で引数を確認してください' } } }
  }
  let listening = false
  try {
    if (input === 'version') return { exit: 0, body: { ok: true, data: { version } } }
    if ('commands' in input) return { exit: 0, body: { ok: true, data: { version, ...input } } }
    if ('requestPath' in input) {
      const sent = await sendOnce(input)
      if (sent.exit === 0) return { exit: 0, body: { ok: true, data: sent.data } }
      return { exit: 1, body: { ok: false, error: { code: 'SEND_FAILED', message: sent.data.error ?? '送信に失敗しました' }, data: sent.data } }
    }
    if ('allowRemote' in input) {
      await listenAndRecord(input, {
        signal: io.signal,
        onReady: (ready) => {
          listening = true
          io.write(JSON.stringify({ ok: true, data: ready }) + '\n')
        },
      })
      return { exit: 0, printed: true, body: { ok: true, data: {} } }
    }
    const result = await queryLog(input)
    return { exit: 0, body: { ok: true, ...result } }
  } catch (cause) {
    if (cause instanceof LogSaveError) {
      return { exit: 1, body: { ok: false, error: { code: cause.code, message: cause.message }, data: cause.data } }
    }
    const { code, message } = cause instanceof LogError ? cause : new LogError('LOG_READ_FAILED', 'ログの形式と読み取り権限を確認してください')
    // 待受開始後の失敗は、すでに出した 1 行を置き換えず標準エラーへ出す。
    if (listening) {
      console.error(message)
      return { exit: 1, printed: true, body: { ok: false, error: { code, message } } }
    }
    const exit = ['INVALID_URL', 'INVALID_SCOPE', 'INVALID_ARGUMENT', 'REMOTE_BIND', 'UNSUPPORTED_LOG'].includes(code) ? 2 : ['LOG_NOT_FOUND', 'FILE_NOT_FOUND'].includes(code) ? 3 : 1
    return { exit, body: { ok: false, error: { code, message } } }
  }
}
