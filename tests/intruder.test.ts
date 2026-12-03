import { describe, expect, it } from 'vitest'
import { ATTACK_LIMIT, attackPlan, PAYLOAD_FILE_LIMIT, payloadLines, payloadTextFromBytes, positionCount } from '../src/shared/intruder.js'

const request = 'GET /§id§ HTTP/1.1\nX-Token: §tok§\n\n'

describe('intruder positions', () => {
  it('replaces one position at a time for sniper', () => {
    const plan = attackPlan(request, 'sniper', ['A\nB'])
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.positions).toBe(2)
    expect(plan.requests.map((item) => [item.position, item.payload, item.requestText])).toEqual([
      [1, 'A', 'GET /A HTTP/1.1\nX-Token: tok\n\n'],
      [1, 'B', 'GET /B HTTP/1.1\nX-Token: tok\n\n'],
      [2, 'A', 'GET /id HTTP/1.1\nX-Token: A\n\n'],
      [2, 'B', 'GET /id HTTP/1.1\nX-Token: B\n\n'],
    ])
  })

  it('puts the same payload in every position for battering ram', () => {
    const plan = attackPlan(request, 'battering-ram', ['A\nB'])
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.requests.map((item) => item.requestText)).toEqual([
      'GET /A HTTP/1.1\nX-Token: A\n\n',
      'GET /B HTTP/1.1\nX-Token: B\n\n',
    ])
  })

  it('walks payload sets together for pitchfork and crosses them for cluster bomb', () => {
    const pitch = attackPlan(request, 'pitchfork', ['1\n2\n3', 'a\nb'])
    expect(pitch.ok).toBe(true)
    if (!pitch.ok) return
    expect(pitch.requests.map((item) => item.requestText)).toEqual([
      'GET /1 HTTP/1.1\nX-Token: a\n\n',
      'GET /2 HTTP/1.1\nX-Token: b\n\n',
    ])
    const bomb = attackPlan(request, 'cluster-bomb', ['1\n2', 'a\nb'])
    expect(bomb.ok).toBe(true)
    if (!bomb.ok) return
    expect(bomb.requests.map((item) => item.payload)).toEqual(['1, a', '1, b', '2, a', '2, b'])
  })

  it('rejects an open marker, a missing payload, and too many combinations', () => {
    expect(positionCount('GET /§1 HTTP/1.1\n\n')).toBe(0)
    expect(attackPlan('GET /§1 HTTP/1.1\n\n', 'sniper', ['a'])).toMatchObject({ ok: false })
    expect(attackPlan('GET /§1§ HTTP/1.1\n\n', 'sniper', [''])).toMatchObject({ ok: false })
    expect(attackPlan(request, 'cluster-bomb', ['only-one'])).toMatchObject({ ok: false })
    const wide = `${'x\n'.repeat(ATTACK_LIMIT)}`
    expect(attackPlan('GET /§a§/§b§ HTTP/1.1\n\n', 'cluster-bomb', [wide, '1\n2'])).toMatchObject({ ok: false })
  })

  it('reads a payload file as utf-8 lines and rejects binary or oversized input', () => {
    const text = payloadTextFromBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0x41, 0x0d, 0x0a, 0x42]))
    expect(text).toEqual({ ok: true, text: 'A\nB' })
    if (text.ok) expect(payloadLines(text.text)).toEqual(['A', 'B'])
    expect(payloadTextFromBytes(new Uint8Array([0x41, 0x00, 0x42])).ok).toBe(false)
    expect(payloadTextFromBytes(new Uint8Array([0xff])).ok).toBe(false)
    expect(payloadTextFromBytes(new Uint8Array(PAYLOAD_FILE_LIMIT + 1)).ok).toBe(false)
  })
})
