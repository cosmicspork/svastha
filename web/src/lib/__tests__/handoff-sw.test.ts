import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KEEP_MS, keepKey, takeKey } from '../handoff-sw'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const key = new Uint8Array(32).fill(9)

describe('holding the device key between two pages', () => {
  it('gives it back once, and only for its token', async () => {
    const kept = keepKey('a', key)
    expect(takeKey('b')).toBeNull()
    expect(takeKey('a')).toEqual(key)
    expect(takeKey('a')).toBeNull()
    await kept // the worker need not stay alive any longer
  })

  it('forgets it when nobody comes back in time', async () => {
    const kept = keepKey('a', key)
    vi.advanceTimersByTime(KEEP_MS)
    await kept
    expect(takeKey('a')).toBeNull()
  })
})
