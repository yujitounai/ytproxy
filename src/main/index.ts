import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, utilityProcess, type UtilityProcess } from 'electron'
import { loadCertificateAuthority } from './ca.js'
import { addWindowsUserPath, installPackagedCli, readCliChoice, readMacPathFiles, writeCliChoice } from './cli-command.js'
import { readProxyLog, writeProxyLog } from './log-file.js'
import { readSettings, writeSettings } from './settings-file.js'
import type { SessionLog } from './session-log.js'
import { openWorkspace, type Workspace } from './workspace.js'
import { createBrowser } from './browser.js'
import { createPassiveWatch } from '../features/passive-scan/watch.js'
import type { SlowRule } from '../shared/regex-runner.js'
import { createRegexGuard } from '../proxy/regex-guard.js'
import type { IntruderPatch } from '../shared/intruder-saved.js'
import type { RepeaterPatch } from '../shared/repeater-saved.js'
import { DEFAULT_SETTINGS, isLoopbackAddress, normalizeSettings, proxyRule, type ProxySettings } from '../shared/settings.js'
import type { SendGroupResponse } from '../shared/group-send.js'
import { prepareGroup, type SendGroupMode } from '../shared/group-send.js'
import { readTokenSource, TOKEN_MARK, type TokenSource, type TokenTest } from '../shared/token.js'
import { createTokenSender } from './token-send.js'
import { belongsToHistory } from '../proxy/history-generation.js'
import { historyLabel, historyNote, historySummary, needsScope, repeatSource, type AppState, type BrowserCommand, type HistoryLabel, type HistorySummary, type InterceptItem, type InterceptSettings, type ProxyEvent, type RepeatResult, type RepeatSource, type UiEvent, type WebSocketLog } from '../shared/types.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

app.setName('ytProxy')
app.commandLine.appendSwitch('disable-quic')

type ChildMessage =
  | { type: 'history-retired'; generation: number }
  | { type: 'ready'; port: number; host: string; restored?: boolean; message?: string }
  | { type: 'fatal'; message: string }
  | { type: 'repeat-result'; token: number; result: RepeatResult }
  | { type: 'group-result'; token: number; result: SendGroupResponse }
  | { type: 'released'; token: number; keys: string[] }
  | ProxyEvent

let caPem = ''
let child: UtilityProcess | null = null
let mainWindow: BrowserWindow | null = null
let port: number | null = null
let intercept: InterceptSettings = { requests: false, responses: false }
let error: string | null = null
let cliCommand: string | null = null
let workspace: Workspace | null = null
let session: SessionLog | null = null
let nextHistoryId = 1
let historyGeneration = 1
let settingsPath = ''
let saved: ProxySettings = { ...DEFAULT_SETTINGS }
let liveHost = saved.host
let starting = true
let pendingSettings: Pick<ProxySettings, 'host' | 'port' | 'verifyUpstream'> | null = null
let rebindWaiter: { resolve: () => void; reject: (error: Error) => void } | null = null
const intercepts: InterceptItem[] = []
const repeaters = new Map<number, (result: RepeatResult) => void>()
const groups = new Map<number, (result: SendGroupResponse) => void>()
const releaseWaiters = new Map<number, (keys: string[]) => void>()
const FORWARDED_LIMIT = 4096
const forwarded = new Map<string, true>()
let repeatToken = 1
let groupToken = 1
let releaseToken = 1

const passive = createPassiveWatch({
  enabled: () => saved.passiveScan,
  entries: () => session?.entries(),
  publish(exchangeId, findings) {
    broadcast({ type: 'passive-findings', exchangeId, findings })
  },
})

const browser = createBrowser({
  preloadPath: resolvePreload(),
  getCaPem: () => caPem,
  getProxyEndpoint: () => (port === null ? null : proxyRule(liveHost, port)),
  loadChrome(window) {
    loadRenderer(window, 'browser')
  },
  loadAuth(window) {
    loadRenderer(window, 'auth')
  },
  broadcast,
})

function state(): AppState {
  return {
    host: liveHost,
    port,
    preferredPort: saved.port,
    verifyUpstream: saved.verifyUpstream,
    interceptRequests: intercept.requests,
    interceptResponses: intercept.responses,
    scope: saved.scope,
    rules: saved.rules,
    slowRules,
    passiveScan: saved.passiveScan,
    historySplit: saved.historySplit,
    error,
    cliCommand,
    work: workspace?.state() ?? { mode: 'off', reason: null },
  }
}

function broadcast(event: UiEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('ui-event', event)
  }
}

function publishState(): void {
  broadcast({ type: 'state', state: state() })
}

function finishListen(message: Extract<ChildMessage, { type: 'ready' }>): void {
  starting = false
  liveHost = message.host
  port = message.port
  if (message.restored) {
    error = message.message ?? '待受を変更できませんでした'
    pendingSettings = null
    rebindWaiter?.reject(new Error(error))
  } else {
    error = null
    if (pendingSettings) {
      saved = { ...saved, ...pendingSettings }
      pendingSettings = null
      try {
        if (settingsPath) writeSettings(settingsPath, saved)
      } catch {
        error = '待受は変更しましたが、設定を保存できませんでした'
        rebindWaiter?.reject(new Error(error))
      }
    }
    if (!error) rebindWaiter?.resolve()
  }
  rebindWaiter = null
  intercept = { requests: saved.interceptRequests, responses: saved.interceptResponses }
  intercepts.splice(0, intercepts.length)
  pushTools()
  broadcast({ type: 'intercept-sync', items: [] })
  void browser.applyProxy().catch((cause: unknown) => {
    console.error('[webproxy] browser proxy', cause)
  })
  console.log(`[webproxy] listening ${liveHost}:${port}`)
  publishState()
}

function rememberIntercept(next: InterceptSettings): void {
  intercept = next
  saved = { ...saved, interceptRequests: next.requests, interceptResponses: next.responses }
  if (settingsPath) writeSettings(settingsPath, saved)
  pushTools()
  publishState()
}

function pushTools(): void {
  child?.postMessage({ type: 'intercept', requests: intercept.requests, responses: intercept.responses })
  child?.postMessage({ type: 'tools', scope: saved.scope, rules: saved.rules })
}

async function boot(): Promise<void> {
  const ca = await loadCertificateAuthority(app.getPath('userData'))
  caPem = ca.certPem
  console.log(`[webproxy] ca ${app.getPath('userData')}`)
  child = utilityProcess.fork(join(__dirname, 'proxy.js'), [], {
    serviceName: 'webproxy-proxy',
    stdio: 'inherit',
  })
  child.on('message', (message: ChildMessage) => onChild(message))
  child.on('exit', (code) => {
    child = null
    // fatal ですでに理由を出しているときは、終了コードで上書きしない。
    proxyUnavailable(port === null && error ? error : `プロキシが終了しました (${code})`)
  })
  child.postMessage({
    type: 'start',
    host: saved.host,
    port: saved.port,
    ca,
    rejectUnauthorized: saved.verifyUpstream,
    startId: nextHistoryId,
    historyGeneration,
  })
}

let historyTicket = 1
let historyWaiter: { generation: number; resolve: () => void; reject: (err: Error) => void } | null = null

// 子が ID と世代をまとめて切り替えた時点を、履歴を置き換える境界にする。
async function retireHistory(): Promise<void> {
  if (historyWaiter) throw new Error('履歴の切り替え中です')
  const generation = ++historyTicket
  const worker = child
  if (!worker) {
    historyGeneration = generation
    return
  }
  const timer = setTimeout(() => historyWaiter?.reject(new Error('履歴の切り替えがタイムアウトしました')), 10000)
  try {
    await new Promise<void>((resolve, reject) => {
      historyWaiter = { generation, resolve, reject }
      worker.postMessage({ type: 'retire-history', generation, next: nextHistoryId })
    })
  } finally {
    clearTimeout(timer)
    historyWaiter = null
  }
}

function raiseHistoryId(id: number): void {
  if (Number.isInteger(id) && id + 1 > nextHistoryId) nextHistoryId = id + 1
}

function rememberForwarded(key: string): void {
  forwarded.delete(key)
  forwarded.set(key, true)
  while (forwarded.size > FORWARDED_LIMIT) {
    const oldest = forwarded.keys().next().value
    if (oldest === undefined) break
    forwarded.delete(oldest)
  }
}

function proxyUnavailable(message: string): void {
  historyWaiter?.reject(new Error(message))
  starting = false
  port = null
  error = message
  pendingSettings = null
  rebindWaiter?.reject(new Error(message))
  rebindWaiter = null
  for (const resolve of repeaters.values()) {
    resolve({ ok: false, protocol: '', status: null, responseText: '', error: message, durationMs: 0 })
  }
  repeaters.clear()
  for (const resolve of groups.values()) resolve({ ok: false, error: message, results: [] })
  groups.clear()
  for (const resolve of releaseWaiters.values()) resolve([])
  releaseWaiters.clear()
  intercepts.length = 0
  broadcast({ type: 'intercept-sync', items: [] })
  publishState()
}

let slowRules: SlowRule[] = []
const scopeGuard = createRegexGuard(rememberSlowRule)

function rememberSlowRule(rule: SlowRule): void {
  // 中継と main の両方が同じルールを止めることがある。設定を直したあとに届いた古い知らせも捨てる。
  if (slowRules.some((item) => item.kind === rule.kind && item.pattern === rule.pattern)) return
  const used =
    rule.kind === 'scope'
      ? saved.scope.rules.some((item) => item.host === rule.pattern || item.path === rule.pattern)
      : saved.rules.some((item) => item.match === rule.pattern)
  if (!used) return
  slowRules = [...slowRules, rule]
  publishState()
}

function onChild(message: ChildMessage): void {
  if (message.type === 'rule-stopped') {
    rememberSlowRule(message.rule)
    return
  }
  if (message.type === 'history-retired') {
    historyGeneration = Math.max(historyGeneration, message.generation)
    if (historyWaiter?.generation === message.generation) historyWaiter.resolve()
    return
  }
  if (message.type === 'ready') {
    finishListen(message)
    return
  }
  if (message.type === 'fatal') {
    proxyUnavailable(message.message)
    return
  }
  if (message.type === 'repeat-result') {
    repeaters.get(message.token)?.(message.result)
    repeaters.delete(message.token)
    return
  }
  if (message.type === 'group-result') {
    groups.get(message.token)?.(message.result)
    groups.delete(message.token)
    return
  }
  if (message.type === 'intercept-cancel') {
    const key = `${message.id}:${message.direction}`
    const index = intercepts.findIndex((item) => item.id === message.id && item.direction === message.direction)
    if (index >= 0) intercepts.splice(index, 1)
    rememberForwarded(key)
    broadcast({ type: 'intercept-sync', items: [...intercepts] })
    return
  }
  if (message.type === 'released') {
    for (const key of message.keys) rememberForwarded(key)
    for (let index = intercepts.length - 1; index >= 0; index -= 1) {
      if (forwarded.has(`${intercepts[index].id}:${intercepts[index].direction}`)) intercepts.splice(index, 1)
    }
    releaseWaiters.get(message.token)?.(message.keys)
    releaseWaiters.delete(message.token)
    broadcast({ type: 'intercept-sync', items: [...intercepts] })
    return
  }
  if (message.type === 'exchange') {
    raiseHistoryId(message.detail.id)
    if (!belongsToHistory(message.generation, historyGeneration)) return
    let stored: HistorySummary | null = null
    try {
      if (session) {
        session.upsert(message.detail)
        stored = session.summary(message.detail.id)
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : '履歴の保存に失敗しました'
      publishState()
    }
    try {
      if (session && saved.passiveScan) passive.observe(message.detail)
    } catch (cause) {
      console.error('[passive-scan]', cause)
    }
    broadcast({ type: 'exchange', summary: stored ?? historySummary(message.detail) })
    return
  }
  if (message.type === 'websocket') {
    if (!belongsToHistory(message.generation, historyGeneration)) return
    let stored: WebSocketLog | null = null
    try {
      stored = session?.addWebSocket(message.exchangeId, message.message) ?? null
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'WebSocket の保存に失敗しました'
      publishState()
      return
    }
    if (stored) broadcast({ type: 'websocket', exchangeId: message.exchangeId, message: stored })
    return
  }
  if (message.type === 'intercept') {
    const key = `${message.item.id}:${message.item.direction}`
    if (forwarded.has(key)) return
    intercepts.push(message.item)
    broadcast(message)
  }
}

function createMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show()
    return
  }
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    title: 'ytProxy',
    backgroundColor: '#161616',
    webPreferences: {
      preload: resolvePreload(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })
  loadRenderer(mainWindow, 'app')
}

function loadRenderer(window: BrowserWindow, view: 'app' | 'browser' | 'auth'): void {
  window.webContents.on('did-finish-load', () => {
    if (!window.isDestroyed()) window.webContents.send('ui-event', { type: 'state', state: state() })
  })
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void window.loadURL(`${devUrl}?view=${view}`)
    return
  }
  void window.loadFile(join(__dirname, '../renderer/index.html'), { query: { view } })
}

function createWorkspace(): Workspace {
  const dir = join(app.getPath('temp'), 'ytProxy')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // 既存のディレクトリでも、他ユーザーから通信履歴を読めないようにする。
  chmodSync(dir, 0o700)
  for (const name of readdirSync(dir)) {
    if (!deadSessionFile(name)) continue
    rmSync(join(dir, name), { force: true })
  }
  return openWorkspace({ workDir: join(app.getPath('userData'), 'work'), tempFile: join(dir, `session-${process.pid}.sqlite3`) })
}

function deadSessionFile(name: string): boolean {
  const match = /^session-(\d+)\.sqlite3(?:-wal|-shm)?$/.exec(name)
  if (!match) return false
  const pid = Number(match[1])
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (cause) {
    return cause instanceof Error && 'code' in cause && cause.code === 'ESRCH'
  }
}

async function installCli(): Promise<void> {
  if (!app.isPackaged) return
  const choiceFile = join(app.getPath('userData'), 'cli-install.json')
  let choice = readCliChoice(choiceFile)
  if (choice === null) {
    // 端末の設定を書き換えるので、初回だけ確認する。選んだ内容は覚えておく。
    const box = {
      type: 'question' as const,
      title: 'ytProxy CLI',
      message: 'ターミナルから ytproxy を使えるようにしますか？',
      detail:
        process.platform === 'win32'
          ? 'ytproxy.cmd を PATH 上のディレクトリへ置きます。置けないときは %USERPROFILE%\\bin を作り、ユーザーの Path に追加します。'
          : '/usr/local/bin などの PATH 上のディレクトリに、ytproxy へのリンクを作ります。置けないときは ~/bin を作り、使っているシェルの設定ファイル(zsh は ~/.zprofile と ~/.zshrc、bash は ~/.bash_profile と ~/.bashrc)の末尾に PATH を追記します。\n\n「しない」を選ぶと何も書き換えません。あとで変える場合は、アプリのデータフォルダの cli-install.json を消して再起動してください。',
      buttons: ['インストール', 'しない'],
      defaultId: 0,
      cancelId: 1,
    }
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
    const answer = parent ? await dialog.showMessageBox(parent, box) : await dialog.showMessageBox(box)
    choice = answer.response === 0 ? 'install' : 'skip'
    try {
      writeCliChoice(choiceFile, choice)
    } catch (cause) {
      console.error('[webproxy] cli', cause)
    }
  }
  if (choice !== 'install') return
  try {
    const installed = installPackagedCli({
      platform: process.platform,
      execPath: process.execPath,
      resourcesPath: process.resourcesPath,
      userData: app.getPath('userData'),
      home: app.getPath('home'),
      shell: process.env.SHELL ?? (process.platform === 'darwin' ? '/bin/zsh' : ''),
      pathDirs: process.platform === 'win32' ? (process.env.PATH ?? '').split(';').filter(Boolean) : readMacPathFiles(),
    })
    cliCommand = installed.command
    if (process.platform === 'win32' && installed.pathDir && !installed.onPath) addWindowsUserPath(installed.pathDir)
    publishState()
  } catch (cause) {
    console.error('[webproxy] cli', cause)
  }
}

function resolvePreload(): string {
  const js = join(__dirname, '../preload/index.js')
  const mjs = join(__dirname, '../preload/index.mjs')
  return existsSync(js) ? js : mjs
}

app.whenReady().then(() => {
  try {
    workspace = createWorkspace()
    session = workspace.session()
    nextHistoryId = session.maxId() + 1
    console.log(`[webproxy] session ${session.filePath}`)
  } catch (cause) {
    error = cause instanceof Error ? cause.message : '履歴を開けませんでした'
  }
  settingsPath = join(app.getPath('userData'), 'settings.json')
  saved = readSettings(settingsPath)
  if (saved.passiveScan) passive.setEnabled(true)
  liveHost = saved.host
  intercept = { requests: saved.interceptRequests, responses: saved.interceptResponses }
  void boot().catch((cause: unknown) => {
    proxyUnavailable(cause instanceof Error ? cause.message : '起動に失敗しました')
  })
  createMainWindow()
  void installCli()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  child?.postMessage({ type: 'close' })
})

app.on('will-quit', () => {
  session = null
  workspace?.finish()
  workspace = null
})

ipcMain.handle('state:get', () => state())
ipcMain.handle('history:get', () => session?.summaries() ?? [])
ipcMain.handle('history:search', (_event, text: unknown) => {
  if (typeof text !== 'string') return []
  return session?.search(text) ?? []
})
ipcMain.handle('history:item', (_event, id: unknown) => {
  if (typeof id !== 'number' || !Number.isInteger(id)) return null
  return session?.get(id) ?? null
})
ipcMain.handle('history:annotate', (_event, input: unknown) => {
  if (!session || !input || typeof input !== 'object') return null
  const row = input as { id?: unknown; label?: unknown; note?: unknown }
  if (typeof row.id !== 'number' || !Number.isInteger(row.id)) return null
  const patch: { label?: HistoryLabel | ''; note?: string } = {}
  if ('label' in row) {
    if (row.label !== '' && historyLabel(row.label) === '') return null
    patch.label = historyLabel(row.label)
  }
  if ('note' in row) {
    if (typeof row.note !== 'string') return null
    patch.note = historyNote(row.note)
  }
  if (!('label' in row) && !('note' in row)) return null
  const summary = session.annotate(row.id, patch)
  if (summary) broadcast({ type: 'exchange', summary })
  return summary
})
ipcMain.handle('history:websocket', (_event, id: unknown) => {
  if (typeof id !== 'number' || !Number.isInteger(id)) return []
  return session?.webSocketMessages(id) ?? []
})
ipcMain.handle('history:clear', async () => {
  await retireHistory()
  session?.clear()
  passive.clear()
  broadcast({ type: 'history-clear' })
})
ipcMain.handle('history:open', async () => {
  const parent = BrowserWindow.getFocusedWindow() ?? mainWindow
  const options = {
    title: 'Open proxy log',
    filters: [
      { name: 'Proxy log', extensions: ['json', 'jsonl', 'sqlite', 'sqlite3', 'db'] },
      { name: 'JSON', extensions: ['json', 'jsonl'] },
      { name: 'SQLite', extensions: ['sqlite', 'sqlite3', 'db'] },
    ],
    properties: ['openFile'] as Array<'openFile'>,
  }
  const chosen = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
  const filePath = chosen.filePaths[0]
  if (chosen.canceled || !filePath) return null
  if (!session) throw new Error('履歴を開けません')
  const items = await readProxyLog(filePath)
  if (session.count() > 0) {
    const box = {
      type: 'warning' as const,
      buttons: ['キャンセル', '置き換える'],
      defaultId: 0,
      cancelId: 0,
      message: '今の履歴を、開いたログで置き換えます。',
      detail: '保存していない通信は消えます。',
    }
    const choice = parent ? await dialog.showMessageBox(parent, box) : await dialog.showMessageBox(box)
    if (choice.response !== 1) return null
  }
  for (const item of items) raiseHistoryId(item.id)
  await retireHistory()
  session.replace(items)
  broadcast({ type: 'history-clear' })
  passive.clear()
  if (saved.passiveScan) passive.setEnabled(true)
  return filePath
})
ipcMain.handle('history:save', async () => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const parent = BrowserWindow.getFocusedWindow() ?? mainWindow
  const options = {
    title: 'Save proxy log',
    defaultPath: join(app.getPath('downloads'), `ytproxy-log-${stamp}.json`),
    filters: [
      { name: 'JSON', extensions: ['json'] },
      { name: 'SQLite3', extensions: ['sqlite3'] },
    ],
  }
  const chosen = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options)
  if (chosen.canceled || !chosen.filePath) return null
  if (!session) throw new Error('履歴を保存できません')
  await writeProxyLog(chosen.filePath, session.entries(), new Date().toISOString())
  return chosen.filePath
})
ipcMain.handle('intercepts:get', () => intercepts)
ipcMain.handle('settings:apply', async (_event, input: unknown) => {
  const parsed = normalizeSettings(input)
  if (!parsed.ok) throw new Error(parsed.error)
  const next = parsed.settings
  // 自動保存は Scope と置換だけを書く。待受や Intercept の確定済みの値は上書きしない。
  const toolsOnly = Boolean(input && typeof input === 'object' && (input as { toolsOnly?: unknown }).toolsOnly === true)
  const listenChanged = next.host !== saved.host || next.port !== saved.port || next.verifyUpstream !== saved.verifyUpstream
  // 確認ダイアログに答えさせてから断らないよう、先に調べる。ダイアログの間に始まった場合に備えて、後でもう一度調べる。
  if (!toolsOnly && (rebindWaiter || (starting && listenChanged))) throw new Error('待受の準備中です')
  if (!toolsOnly && next.host !== saved.host && !isLoopbackAddress(next.host)) {
    // 認証のないプロキシを外部に公開すると、LAN 上の誰でもこの Mac の内側へ到達できる。
    const parent = BrowserWindow.getFocusedWindow() ?? mainWindow
    const options = {
      type: 'warning' as const,
      buttons: ['キャンセル', '公開する'],
      defaultId: 0,
      cancelId: 0,
      title: '外部からの接続を許可しますか',
      message: `${next.host} で待受すると、同じネットワークの誰でもこのプロキシを認証なしで使えます。`,
      detail: 'このプロキシ経由で、この Mac 上のサービスや社内ネットワークにも到達できます。信頼できるネットワークでのみ使ってください。',
    }
    const choice = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
    if (choice.response !== 1) throw new Error('外部公開をキャンセルしました')
    if (!toolsOnly && (rebindWaiter || (starting && listenChanged))) throw new Error('待受の準備中です')
  }
  if (JSON.stringify([next.scope, next.rules]) !== JSON.stringify([saved.scope, saved.rules])) {
    slowRules = []
    scopeGuard.reset()
  }
  const passiveChanged = !toolsOnly && next.passiveScan !== saved.passiveScan
  saved = toolsOnly
    ? { ...saved, scope: next.scope, rules: next.rules }
    : {
        ...saved,
        scope: next.scope,
        rules: next.rules,
        interceptRequests: next.interceptRequests,
        interceptResponses: next.interceptResponses,
        passiveScan: next.passiveScan,
        historySplit: next.historySplit,
      }
  if (!toolsOnly) intercept = { requests: next.interceptRequests, responses: next.interceptResponses }
  if (settingsPath) writeSettings(settingsPath, saved)
  pushTools()
  publishState()
  if (passiveChanged) passive.setEnabled(saved.passiveScan)
  if (toolsOnly || !listenChanged) return state()
  if (!child) throw new Error('プロキシが起動していません')
  pendingSettings = { host: next.host, port: next.port, verifyUpstream: next.verifyUpstream }
  const done = new Promise<void>((resolve, reject) => {
    rebindWaiter = { resolve, reject }
  })
  child.postMessage({ type: 'rebind', host: next.host, port: next.port, rejectUnauthorized: next.verifyUpstream })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('待受の変更がタイムアウトしました')), 10000)
  })
  try {
    await Promise.race([done, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
  return state()
})
ipcMain.handle('work:set', (_event, keep: unknown) => {
  if (typeof keep !== 'boolean') throw new Error('作業の引き継ぎの指定が正しくありません')
  if (!workspace) throw new Error('履歴を開けていないので切り替えられません')
  try {
    workspace.setKeep(keep)
  } finally {
    session = workspace.session()
    // 走査は前のファイルを読んでいるので、新しいファイルから続ける。
    if (saved.passiveScan) passive.setEnabled(true)
    publishState()
  }
  return state()
})
ipcMain.handle('repeater:load', () => session?.repeater.load() ?? null)
ipcMain.handle('repeater:save', (_event, patch: RepeaterPatch) => saveWork('Repeater', () => session?.repeater.save(patch)))
ipcMain.on('repeater:flush', (event, patch: RepeaterPatch) => {
  event.returnValue = flushWork('Repeater', () => session?.repeater.save(patch))
})
ipcMain.handle('intruder:load', () => session?.intruder.load() ?? null)
ipcMain.handle('intruder:rows', (_event, from: unknown) => (typeof from === 'number' && Number.isInteger(from) ? (session?.intruder.rows(from) ?? []) : []))
ipcMain.handle('intruder:save', (_event, patch: IntruderPatch) => saveWork('Intruder', () => session?.intruder.save(patch)))
ipcMain.on('intruder:flush', (event, patch: IntruderPatch) => {
  event.returnValue = flushWork('Intruder', () => session?.intruder.save(patch))
})

function saveWork(name: string, write: () => void): void {
  try {
    write()
  } catch (cause) {
    console.error(`[${name}]`, cause)
    error = `${name} の保存に失敗しました: ${cause instanceof Error ? cause.message : String(cause)}`
    publishState()
    throw cause
  }
}

// 画面を閉じる直前の分。書き終わるまで画面を待たせる。閉じる途中なので、失敗しても知らせる先は無い。
function flushWork(name: string, write: () => void): boolean {
  try {
    saveWork(name, write)
    return true
  } catch {
    return false
  }
}

ipcMain.handle('scope:check', (_event, urls: unknown) => {
  if (!Array.isArray(urls) || !urls.every((url) => typeof url === 'string')) throw new Error('URL の一覧が正しくありません')
  return scopeGuard.scopeVerdicts(urls, saved.scope)
})
ipcMain.handle('history-split:set', (_event, enabled: unknown) => {
  if (typeof enabled !== 'boolean') throw new Error('履歴の同時表示の指定が正しくありません')
  if (enabled === saved.historySplit) return state()
  saved = { ...saved, historySplit: enabled }
  if (settingsPath) writeSettings(settingsPath, saved)
  publishState()
  return state()
})
ipcMain.handle('passive-scan:set', (_event, enabled: unknown) => {
  if (typeof enabled !== 'boolean') throw new Error('パッシブスキャンの指定が正しくありません')
  if (enabled === saved.passiveScan) return state()
  saved = { ...saved, passiveScan: enabled }
  if (settingsPath) writeSettings(settingsPath, saved)
  passive.setEnabled(enabled)
  publishState()
  return state()
})
ipcMain.handle('passive-scan:list', () => passive.list())
ipcMain.handle('intercept:set', (_event, settings: InterceptSettings) => {
  rememberIntercept({ requests: Boolean(settings?.requests), responses: Boolean(settings?.responses) })
  return state()
})
ipcMain.handle(
  'intercept:release',
  (_event, overrides: Array<{ id: number; direction: 'request' | 'response'; text?: string }> | undefined) => {
    rememberIntercept({ requests: false, responses: false })
    if (!child || port === null || rebindWaiter) return state()
    const token = releaseToken++
    const pending = new Promise<string[]>((resolve) => releaseWaiters.set(token, resolve))
    const safeOverrides = Array.isArray(overrides)
      ? overrides.filter(
          (item) =>
            item &&
            typeof item.id === 'number' &&
            Number.isInteger(item.id) &&
            (item.direction === 'request' || item.direction === 'response') &&
            (item.text === undefined || typeof item.text === 'string'),
        )
      : []
    child.postMessage({ type: 'release', token, overrides: safeOverrides })
    return pending.then(() => {
      publishState()
      return state()
    })
  },
)
ipcMain.handle(
  'intercept:decide',
  (_event, input: { id: number; direction: 'request' | 'response'; action: 'forward' | 'drop'; text?: string }) => {
    if (!input || (input.direction !== 'request' && input.direction !== 'response')) return
    if (input.action !== 'forward' && input.action !== 'drop') return
    if (typeof input.id !== 'number' || !Number.isInteger(input.id)) return
    if (input.text !== undefined && typeof input.text !== 'string') return
    const index = intercepts.findIndex((item) => item.id === input.id && item.direction === input.direction)
    if (index >= 0) intercepts.splice(index, 1)
    child?.postMessage({ type: 'decide', id: input.id, direction: input.direction, action: input.action, text: input.text })
  },
)
function deliver(input: { url: string; requestText: string; source: RepeatSource }): Promise<RepeatResult> {
  if (needsScope(input.source) && !scopeGuard.inScope(input.url, saved.scope)) return Promise.resolve(repeatFailure('Scope の外なので送りません'))
  if (!child || port === null || rebindWaiter) return Promise.resolve(repeatFailure('プロキシが待受中ではありません'))
  const token = repeatToken++
  return new Promise<RepeatResult>((resolve) => {
    repeaters.set(token, resolve)
    child?.postMessage({ type: 'repeat', token, url: input.url, requestText: input.requestText, source: input.source })
  })
}

function repeatFailure(message: string): RepeatResult {
  return { ok: false, protocol: '', status: null, responseText: '', error: message, durationMs: 0 }
}

const tokenSender = createTokenSender({ send: deliver, inScope: (url) => scopeGuard.inScope(url, saved.scope) })

ipcMain.handle('repeat', (_event, input: { url: string; requestText: string; source?: RepeatSource; token?: TokenSource }) => {
  if (!input || typeof input.url !== 'string' || typeof input.requestText !== 'string') return repeatFailure('リクエストの形式が正しくありません')
  const message = { url: input.url, requestText: input.requestText, source: repeatSource(input.source) }
  return input.requestText.includes(TOKEN_MARK) ? tokenSender.send(message, readTokenSource(input.token)) : deliver(message)
})
ipcMain.handle('token:test', (_event, input: { url: string; requestText: string; source: RepeatSource; token: TokenSource }): Promise<TokenTest> => {
  if (!input || typeof input.url !== 'string' || typeof input.requestText !== 'string') throw new Error('リクエストの形式が正しくありません')
  return tokenSender.test({ url: input.url, requestText: input.requestText, source: repeatSource(input.source) }, readTokenSource(input.token))
})
ipcMain.handle('token:load', () => session?.token.load() ?? null)
ipcMain.handle('token:save', (_event, input: unknown) => {
  const source = readTokenSource(input)
  if (source) saveWork('CSRF token', () => session?.token.save(source))
})
ipcMain.handle('group:send', (_event, input: { mode?: SendGroupMode; items?: { url?: string; requestText?: string }[] }) => {
  const mode = input?.mode
  if (mode !== 'separate' && mode !== 'single' && mode !== 'single-packet') {
    return { ok: false, error: '送信形式が不正です', results: [] }
  }
  const items = Array.isArray(input?.items)
    ? input.items.map((item) => ({ url: String(item?.url ?? ''), requestText: String(item?.requestText ?? '') }))
    : []
  const prepared = prepareGroup(items, mode)
  if (!prepared.ok) return { ok: false, error: prepared.error, results: [] }
  if (!child || port === null || rebindWaiter) return { ok: false, error: 'プロキシが待受中ではありません', results: [] }
  const token = groupToken++
  return new Promise<SendGroupResponse>((resolve) => {
    groups.set(token, resolve)
    child?.postMessage({ type: 'group-send', token, mode, items })
  })
})
ipcMain.handle('browser:open', () => browser.open())
ipcMain.handle('browser:tabs', () => browser.tabs())
ipcMain.handle('browser:command', (_event, command: BrowserCommand) => browser.command(command))
ipcMain.handle('browser:auth-current', () => browser.currentAuth())
ipcMain.handle('browser:auth-reply', (event, reply: unknown) => {
  if (!reply || typeof reply !== 'object') return
  const id = (reply as { id?: unknown }).id
  if (typeof id !== 'number') return
  if ('cancel' in reply && (reply as { cancel?: unknown }).cancel === true) {
    browser.answerAuth(event.sender.id, id, null, null)
    return
  }
  const username = (reply as { username?: unknown }).username
  const password = (reply as { password?: unknown }).password
  if (typeof username !== 'string' || typeof password !== 'string') return
  browser.answerAuth(event.sender.id, id, username, password)
})
