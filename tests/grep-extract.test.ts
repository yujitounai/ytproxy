import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createExtractor, EXTRACT_TIME_LIMIT, type ExtractWorker } from '../src/renderer/grep-extract.js'
import type { AttackResult } from '../src/shared/intruder-results.js'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

function row(index: number, patch: Partial<AttackResult> = {}): AttackResult {
  return { index, payload: '', position: 1, status: 200, length: 1, durationMs: 1, responseText: `r${index}`, pending: false, ...patch }
}

function setup() {
  const sent: string[] = []
  const worker: ExtractWorker = {
    postMessage: (message) => void ('text' in message && sent.push(message.text)),
    terminate: vi.fn(),
    onmessage: null,
    onerror: null,
  }
  const reply = (data: { ready: true } | { value: string | null }) => worker.onmessage?.({ data } as MessageEvent)
  const values: [number, string | null][] = []
  const onStop = vi.fn()
  const extractor = createExtractor({ pattern: 'x', worker, onValues: (items) => values.push(...items.map(([item, value]) => [item.index, value] as [number, string | null])), onStop })
  return { sent, worker, reply, values, onStop, extractor }
}

it('sends finished rows one at a time and never the same row twice', () => {
  const { sent, reply, values, extractor } = setup()
  const rows = [row(0), row(1, { pending: true }), row(2)]
  extractor.add(rows)
  expect(sent).toEqual([])
  reply({ ready: true })
  extractor.add(rows)
  expect(sent).toEqual(['r0'])
  reply({ value: 'a' })
  expect(sent).toEqual(['r0', 'r2'])
  reply({ value: null })
  expect(values).toEqual([[0, 'a'], [2, null]])
  extractor.add([row(3)])
  expect(sent.at(-1)).toBe('r3')
})

it('stops on a slow response, keeps earlier values and examines nothing more', () => {
  const { sent, worker, reply, values, onStop, extractor } = setup()
  const slow = row(1)
  extractor.add([row(0), slow, row(2)])
  vi.advanceTimersByTime(EXTRACT_TIME_LIMIT * 5)
  expect(onStop).not.toHaveBeenCalled()
  reply({ ready: true })
  reply({ value: 'a' })
  vi.advanceTimersByTime(EXTRACT_TIME_LIMIT + 50)
  expect(onStop).toHaveBeenCalledExactlyOnceWith('slow', slow)
  expect(worker.terminate).toHaveBeenCalled()
  expect(values).toEqual([[0, 'a']])
  extractor.add([row(3)])
  expect(sent).toEqual(['r0', 'r1'])
})

it('does not report a stop after it was closed', () => {
  const { reply, onStop, extractor } = setup()
  extractor.add([row(0)])
  reply({ ready: true })
  extractor.close()
  vi.advanceTimersByTime(EXTRACT_TIME_LIMIT * 5)
  expect(onStop).not.toHaveBeenCalled()
})
