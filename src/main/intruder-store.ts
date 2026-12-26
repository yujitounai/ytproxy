import type { DatabaseSync } from 'node:sqlite'
import type { AttackRow } from '../shared/intruder-results.js'
import { ROWS_CHUNK, rowSize, type IntruderPatch, type SavedIntruder } from '../shared/intruder-saved.js'

export type IntruderStore = {
  save(patch: IntruderPatch): void
  load(): Omit<SavedIntruder, 'rows'> | null
  // from 番目から、まとまった量だけ返す。空なら終わり。
  rows(from: number): AttackRow[]
}

export function createIntruderStore(db: DatabaseSync): IntruderStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS intruder_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS intruder_results (
      idx INTEGER PRIMARY KEY,
      payload TEXT NOT NULL,
      position INTEGER,
      status INTEGER,
      length INTEGER,
      duration_ms INTEGER,
      error TEXT,
      pending INTEGER NOT NULL,
      request_text TEXT NOT NULL,
      response_text TEXT NOT NULL
    );
  `)
  const putState = db.prepare('INSERT INTO intruder_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  const getState = db.prepare('SELECT value FROM intruder_state WHERE key = ?')
  const clearRows = db.prepare('DELETE FROM intruder_results')
  const putRow = db.prepare(`
    INSERT OR REPLACE INTO intruder_results (idx, payload, position, status, length, duration_ms, error, pending, request_text, response_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const getRows = db.prepare('SELECT * FROM intruder_results WHERE idx >= ? ORDER BY idx')

  function read<Value>(key: string): Value | null {
    const row = getState.get(key) as { value: string } | undefined
    return row ? (JSON.parse(row.value) as Value) : null
  }

  return {
    save(patch) {
      db.exec('BEGIN')
      try {
        if (patch.form) putState.run('form', JSON.stringify(patch.form))
        if (patch.sets) putState.run('sets', JSON.stringify(patch.sets))
        if (patch.reset) clearRows.run()
        for (const row of patch.rows) {
          putRow.run(row.index, row.payload, row.position, row.status, row.length, row.durationMs, row.error, row.pending ? 1 : 0, row.requestText, row.responseText)
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    load() {
      const form = read<SavedIntruder['form']>('form')
      const sets = read<SavedIntruder['sets']>('sets')
      return form && sets ? { form, sets } : null
    },
    rows(from) {
      const rows: AttackRow[] = []
      let size = 0
      for (const raw of getRows.iterate(from)) {
        const row: AttackRow = {
          index: raw.idx as number,
          payload: raw.payload as string,
          position: raw.position as number | null,
          status: raw.status as number | null,
          length: raw.length as number | null,
          durationMs: raw.duration_ms as number | null,
          error: raw.error as string | null,
          pending: raw.pending === 1,
          requestText: raw.request_text as string,
          responseText: raw.response_text as string,
        }
        rows.push(row)
        size += rowSize(row)
        if (size >= ROWS_CHUNK) break
      }
      return rows
    },
  }
}
