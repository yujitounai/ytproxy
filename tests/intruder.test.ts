import { describe, expect, it } from 'vitest'
import { ATTACK_LIMIT, attackPlan, attackPlanFromSets, autoMarkPositions, buildPayloads, emptyPayloadSet, PAYLOAD_FILE_LIMIT, payloadLines, payloadTextFromBytes, positionCount } from '../src/shared/intruder.js'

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

describe('payload types', () => {
  const numbers = (patch: Partial<ReturnType<typeof emptyPayloadSet>['numbers']>) => ({
    ...emptyPayloadSet(),
    type: 'numbers' as const,
    numbers: { ...emptyPayloadSet().numbers, ...patch },
  })

  it('counts up with a step and pads to the minimum digits', () => {
    expect(buildPayloads(numbers({ from: '1', to: '10', step: '3', minDigits: '3' }))).toEqual({ ok: true, payloads: ['001', '004', '007', '010'] })
  })

  it('counts down and writes hex', () => {
    expect(buildPayloads(numbers({ from: '20', to: '10', step: '-5', radix: '16' }))).toEqual({ ok: true, payloads: ['14', 'f', 'a'] })
    expect(buildPayloads(numbers({ from: '-2', to: '1', step: '1' }))).toEqual({ ok: true, payloads: ['-2', '-1', '0', '1'] })
  })

  it('rejects ranges that cannot work', () => {
    expect(buildPayloads(numbers({ from: '1', to: '10', step: '0' })).ok).toBe(false)
    expect(buildPayloads(numbers({ from: '10', to: '1', step: '1' })).ok).toBe(false)
    expect(buildPayloads(numbers({ from: 'a', to: '1' })).ok).toBe(false)
    expect(buildPayloads(numbers({ from: '1', to: '1.5' })).ok).toBe(false)
    expect(buildPayloads(numbers({ from: '0', to: String(ATTACK_LIMIT), step: '1' })).ok).toBe(false)
    expect(buildPayloads(numbers({ minDigits: '99' })).ok).toBe(false)
  })

  it('applies processing steps in order', () => {
    const set = {
      ...emptyPayloadSet(),
      text: 'a b\n日',
      steps: [
        { kind: 'prefix' as const, value: 'id=' },
        { kind: 'url-encode' as const, value: '' },
        { kind: 'suffix' as const, value: '&x' },
      ],
    }
    expect(buildPayloads(set)).toEqual({ ok: true, payloads: ['id%3Da%20b&x', 'id%3D%E6%97%A5&x'] })
    expect(buildPayloads({ ...emptyPayloadSet(), text: 'admin:日', steps: [{ kind: 'base64', value: '' }] })).toEqual({
      ok: true,
      payloads: [Buffer.from('admin:日').toString('base64')],
    })
  })

  it('builds an attack from sets and names the set that failed', () => {
    const plan = attackPlanFromSets('GET /§a§ HTTP/1.1\n\n', 'sniper', [numbers({ from: '1', to: '3', minDigits: '2' })])
    expect(plan.ok && plan.requests.map((item) => item.requestText)).toEqual(['GET /01 HTTP/1.1\n\n', 'GET /02 HTTP/1.1\n\n', 'GET /03 HTTP/1.1\n\n'])
    const bad = attackPlanFromSets('GET /§a§/§b§ HTTP/1.1\n\n', 'pitchfork', [emptyPayloadSet(), numbers({ step: '0' })])
    expect(bad).toEqual({ ok: false, error: expect.stringContaining('Payload set 2') })
  })

  const dates = (patch: Partial<ReturnType<typeof emptyPayloadSet>['dates']>) => ({
    ...emptyPayloadSet(),
    type: 'dates' as const,
    dates: { ...emptyPayloadSet().dates, ...patch },
  })

  it('lists dates by day, week, month and year', () => {
    expect(buildPayloads(dates({ from: '2024-02-27', to: '2024-03-02' }))).toEqual({
      ok: true,
      payloads: ['2024-02-27', '2024-02-28', '2024-02-29', '2024-03-01', '2024-03-02'],
    })
    expect(buildPayloads(dates({ from: '2024-01-01', to: '2024-01-22', step: '1', unit: 'week' }))).toEqual({
      ok: true,
      payloads: ['2024-01-01', '2024-01-08', '2024-01-15', '2024-01-22'],
    })
    expect(buildPayloads(dates({ from: '2024-01-31', to: '2024-04-30', unit: 'month', format: 'yyyyMMdd' }))).toEqual({
      ok: true,
      payloads: ['20240131', '20240229', '20240331', '20240430'],
    })
    expect(buildPayloads(dates({ from: '2022-06-15', to: '2024-06-15', unit: 'year', format: "yy/M/d" }))).toEqual({
      ok: true,
      payloads: ['22/6/15', '23/6/15', '24/6/15'],
    })
  })

  it('counts dates down and keeps quoted text in the format', () => {
    expect(buildPayloads(dates({ from: '2024-03-02', to: '2024-02-29', step: '-1', format: "yyyy-MM-dd'T'00" }))).toEqual({
      ok: true,
      payloads: ['2024-03-02T00', '2024-03-01T00', '2024-02-29T00'],
    })
  })

  it('rejects impossible dates and unbounded ranges', () => {
    expect(buildPayloads(dates({ from: '2023-02-29' })).ok).toBe(false)
    expect(buildPayloads(dates({ from: '2024-1-1' })).ok).toBe(false)
    expect(buildPayloads(dates({ step: '0' })).ok).toBe(false)
    expect(buildPayloads(dates({ from: '2024-02-01', to: '2024-01-01' })).ok).toBe(false)
    expect(buildPayloads(dates({ from: '2000-01-01', to: '2024-01-01' })).ok).toBe(false)
    expect(buildPayloads(dates({ format: '' })).ok).toBe(false)
  })
})

describe('auto marking', () => {
  it('marks query values and cookie values, not the path or names', () => {
    const result = autoMarkPositions('GET /a/b?x=1&y=&flag&z=a%20b HTTP/1.1\nHost: h\nCookie: sid=abc; theme=dark\n\n')
    expect(result).toEqual({
      text: 'GET /a/b?x=§1§&y=§§&flag&z=§a%20b§ HTTP/1.1\nHost: h\nCookie: sid=§abc§; theme=§dark§\n\n',
      count: 5,
    })
  })

  it('marks form body values and keeps CRLF line endings', () => {
    const result = autoMarkPositions('POST /login HTTP/1.1\r\nContent-Type: application/x-www-form-urlencoded\r\n\r\nuser=a&pass=b')
    expect(result.text).toBe('POST /login HTTP/1.1\r\nContent-Type: application/x-www-form-urlencoded\r\n\r\nuser=§a§&pass=§b§')
    expect(result.count).toBe(2)
  })

  it('marks JSON values but not keys', () => {
    const result = autoMarkPositions('POST /api HTTP/1.1\nContent-Type: application/json\n\n{"name":"a \\"q\\"","n":-1.5,"ok":true,"list":["x",2],"o":{"k":null}}')
    expect(result.text).toBe(
      'POST /api HTTP/1.1\nContent-Type: application/json\n\n{"name":"§a \\"q\\"§","n":§-1.5§,"ok":§true§,"list":["§x§",§2§],"o":{"k":§null§}}',
    )
    expect(result.count).toBe(6)
  })

  it('replaces marks that are already there and reports nothing to mark', () => {
    expect(autoMarkPositions('GET /?a=§old§ HTTP/1.1\n\n').text).toBe('GET /?a=§old§ HTTP/1.1\n\n')
    expect(autoMarkPositions('GET /plain HTTP/1.1\nHost: h\n\n')).toEqual({ text: 'GET /plain HTTP/1.1\nHost: h\n\n', count: 0 })
    const marked = autoMarkPositions('GET /?a=1&b=2 HTTP/1.1\n\n').text
    expect(positionCount(marked)).toBe(2)
  })

  it('marks path segments and header values only when asked', () => {
    const request = 'GET /api/v1/users/42?id=7 HTTP/1.1\nHost: h\nUser-Agent: curl/8\nAuthorization: Bearer t\nContent-Length: 0\nCookie: a=b\n\n'
    expect(autoMarkPositions(request).text).toBe('GET /api/v1/users/42?id=§7§ HTTP/1.1\nHost: h\nUser-Agent: curl/8\nAuthorization: Bearer t\nContent-Length: 0\nCookie: a=§b§\n\n')
    expect(autoMarkPositions(request, { path: true }).text).toBe(
      'GET /§api§/§v1§/§users§/§42§?id=§7§ HTTP/1.1\nHost: h\nUser-Agent: curl/8\nAuthorization: Bearer t\nContent-Length: 0\nCookie: a=§b§\n\n',
    )
    expect(autoMarkPositions(request, { headers: true }).text).toBe(
      'GET /api/v1/users/42?id=§7§ HTTP/1.1\nHost: h\nUser-Agent: §curl/8§\nAuthorization: §Bearer t§\nContent-Length: 0\nCookie: a=§b§\n\n',
    )
  })

  it('handles an absolute-form target and a path with no query', () => {
    expect(autoMarkPositions('GET http://h.test/a//b HTTP/1.1\n\n', { path: true }).text).toBe('GET http://h.test/§a§//§b§ HTTP/1.1\n\n')
    expect(autoMarkPositions('GET / HTTP/1.1\n\n', { path: true })).toEqual({ text: 'GET / HTTP/1.1\n\n', count: 0 })
    expect(autoMarkPositions('OPTIONS * HTTP/1.1\n\n', { path: true }).count).toBe(0)
  })

  it('marks multipart text parts and file names, not file contents', () => {
    const body = [
      '--XX',
      'Content-Disposition: form-data; name="title"',
      '',
      'hello',
      '--XX',
      'Content-Disposition: form-data; name="f"; filename="a.png"',
      'Content-Type: image/png',
      '',
      'BINARY',
      '--XX--',
      '',
    ].join('\r\n')
    const result = autoMarkPositions(`POST /up HTTP/1.1\r\nContent-Type: multipart/form-data; boundary=XX\r\n\r\n${body}`)
    expect(result.count).toBe(2)
    expect(result.text).toContain('\r\n\r\n§hello§\r\n--XX')
    expect(result.text).toContain('filename="§a.png§"')
    expect(result.text).toContain('BINARY')
    expect(result.text).not.toContain('§BINARY')
  })

  it('marks XML text and attribute values, not names, comments or namespaces', () => {
    const xml = '<?xml version="1.0"?>\n<a xmlns="urn:x" id="7">\n  <!-- note -->\n  <b k=\'v\'>text</b>\n  <c><![CDATA[raw]]></c>\n  <d/>\n</a>'
    const result = autoMarkPositions(`POST /s HTTP/1.1\nContent-Type: text/xml\n\n${xml}`)
    expect(result.text).toBe(
      `POST /s HTTP/1.1\nContent-Type: text/xml\n\n<?xml version="1.0"?>\n<a xmlns="urn:x" id="§7§">\n  <!-- note -->\n  <b k='§v§'>§text§</b>\n  <c><![CDATA[§raw§]]></c>\n  <d/>\n</a>`,
    )
    expect(result.count).toBe(4)
  })
})
