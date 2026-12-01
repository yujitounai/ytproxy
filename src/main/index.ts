import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, utilityProcess, type UtilityProcess } from 'electron'
import { loadCertificateAuthority } from './ca.js'
import { writeProxyLog } from './log-file.js'
import { discardSession, openSessionLog, type SessionLog } from './session-log.js'
import { createBrowser } from './browser.js'
import { historySummary, type AppState, type BrowserCommand, type InterceptItem, type InterceptSettings, type ProxyEvent, type RepeatResult, type UiEvent } from '../shared/types.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

app.setName('WebProxy')
app.commandLine.appendSwitch('disable-quic')

type ChildMessage =
  | { type: 'ready'; port: number }
  | { type: 'fatal'; message: string }
  | { type: 'repeat-result'; token: number; result: RepeatResult }
  | { type: 'released'; token: number; keys: string[] }
  | ProxyEvent

let caPem = ''
let child: UtilityProcess | null = null
let mainWindow: BrowserWindow | null = null
let port: number | null = null
let intercept: InterceptSettings = { requests: false, responses: false }
let error: string | null = null
let session: SessionLog | null = null
const intercepts: InterceptItem[] = []
const repeaters = new Map<number, (result: RepeatResult) => void>()
const releaseWaiters = new Map<number, (keys: string[]) => void>()
const forwarded = new Set<string>()
let repeatToken = 1
let releaseToken = 1

const browser = createBrowser({
  preloadPath: resolvePreload(),
  getCaPem: () => caPem,
  getPort: () => port,
  loadChrome(window) {
    loadRenderer(window, 'browser')
  },
  broadcast,
})

function state(): AppState {
  return { port, interceptRequests: intercept.requests, interceptResponses: intercept.responses, error }
}

function broadcast(event: UiEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('ui-event', event)
  }
}

function publishState(): void {
  broadcast({ type: 'state', state: state() })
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
    if (error) return
    error = `プロキシが終了しました (${code})`
    publishState()
  })
  child.postMessage({ type: 'start', port: 8080, ca, rejectUnauthorized: true })
}

function onChild(message: ChildMessage): void {
  if (message.type === 'ready') {
    port = message.port
    error = null
    console.log(`[webproxy] listening 127.0.0.1:${port}`)
    publishState()
    return
  }
  if (message.type === 'fatal') {
    error = message.message
    publishState()
    return
  }
  if (message.type === 'repeat-result') {
    repeaters.get(message.token)?.(message.result)
    repeaters.delete(message.token)
    return
  }
  if (message.type === 'released') {
    for (const key of message.keys) forwarded.add(key)
    for (let index = intercepts.length - 1; index >= 0; index -= 1) {
      if (forwarded.has(`${intercepts[index].id}:${intercepts[index].direction}`)) intercepts.splice(index, 1)
    }
    releaseWaiters.get(message.token)?.(message.keys)
    releaseWaiters.delete(message.token)
    broadcast({ type: 'intercept-sync', items: [...intercepts] })
    return
  }
  if (message.type === 'exchange') {
    try {
      session?.upsert(message.detail)
    } catch (cause) {
      error = cause instanceof Error ? cause.message : '履歴の保存に失敗しました'
      publishState()
    }
    broadcast({ type: 'exchange', summary: historySummary(message.detail) })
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
    title: 'WebProxy',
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

function loadRenderer(window: BrowserWindow, view: 'app' | 'browser'): void {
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

function createSession(): SessionLog {
  const dir = join(app.getPath('temp'), 'WebProxy')
  mkdirSync(dir, { recursive: true })
  for (const name of readdirSync(dir)) {
    if (!deadSessionFile(name)) continue
    rmSync(join(dir, name), { force: true })
  }
  return openSessionLog(join(dir, `session-${process.pid}.sqlite3`))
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

function resolvePreload(): string {
  const js = join(__dirname, '../preload/index.js')
  const mjs = join(__dirname, '../preload/index.mjs')
  return existsSync(js) ? js : mjs
}

app.whenReady().then(() => {
  try {
    session = createSession()
    console.log(`[webproxy] session ${session.filePath}`)
  } catch (cause) {
    error = cause instanceof Error ? cause.message : '履歴を開けませんでした'
  }
  void boot().catch((cause: unknown) => {
    error = cause instanceof Error ? cause.message : '起動に失敗しました'
    publishState()
  })
  createMainWindow()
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
  if (!session) return
  discardSession(session)
  session = null
})

ipcMain.handle('state:get', () => state())
ipcMain.handle('history:get', () => session?.summaries() ?? [])
ipcMain.handle('history:item', (_event, id: unknown) => {
  if (typeof id !== 'number' || !Number.isInteger(id)) return null
  return session?.get(id) ?? null
})
ipcMain.handle('history:clear', () => {
  session?.clear()
  broadcast({ type: 'history-clear' })
})
ipcMain.handle('history:save', async () => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const parent = BrowserWindow.getFocusedWindow() ?? mainWindow
  const options = {
    title: 'Save proxy log',
    defaultPath: join(app.getPath('downloads'), `webproxy-log-${stamp}.json`),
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
ipcMain.handle('intercept:set', (_event, settings: InterceptSettings) => {
  intercept = { requests: Boolean(settings?.requests), responses: Boolean(settings?.responses) }
  child?.postMessage({ type: 'intercept', requests: intercept.requests, responses: intercept.responses })
  publishState()
  return state()
})
ipcMain.handle(
  'intercept:release',
  (_event, overrides: Array<{ id: number; direction: 'request' | 'response'; text?: string }> | undefined) => {
    intercept = { requests: false, responses: false }
    const token = releaseToken++
    const pending = new Promise<string[]>((resolve) => releaseWaiters.set(token, resolve))
    child?.postMessage({ type: 'intercept', requests: false, responses: false })
    child?.postMessage({ type: 'release', token, overrides: Array.isArray(overrides) ? overrides : [] })
    if (!child) {
      releaseWaiters.delete(token)
      publishState()
      return state()
    }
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
    const index = intercepts.findIndex((item) => item.id === input.id && item.direction === input.direction)
    if (index >= 0) intercepts.splice(index, 1)
    child?.postMessage({ type: 'decide', id: input.id, direction: input.direction, action: input.action, text: input.text })
  },
)
ipcMain.handle('repeat', (_event, input: { url: string; requestText: string }) => {
  const token = repeatToken++
  return new Promise<RepeatResult>((resolve) => {
    repeaters.set(token, resolve)
    child?.postMessage({ type: 'repeat', token, url: input.url, requestText: input.requestText })
  })
})
ipcMain.handle('browser:open', () => browser.open())
ipcMain.handle('browser:tabs', () => browser.tabs())
ipcMain.handle('browser:command', (_event, command: BrowserCommand) => browser.command(command))
