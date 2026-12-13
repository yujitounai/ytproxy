import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { DEFAULT_SETTINGS, normalizeSettings, type ProxySettings } from '../shared/settings.js'

export function readSettings(filePath: string): ProxySettings {
  try {
    const parsed = normalizeSettings(JSON.parse(readFileSync(filePath, 'utf8')))
    if (parsed.ok) return parsed.settings
  } catch {
    // 未作成か壊れた設定は初期値に戻す。
  }
  return { ...DEFAULT_SETTINGS }
}

export function writeSettings(filePath: string, settings: ProxySettings): void {
  const temporary = `${filePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(temporary, filePath)
  } finally {
    rmSync(temporary, { force: true })
  }
}
