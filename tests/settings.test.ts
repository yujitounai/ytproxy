import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readSettings, writeSettings } from '../src/main/settings-file.js'
import { DEFAULT_SETTINGS, isLoopbackAddress, normalizeSettings, proxyRule } from '../src/shared/settings.js'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const flags = { verifyUpstream: true, interceptRequests: false, interceptResponses: true }

describe('proxy settings', () => {
  it('accepts IPv4, IPv6, and a port', () => {
    expect(normalizeSettings({ host: ' 127.0.0.1 ', port: '8088', ...flags })).toEqual({
      ok: true,
      settings: { host: '127.0.0.1', port: 8088, ...flags, scope: DEFAULT_SETTINGS.scope, rules: [], passiveScan: false, historySplit: false },
    })
    expect(normalizeSettings({ host: '[::1]', port: 1, ...flags }).ok).toBe(true)
    expect(normalizeSettings({ host: '0.0.0.0', port: 65535, ...flags }).ok).toBe(true)
    expect(normalizeSettings({ host: '::ffff:127.0.0.1', port: 8080, ...flags }).ok).toBe(true)
  })

  it('rejects names, empty values, and ports outside 1-65535', () => {
    expect(normalizeSettings({ host: 'localhost', port: 8080, ...flags })).toMatchObject({ ok: false })
    expect(normalizeSettings({ host: '', port: 8080, ...flags })).toMatchObject({ ok: false })
    expect(normalizeSettings({ host: '127.0.0.1', port: 0, ...flags })).toMatchObject({ ok: false })
    expect(normalizeSettings({ host: '127.0.0.1', port: 65536, ...flags })).toMatchObject({ ok: false })
    expect(normalizeSettings({ host: '127.00.0.1', port: 8080, ...flags })).toMatchObject({ ok: false })
  })

  it('keeps loopback addresses local and points the embedded browser at loopback for wildcard binds', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('127.1.2.3')).toBe(true)
    expect(isLoopbackAddress('::1')).toBe(true)
    expect(isLoopbackAddress('0.0.0.0')).toBe(false)
    expect(proxyRule('0.0.0.0', 8080)).toBe('http://127.0.0.1:8080')
    expect(proxyRule('::1', 8080)).toBe('http://[::1]:8080')
  })

  it('returns defaults when the settings file is missing or broken', () => {
    const dir = mkdtempSync(join(tmpdir(), 'webproxy-settings-'))
    dirs.push(dir)
    const file = join(dir, 'settings.json')
    expect(readSettings(file)).toEqual(DEFAULT_SETTINGS)
    writeSettings(file, { host: '::1', port: 8090, verifyUpstream: false, interceptRequests: true, interceptResponses: false, scope: DEFAULT_SETTINGS.scope, rules: [], passiveScan: true, historySplit: true })
    expect(readSettings(file).host).toBe('::1')
    expect(readSettings(file).passiveScan).toBe(true)
    expect(readSettings(file).historySplit).toBe(true)
    writeFileSync(file, '{', 'utf8')
    expect(readSettings(file)).toEqual(DEFAULT_SETTINGS)
    expect(readSettings(join(dir, 'missing.json'))).toEqual(DEFAULT_SETTINGS)
  })

  it('keeps an older settings file and fills in scope and match rules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'webproxy-settings-'))
    dirs.push(dir)
    const file = join(dir, 'settings.json')
    writeFileSync(file, JSON.stringify({ host: '10.1.1.1', port: 8080, ...flags }), 'utf8')
    expect(readSettings(file)).toMatchObject({ host: '10.1.1.1', passiveScan: false, historySplit: false, scope: { enabled: false, rules: [] }, rules: [] })
    expect(normalizeSettings({ host: '127.0.0.1', port: 8080, ...flags, passiveScan: 'yes' }).ok).toBe(false)
    expect(normalizeSettings({ host: '127.0.0.1', port: 8080, ...flags, historySplit: 'yes' }).ok).toBe(false)
  })
})

it('removes the temporary settings file if replacement fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'webproxy-settings-'))
  dirs.push(dir)
  const target = join(dir, 'settings.json')
  mkdirSync(target)
  expect(() => writeSettings(target, DEFAULT_SETTINGS)).toThrow()
  expect(readdirSync(dir)).toEqual(['settings.json'])
})
