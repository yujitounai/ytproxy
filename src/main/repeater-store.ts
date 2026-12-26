import type { DatabaseSync } from 'node:sqlite'
import type { RepeaterPatch, StoredRepeater } from '../shared/repeater-saved.js'

export type RepeaterStore = {
  save(patch: RepeaterPatch): void
  load(): StoredRepeater | null
}

export function createRepeaterStore(db: DatabaseSync): RepeaterStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS repeater_state (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS repeater_tabs (id INTEGER PRIMARY KEY, at INTEGER, draft TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS repeater_sends (
      id INTEGER PRIMARY KEY,
      tab_id INTEGER NOT NULL,
      url TEXT NOT NULL,
      request_text TEXT NOT NULL,
      result TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS repeater_sends_tab ON repeater_sends(tab_id, id);
  `)
  const putState = db.prepare('INSERT INTO repeater_state (id, value) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value')
  const getState = db.prepare('SELECT value FROM repeater_state WHERE id = 1')
  const putTab = db.prepare('INSERT INTO repeater_tabs (id, at, draft) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at, draft = excluded.draft')
  const getTabs = db.prepare('SELECT id, at, draft FROM repeater_tabs')
  const dropTabs = db.prepare('DELETE FROM repeater_tabs WHERE id NOT IN (SELECT value FROM json_each(?))')
  const putSend = db.prepare(`
    INSERT INTO repeater_sends (id, tab_id, url, request_text, result) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET tab_id = excluded.tab_id, url = excluded.url, request_text = excluded.request_text, result = excluded.result
  `)
  const getSends = db.prepare('SELECT id, tab_id, url, request_text, result FROM repeater_sends ORDER BY id')
  const dropSends = db.prepare('DELETE FROM repeater_sends WHERE tab_id = ? AND id NOT IN (SELECT value FROM json_each(?))')
  const dropOrphans = db.prepare('DELETE FROM repeater_sends WHERE tab_id NOT IN (SELECT id FROM repeater_tabs)')

  return {
    save(patch) {
      db.exec('BEGIN')
      try {
        putState.run(JSON.stringify({ order: patch.order, activeId: patch.activeId, nextId: patch.nextId }))
        dropTabs.run(JSON.stringify(patch.order))
        for (const tab of patch.tabs) {
          putTab.run(tab.id, tab.at, JSON.stringify(tab.draft))
          dropSends.run(tab.id, JSON.stringify(tab.sendIds))
        }
        for (const { tabId, send } of patch.sends) putSend.run(send.id, tabId, send.url, send.requestText, JSON.stringify(send.result))
        dropOrphans.run()
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    load() {
      const state = getState.get() as { value: string } | undefined
      if (!state) return null
      const tabs = getTabs.all() as Array<{ id: number; at: number | null; draft: string }>
      const sends = getSends.all() as Array<{ id: number; tab_id: number; url: string; request_text: string; result: string }>
      return {
        ...(JSON.parse(state.value) as Pick<StoredRepeater, 'order' | 'activeId' | 'nextId'>),
        tabs: tabs.map((tab) => ({ id: tab.id, at: tab.at, draft: JSON.parse(tab.draft) })),
        sends: sends.map((send) => ({
          tabId: send.tab_id,
          send: { id: send.id, url: send.url, requestText: send.request_text, result: JSON.parse(send.result) },
        })),
      }
    },
  }
}
