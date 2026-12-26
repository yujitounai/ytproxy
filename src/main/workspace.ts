import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { WorkState } from '../shared/types.js'
import { discardSession, openSessionLog, removeSessionFile, type SessionLog } from './session-log.js'

export type Workspace = {
  session(): SessionLog
  state(): WorkState
  setKeep(keep: boolean): void
  finish(): void
}

// 残した作業のファイルがあること自体を「引き継ぐ」の設定にする。設定ファイルと食い違って、作業が消えたり残ったりしない。
export function openWorkspace(paths: { workDir: string; tempFile: string }): Workspace {
  const workFile = join(paths.workDir, 'work.sqlite3')
  let state: WorkState = { mode: 'off', reason: null }
  let unlock: (() => void) | null = null
  let session: SessionLog | null = null

  if (existsSync(workFile)) {
    try {
      unlock = lockWork(paths.workDir)
      if (unlock) {
        session = openSessionLog(workFile)
        session.settleUnfinished()
        state = { mode: 'on', reason: null }
      } else {
        state = { mode: 'busy', reason: null }
      }
    } catch (cause) {
      session?.close()
      session = null
      state = { mode: 'broken', reason: messageOf(cause) }
    }
  }
  let current: SessionLog = session ?? openSessionLog(paths.tempFile)

  function release(): void {
    unlock?.()
    unlock = null
  }

  function keep(): void {
    mkdirSync(paths.workDir, { recursive: true, mode: 0o700 })
    chmodSync(paths.workDir, 0o700)
    unlock = lockWork(paths.workDir)
    if (!unlock) throw new Error('ほかの ytProxy が作業を残しています')
    const draft = `${workFile}.tmp`
    let placed = false
    try {
      if (existsSync(workFile)) throw new Error('ほかの ytProxy が残した作業があります。再起動すると開きます')
      // 途中で落ちても、書きかけを次の起動で開かないように、別名で作ってから置く。
      removeSessionFile(draft)
      removeSessionFile(workFile)
      current.copyTo(draft)
      renameSync(draft, workFile)
      placed = true
      const next = openSessionLog(workFile)
      const old = current
      current = next
      state = { mode: 'on', reason: null }
      dropQuietly(old)
    } catch (cause) {
      if (placed) removeSessionFile(workFile)
      removeSessionFile(draft)
      release()
      throw cause
    }
  }

  function forget(): void {
    if (state.mode === 'on') {
      removeSessionFile(paths.tempFile)
      current.copyTo(paths.tempFile)
      const next = openSessionLog(paths.tempFile)
      const old = current
      current = next
      old.close()
    }
    try {
      // 開けなかったのがロックの失敗なら、ここで取り直す。
      unlock ??= lockWork(paths.workDir)
      if (!unlock) throw new Error('ほかの ytProxy が使っています')
      removeSessionFile(workFile)
    } catch (cause) {
      state = { mode: 'broken', reason: `ファイルを消せませんでした: ${messageOf(cause)}` }
      throw new Error(state.reason ?? '')
    }
    release()
    state = { mode: 'off', reason: null }
  }

  return {
    session: () => current,
    state: () => state,
    setKeep(wanted) {
      if (wanted === (state.mode !== 'off')) return
      if (state.mode === 'busy') throw new Error('ほかの ytProxy が作業を使っています。そちらで切り替えてください')
      if (wanted) keep()
      else forget()
    },
    finish() {
      if (state.mode === 'on') {
        // 閉じたタブや前の攻撃の結果を、残すファイルに置いていかない。
        current.reclaim()
        current.close()
      } else {
        discardSession(current)
      }
      release()
    },
  }
}

// 同じ作業を 2 つのアプリが同時に書かないようにする。OS のロックなので、異常終了しても残らない。
function lockWork(dir: string): (() => void) | null {
  const db = new DatabaseSync(join(dir, 'lock.sqlite3'))
  try {
    db.exec('PRAGMA busy_timeout = 0')
    db.exec('BEGIN EXCLUSIVE')
    return () => db.close()
  } catch (cause) {
    db.close()
    if (cause instanceof Error && 'errcode' in cause && cause.errcode === 5) return null
    throw cause
  }
}

function dropQuietly(session: SessionLog): void {
  try {
    discardSession(session)
  } catch (cause) {
    // 一時ファイルは、次の起動時にも片付ける。
    console.error('[webproxy] session', cause)
  }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
