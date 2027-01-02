import { describe, expect, it } from 'vitest'
import { outcomeOf, type Suggestion } from '../suggestions'
import type { Access } from '../roles'
import type { StoredEvent } from '../events'

const ME = 'a'.repeat(64)
const event = (id: string, text: string, by?: string): StoredEvent['event'] => ({
  id,
  kind: 'observation',
  code: null,
  effective_at: null,
  value: { text },
  provenance: { source: 'self', source_doc: null },
  ...(by ? { proposed: { by } } : {}),
})
const draft = (status: Suggestion['drafts'][number]['status']) => ({ event: event('e1', 'dizzy'), status })
const record = (...events: StoredEvent['event'][]): StoredEvent[] =>
  events.map((e) => ({ event: e, author: 'owner', signature: 'ok' }))
const contributor: Access = { role: 'contributor', categories: ['symptom'], open: true }
const look = (
  status: Parameters<typeof draft>[0],
  over: { access?: Access; record?: StoredEvent[]; sent?: string[] } = {},
) => outcomeOf(draft(status), { me: ME, access: contributor, record: [], ...over, sent: new Set(['e1', ...(over.sent ?? [])]) })

describe('how a suggestion stands for its sender', () => {
  it('waits while the role still covers it', () => expect(look('waiting')).toBe('waiting'))

  it('was approved if the record holds it, answer or not', () =>
    expect(look('waiting', { record: record(event('e1', 'dizzy', ME)) })).toBe('approved'))

  it('still waits if the owner logged the same entry', () =>
    expect(look('waiting', { record: record(event('e1', 'dizzy')) })).toBe('waiting'))

  it('was changed if another from this sender stands in its place', () =>
    expect(look('approved', { record: record(event('e2', 'very dizzy', ME)) })).toBe('changed'))

  it('was approved as sent while its entry is still on the way', () => {
    expect(look('approved')).toBe('approved')
    expect(look('approved', { record: record(event('e2', 'tired', 'b'.repeat(64))) })).toBe('approved')
    expect(look('approved', { record: record(event('e2', 'tired', ME)), sent: ['e2'] })).toBe('approved')
  })

  it('stays rejected even if the owner logged the same thing', () =>
    expect(look('rejected', { record: record(event('e1', 'dizzy')) })).toBe('rejected'))

  it.each([
    ['revoked', { ...contributor, open: false }],
    ['a viewer now', { ...contributor, role: 'viewer' as const }],
    ['without that category', { ...contributor, categories: ['food' as const] }],
  ])('was dropped if the sender is %s', (_how, access) => expect(look('waiting', { access })).toBe('dropped'))
})
