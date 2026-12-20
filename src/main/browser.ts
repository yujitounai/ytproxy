import { X509Certificate } from 'node:crypto'
import net from 'node:net'
import { BrowserWindow, WebContentsView, session, type Certificate } from 'electron'
import type { BrowserAuthPrompt, BrowserCommand, BrowserTab, UiEvent } from '../shared/types.js'
import { createAuthQueue, type AuthChallenge } from './browser-auth.js'

const CHROME_HEIGHT = 72
const PARTITION = 'persist:webproxy'

type BrowserHost = {
  preloadPath: string
  getCaPem: () => string
  getProxyEndpoint: () => string | null
  loadChrome: (window: BrowserWindow) => void
  loadAuth: (window: BrowserWindow) => void
  broadcast: (event: UiEvent) => void
}

type Tab = {
  id: number
  view: WebContentsView
  title: string
  url: string
}

export function createBrowser(host: BrowserHost) {
  let window: BrowserWindow | null = null
  let tabs: Tab[] = []
  let activeId = 0
  let nextId = 1
  let verified = false
  let authDialog: BrowserWindow | null = null
  let authClosing = false
  let browserClosing = false
  const authQueue = createAuthQueue()
  // タブごとの、まだ答えが出ていない認証要求。タブを閉じたときに取り下げる。
  const tabWaiters = new Map<number, Set<{ waiter: (reply: { username: string | null; password: string | null }) => void; finish: (username: string | null, password: string | null) => void }>>()

  function publish(): void {
    const payload: BrowserTab[] = tabs.map((tab) => ({
      id: tab.id,
      title: tab.title || 'New Tab',
      url: tab.url,
      active: tab.id === activeId,
    }))
    host.broadcast({ type: 'browser-tabs', tabs: payload })
  }

  function layout(): void {
    if (!window) return
    const [width, height] = window.getContentSize()
    for (const tab of tabs) {
      tab.view.setVisible(tab.id === activeId)
      tab.view.setBounds({ x: 0, y: CHROME_HEIGHT, width, height: Math.max(0, height - CHROME_HEIGHT) })
    }
  }

  function active(): Tab | undefined {
    return tabs.find((tab) => tab.id === activeId) ?? tabs[0]
  }

  async function ensureSession(): Promise<Electron.Session> {
    const endpoint = host.getProxyEndpoint()
    if (!endpoint) throw new Error('プロキシがまだ待受を始めていません')
    const browserSession = session.fromPartition(PARTITION)
    // <-loopback> は Chromium が localhost をプロキシから外す既定を打ち消す。
    await browserSession.setProxy({ proxyRules: endpoint, proxyBypassRules: '<-loopback>' })
    if (!verified) {
      // 診断用ブラウザで開くサイトに、カメラ・マイク・位置情報などを自動で許可しない。
      browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      browserSession.setPermissionCheckHandler(() => false)
      installVerify(browserSession, host.getCaPem())
      verified = true
    }
    return browserSession
  }

  function attach(tab: Tab): void {
    const contents = tab.view.webContents
    contents.setWindowOpenHandler((details) => {
      if (isAllowedUrl(details.url)) {
        void createTab(details.url).catch((cause: unknown) => {
          console.error('[webproxy] new tab', cause)
        })
      }
      return { action: 'deny' }
    })
    contents.on('will-navigate', (event, url) => {
      if (!isAllowedUrl(url)) event.preventDefault()
    })
    contents.on('will-redirect', (event, url) => {
      if (!isAllowedUrl(url)) event.preventDefault()
    })
    const refresh = (url?: string) => {
      tab.title = contents.getTitle()
      const next = url || contents.getURL()
      if (next) tab.url = next
      publish()
    }
    contents.on('page-title-updated', () => refresh())
    contents.on('did-navigate', (_event, url) => refresh(url))
    contents.on('did-navigate-in-page', (_event, url) => refresh(url))
    contents.on('did-redirect-navigation', (details) => {
      if (!details.isMainFrame || !isAllowedUrl(details.url)) return
      refresh(details.url)
    })
    contents.on('page-favicon-updated', () => refresh())
    // Electron は認証ダイアログを出さず、要求をそのままキャンセルする。
    contents.on('login', (event, details, authInfo, callback) => {
      event.preventDefault()
      let settled = false
      const finish = (username: string | null, password: string | null) => {
        if (settled) return
        settled = true
        try {
          if (username === null) callback()
          else callback(username, password ?? '')
        } catch {
          // ページがすでに閉じている。
        }
      }
      const challenge: AuthChallenge = {
        url: details.url,
        host: authInfo.host,
        port: authInfo.port,
        realm: authInfo.realm,
        scheme: authInfo.scheme,
        isProxy: authInfo.isProxy,
      }
      const waiter = (reply: { username: string | null; password: string | null }) => {
        finish(reply.username, reply.password)
        forget()
      }
      const owner = tab.id
      const entry = { waiter, finish }
      const forget = () => tabWaiters.get(owner)?.delete(entry)
      let held = tabWaiters.get(owner)
      if (!held) {
        held = new Set()
        tabWaiters.set(owner, held)
      }
      held.add(entry)
      const visible = authQueue.push(challenge, waiter)
      if (visible) showAuthDialog()
    })
  }

  function publishAuth(): void {
    const prompt = authQueue.current()
    if (!prompt || !authDialog || authDialog.isDestroyed()) return
    authDialog.webContents.send('ui-event', { type: 'browser-auth', prompt } satisfies UiEvent)
  }

  function showAuthDialog(): void {
    if (!authQueue.current()) return
    if (!authDialog || authDialog.isDestroyed()) {
      authDialog = new BrowserWindow({
        parent: window ?? undefined,
        modal: window !== null,
        width: 420,
        height: 340,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        autoHideMenuBar: true,
        title: 'サインイン',
        backgroundColor: '#161616',
        webPreferences: {
          preload: host.preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      })
      authDialog.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      authDialog.on('closed', () => {
        authDialog = null
        if (authClosing || browserClosing) {
          authClosing = false
          return
        }
        const current = authQueue.current()
        if (!current) return
        const settled = authQueue.settle(current.id, { username: null, password: null })
        if (settled.ok && settled.next) showAuthDialog()
      })
      host.loadAuth(authDialog)
      authDialog.webContents.once('did-finish-load', () => {
        authDialog?.webContents.on('will-navigate', (event) => event.preventDefault())
        publishAuth()
      })
      return
    }
    if (authDialog.webContents.isLoading()) authDialog.webContents.once('did-finish-load', publishAuth)
    else publishAuth()
    authDialog.show()
  }

  function closeAuthDialog(): void {
    if (!authDialog || authDialog.isDestroyed()) return
    authClosing = true
    authDialog.close()
  }

  function dropTabAuth(tabId: number): void {
    const held = tabWaiters.get(tabId)
    tabWaiters.delete(tabId)
    if (!held) return
    for (const entry of held) {
      const result = authQueue.withdraw(entry.waiter)
      entry.finish(null, null)
      if (!result.removed || !result.wasShowing) continue
      if (result.next) publishAuth()
      else closeAuthDialog()
    }
  }

  function answerAuth(senderId: number, promptId: number, username: string | null, password: string | null): void {
    if (!authDialog || authDialog.isDestroyed() || authDialog.webContents.id !== senderId) return
    const settled = authQueue.settle(promptId, { username, password })
    if (!settled.ok) return
    if (settled.next) publishAuth()
    else closeAuthDialog()
  }

  async function createTab(rawUrl?: string): Promise<void> {
    const browserSession = await ensureSession()
    if (!window) return
    const view = new WebContentsView({
      webPreferences: {
        session: browserSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    const tab: Tab = { id: nextId++, view, title: 'New Tab', url: 'about:blank' }
    tabs.push(tab)
    activeId = tab.id
    window.contentView.addChildView(view)
    attach(tab)
    layout()
    publish()
    const target = normalizeUrl(rawUrl || 'about:blank')
    tab.url = target
    if (target !== 'about:blank') await view.webContents.loadURL(target)
    publish()
  }

  async function open(): Promise<void> {
    await ensureSession()
    if (window) {
      window.show()
      window.focus()
      if (tabs.length === 0) await createTab('about:blank')
      return
    }
    window = new BrowserWindow({
      width: 1200,
      height: 800,
      minWidth: 720,
      minHeight: 480,
      title: 'ytProxy Browser',
      backgroundColor: '#161616',
      webPreferences: {
        preload: host.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    window.on('resize', layout)
    window.on('close', () => {
      browserClosing = true
      authQueue.cancelAll()
      closeAuthDialog()
    })
    window.on('closed', () => {
      browserClosing = false
      for (const tab of tabs) {
        if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
      }
      tabs = []
      window = null
      publish()
    })
    host.loadChrome(window)
    await createTab('about:blank')
  }

  async function command(input: BrowserCommand): Promise<void> {
    if (input.type !== 'clear-storage' && !window) return
    if (input.type === 'back') active()?.view.webContents.navigationHistory.goBack()
    if (input.type === 'forward') active()?.view.webContents.navigationHistory.goForward()
    if (input.type === 'reload') active()?.view.webContents.reload()
    if (input.type === 'navigate') {
      const tab = active()
      if (!tab) return
      const target = normalizeUrl(input.url)
      tab.url = target
      publish()
      if (target === 'about:blank') await tab.view.webContents.loadURL('about:blank')
      else await tab.view.webContents.loadURL(target)
    }
    if (input.type === 'new-tab') await createTab(input.url)
    if (input.type === 'close-tab') {
      const index = tabs.findIndex((tab) => tab.id === input.id)
      const tab = tabs[index]
      if (!tab || !window) return
      window.contentView.removeChildView(tab.view)
      dropTabAuth(tab.id)
      // 外しただけでは、ページは裏で動き続ける。閉じて通信も止める。
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
      tabs.splice(index, 1)
      if (activeId === tab.id) activeId = tabs[Math.max(0, index - 1)]?.id ?? 0
      if (tabs.length === 0) await createTab('about:blank')
      else {
        layout()
        publish()
      }
    }
    if (input.type === 'select-tab') {
      if (!tabs.some((tab) => tab.id === input.id)) return
      activeId = input.id
      layout()
      publish()
    }
    if (input.type === 'devtools') active()?.view.webContents.openDevTools({ mode: 'detach' })
    if (input.type === 'clear-storage') {
      const browserSession = await ensureSession()
      await browserSession.clearStorageData()
      await browserSession.clearCache()
      active()?.view.webContents.reload()
    }
  }

  return {
    open,
    applyProxy: ensureSession,
    command,
    currentAuth(): BrowserAuthPrompt | null {
      return authQueue.current()
    },
    answerAuth,
    tabs(): BrowserTab[] {
      return tabs.map((tab) => ({
        id: tab.id,
        title: tab.title || 'New Tab',
        url: tab.url,
        active: tab.id === activeId,
      }))
    },
  }
}

function normalizeUrl(input: string): string {
  const value = input.trim()
  if (!value || value === 'about:blank') return 'about:blank'
  // http / https 以外(file:, javascript:, chrome: など)は開かない。
  if (/^https?:\/\//i.test(value)) return isAllowedUrl(value) ? value : 'about:blank'
  // "localhost:3000" のような host:port は https として扱い、それ以外のスキームは拒否する。
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[^/\s:]+:\d+(?:[/?#]|$)/.test(value)) return 'about:blank'
  const candidate = `https://${value}`
  return isAllowedUrl(candidate) ? candidate : 'about:blank'
}

function isAllowedUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' || value === 'about:blank'
  } catch {
    return false
  }
}

function installVerify(browserSession: Electron.Session, caPem: string): void {
  const ca = new X509Certificate(caPem)
  browserSession.setCertificateVerifyProc((request, callback) => {
    try {
      callback(verdict(ca, request.hostname, request.certificate))
    } catch {
      callback(request.verificationResult === 'OK' ? 0 : -2)
    }
  })
}

function verdict(ca: X509Certificate, hostname: string, certificate: Certificate): number {
  const leaf = readCertificate(certificate.data)
  if (!leaf || !signedByUs(ca, leaf, certificate)) return -3
  if (leaf.ca) return -3
  const now = Date.now()
  const from = Date.parse(leaf.validFrom)
  const to = Date.parse(leaf.validTo)
  if (!Number.isFinite(from) || !Number.isFinite(to) || now < from || now > to) return -3
  return hostnameMatches(leaf, hostname) ? 0 : -2
}

function hostnameMatches(leaf: X509Certificate, hostname: string): boolean {
  try {
    return Boolean(net.isIP(hostname) ? leaf.checkIP(hostname) : leaf.checkHost(hostname))
  } catch {
    return false
  }
}

function signedByUs(ca: X509Certificate, leaf: X509Certificate, certificate: Certificate): boolean {
  try {
    if (leaf.verify(ca.publicKey)) return true
  } catch {
    // The leaf is not signed directly by this CA.
  }
  const issuer = certificate.issuerCert?.data ? readCertificate(certificate.issuerCert.data) : null
  if (!issuer) return false
  try {
    return issuer.verify(ca.publicKey) && leaf.verify(issuer.publicKey)
  } catch {
    return false
  }
}

function readCertificate(pem: string): X509Certificate | null {
  try {
    return new X509Certificate(pem)
  } catch {
    return null
  }
}
