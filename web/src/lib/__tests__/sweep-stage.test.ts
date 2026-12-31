import { describe, expect, it } from 'vitest'
import { STATES } from '../../../e2e/sweep/manifest'
import { needsVault, staged, unexpected } from '../../../e2e/sweep/stage'

describe('staged', () => {
  it('undoes the staging after a shot that failed, and still reports the failure', async () => {
    let relay = 'working'
    const run = staged(
      async () => {
        relay = 'broken'
        return async () => void (relay = 'working')
      },
      async () => {
        expect(relay).toBe('broken')
        throw new Error('never settled')
      },
    )
    await expect(run).rejects.toThrow('never settled')
    expect(relay).toBe('working')
  })

  it('returns the shot when there is nothing to undo', async () => {
    await expect(staged(async () => {}, async () => 7)).resolves.toBe(7)
  })
})

describe('unexpected', () => {
  const state = STATES.find((s) => s.id === 'search-ask-failed')!
  const staged503 = '503 POST https://ai.example.com/v1/chat/completions'

  it('leaves out what the state said it would cause', () => {
    expect(unexpected([staged503], state.expected)).toEqual([])
  })

  it('keeps everything else, including near misses', () => {
    const others = [
      '500 POST https://ai.example.com/v1/chat/completions',
      '503 GET http://127.0.0.1:8797/v0/blobs',
      'POST https://ai.example.com/v1/chat/completions (net::ERR_FAILED)',
      'Uncaught TypeError: 503 is not a function',
    ]
    expect(unexpected([staged503, ...others], state.expected)).toEqual(others)
  })

  it('keeps everything when a state expects nothing', () => {
    expect(unexpected([staged503])).toEqual([staged503])
  })

  it('is not thrown off by a global pattern', () => {
    expect(unexpected(['x1', 'x2', 'x3'], [/x/g])).toEqual([])
  })
})

describe('needsVault', () => {
  const pick = (...ids: string[]) => STATES.filter((s) => ids.includes(s.id))

  it('skips the full vault for empty and cold states', () => {
    expect(needsVault(pick('home-empty', 'unlock-wrong', 'onboard-confirm-wrong', 'share-recipient-expired'))).toBe(false)
  })

  it('builds it for a vault state, or a cold one that opens a real link', () => {
    expect(needsVault(pick('home-empty', 'home'))).toBe(true)
    expect(needsVault(pick('share-recipient'))).toBe(true)
  })
})
