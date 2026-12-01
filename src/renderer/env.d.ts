import type { WebProxyApi } from '../preload/index'

declare global {
  interface Window {
    webproxy?: WebProxyApi
  }
}

export {}
