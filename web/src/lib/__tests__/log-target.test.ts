import { describe, expect, it, vi } from 'vitest'

vi.mock('../svastha', () => ({}))

import { addsTo, kindsFor, targetFor } from '../log-target'
import type { Share } from '../shared'

const share = (over: Partial<Share> = {}): Share => ({
  ownerEd: 'a'.repeat(64),
  ownerX: 'b'.repeat(64),
  label: 'Alex',
  wrappedKeyHex: '',
  hue: 'a',
  acceptedAt: '',
  access: { role: 'contributor', categories: ['vital', 'note', 'work'], open: true },
  ...over,
})
const kinds = (s?: Share) => kindsFor(s).map((k) => k.kind)

describe('what a co-manager logs in a record', () => {
  const managed = (over = {}) => share({ access: { role: 'co_manager', categories: ['vital', 'note', 'work'], open: true }, ...over })

  it('is every form inside the role, documents and jobs included, and straight in', () => {
    expect(kinds(managed()).sort()).toEqual(['note', 'paper', 'vitals', 'work'])
    expect(targetFor(managed())).toMatchObject({ direct: true, takesPages: true })
    const noNotes = managed({ access: { role: 'co_manager', categories: ['clinical'], open: true } })
    expect(targetFor(noNotes)).toMatchObject({ direct: true, takesPages: false })
  })

  it('is nothing once the grant is gone', () => {
    expect(addsTo(managed({ stale: true }))).toBeNull()
    expect(kinds(managed({ stale: true }))).toEqual([])
  })
})

describe('what a shared record takes as suggestions', () => {
  it('is the forms inside the role, without those a suggestion cannot carry', () => {
    expect(kinds(share())).toEqual(['vitals', 'note'])
  })

  it.each([
    ['your own record', undefined],
    ['a share from before roles', share({ access: undefined })],
    ['a viewer', share({ access: { role: 'viewer', categories: ['vital'], open: true } })],
    ['a closed role', share({ access: { role: 'contributor', categories: ['vital'], open: false } })],
    ['a grant that is gone', share({ stale: true })],
  ])('is nothing for %s', (_what, s) => expect(kinds(s)).toEqual([]))

  it('refuses an entry outside the role before anything is sent', async () => {
    const symptom = { kind: 'observation' as const, effective_at: '2026-12-26T18:15:00+05:30', value: { text: 'dizzy' } }
    await expect(targetFor(share()).save([symptom])).rejects.toThrow('Alex does not take suggestions in Symptoms')
  })
})
