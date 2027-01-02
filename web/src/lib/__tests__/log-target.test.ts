import { describe, expect, it, vi } from 'vitest'

vi.mock('../svastha', () => ({}))

import { suggestKinds, suggestTo } from '../log-target'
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
const kinds = (s?: Share) => suggestKinds(s).map((k) => k.kind)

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
    await expect(suggestTo(share()).save([symptom])).rejects.toThrow('Alex does not take suggestions in Symptoms')
  })
})
