import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, ipcMain, utilityProcess, type UtilityProcess } from 'electron'
import { loadCertificateAuthority } from './ca.js'
import { createBrowser } from './browser.js'
import type { AppState, BrowserCommand, ExchangeDetail, InterceptItem, InterceptSettings, ProxyEvent, RepeatResult, UiEvent } from '../shared/types.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const HISTORY_LIMIT = 400

app.setName('WebProxy')
app.commandLine.appendSwitch('disable-quic')

type ChildMessage =
  | { type: 'ready'; port: number }
  | { type: 'fatal'; message: string }
  | { type: 'repeat-result'; token: number; result: RepeatResult }
  | ProxyEvent

let caPem = ''
let child: UtilityProcess | null = null
let mainWindow: BrowserWindow | null = null
let port: number | null = null
let intercept: InterceptSettings = { requests: false, responses: false }
let error: string | null = null
const history: ExchangeDetail[] = []
const intercepts: InterceptItem[] = []
const repeaters = new Map<number, (result: RepeatResult) => void>()
let repeatToken = 1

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
  if (message.type === 'exchange') {
    history.unshift(message.detail)
    if (history.length > HISTORY_LIMIT) history.pop()
    broadcast(message)
    return
  }
  if (message.type === 'intercept') {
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

function resolvePreload(): string {
  const js = join(__dirname, '../preload/index.js')
  const mjs = join(__dirname, '../preload/index.mjs')
  return existsSync(js) ? js : mjs
}

app.whenReady().then(() => {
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

ipcMain.handle('state:get', () => state())
ipcMain.handle('history:get', () => history)
ipcMain.handle('intercepts:get', () => intercepts)
ipcMain.handle('intercept:set', (_event, settings: InterceptSettings) => {
  intercept = { requests: Boolean(settings?.requests), responses: Boolean(settings?.responses) }
  child?.postMessage({ type: 'intercept', requests: intercept.requests, responses: intercept.responses })
  publishState()
  return state()
})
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
