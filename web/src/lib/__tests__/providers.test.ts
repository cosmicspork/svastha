import { describe, expect, it } from 'vitest'
import { encounterDraft } from '../drafts'
import type { StoredEvent } from '../events'
import type { CurationRecord } from '../curation'
import {
  groupProviders,
  normalizeProvider,
  providerNamesFrom,
  providersInUse,
  renameRecords,
  shownName,
  storedVisitText,
  visitProvider,
  withShownProviders,
  type ProviderRecord,
} from '../providers'

let clock = 0
const rec = (id: string, value: unknown, updated_at = ++clock): CurationRecord => ({
  key: `provider:${id}`,
  value,
  updated_at,
  author: 'a'.repeat(64),
})

function visit(provider: string, reason = '', over: Partial<StoredEvent['event']> = {}): StoredEvent {
  const draft = encounterDraft(provider, reason, '2026-03-14T10:00:00+05:30')
  return {
    event: {
      id: `visit-${provider}-${reason}`,
      kind: draft.kind,
      code: null,
      effective_at: draft.effective_at,
      value: draft.value,
      provenance: { source: 'self', source_doc: null },
      ...over,
    },
    author: '',
    signature: '',
  }
}

/** Apply what a rename would write, the way the store would. */
function rename(records: CurationRecord[], inUse: string[], from: string, to: ProviderRecord): CurationRecord[] {
  const out = new Map(records.map((r) => [r.key, r]))
  for (const { id, value } of renameRecords(providerNamesFrom(records), inUse, from, to)) {
    const key = `provider:${id ?? `new-${++clock}`}`
    out.set(key, { ...rec('', value), key })
  }
  return [...out.values()]
}

describe('normalizeProvider', () => {
  it('needs a name, and drops a field it cannot read rather than the whole record', () => {
    expect(normalizeProvider({ name: ' Dr. Rao ', display: 'Dr. A. Rao', kind: 'doctor' })).toEqual({
      name: 'Dr. Rao',
      display: 'Dr. A. Rao',
      kind: 'doctor',
    })
    expect(normalizeProvider({ name: 'Dr. Rao', display: 7, kind: 'DOCTOR' })).toEqual({ name: 'Dr. Rao' })
    expect(normalizeProvider({ name: 'Dr. Rao', display: '  ' })).toEqual({ name: 'Dr. Rao' })
  })

  it.each([null, undefined, 'Dr. Rao', [], {}, { name: '' }, { name: '  ' }, { name: 7 }, { display: 'Dr. Rao' }])(
    'reads %j as no provider',
    (value) => expect(normalizeProvider(value)).toBeUndefined(),
  )
})

describe('visitProvider', () => {
  it('reads the name back out of what the visit form writes', () => {
    expect(visitProvider(visit('Dr. Sharma', 'cardiology follow-up').event)).toBe('Dr. Sharma')
    expect(visitProvider(visit('Dr. Sharma').event)).toBe('Dr. Sharma')
    expect(visitProvider(visit('Dr. Sharma', 'knee — left').event)).toBe('Dr. Sharma')
  })

  it('takes no name from an imported, coded or approved visit, or from anything else', () => {
    const text = { text: 'Office visit' }
    expect(visitProvider(visit('x', '', { value: text, provenance: { source: 'import:a.xml', source_doc: null } }).event)).toBeNull()
    expect(visitProvider(visit('x', '', { value: text, provenance: { source: 'ocr', source_doc: null } }).event)).toBeNull()
    expect(visitProvider(visit('x', '', { code: { system: 's', code: 'c' } }).event)).toBeNull()
    expect(visitProvider(visit('x', '', { kind: 'document' }).event)).toBeNull()
    expect(visitProvider(visit('x', '', { value: null }).event)).toBeNull()
  })
})

describe('providerNamesFrom', () => {
  it('lets the later of two records for one name win, whichever order they arrive in', () => {
    const a = rec('a', { name: 'Dr. Rao', display: 'First' }, 10)
    const b = rec('b', { name: 'Dr. Rao', display: 'Second' }, 20)
    expect(shownName(providerNamesFrom([a, b]), 'Dr. Rao')).toBe('Second')
    expect(shownName(providerNamesFrom([b, a]), 'Dr. Rao')).toBe('Second')
  })

  it('settles a tie the same way on every device', () => {
    const a = rec('a', { name: 'Dr. Rao', display: 'First' }, 10)
    const b = rec('b', { name: 'Dr. Rao', display: 'Second' }, 10)
    expect(shownName(providerNamesFrom([a, b]), 'Dr. Rao')).toBe('First')
    expect(shownName(providerNamesFrom([b, a]), 'Dr. Rao')).toBe('First')
  })

  it('ignores other namespaces and malformed records', () => {
    expect(providerNamesFrom([rec('a', {}), { ...rec('b', { name: 'Dr. Rao' }), key: 'name:Dr. Rao' }]).size).toBe(0)
  })
})

describe('renameRecords', () => {
  const list = (records: CurationRecord[], inUse: string[]) =>
    providersInUse(providerNamesFrom(records), inUse, []).map((p) => p.name)

  it('writes one record for a provider typed one way', () => {
    expect(renameRecords(new Map(), ['Dr. Rao'], 'Dr. Rao', { name: 'Dr. Anita Rao', kind: 'doctor' })).toEqual([
      { id: null, value: { name: 'Dr. Rao', display: 'Dr. Anita Rao', kind: 'doctor' } },
    ])
  })

  it('writes the same record again the second time, not another beside it', () => {
    const once = [rec('a', { name: 'Dr. Rao', display: 'Dr. Anita Rao' })]
    expect(renameRecords(providerNamesFrom(once), ['Dr. Rao'], 'Dr. Anita Rao', { name: 'Dr. A. Rao' })).toEqual([
      { id: 'a', value: { name: 'Dr. Rao', display: 'Dr. A. Rao' } },
    ])
  })

  it('writes nothing when nothing changed', () => {
    const once = [rec('a', { name: 'Dr. Rao', display: 'Dr. Anita Rao', kind: 'doctor' })]
    expect(
      renameRecords(providerNamesFrom(once), ['Dr. Rao'], 'Dr. Anita Rao', { name: 'Dr. Anita Rao', kind: 'doctor' }),
    ).toEqual([])
    expect(renameRecords(new Map(), ['Dr. Rao'], 'Dr. Rao', { name: 'Dr. Rao' })).toEqual([])
  })

  it('refuses a blank name', () => {
    expect(renameRecords(new Map(), ['Dr. Rao'], 'Dr. Rao', { name: '  ' })).toEqual([])
  })

  it('merges into a name already used, and then renames both together', () => {
    const inUse = ['Dr Rao', 'Dr. Rao']
    let records = rename([], inUse, 'Dr Rao', { name: 'Dr. Rao' })
    expect(list(records, inUse)).toEqual(['Dr. Rao'])
    records = rename(records, inUse, 'Dr. Rao', { name: 'Dr. Anita Rao' })
    expect(list(records, inUse)).toEqual(['Dr. Anita Rao'])
  })

  it('swaps two names without losing either', () => {
    const inUse = ['A', 'B']
    let records = rename([], inUse, 'A', { name: 'C' })
    records = rename(records, inUse, 'B', { name: 'A' })
    records = rename(records, inUse, 'C', { name: 'B' })
    const names = providerNamesFrom(records)
    expect([shownName(names, 'A'), shownName(names, 'B')]).toEqual(['B', 'A'])
  })

  it('goes back to the typed name without a leftover display', () => {
    const once = [rec('a', { name: 'Dr. Rao', display: 'Dr. Anita Rao' })]
    expect(renameRecords(providerNamesFrom(once), ['Dr. Rao'], 'Dr. Anita Rao', { name: 'Dr. Rao' })).toEqual([
      { id: 'a', value: { name: 'Dr. Rao' } },
    ])
  })
})

describe('providersInUse', () => {
  it('is one list across documents and visits, counted under the shown name', () => {
    const names = providerNamesFrom([
      rec('a', { name: 'Dr Rao', display: 'Dr. Rao' }),
      rec('b', { name: 'Clearline', kind: 'lab' }),
      rec('c', { name: 'Never used' }),
    ])
    expect(providersInUse(names, ['Dr Rao', 'Clearline'], ['Dr. Rao', 'Dr. Rao'])).toEqual([
      { name: 'Clearline', kind: 'lab', documents: 1, visits: 0 },
      { name: 'Dr. Rao', kind: undefined, documents: 1, visits: 2 },
    ])
  })

  it('takes the kind set last when merged names disagree', () => {
    const a = rec('a', { name: 'Dr Rao', display: 'Rao', kind: 'doctor' }, 10)
    const b = rec('b', { name: 'Rao', kind: 'hospital' }, 20)
    expect(providersInUse(providerNamesFrom([b, a]), ['Dr Rao', 'Rao'], [])[0].kind).toBe('hospital')
  })
})

describe('storedVisitText', () => {
  const names = providerNamesFrom([
    rec('a', { name: 'Dr Rao', display: 'Dr. Rao' }),
    // "B" was renamed away, and something else now goes by that name.
    rec('b', { name: 'B', display: 'C' }),
    rec('c', { name: 'A', display: 'B' }),
  ])

  it('keeps what was typed when it already shows as that', () => {
    expect(storedVisitText(names, ' Dr. Rao ')).toBe('Dr. Rao')
    expect(storedVisitText(names, 'Somebody new — knee')).toBe('Somebody new — knee')
  })

  it('stores a name that shows as the one picked, not as its later rename', () => {
    expect(shownName(names, storedVisitText(names, 'B'))).toBe('B')
    expect(storedVisitText(names, 'B — knee')).toBe('A — knee')
  })
})

describe('withShownProviders', () => {
  const names = providerNamesFrom([rec('a', { name: 'Dr Rao', display: 'Dr. Rao' })])

  it('renames the visit and leaves the reason and the stored event alone', () => {
    const stored = visit('Dr Rao', 'saw Dr Rao again')
    const [shown] = withShownProviders([stored], names)
    expect(shown.event.value).toEqual({ text: 'Dr. Rao — saw Dr Rao again' })
    expect(shown.event.id).toBe(stored.event.id)
    expect(stored.event.value).toEqual({ text: 'Dr Rao — saw Dr Rao again' })
  })

  it('returns everything else as it was', () => {
    const note = visit('Dr Rao', '', { kind: 'document' })
    expect(withShownProviders([note], names)[0]).toBe(note)
  })
})

describe('groupProviders', () => {
  const p = (name: string, kind?: 'doctor' | 'lab') => ({ name, kind, documents: 1, visits: 0 })
  const all = [p('Clearline', 'lab'), p('Dr. Rao', 'doctor'), p('Somewhere')]

  it('groups by kind, doctors first, and keeps one with no kind in sight', () => {
    expect(groupProviders(all, '').map((g) => [g.title, g.providers.map((x) => x.name)])).toEqual([
      ['Doctors', ['Dr. Rao']],
      ['Labs', ['Clearline']],
      ['Other providers', ['Somewhere']],
    ])
  })

  it('calls them providers when none has a kind', () => {
    expect(groupProviders([p('Somewhere')], '').map((g) => g.title)).toEqual(['Providers'])
  })

  it('finds one by any part of its name, in any case', () => {
    expect(groupProviders(all, ' RAO ').flatMap((g) => g.providers.map((x) => x.name))).toEqual(['Dr. Rao'])
    expect(groupProviders(all, 'nobody')).toEqual([])
  })
})
