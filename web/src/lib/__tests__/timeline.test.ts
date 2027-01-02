import { describe, expect, it } from 'vitest'
import { buildTimeline, describeEvent, describeEvents, entryEventIds } from '../timeline'
import { buildSummary, medicationFrequency } from '../summary'
import { dayKey } from '../time'
import type { StoredEvent } from '../events'
import { BP_DIASTOLIC, BP_SYSTOLIC, MMHG, MOOD, MOOD_NOTE, GRATITUDE, CYCLE_START, CYCLE_END, CYCLE_FLOW, CYCLE_CLOTS, LOINC, UCUM } from '../codes'

let nextId = 0
function ev(partial: Partial<StoredEvent['event']> & { effective_at: string }): StoredEvent {
  return {
    event: {
      id: `evt-${nextId++}`,
      kind: 'observation',
      code: null,
      value: null,
      provenance: { source: 'self', source_doc: null },
      ...partial,
    },
    author: 'author-hex',
    signature: 'signature-hex',
  }
}

describe('buildTimeline: mind category formatting', () => {
  it('formats a mood group as the scale word plus its note', () => {
    const at = '2026-01-01T09:00:00+00:00'
    const events = [
      ev({ effective_at: at, code: MOOD, value: { quantity: { value: '4', unit: null } } }),
      ev({ effective_at: at, code: MOOD_NOTE, value: { text: 'calm morning' } }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.category).toBe('mind')
    expect(entry.label).toBe('Mood')
    expect(entry.value).toBe('good — calm morning')
  })

  it('formats a mood group with no note as just the word', () => {
    const at = '2026-01-01T09:00:00+00:00'
    const events = [ev({ effective_at: at, code: MOOD, value: { quantity: { value: '1', unit: null } } })]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.value).toBe('rough')
  })

  it('formats a gratitude group by joining item texts', () => {
    const at = '2026-01-01T21:00:00+00:00'
    const events = [
      ev({ effective_at: at, code: GRATITUDE, value: { text: 'slow morning' } }),
      ev({ effective_at: at, code: GRATITUDE, value: { text: 'call with mom' } }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.label).toBe('Gratitude')
    expect(entry.value).toBe('slow morning · call with mom')
  })
})

describe('buildTimeline: cycle category formatting', () => {
  it('formats a lone start marker as "Period started"', () => {
    const at = '2026-01-01T09:00:00+00:00'
    const events = [ev({ effective_at: at, code: CYCLE_START, value: null })]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.category).toBe('cycle')
    expect(entry.label).toBe('Period started')
    expect(entry.value).toBe('')
  })

  it('folds a start marker with its flow and clots siblings into one line', () => {
    const at = '2026-01-01T09:00:00+00:00'
    const events = [
      ev({ effective_at: at, code: CYCLE_START, value: null }),
      ev({ effective_at: at, code: CYCLE_FLOW, value: { quantity: { value: '3', unit: null } } }),
      ev({ effective_at: at, code: CYCLE_CLOTS, value: null }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.label).toBe('Period started · Moderate · clots')
  })

  it('formats a flow reading with clots as its word plus a clots suffix', () => {
    const at = '2026-01-02T09:00:00+00:00'
    const events = [
      ev({ effective_at: at, code: CYCLE_FLOW, value: { quantity: { value: '4', unit: null } } }),
      ev({ effective_at: at, code: CYCLE_CLOTS, value: null }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.label).toBe('Heavy · clots')
  })

  it('formats an end marker as "Period ended"', () => {
    const at = '2026-01-10T09:00:00+00:00'
    const events = [ev({ effective_at: at, code: CYCLE_END, value: null })]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.label).toBe('Period ended')
  })
})

describe('buildTimeline: offline dictionary layering', () => {
  const at = '2026-02-01T10:00:00+00:00'
  const ICD = 'http://hl7.org/fhir/sid/icd-10-cm'

  it('labels an unnamed coded condition from the dictionary, below the vault index', () => {
    const events = [ev({ kind: 'condition', effective_at: at, code: { system: ICD, code: 'E11.9' } })]
    const dict = new Map([[`${ICD}|E11.9`, 'Type 2 diabetes mellitus without complications']])
    expect(buildTimeline(events, 'all')[0].entries[0].label).toBe('condition')
    expect(buildTimeline(events, 'all', dict)[0].entries[0].label).toBe(
      'Type 2 diabetes mellitus without complications',
    )
  })

  it('lets a name from the user own records win over the dictionary', () => {
    const events = [
      ev({ kind: 'condition', effective_at: at, code: { system: ICD, code: 'E11.9', display: 'My diabetes' } }),
      ev({ kind: 'condition', effective_at: '2026-02-02T10:00:00+00:00', code: { system: ICD, code: 'E11.9' } }),
    ]
    const dict = new Map([[`${ICD}|E11.9`, 'Type 2 diabetes mellitus without complications']])
    // The second (unnamed) event borrows the first event's display via the
    // vault index, not the dictionary.
    for (const day of buildTimeline(events, 'all', dict)) {
      for (const entry of day.entries) expect(entry.label).toBe('My diabetes')
    }
  })
})

describe('buildTimeline: med/food/note formatting', () => {
  const at = '2026-01-01T10:00:00+00:00'

  it('labels a quick-logged med from its text value', () => {
    const events = [ev({ kind: 'medication_statement', effective_at: at, value: { text: 'Metformin' } })]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.label).toBe('Metformin')
  })

  it('falls back to code.display for an imported med with no text value', () => {
    const events = [
      ev({
        kind: 'medication_statement',
        effective_at: at,
        code: { system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '314076', display: 'Lisinopril 10 MG Oral Tablet' },
        value: null,
      }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.label).toBe('Lisinopril 10 MG Oral Tablet')
    expect(entry.hint).toBe('RxNorm 314076')
  })

  it('renders an imported med dose quantity and degrades to the kind without any code', () => {
    const events = [
      ev({
        kind: 'medication_statement',
        effective_at: at,
        code: { system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '314076', display: 'Lisinopril 10 MG Oral Tablet' },
        value: { quantity: { value: '1', unit: { system: UCUM, code: 'mg' } } },
      }),
      ev({ kind: 'medication_statement', effective_at: '2026-01-02T10:00:00+00:00', value: null }),
    ]
    const days = buildTimeline(events, 'all')
    const dosed = days[1].entries[0]
    expect(dosed.label).toBe('Lisinopril 10 MG Oral Tablet')
    expect(dosed.value).toBe('1 mg')
    const bare = days[0].entries[0]
    expect(bare.label).toBe('medication statement')
  })

  it('renders a dosage value by its dose, the way a dose quantity renders', () => {
    const events = [
      ev({
        kind: 'medication_statement',
        effective_at: at,
        code: { system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '860975', display: 'Metformin 500 MG' },
        value: { dosage: { dose: { value: '500', unit: { system: UCUM, code: 'mg' } }, text: 'twice daily' } },
      }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.label).toBe('Metformin 500 MG')
    expect(entry.value).toBe('500 mg')
  })

  it.each([
    ['a free-text sig', { text: '1 tab BID' }, 'As prescribed: 1 tab BID'],
    [
      'structured timing',
      { frequency: '2', period: '1', period_unit: 'd' as const, when: 'AC' },
      'As prescribed: twice daily, before meals',
    ],
    ['a bare dose', { dose: { value: '5', unit: { system: UCUM, code: 'mg' } } }, undefined],
  ])('states how often for %s, in the words the summary uses', (_name, dosage, expected) => {
    const events = [
      ev({
        kind: 'medication_statement',
        effective_at: at,
        code: { system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '6809', display: 'Metformin' },
        value: { dosage },
      }),
    ]
    expect(buildTimeline(events, 'all')[0].entries[0].frequency).toBe(expected)
    const onSummary = medicationFrequency(buildSummary(events).medications[0])
    expect(onSummary).toEqual(expected ? { kind: 'prescribed', text: expected } : { kind: 'missing' })
  })

  it('keeps what an older record said when a later one says otherwise', () => {
    const code = { system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '6809', display: 'Metformin' }
    const events = [
      ev({ kind: 'medication_statement', effective_at: at, code, value: { dosage: { text: 'once daily' } } }),
      ev({
        kind: 'medication_statement',
        effective_at: '2026-02-01T10:00:00+00:00',
        code,
        value: { dosage: { text: 'twice daily' } },
      }),
    ]
    const entries = buildTimeline(events, 'all').flatMap((d) => d.entries)
    expect(entries.map((e) => e.frequency)).toEqual(['As prescribed: twice daily', 'As prescribed: once daily'])
  })

  it('files a medication dose under meds, like a med entry', () => {
    const events = [
      ev({
        kind: 'medication_dose',
        effective_at: at,
        code: { system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: '745679', display: 'Albuterol inhaler' },
        value: { quantity: { value: '2', unit: { system: UCUM, code: '{puff}' } } },
      }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.category).toBe('med')
    expect(entry.label).toBe('Took Albuterol inhaler')
    // The dose form's UCUM annotation reads as the word it stands for.
    expect(entry.value).toBe('2 puffs')
  })

  it('says "Took" for a free-text dose and not for a statement', () => {
    const dose = buildTimeline([ev({ kind: 'medication_dose', effective_at: at, value: { text: 'Ibuprofen' } })], 'all')
    expect(dose[0].entries[0].label).toBe('Took Ibuprofen')
    const statement = buildTimeline(
      [ev({ kind: 'medication_statement', effective_at: at, value: { text: 'Ibuprofen' } })],
      'all',
    )
    expect(statement[0].entries[0].label).toBe('Ibuprofen')
  })

  it('gives a same-minute dose and statement a row each, and does not call the statement a dose', () => {
    const events = [
      ev({ kind: 'medication_dose', effective_at: at, value: { text: 'Ibuprofen' } }),
      ev({ kind: 'medication_statement', effective_at: at, value: { text: 'Magnesium' } }),
      ev({ kind: 'medication_dose', effective_at: at, value: { text: 'Antacid' } }),
    ]
    const entries = buildTimeline(events, 'all')[0].entries
    expect(entries.map((e) => e.label).sort()).toEqual(['Magnesium', 'Took Antacid, Ibuprofen'])
    // Same time, same category: the spine keys its rows on an event each holds.
    expect(new Set(entries.map((e) => e.eventIds[0])).size).toBe(entries.length)
  })

  it('resolves a display-less imported med from the same RxNorm code named elsewhere', () => {
    const rxnorm = 'http://www.nlm.nih.gov/research/umls/rxnorm'
    const events = [
      ev({
        kind: 'medication_statement',
        effective_at: '2025-06-01T10:00:00+00:00',
        code: { system: rxnorm, code: '314076', display: 'Lisinopril 10 MG Oral Tablet' },
        value: null,
      }),
      ev({
        kind: 'medication_statement',
        effective_at: at,
        code: { system: rxnorm, code: '314076' },
        value: null,
      }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.label).toBe('Lisinopril 10 MG Oral Tablet')
  })
})

describe('buildTimeline: visit-note nesting (decision C2)', () => {
  function encounter(at: string, sourceDoc: string | null): StoredEvent {
    return ev({
      kind: 'encounter',
      effective_at: at,
      code: { system: LOINC, code: '99213', display: 'Office visit' },
      provenance: { source: 'import:Clinic', source_doc: sourceDoc },
    })
  }
  function note(at: string, text: string, sourceDoc: string | null, display?: string): StoredEvent {
    return ev({
      kind: 'document',
      effective_at: at,
      value: { text },
      code: display ? { system: LOINC, code: '18776-5', display } : null,
      provenance: { source: sourceDoc ? 'import:Clinic' : 'self', source_doc: sourceDoc },
    })
  }

  it('nests a note under the encounter sharing its source document (rule a)', () => {
    const at = '2026-02-01T10:00:00+00:00'
    const days = buildTimeline(
      [encounter(at, 'docA'), note(at, 'Plan: rest and recheck.', 'docA', 'Plan of Care')],
      'all',
    )
    expect(days).toHaveLength(1)
    // Only the encounter is a visible row; the note folded into it.
    expect(days[0].entries).toHaveLength(1)
    const enc = days[0].entries[0]
    expect(enc.category).toBe('clinical')
    expect(enc.notes).toHaveLength(1)
    expect(enc.notes[0]).toMatchObject({ label: 'Plan of Care', text: 'Plan: rest and recheck.' })
    expect(enc.hint).toBe('1 note')
    // Curation still keys off the encounter's own event id, not the note's.
    expect(enc.eventIds).toHaveLength(1)
    expect(enc.eventIds[0]).not.toBe(enc.notes[0].eventIds[0])
  })

  it('nests a note under the sole encounter on its day when no source doc matches (rule b)', () => {
    const days = buildTimeline(
      [
        encounter('2026-02-02T09:00:00+00:00', 'docX'),
        note('2026-02-02T18:00:00+00:00', 'Self note.', null),
      ],
      'all',
    )
    expect(days[0].entries).toHaveLength(1)
    expect(days[0].entries[0].category).toBe('clinical')
    expect(days[0].entries[0].notes).toHaveLength(1)
  })

  it('leaves a note standalone when its day has two encounters and no source-doc match', () => {
    const days = buildTimeline(
      [
        encounter('2026-02-03T09:00:00+00:00', 'docA'),
        encounter('2026-02-03T13:00:00+00:00', 'docB'),
        note('2026-02-03T20:00:00+00:00', 'A standalone personal note.', null),
      ],
      'all',
    )
    expect(days[0].entries).toHaveLength(3)
    const noteRow = days[0].entries.find((e) => e.category === 'note')
    expect(noteRow).toBeDefined()
    expect(days[0].entries.filter((e) => e.category === 'clinical').every((e) => e.notes.length === 0)).toBe(
      true,
    )
  })

  it('leaves a note standalone when its source doc matches only encounters on other days', () => {
    // A longitudinal summary holds many encounters; its own narrative dated to
    // none of them belongs to no single visit and must not be filed under an
    // arbitrary one (which would move it off its own date).
    const days = buildTimeline(
      [
        encounter('2026-03-01T09:00:00+00:00', 'summaryCcd'),
        encounter('2026-03-05T09:00:00+00:00', 'summaryCcd'),
        note('2026-03-10T00:00:00+00:00', 'Summary-level plan prose.', 'summaryCcd', 'Plan of Care'),
      ],
      'all',
    )
    const allEntries = days.flatMap((d) => d.entries)
    expect(allEntries).toHaveLength(3)
    const noteRow = allEntries.find((e) => e.category === 'note')
    expect(noteRow).toBeDefined()
    expect(dayKey(noteRow!.effective_at)).toBe('2026-03-10')
    expect(allEntries.filter((e) => e.category === 'clinical').every((e) => e.notes.length === 0)).toBe(true)
  })

  it('caps a standalone note row to a first-line preview but keeps full prose in notes', () => {
    const long = `${'x'.repeat(200)}\nsecond paragraph`
    const days = buildTimeline([note('2026-02-04T10:00:00+00:00', long, null)], 'all')
    const noteRow = days[0].entries[0]
    expect(noteRow.category).toBe('note')
    expect(noteRow.label.length).toBeLessThanOrEqual(91) // 90 chars + ellipsis
    expect(noteRow.label.endsWith('…')).toBe(true)
    expect(noteRow.notes[0].text).toBe(long)
  })

  it('folds every section of a multi-section visit note under one encounter', () => {
    const at = '2026-02-05T10:00:00+00:00'
    // Two narrative sections sharing the visit date land in one note group,
    // then fold into the encounter as two individually-titled notes.
    const days = buildTimeline(
      [
        encounter(at, 'docV'),
        note(at, 'Plan text.', 'docV', 'Plan of Care'),
        note(at, 'Assessment text.', 'docV', 'Assessment'),
      ],
      'all',
    )
    expect(days[0].entries).toHaveLength(1)
    expect(days[0].entries[0].notes.map((n) => n.label).sort()).toEqual(['Assessment', 'Plan of Care'])
    expect(days[0].entries[0].hint).toBe('2 notes')
  })
})

describe('buildTimeline: clinical/other default formatting', () => {
  const at = '2026-01-01T10:00:00+00:00'

  it('formats a Quantity value the coded row used to drop', () => {
    const entry = buildTimeline(
      [
        ev({
          effective_at: at,
          kind: 'observation',
          code: { system: LOINC, code: '4548-4', display: 'Hemoglobin A1c' },
          value: { quantity: { value: '6.1', unit: { system: UCUM, code: '%' } } },
        }),
      ],
      'all',
    )[0].entries[0]
    expect(entry.label).toBe('Hemoglobin A1c')
    expect(entry.value).toBe('6.1 %')
    // Label already carries the display, so the hint is the shortened coding.
    expect(entry.hint).toBe('LOINC 4548-4')
  })

  it('degrades the label to the humanized kind and hints the coding when no display', () => {
    const entry = buildTimeline(
      [ev({ effective_at: at, kind: 'encounter', code: { system: LOINC, code: '4548-4' } })],
      'all',
    )[0].entries[0]
    expect(entry.label).toBe('encounter')
    expect(entry.hint).toBe('LOINC 4548-4')
  })

  it('hints the provenance source when the event carries no code', () => {
    const entry = buildTimeline(
      [
        ev({
          effective_at: at,
          kind: 'observation',
          provenance: { source: 'import:Nebraska Medicine', source_doc: 'abc123' },
        }),
      ],
      'all',
    )[0].entries[0]
    expect(entry.label).toBe('observation')
    expect(entry.hint).toBe('Imported from Nebraska Medicine')
  })

  it('leaves the hint empty when a self-logged row carries no code', () => {
    const entry = buildTimeline([ev({ effective_at: at, kind: 'observation' })], 'all')[0].entries[0]
    expect(entry.hint).toBeUndefined()
  })

  it('resolves a null display from the same code elsewhere in the vault', () => {
    const events = [
      // A different day/document named this code...
      ev({ effective_at: '2025-06-01T00:00:00+00:00', code: { system: LOINC, code: '39156-5', display: 'Body mass index (BMI) [Ratio]' } }),
      // ...so the display-less occurrence resolves it instead of degrading to "observation".
      ev({ effective_at: at, code: { system: LOINC, code: '39156-5' } }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.label).toBe('Body mass index (BMI) [Ratio]')
    // The label came from elsewhere, so the coding still surfaces as the hint.
    expect(entry.hint).toBe('LOINC 39156-5')
  })

  it('picks the most frequent display under conflicting names for the same code', () => {
    const events = [
      ev({ effective_at: '2025-01-01T00:00:00+00:00', code: { system: LOINC, code: '39156-5', display: 'Body mass index (BMI) [Ratio]' } }),
      ev({ effective_at: '2025-02-01T00:00:00+00:00', code: { system: LOINC, code: '39156-5', display: 'BMI' } }),
      ev({ effective_at: '2025-03-01T00:00:00+00:00', code: { system: LOINC, code: '39156-5', display: 'BMI' } }),
      ev({ effective_at: at, code: { system: LOINC, code: '39156-5' } }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.label).toBe('BMI')
  })

  it('carries the first event provenance/coding through as detail', () => {
    const entry = buildTimeline(
      [
        ev({
          effective_at: at,
          kind: 'procedure',
          code: { system: LOINC, code: '4548-4', display: 'A1c' },
          provenance: { source: 'import:Clinic', source_doc: 'doc-sha' },
        }),
      ],
      'all',
    )[0].entries[0]
    expect(entry.detail).toEqual({
      kind: 'procedure',
      code: { system: LOINC, code: '4548-4', display: 'A1c' },
      source: 'import:Clinic',
      sourceDoc: 'doc-sha',
    })
  })
})

describe('buildTimeline: paper records (attachment documents)', () => {
  const at = '2026-01-01T09:00:00+00:00'

  it('groups multi-page captures with their caption into one note entry', () => {
    const events = [
      ev({ effective_at: at, kind: 'document', value: { attachment: { sha256: 'bb', mime: 'image/jpeg', size: 20 } } }),
      ev({ effective_at: at, kind: 'document', value: { attachment: { sha256: 'aa', mime: 'image/jpeg', size: 10 } } }),
      ev({ effective_at: at, kind: 'document', value: { text: 'GI consult — Dr. Rao' } }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.category).toBe('note')
    expect(entry.label).toBe('GI consult — Dr. Rao')
    expect(entry.hint).toBe('📷 2 pages')
    // sha-sorted for a stable page order.
    expect(entry.attachments).toEqual([
      { sha256: 'aa', mime: 'image/jpeg' },
      { sha256: 'bb', mime: 'image/jpeg' },
    ])
  })

  it('labels an uncaptioned single page "Paper record" with a 1-page hint', () => {
    const events = [
      ev({ effective_at: at, kind: 'document', value: { attachment: { sha256: 'aa', mime: 'image/jpeg', size: 10 } } }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.label).toBe('Paper record')
    expect(entry.hint).toBe('📷 1 page')
    expect(entry.attachments).toHaveLength(1)
  })

  it('keeps a PDF attachment in the entry and switches the hint to 📎 items', () => {
    const events = [
      ev({
        effective_at: at,
        kind: 'document',
        value: { attachment: { sha256: 'aa', mime: 'application/pdf', size: 4096 } },
      }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.hint).toBe('📎 1 item')
    expect(entry.attachments).toEqual([{ sha256: 'aa', mime: 'application/pdf' }])
  })

  it('uses the neutral 📎 items hint when a capture mixes a photo and a PDF', () => {
    const events = [
      ev({ effective_at: at, kind: 'document', value: { attachment: { sha256: 'aa', mime: 'image/jpeg', size: 10 } } }),
      ev({
        effective_at: at,
        kind: 'document',
        value: { attachment: { sha256: 'bb', mime: 'application/pdf', size: 4096 } },
      }),
    ]
    const entry = buildTimeline(events, 'all')[0].entries[0]
    expect(entry.hint).toBe('📎 2 items')
    expect(entry.attachments).toHaveLength(2)
  })
})

describe('buildTimeline: two people in one record', () => {
  it('gives each their own row for the same minute, so a row has one name', () => {
    const at = '2026-01-01T09:00:00+00:00'
    const mood = (value: string) => ev({ effective_at: at, code: MOOD, value: { quantity: { value, unit: null } } })
    const entries = buildTimeline([mood('4'), { ...mood('1'), author: 'co-hex' }], 'all')[0].entries
    expect(entries.map((e) => e.value).sort()).toEqual(['good', 'rough'])
  })
})

describe('buildTimeline: glucose', () => {
  it.each([
    ['15074-8', 'Glucose'],
    ['2339-0', 'Glucose'],
    ['41604-0', 'Fasting glucose'],
    ['14770-2', 'Fasting glucose'],
    ['6689-4', 'Glucose 2 hours after a meal'],
    ['14760-3', 'Glucose 2 hours after a meal'],
  ])('labels %s as %s', (code, label) => {
    const e = ev({
      effective_at: '2026-01-01T09:00:00+00:00',
      code: { system: LOINC, code, display: 'something longer' },
      value: { quantity: { value: '105', unit: { system: UCUM, code: 'mg/dL' } } },
    })
    expect(buildTimeline([e], 'all')[0].entries[0]).toMatchObject({ label, value: '105 mg/dL' })
  })
})

describe('buildTimeline: results off one report', () => {
  const result = (display: string, value: string) =>
    ev({
      effective_at: '2026-12-12',
      code: { system: LOINC, code: display, display },
      value: { quantity: { value, unit: { system: UCUM, code: 'mg/dL' } } },
    })
  const entriesOf = (events: StoredEvent[]) => buildTimeline(events, 'all')[0].entries

  it('names every one of a few', () => {
    expect(entriesOf([result('B', '2'), result('A', '1')])).toMatchObject([
      { label: '2 results', value: 'A 1 mg/dL · B 2 mg/dL' },
    ])
  })

  it('counts the ones it does not name', () => {
    const entries = entriesOf(['A', 'B', 'C', 'D', 'E', 'F'].map((n) => result(n, '1')))
    expect(entries).toMatchObject([{ label: '6 results' }])
    expect(entries[0].value).toMatch(/D 1 mg\/dL · and 2 more$/)
  })

  it('never hides a result behind a diagnosis dated the same day', () => {
    const diagnosis = ev({ kind: 'condition', effective_at: '2026-12-12', code: { system: 's', code: 'c', display: 'Asthma' } })
    for (const events of [[diagnosis, result('A', '1')], [result('A', '1'), diagnosis]]) {
      expect(entriesOf(events).map((e) => e.label).sort()).toEqual(['A', 'Asthma'])
    }
  })
})

describe('describing half a blood pressure', () => {
  // What an inbox row holds: each half is approved by itself.
  const at = '2026-01-01T09:00:00+00:00'
  const half = (code: typeof BP_SYSTOLIC, value: string) =>
    ev({ effective_at: at, code, value: { quantity: { value, unit: MMHG } } }).event

  it('says which half it is and the number', () => {
    expect(describeEvent(half(BP_SYSTOLIC, '150'))).toMatchObject({ label: 'Systolic blood pressure', value: '150 mm[Hg]' })
    expect(describeEvent(half(BP_DIASTOLIC, '88')).value).toBe('88 mm[Hg]')
  })

  it('reads as one when both are there', () => {
    expect(describeEvents([half(BP_SYSTOLIC, '150'), half(BP_DIASTOLIC, '88')])).toMatchObject({
      label: 'Blood pressure',
      value: '150/88 mm[Hg]',
    })
  })
})

describe('buildTimeline: visit cards', () => {
  const at = '2026-05-04T10:30:00+05:30'
  const q = (value: string, code: string) => ({ quantity: { value, unit: { system: UCUM, code } } })
  const visit = (text = 'Dr. Bhatt — review', when = at) =>
    ev({ kind: 'encounter', effective_at: when, value: { text } })
  const systolic = () => ev({ effective_at: at, code: BP_SYSTOLIC, value: q('134', 'mm[Hg]') })
  const diastolic = () => ev({ effective_at: at, code: BP_DIASTOLIC, value: q('84', 'mm[Hg]') })
  const pulse = () =>
    ev({ effective_at: at, code: { system: LOINC, code: '8867-4', display: 'Heart rate' }, value: q('72', '/min') })
  const med = (text: string, when = at) => ev({ kind: 'medication_statement', effective_at: when, value: { text } })
  const condition = (text: string) => ev({ kind: 'condition', effective_at: at, value: { text } })
  const entriesOf = (events: StoredEvent[], filter: Parameters<typeof buildTimeline>[1] = 'all') =>
    buildTimeline(events, filter).flatMap((d) => d.entries)

  it('folds the vitals, medications and clinical rows of a visit into one entry', () => {
    // The visit comes last: the store returns hash order, so it is rarely first.
    const entries = entriesOf([condition('Sinus infection'), med('Telmisartan'), diastolic(), pulse(), systolic(), visit()])
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ label: 'Visit', value: 'Dr. Bhatt — review', category: 'clinical' })
    expect(entries[0].items.map((i) => [i.category, i.label, i.value])).toEqual([
      ['vital', 'Blood pressure', '134/84 mm[Hg]'],
      ['vital', 'Heart rate', '72 /min'],
      ['med', 'Telmisartan', ''],
      ['clinical', 'condition', 'Sinus infection'],
    ])
  })

  it('gives every item its own detail and ids, apart from the visit', () => {
    const v = visit()
    const c1 = condition('Asthma')
    const c2 = condition('Sinus infection')
    const [card] = entriesOf([c1, v, c2])
    expect(card.eventIds).toEqual([v.event.id])
    expect(card.detail.kind).toBe('encounter')
    expect(card.items.map((i) => i.eventIds)).toEqual([[c1.event.id], [c2.event.id]])
    expect(card.items[0].detail.kind).toBe('condition')
    expect(entryEventIds(card).sort()).toEqual([v, c1, c2].map((e) => e.event.id).sort())
  })

  it('loses no event, whatever shares the minute', () => {
    const events = [
      visit(),
      systolic(),
      systolic(),
      diastolic(),
      med('A'),
      med('A'),
      ev({ kind: 'medication_dose', effective_at: at, value: { text: 'A' } }),
      ev({ kind: 'nutrition_intake', effective_at: at, value: { text: 'Tea' } }),
      ev({ effective_at: at, value: { text: 'Headache' } }),
    ]
    const entries = entriesOf(events)
    expect(entries.flatMap(entryEventIds).sort()).toEqual(events.map((e) => e.event.id).sort())
    // A meal or a symptom in the same minute is not part of the visit.
    expect(entries.map((e) => e.category).sort()).toEqual(['clinical', 'food', 'symptom'])
  })

  it('leaves rows at another time alone', () => {
    const entries = entriesOf([visit(), med('Telmisartan', '2026-05-04T10:31:00+05:30')])
    expect(entries).toHaveLength(2)
    expect(entries.every((e) => e.items.length === 0)).toBe(true)
  })

  it('never folds an import: its records share a date, not a visit', () => {
    const provenance = { source: 'import:Clinic.xml', source_doc: 'doc' }
    const imported = ev({ kind: 'medication_statement', effective_at: at, value: { text: 'Metformin' }, provenance })
    expect(entriesOf([visit(), imported])).toHaveLength(2)
    expect(entriesOf([ev({ ...visit().event, effective_at: at, id: 'imported-visit', provenance }), med('Telmisartan')])).toHaveLength(2)
  })

  it('does not guess between two visits logged at the same time', () => {
    const entries = entriesOf([visit('Dr. A'), visit('Dr. B'), med('Telmisartan')])
    expect(entries.every((e) => e.items.length === 0)).toBe(true)
    expect(entries.find((e) => e.category === 'med')).toBeDefined()
  })

  it('keeps the visit note on the visit itself', () => {
    const note = ev({ kind: 'document', effective_at: at, value: { text: 'Recheck in March.' } })
    const [card, ...rest] = entriesOf([note, visit(), med('Telmisartan')])
    expect(rest).toHaveLength(0)
    expect(card.notes.map((n) => n.text)).toEqual(['Recheck in March.'])
    expect(card.items).toHaveLength(1)
  })

  it('shows a visit reading on its own under the vitals filter', () => {
    const entries = entriesOf([visit(), systolic(), diastolic()], 'vital')
    expect(entries.map((e) => e.label)).toEqual(['Blood pressure'])
  })
})

describe('buildTimeline: curating one item of a grouped entry', () => {
  const at = '2026-05-04T10:30:00+05:30'
  const q = (value: string, code: string) => ({ quantity: { value, unit: { system: UCUM, code } } })
  const food = (text: string) => ev({ kind: 'nutrition_intake', effective_at: at, value: { text } })
  const systolic = () => ev({ effective_at: at, code: BP_SYSTOLIC, value: q('134', 'mm[Hg]') })
  const diastolic = () => ev({ effective_at: at, code: BP_DIASTOLIC, value: q('84', 'mm[Hg]') })
  const pulse = () => ev({ effective_at: at, code: { system: LOINC, code: '8867-4' }, value: q('72', '/min') })
  const one = (events: StoredEvent[], hidden: StoredEvent[] = [], labels: [StoredEvent, string][] = []) => {
    const entries = buildTimeline(events, 'all', new Map(), {
      hidden: new Set(hidden.map((e) => e.event.id)),
      labels: new Map(labels.map(([e, l]) => [e.event.id, l])),
    }).flatMap((d) => d.entries)
    expect(entries).toHaveLength(1)
    return entries[0]
  }

  it('lists each item of a meal', () => {
    const entry = one([food('toast'), food('coffee')])
    expect(entry.parts.map((p) => p.label)).toEqual(['coffee', 'toast'])
    expect(entry.parts.every((p) => p.eventIds.length === 1 && !p.hidden)).toBe(true)
  })

  it('leaves the others visible when one item is hidden, whichever comes first', () => {
    const [a, b, c] = [food('toast'), food('coffee'), food('egg')]
    for (const hidden of [a, b, c]) {
      const entry = one([a, b, c], [hidden])
      const rest = [a, b, c].filter((e) => e !== hidden).map((e) => (e.event.value as { text: string }).text)
      expect(entry.label).toBe(rest.sort().join(', '))
      expect(entry.hidden).toBe(false)
      expect(entry.parts.filter((p) => p.hidden).map((p) => p.eventIds)).toEqual([[hidden.event.id]])
      expect(entry.detail.kind).toBe('nutrition_intake')
      // The hidden item still belongs to the entry: it can be found and undone.
      expect(entry.eventIds).toContain(hidden.event.id)
    }
  })

  it('collapses the entry once every item is hidden', () => {
    const events = [food('toast'), food('coffee')]
    expect(one(events, events).hidden).toBe(true)
  })

  it('treats a blood pressure pair as one item, hidden by either half', () => {
    const [s, d, p] = [systolic(), diastolic(), pulse()]
    for (const half of [s, d]) {
      const entry = one([d, p, s], [half])
      expect(entry.label).toBe('Heart rate')
      expect(entry.parts).toHaveLength(2)
    }
    expect(one([s, d], [s]).hidden).toBe(true)
  })

  it('never splits a mood from its note', () => {
    const mood = ev({ effective_at: at, code: MOOD, value: q('4', '{score}') })
    const note = ev({ effective_at: at, code: MOOD_NOTE, value: { text: 'calm' } })
    expect(one([note, mood]).parts).toHaveLength(1)
  })

  it('renames one item and keeps what was recorded', () => {
    const [a, b] = [food('toast'), food('coffee')]
    const entry = one([a, b], [], [[b, 'decaf']])
    expect(entry.label).toBe('decaf, toast')
    expect(entry.parts.find((p) => p.eventIds[0] === b.event.id)).toMatchObject({ label: 'decaf', recordedAs: 'coffee' })
    expect(entry.parts.find((p) => p.eventIds[0] === a.event.id)?.recordedAs).toBeUndefined()
  })

  it('renames a coded reading without touching its code or value', () => {
    const [s, d, p] = [systolic(), diastolic(), pulse()]
    const entry = one([s, d, p], [], [[p, 'Resting pulse'], [s, 'Morning BP']])
    expect(entry.value).toContain('Resting pulse 72 /min')
    expect(entry.value).toMatch(/Morning BP 134\/84/)
    const alone = one([p], [], [[p, 'Resting pulse']])
    expect(alone).toMatchObject({ label: 'Resting pulse', value: '72 /min' })
    expect(alone.detail.code).toEqual(p.event.code)
  })

  it('does not lend a renamed item to others that share its code', () => {
    const code = { system: LOINC, code: '4548-4' }
    const a = ev({ effective_at: at, code, value: q('7', '%') })
    const b = ev({ effective_at: '2026-05-05T10:30:00+05:30', code, value: q('7', '%') })
    const labels = new Map([[a.event.id, 'My sugar']])
    const entries = buildTimeline([a, b], 'all', new Map(), { hidden: new Set(), labels }).flatMap((d) => d.entries)
    expect(entries.map((e) => e.label)).toEqual(['observation', 'My sugar'])
  })

  it('applies to the items of a visit card', () => {
    const visit = ev({ kind: 'encounter', effective_at: at, value: { text: 'Dr. A' } })
    const p = pulse()
    const med = ev({ kind: 'medication_statement', effective_at: at, value: { text: 'Telmisartan' } })
    const card = one([visit, p, med], [visit, p], [[med, 'BP tablet']])
    expect(card.hidden).toBe(true)
    expect(card.items.map((i) => [i.label, i.hidden])).toEqual([
      ['Heart rate', true],
      ['BP tablet', false],
    ])
  })
})

describe('buildTimeline: several coded entries sharing a time', () => {
  const at = '2026-05-04T00:00:00+00:00'
  const coded = (kind: 'medication_statement' | 'condition' | 'nutrition_intake', code: string, display: string) =>
    ev({ kind, effective_at: at, code: { system: 'urn:test', code, display } })
  const only = (events: StoredEvent[]) => {
    const entries = buildTimeline(events, 'all').flatMap((d) => d.entries)
    expect(entries).toHaveLength(1)
    return entries[0]
  }

  it.each(['medication_statement', 'condition', 'nutrition_intake'] as const)('names every %s', (kind) => {
    const entry = only([coded(kind, '2', 'Metformin'), coded(kind, '1', 'Lisinopril')])
    expect(entry.label).toBe('Lisinopril, Metformin')
    // One item's code would read as if it covered them all.
    expect(entry.hint).toBeUndefined()
  })

  it('names a typed medication beside a coded one', () => {
    const typed = ev({ kind: 'medication_statement', effective_at: at, value: { text: 'Vitamin D' } })
    expect(only([coded('medication_statement', '1', 'Lisinopril'), typed]).label).toBe('Lisinopril, Vitamin D')
  })

  it('keeps each dose beside its own medication', () => {
    const dose = (name: string, value: string) =>
      ev({
        kind: 'medication_dose',
        effective_at: at,
        code: { system: 'urn:test', code: name, display: name },
        value: { quantity: { value, unit: { system: UCUM, code: 'mg' } } },
      })
    const entry = only([dose('Metformin', '500'), dose('Lisinopril', '10')])
    expect(entry.label).toBe('Took Lisinopril 10 mg, Metformin 500 mg')
    expect(entry.value).toBe('')
  })

  it('says which medication each prescribed frequency belongs to', () => {
    const withSig = (code: string, name: string, text: string) => {
      const e = coded('medication_statement', code, name)
      e.event.value = { dosage: { text } }
      return e
    }
    const entry = only([
      withSig('2', 'Metformin', 'twice daily with food'),
      withSig('1', 'Lisinopril', 'once daily'),
      coded('medication_statement', '3', 'Aspirin'),
    ])
    expect(entry.label).toBe('Aspirin, Lisinopril, Metformin')
    expect(entry.frequency).toBe('As prescribed: Lisinopril once daily · Metformin twice daily with food')
  })

  it('names an uncoded diagnosis by its words, and counts a long list', () => {
    const typed = ev({ kind: 'condition', effective_at: at, value: { text: 'Sinus infection' } })
    const many = ['A', 'B', 'C', 'D', 'E'].map((n) => coded('condition', n, n))
    expect(only([typed, coded('condition', '1', 'Asthma')]).label).toBe('Asthma, Sinus infection')
    expect(only(many).label).toBe('A, B, C, D and 1 more')
  })
})
