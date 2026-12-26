import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openWorkspace } from '../src/main/workspace.js'
import type { AttackRow } from '../src/shared/intruder-results.js'
import { createIntruderTracker, DEFAULT_INTRUDER_FORM, restoreIntruder, ROWS_CHUNK, type IntruderNow } from '../src/shared/intruder-saved.js'
import { emptyPayloadSet } from '../src/shared/intruder.js'
import { lastSendId, repeaterPatch, restoreRepeater } from '../src/shared/repeater-saved.js'
import { activeTab, createRepeaterState, currentMessage, isPending, repeaterReducer, shownSend, type RepeaterAction, type RepeaterState } from '../src/shared/repeater-tabs.js'
import type { ExchangeDetail, RepeatResult } from '../src/shared/types.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ytproxy-work-'))
  dirs.push(dir)
  const workDir = join(dir, 'work')
  let launches = 0
  return { dir, workDir, workFile: join(workDir, 'work.sqlite3'), launch: () => openWorkspace({ workDir, tempFile: join(dir, `temp-${(launches += 1)}.sqlite3`) }) }
}

const item = (id: number, extra: Partial<ExchangeDetail> = {}): ExchangeDetail => ({
  id, source: 'proxy', method: 'GET', url: `https://example.com/${id}`, status: 200, length: 2, durationMs: 5, protocol: 'HTTP/1.1', error: null,
  requestText: 'GET / HTTP/1.1\n\n', responseText: 'ok', readOnly: false, label: '', note: '', ...extra,
})
const run = (state: RepeaterState, ...actions: RepeaterAction[]) => actions.reduce(repeaterReducer, state)
const result = (responseText: string): RepeatResult => ({ ok: true, protocol: 'HTTP/1.1', status: 200, responseText, error: null, durationMs: 1 })
const frame = { direction: 'client' as const, kind: 'text' as const, text: 'hello', length: 5, truncated: false }

describe('workspace', () => {
  it('forgets everything on exit unless it is told to keep the work', () => {
    const { dir, launch } = setup()
    const work = launch()
    work.session().upsert(item(1))
    expect(work.state().mode).toBe('off')
    work.finish()
    expect(readdirSync(dir)).toEqual([])
  })

  it('carries history, notes, websocket messages and repeater tabs to the next launch', () => {
    const { dir, workDir, workFile, launch } = setup()
    const first = launch()
    first.session().upsert(item(1, { protocol: 'WebSocket', status: 101 }))
    first.session().addWebSocket(1, frame)
    first.session().annotate(1, { label: 'red', note: 'メモ' })
    first.setKeep(true)
    expect(statSync(workFile).mode & 0o777).toBe(0o600)
    expect(statSync(workDir).mode & 0o777).toBe(0o700)
    expect(readdirSync(dir)).toEqual(['work'])
    first.session().upsert(item(2, { status: null, responseText: '' }))
    const tabs = run(createRepeaterState(), { type: 'send', tabId: 1, sendId: 1, url: 'https://a.test/', requestText: 'a' })
    first.session().repeater.save(repeaterPatch(null, tabs)!)
    const token = { url: 'https://a.test/', requestText: 'GET / HTTP/1.1\n', kind: 'name' as const, pattern: 'csrf', cookies: false, candidates: ['csrf'] }
    first.session().token.save(token)
    first.finish()

    const second = launch()
    expect(second.state()).toEqual({ mode: 'on', reason: null })
    expect(second.session().token.load()).toEqual(token)
    expect(second.session().maxId()).toBe(2)
    expect(second.session().get(1)).toMatchObject({ label: 'red', note: 'メモ' })
    expect(second.session().webSocketMessages(1).map((entry) => entry.text)).toEqual(['hello'])
    expect(second.session().get(2)?.error).toBe('応答を記録する前に終了しました')
    expect(second.session().get(1)?.error).toBeNull()
    expect(currentMessage(activeTab(restoreRepeater(second.session().repeater.load()!)!)).requestText).toBe('a')

    second.setKeep(false)
    expect(existsSync(workFile)).toBe(false)
    expect(second.session().count()).toBe(2)
    second.finish()
    const third = launch()
    expect(third.state().mode).toBe('off')
    expect(third.session().count()).toBe(0)
    third.finish()
  })

  it('does not share the kept work between two running apps', () => {
    const { workFile, launch } = setup()
    const first = launch()
    first.setKeep(true)
    first.session().upsert(item(1))
    const second = launch()
    expect(second.state().mode).toBe('busy')
    expect(second.session().count()).toBe(0)
    expect(() => second.setKeep(false)).toThrow('ほかの ytProxy')
    second.finish()
    expect(first.session().count()).toBe(1)
    first.finish()
    expect(existsSync(workFile)).toBe(true)
  })

  it('does not replace work that another app kept in the meantime', () => {
    const { launch } = setup()
    const first = launch()
    const second = launch()
    first.session().upsert(item(1))
    first.setKeep(true)
    expect(() => second.setKeep(true)).toThrow('ほかの ytProxy')
    first.finish()
    expect(() => second.setKeep(true)).toThrow('再起動')
    expect(second.state().mode).toBe('off')
    second.finish()
    const third = launch()
    expect(third.session().count()).toBe(1)
    third.finish()
  })

  it('leaves an unreadable file alone until the user turns keeping off', () => {
    const { workDir, workFile, launch } = setup()
    mkdirSync(workDir)
    writeFileSync(workFile, 'not a database '.repeat(100))
    const work = launch()
    expect(work.state()).toMatchObject({ mode: 'broken', reason: expect.stringContaining('not a database') })
    work.session().upsert(item(1))
    expect(existsSync(workFile)).toBe(true)
    work.setKeep(false)
    expect(existsSync(workFile)).toBe(false)
    work.setKeep(true)
    expect(work.session().count()).toBe(1)
    work.finish()
  })

  it('does not leave cleared traffic in the file, even while it is being read', () => {
    const { workFile, launch } = setup()
    const work = launch()
    work.setKeep(true)
    const marker = 'cleared-secret-value'
    const holds = () => [workFile, `${workFile}-wal`].some((file) => existsSync(file) && readFileSync(file).includes(marker))
    for (let id = 1; id <= 50; id += 1) work.session().upsert(item(id, { responseText: marker.repeat(200) }))
    expect(holds()).toBe(true)
    work.session().clear()
    expect(holds()).toBe(false)

    work.session().upsert(item(51))
    work.session().upsert(item(52))
    const reading = work.session().entries()
    reading.next()
    const started = performance.now()
    work.session().clear()
    expect(performance.now() - started).toBeLessThan(1000)
    reading.return(undefined)
    expect(work.session().count()).toBe(0)
    work.finish()
  })
})

describe('saved repeater', () => {
  it('writes only what changed, and restores the same state', () => {
    const { launch } = setup()
    const work = launch()
    const store = work.session().repeater
    let saved: RepeaterState | null = null
    let state = createRepeaterState()
    const step = (...actions: RepeaterAction[]) => {
      state = run(state, ...actions)
      const patch = repeaterPatch(saved, state)
      if (patch) store.save(patch)
      saved = state
      expect(restoreRepeater(store.load()!)).toEqual(state)
      return patch
    }
    step({ type: 'open', url: 'https://a.test/', requestText: 'a' })
    step({ type: 'send', tabId: 1, sendId: 1, url: 'https://a.test/', requestText: 'a' }, { type: 'settle', sendId: 1, result: result('first') })
    step({ type: 'open', url: 'https://b.test/', requestText: 'b' })
    const edit = step({ type: 'edit', tabId: 1, requestText: 'a2' })
    expect(edit).toMatchObject({ tabs: [{ id: 1 }], sends: [] })
    expect(step({ type: 'select', tabId: 1 })).toMatchObject({ activeId: 1, tabs: [], sends: [] })
    expect(step()).toBeNull()
    for (let id = 2; id <= 55; id += 1) step({ type: 'send', tabId: 1, sendId: id, url: 'https://a.test/', requestText: `${id}` }, { type: 'settle', sendId: id, result: result(`${id}`) })
    expect(store.load()!.sends).toHaveLength(50)
    expect(lastSendId(state)).toBe(55)
    step({ type: 'close', tabId: 1 })
    expect(store.load()!.sends).toEqual([])
    work.finish()
  })

  it('keeps tabs that were used before the saved ones arrived', () => {
    const restored = run(createRepeaterState(), { type: 'open', url: 'https://old.test/', requestText: 'old 1' }, { type: 'open', url: 'https://old.test/', requestText: 'old 2' }, { type: 'select', tabId: 1 })
    const texts = (state: RepeaterState) => state.tabs.map((tab) => currentMessage(tab).requestText)
    const restore: RepeaterAction = { type: 'restore', state: restored }
    expect(run(createRepeaterState(), restore)).toEqual(restored)

    const early = run(createRepeaterState(), { type: 'open', url: 'https://new.test/', requestText: 'new' }, { type: 'send', tabId: 1, sendId: 1000, url: 'https://new.test/', requestText: 'new' }, { type: 'add' }, { type: 'select', tabId: 1 })
    const joined = run(early, restore)
    expect(texts(joined)).toEqual(['old 1', 'old 2', 'new'])
    expect(joined.tabs.map((tab) => tab.id)).toEqual([1, 2, 3])
    expect(joined).toMatchObject({ activeId: 3, nextId: 4 })
    // 戻したタブは保存済みなので、増えた分だけを書く。
    expect(repeaterPatch(restored, joined)).toMatchObject({ order: [1, 2, 3], tabs: [{ id: 3 }], sends: [{ tabId: 3, send: { id: 1000 } }] })
    expect(shownSend(activeTab(run(joined, { type: 'settle', sendId: 1000, result: result('late') })))?.result?.responseText).toBe('late')
  })

  it('does not keep waiting for a response that can no longer arrive', () => {
    const state = run(createRepeaterState(), { type: 'send', tabId: 1, sendId: 7, url: 'https://a.test/', requestText: 'a' })
    const restored = restoreRepeater(repeaterPatch(null, state)!)!
    expect(isPending(activeTab(restored))).toBe(false)
    expect(shownSend(activeTab(restored))?.result).toMatchObject({ ok: false, error: expect.stringContaining('応答を受け取る前') })
  })
})

describe('saved intruder', () => {
  const pending = (index: number): AttackRow => ({ index, payload: `p${index}`, position: null, status: null, length: null, durationMs: null, error: null, requestText: `r${index}`, responseText: '', pending: true })
  const settled = (index: number, responseText = 'ok'): AttackRow => ({ ...pending(index), status: 200, length: 2, durationMs: 3, responseText, pending: false })
  const now = (batch: number, rows: AttackRow[]): IntruderNow => ({ form: { ...DEFAULT_INTRUDER_FORM, url: 'https://a.test/', requestText: 'GET /§1§' }, sets: [{ ...emptyPayloadSet(), text: 'a\nb' }], batch, rows })

  function setupStore() {
    const work = setup().launch()
    const store = work.session().intruder
    const loadRows = () => {
      const rows: AttackRow[] = []
      for (let part = store.rows(0); part.length > 0; part = store.rows(rows.length)) rows.push(...part)
      return rows
    }
    return { work, store, loadRows }
  }

  it('writes only what changed and drops the results of the previous attack', () => {
    const { work, store, loadRows } = setupStore()
    const tracker = createIntruderTracker(null)
    let state = now(1, [pending(0), pending(1), pending(2)])
    const step = () => {
      const next = tracker.next(state)
      if (next) store.save(next.patch)
      expect(loadRows()).toEqual(state.rows)
      expect(store.load()).toEqual({ form: state.form, sets: state.sets })
      return next?.patch ?? null
    }
    expect(step()).toMatchObject({ reset: true, rows: [{ index: 0 }, { index: 1 }, { index: 2 }] })
    state = { ...state, rows: state.rows.map((row) => (row.index === 1 ? { ...settled(1), error: '接続できません', status: null } : row)) }
    expect(step()).toMatchObject({ form: null, sets: null, reset: false, rows: [{ index: 1 }] })
    expect(step()).toBeNull()
    state = { ...state, batch: 2, rows: [pending(0)] }
    expect(step()).toMatchObject({ reset: true, rows: [{ index: 0 }] })
    tracker.forget()
    expect(step()).toMatchObject({ form: state.form, sets: state.sets, reset: true, rows: [{ index: 0 }] })
    work.finish()
  })

  it('splits large results into several writes and reads', () => {
    const { work, store, loadRows } = setupStore()
    const state = now(1, Array.from({ length: 5 }, (_, index) => settled(index, String(index).repeat(ROWS_CHUNK / 2))))
    const tracker = createIntruderTracker(null)
    const sizes: number[] = []
    for (let step = tracker.next(state); step; step = step.more ? tracker.next(state) : null) {
      store.save(step.patch)
      sizes.push(step.patch.rows.length)
    }
    expect(sizes).toEqual([2, 2, 1])
    expect(store.rows(0)).toHaveLength(2)
    expect(loadRows()).toEqual(state.rows)
    work.finish()
  })

  it('does not leave replaced results in the kept file after exit', () => {
    const { workFile, launch } = setup()
    const work = launch()
    work.setKeep(true)
    const tracker = createIntruderTracker(null)
    const marker = 'replaced-secret-value'
    work.session().intruder.save(tracker.next(now(1, [settled(0, marker.repeat(10_000))]))!.patch)
    work.session().intruder.save(tracker.next(now(2, [pending(0)]))!.patch)
    work.finish()
    expect(readFileSync(workFile).includes(marker)).toBe(false)
    const next = launch()
    expect(next.session().intruder.rows(0)).toEqual([pending(0)])
    next.finish()
  })

  it('shows an attack that was cut off as stopped, without resuming it', () => {
    const { form, sets } = now(1, [])
    const { saved, interrupted } = restoreIntruder({ form, sets }, [settled(0), pending(1)])
    expect(interrupted).toBe(true)
    expect(saved.rows).toEqual([settled(0), { ...pending(1), pending: false, error: 'stopped' }])
    expect(restoreIntruder({ form, sets }, saved.rows).interrupted).toBe(false)
  })
})
