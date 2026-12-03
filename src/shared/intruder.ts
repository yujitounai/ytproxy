export const ATTACK_LIMIT = 5000
export const PAYLOAD_FILE_LIMIT = 1024 * 1024
export const POSITION_MARK = '§'

export type AttackType = 'sniper' | 'battering-ram' | 'pitchfork' | 'cluster-bomb'

export type AttackRequest = {
  payload: string
  position: number | null
  requestText: string
}

export type AttackPlan = { ok: true; positions: number; requests: AttackRequest[] } | { ok: false; error: string }

export function positionCount(requestText: string): number {
  const marks = requestText.split(POSITION_MARK).length - 1
  if (marks % 2 !== 0) return 0
  return marks / 2
}

export function payloadTextFromBytes(bytes: Uint8Array): { ok: true; text: string } | { ok: false; error: string } {
  if (bytes.byteLength > PAYLOAD_FILE_LIMIT) return { ok: false, error: 'ペイロードファイルは 1MB までです' }
  for (const byte of bytes) {
    if (byte === 0) return { ok: false, error: 'テキストファイルを選んでください' }
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { ok: false, error: 'UTF-8 のテキストファイルを選んでください' }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  return { ok: true, text: text.replace(/\r\n/g, '\n').replace(/\r/g, '\n') }
}

export function payloadLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

export function attackPlan(requestText: string, type: AttackType, payloadSets: string[]): AttackPlan {
  const parsed = parsePositions(requestText)
  if (!parsed.ok) return parsed
  const sets = payloadSets.map(payloadLines)
  if (type === 'sniper' || type === 'battering-ram') {
    const payloads = sets[0] ?? []
    if (payloads.length === 0) return { ok: false, error: 'ペイロードを 1 行ずつ入れてください' }
    const requests = type === 'sniper' ? sniper(parsed.literals, parsed.values, payloads) : batteringRam(parsed.literals, parsed.values, payloads)
    return limit(parsed.values.length, requests)
  }
  if (sets.length < parsed.values.length) {
    return { ok: false, error: `攻撃位置が ${parsed.values.length} 個あるので、ペイロードセットも ${parsed.values.length} 個必要です` }
  }
  const used = sets.slice(0, parsed.values.length)
  if (used.some((set) => set.length === 0)) return { ok: false, error: '空のペイロードセットがあります' }
  const requests = type === 'pitchfork' ? pitchfork(parsed.literals, used) : clusterBomb(parsed.literals, used)
  if (!requests.ok) return requests
  return limit(parsed.values.length, requests.requests)
}

function sniper(literals: string[], values: string[], payloads: string[]): AttackRequest[] {
  const requests: AttackRequest[] = []
  values.forEach((_, position) => {
    for (const payload of payloads) {
      const next = values.slice()
      next[position] = payload
      requests.push({ payload, position: position + 1, requestText: assemble(literals, next) })
    }
  })
  return requests
}

function batteringRam(literals: string[], values: string[], payloads: string[]): AttackRequest[] {
  return payloads.map((payload) => ({
    payload,
    position: null,
    requestText: assemble(literals, values.map(() => payload)),
  }))
}

function pitchfork(literals: string[], sets: string[][]): { ok: true; requests: AttackRequest[] } {
  const count = Math.min(...sets.map((set) => set.length))
  const requests: AttackRequest[] = []
  for (let index = 0; index < count; index += 1) {
    const values = sets.map((set) => set[index] ?? '')
    requests.push({ payload: values.join(', '), position: null, requestText: assemble(literals, values) })
  }
  return { ok: true, requests }
}

function clusterBomb(literals: string[], sets: string[][]): { ok: true; requests: AttackRequest[] } | { ok: false; error: string } {
  let rows: string[][] = [[]]
  for (const set of sets) {
    const next: string[][] = []
    for (const row of rows) {
      for (const payload of set) {
        next.push([...row, payload])
        if (next.length > ATTACK_LIMIT) return { ok: false, error: `送信が ${ATTACK_LIMIT} 件を超えます` }
      }
    }
    rows = next
  }
  return {
    ok: true,
    requests: rows.map((values) => ({ payload: values.join(', '), position: null, requestText: assemble(literals, values) })),
  }
}

function limit(positions: number, requests: AttackRequest[]): AttackPlan {
  if (requests.length > ATTACK_LIMIT) return { ok: false, error: `送信が ${ATTACK_LIMIT} 件を超えます` }
  return { ok: true, positions, requests }
}

function parsePositions(requestText: string): { ok: true; literals: string[]; values: string[] } | { ok: false; error: string } {
  const parts = requestText.split(POSITION_MARK)
  if (parts.length === 1) return { ok: false, error: '§ で置き換える箇所を囲んでください' }
  if (parts.length % 2 === 0) return { ok: false, error: '§ の対応が取れていません' }
  const literals: string[] = []
  const values: string[] = []
  parts.forEach((part, index) => {
    if (index % 2 === 0) literals.push(part)
    else values.push(part)
  })
  return { ok: true, literals, values }
}

function assemble(literals: string[], values: string[]): string {
  let text = ''
  values.forEach((value, index) => {
    text += literals[index] ?? ''
    text += value
  })
  return text + (literals[values.length] ?? '')
}
