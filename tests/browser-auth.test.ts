import { describe, expect, it } from 'vitest'
import { createAuthQueue, type AuthChallenge } from '../src/main/browser-auth.js'

const basic: AuthChallenge = {
  url: 'https://app.example/admin',
  host: 'app.example',
  port: 443,
  realm: 'Admin',
  scheme: 'basic',
  isProxy: false,
}

describe('browser auth queue', () => {
  it('asks once and gives the same answer to every waiter for that realm', () => {
    const queue = createAuthQueue()
    const answers: string[] = []
    const first = queue.push(basic, (reply) => answers.push(reply.username ?? 'cancel'))
    const again = queue.push({ ...basic, url: 'https://app.example/other' }, (reply) => answers.push(reply.password ?? 'cancel'))
    expect(first?.host).toBe('app.example')
    expect(again).toBeNull()
    expect(queue.settle(first?.id ?? 0, { username: 'yuji', password: 'secret' })).toEqual({ ok: true, next: null })
    expect(answers).toEqual(['yuji', 'secret'])
  })

  it('keeps a different realm behind the one on screen', () => {
    const queue = createAuthQueue()
    const seen: string[] = []
    const first = queue.push(basic, (reply) => seen.push(`a:${reply.username}`))
    expect(queue.push({ ...basic, realm: 'Other' }, (reply) => seen.push(`b:${reply.username}`))).toBeNull()
    const settled = queue.settle(first?.id ?? 0, { username: 'one', password: 'p' })
    expect(settled.ok && settled.next?.realm).toBe('Other')
    expect(seen).toEqual(['a:one'])
    queue.settle(settled.ok ? (settled.next?.id ?? 0) : 0, { username: null, password: null })
    expect(seen).toEqual(['a:one', 'b:null'])
  })

  it('ignores an answer for a prompt that is not showing', () => {
    const queue = createAuthQueue()
    const first = queue.push(basic, () => {
      throw new Error('should stay open')
    })
    expect(queue.settle((first?.id ?? 0) + 1, { username: 'x', password: 'y' })).toEqual({ ok: false })
    expect(queue.current()?.id).toBe(first?.id)
  })

  it('cancels every pending prompt', () => {
    const queue = createAuthQueue()
    const seen: Array<string | null> = []
    queue.push(basic, (reply) => seen.push(reply.username))
    queue.push({ ...basic, host: 'other.example' }, (reply) => seen.push(reply.username))
    queue.cancelAll()
    expect(seen).toEqual([null, null])
    expect(queue.current()).toBeNull()
  })

  it('withdraws one waiter and drops the prompt once nobody is waiting for it', () => {
    const queue = createAuthQueue()
    const seen: string[] = []
    const one = (reply: { username: string | null }) => seen.push(`one:${reply.username}`)
    const two = (reply: { username: string | null }) => seen.push(`two:${reply.username}`)
    const other = (reply: { username: string | null }) => seen.push(`other:${reply.username}`)
    const first = queue.push(basic, one)
    queue.push(basic, two)
    queue.push({ ...basic, realm: 'Other' }, other)
    expect(queue.withdraw(one)).toEqual({ removed: true, wasShowing: false, next: first })
    const gone = queue.withdraw(two)
    expect(gone.removed && gone.wasShowing && gone.next?.realm).toBe('Other')
    expect(queue.withdraw(two).removed).toBe(false)
    expect(queue.settle(gone.next?.id ?? 0, { username: 'u', password: 'p' }).ok).toBe(true)
    expect(seen).toEqual(['other:u'])
  })
})
