// "Add something I take": the add sheet's plan — one name-only statement plus
// its regimen, and the exact-key duplicate rule.
import { describe, expect, it } from 'vitest'
import { buildSummary, conceptKey } from '../summary'
import { doseDraft, standingMedDraft, type Draft, type EventKind, type EventValue } from '../drafts'
import { planAddMedication, takenMedication, type AddMedicationFields } from '../addMedication'
import { RXNORM, type Code } from '../codes'
import { toLocalIso } from '../time'
import type { StoredEvent } from '../events'

let nextId = 0
function ev(partial: { kind: EventKind; code?: Code | null; value?: EventValue | null; effective_at?: string | null; source?: string }): StoredEvent {
  return {
    event: {
      id: `evt-${nextId++}`,
      kind: partial.kind,
      code: partial.code ?? null,
      value: partial.value ?? null,
      effective_at: partial.effective_at ?? null,
      provenance: { source: partial.source ?? 'self', source_doc: null },
    },
    author: 'author-hex',
    signature: 'signature-hex',
  }
}

const DAY_MS = 24 * 60 * 60 * 1000
/** Local noon, minute-aligned (toLocalIso rounds to the minute). */
const NOW = new Date(2026, 6, 15, 12, 0, 0).getTime()
const ago = (days: number) => toLocalIso(new Date(NOW - days * DAY_MS))

const statement = (identity: { code?: Code; text?: string }, at: string | null = ago(200), source = 'import:x.xml') =>
  ev({
    kind: 'medication_statement',
    code: identity.code ?? null,
    value: identity.text !== undefined ? { text: identity.text } : null,
    effective_at: at,
    source,
  })

describe('planAddMedication', () => {
  const fields = (over: Partial<AddMedicationFields> = {}): AddMedicationFields => ({
    name: 'Magnesium glycinate',
    dose: '400 mg',
    schedule: 'Nightly',
    route: 'mouth',
    as_needed: false,
    started: '',
    ...over,
  })
  const now = new Date(NOW)
  const rows = (...events: StoredEvent[]) => buildSummary(events, { now: NOW }).medications

  it('writes one name-only statement and the regimen beside it', () => {
    const plan = planAddMedication(fields(), [], now)
    expect(plan).toEqual({
      kind: 'add',
      key: 'medication_statement||Magnesium glycinate',
      draft: { kind: 'medication_statement', effective_at: toLocalIso(now), value: { text: 'Magnesium glycinate' } },
      regimen: { dose: '400 mg', schedule: 'Nightly', route: 'mouth' },
      reactivate: false,
    })
  })

  it('keys on the trimmed name only, so the dose never enters the concept', () => {
    const plan = planAddMedication(fields({ name: '  Vitamin D3+K2 ', dose: '2000 IU' }), [], now)
    expect(plan.kind === 'add' && plan.key).toBe('medication_statement||Vitamin D3+K2')
    expect(conceptKey(standingMedDraft('Vitamin D3+K2', 'T'))).toBe('medication_statement||Vitamin D3+K2')
  })

  it('dates the statement by the start date and records it in the regimen', () => {
    const plan = planAddMedication(fields({ started: '2026-03-01' }), [], now)
    expect(plan.kind).toBe('add')
    if (plan.kind !== 'add') return
    expect(plan.draft.effective_at).toBe(toLocalIso(new Date(2026, 2, 1)))
    expect(plan.regimen?.started).toBe('2026-03-01')
  })

  it('offers the existing current medication instead of a duplicate', () => {
    const existing = statement({ text: 'Magnesium glycinate' }, ago(10), 'self')
    const plan = planAddMedication(fields(), rows(existing), now)
    expect(plan.kind).toBe('existing')
    expect(plan.kind === 'existing' && plan.row.key).toBe(conceptKey(existing.event))
  })

  // Adversarial: the duplicate rule is the concept key, compared as written.
  it.each([
    ['different case', 'magnesium glycinate'],
    ['an inner difference', 'Magnesium  glycinate'],
  ])('treats a name with %s as a different medication', (_label, name) => {
    const existing = statement({ text: 'Magnesium glycinate' }, ago(10), 'self')
    expect(planAddMedication(fields({ name }), rows(existing), now).kind).toBe('add')
  })

  it('treats surrounding spaces as the same name (the form trims)', () => {
    const existing = statement({ text: 'Magnesium glycinate' }, ago(10), 'self')
    expect(planAddMedication(fields({ name: ' Magnesium glycinate  ' }), rows(existing), now).kind).toBe('existing')
  })

  it('does not count a coded medication of the same display name as a duplicate', () => {
    const coded = statement({ code: { system: RXNORM, code: '1', display: 'Magnesium glycinate' } })
    expect(planAddMedication(fields(), rows(coded), now).kind).toBe('add')
  })

  it('restarts a past medication of the same name rather than leaving the new one under Past', () => {
    const past = statement({ text: 'Magnesium glycinate' }, ago(100), 'self')
    const medications = buildSummary([past], {
      now: NOW,
      status: new Map([[conceptKey(past.event), 'inactive' as const]]),
    }).medications
    const plan = planAddMedication(fields(), medications, now)
    expect(plan.kind === 'add' && plan.reactivate).toBe(true)
  })

  it('writes no regimen when every detail is blank', () => {
    const plan = planAddMedication(fields({ dose: ' ', schedule: '', route: '' }), [], now)
    expect(plan.kind === 'add' && plan.regimen).toBeUndefined()
  })

  it.each([
    ['no name', { name: '   ' }],
    ['a start after today', { started: '2026-07-16' }],
    ['a start that is not a day', { started: '2026-02-31' }],
    ['a start that is not a date', { started: 'March' }],
  ])('is not saveable with %s', (_label, over) => {
    expect(planAddMedication(fields(over), [], now).kind).toBe('invalid')
  })

  it('accepts a start of today', () => {
    expect(planAddMedication(fields({ started: '2026-07-15' }), [], now).kind).toBe('add')
  })
})

describe('adding a medication picked from the dictionary', () => {
  const now = new Date(NOW)
  const code: Code = { system: RXNORM, code: '198440', display: 'acetaminophen 500 MG Oral Tablet' }
  const picked: AddMedicationFields = {
    name: 'acetaminophen 500 MG Oral Tablet',
    code,
    dose: '',
    schedule: '',
    route: '',
    as_needed: false,
    started: '',
  }
  const rowsOf = (events: StoredEvent[], stopped: string[] = []) =>
    buildSummary(events, { now: NOW, status: new Map(stopped.map((k) => [k, 'inactive' as const])) }).medications

  it('writes the code and its name, and no text value', () => {
    const plan = planAddMedication(picked, [], now)
    expect(plan.kind === 'add' && plan.draft).toEqual({
      kind: 'medication_statement',
      code,
      effective_at: toLocalIso(now),
      value: null,
    })
  })

  it.each([
    ['as it is', RXNORM],
    ['under its OID', 'urn:oid:2.16.840.1.113883.6.88'],
  ])('finds the same code already on the list, recorded %s', (_label, system) => {
    const rows = rowsOf([statement({ code: { system, code: '198440', display: 'Tylenol' } })])
    const plan = planAddMedication(picked, rows, now)
    expect(plan.kind === 'existing' && plan.row.label).toBe('Tylenol')
  })

  it.each([
    ['the same number in another system', { code: { system: 'http://hl7.org/fhir/sid/ndc', code: '198440' } }],
    ['the same words as free text', { text: 'acetaminophen 500 MG Oral Tablet' }],
  ])('does not take %s for the same medication', (_label, identity) => {
    expect(planAddMedication(picked, rowsOf([statement(identity)]), now).kind).toBe('add')
  })

  it('makes a stopped one current again only where the new statement joins it', () => {
    const joins = statement({ code })
    const beside = statement({ code: { ...code, system: 'urn:oid:2.16.840.1.113883.6.88' } })
    const plans = [joins, beside].map((e) => planAddMedication(picked, rowsOf([e], [conceptKey(e.event)]), now))
    expect(plans.map((p) => p.kind === 'add' && p.reactivate)).toEqual([true, false])
  })
})

describe('adding a medication from its logged doses', () => {
  const now = new Date(NOW)
  const blank: AddMedicationFields = { name: '', dose: '', schedule: '', route: '', as_needed: false, started: '' }
  const signed = (draft: Draft) =>
    ev({ kind: draft.kind, code: draft.code, value: draft.value, effective_at: draft.effective_at })
  const takenFrom = (events: StoredEvent[], options: Parameters<typeof buildSummary>[1] = {}) => {
    const row = buildSummary(events, { now: NOW, ...options }).takenRecently[0]
    return takenMedication(row, events)!
  }

  // Inputs picked to break the link: anything that rewrites what the dose holds
  // on the way into the statement leaves the doses behind under a second row.
  it.each([
    ['free text', { text: 'ibuprofen' }],
    ['free text with stray spaces', { text: ' Ibuprofen  200 ' }],
    ['free text holding the key separator', { text: 'D3|K2' }],
    ['a code with a name', { code: { system: RXNORM, code: '5640', display: 'ibuprofen' } }],
    ['a code with no name', { code: { system: RXNORM, code: '5640' } }],
    ['a code under its OID', { code: { system: 'urn:oid:2.16.840.1.113883.6.88', code: '5640' } }],
  ])('links the doses already logged, with no duplicate, for %s', (_label, identity) => {
    const doses = [signed(doseDraft(identity, ago(2))), signed(doseDraft(identity, ago(5)))]
    const plan = planAddMedication(blank, [], now, takenFrom(doses))
    expect(plan.kind).toBe('add')
    if (plan.kind !== 'add') return

    const after = buildSummary([...doses, signed(plan.draft)], { now: NOW })
    expect(after.takenRecently).toEqual([])
    expect(after.medications).toHaveLength(1)
    expect(after.medications[0].key).toBe(plan.key)
    expect(after.medications[0].usage).toContain('Used 2×')
  })

  it('ignores a typed name, which could only break the link', () => {
    const taken = takenFrom([signed(doseDraft({ text: 'ibuprofen' }, ago(1)))])
    const plan = planAddMedication({ ...blank, name: 'Ibuprofen' }, [], now, taken)
    expect(plan.kind === 'add' && plan.draft.value).toEqual({ text: 'ibuprofen' })
  })

  it('makes it current again when its name was marked as stopped earlier', () => {
    const doses = [signed(doseDraft({ text: 'ibuprofen' }, ago(1)))]
    const status = new Map([['medication_statement||ibuprofen', 'inactive' as const]])
    const plan = planAddMedication(blank, [], now, takenFrom(doses, { status }))
    expect(plan.kind === 'add' && plan.reactivate).toBe(true)
  })

  it('keeps details already saved that the sheet has no field for', () => {
    const doses = [signed(doseDraft({ text: 'ibuprofen' }, ago(1)))]
    const regimen = new Map([['medication_statement||ibuprofen', { dose: '200 mg', prescriber: 'Dr. Rivera' }]])
    const plan = planAddMedication({ ...blank, dose: '400 mg' }, [], now, takenFrom(doses, { regimen }))
    expect(plan.kind === 'add' && plan.regimen).toEqual({ dose: '400 mg', prescriber: 'Dr. Rivera' })
  })

  it('offers nothing for a dose that names no medication', () => {
    const doses = [ev({ kind: 'medication_dose', effective_at: ago(1) })]
    const row = buildSummary(doses, { now: NOW }).takenRecently[0]
    expect(takenMedication(row, doses)).toBeNull()
  })
})
