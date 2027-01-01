import { describe, expect, it } from 'vitest'
import type { StoredEvent } from '../events'
import { BP_SYSTOLIC, BP_DIASTOLIC, VITALS, SNOMED, SYMPTOMS } from '../codes'
import { recentActivity, vitalGlances, recentSymptoms, medicationGlance } from '../glance'

// A coded symptom that isn't one of the app's own quick-log codes (so no
// built-in label covers it) and carries no display — the case the offline
// dictionary exists for.
const IMPORTED = { system: SNOMED, code: '386661006' }
const DICT = new Map([[`${SNOMED}|${IMPORTED.code}`, 'Fever']])

const HR = VITALS.find((v) => v.key === 'hr')!.loinc
const NOW = Date.parse('2026-07-27T12:00:00Z')
const DAY = 86_400_000
const iso = (daysAgo: number): string => new Date(NOW - daysAgo * DAY).toISOString()

let seq = 0
function evt(o: {
  kind?: StoredEvent['event']['kind']
  code?: StoredEvent['event']['code']
  value?: StoredEvent['event']['value']
  at?: string | null
}): StoredEvent {
  return {
    event: {
      id: `e${seq++}`,
      kind: o.kind ?? 'observation',
      code: o.code ?? null,
      effective_at: o.at ?? null,
      value: o.value ?? null,
      provenance: { source: 'self', source_doc: null },
    },
    author: 'a',
    signature: 's',
  }
}
const qty = (value: string): StoredEvent['event']['value'] => ({
  quantity: { value, unit: null },
})

describe('vitalGlances', () => {
  it('averages glucose across contexts, the mass code and legacy mg/dL under the moles code', () => {
    const glucose = VITALS.find((v) => v.key === 'glucose')!
    const mgdl = glucose.units.find((u) => u.unit.code === 'mg/dL')!
    const at = (code: typeof glucose.loinc, value: string, daysAgo: number) =>
      evt({ code, value: { quantity: { value, unit: mgdl.unit } }, at: iso(daysAgo) })
    const all = vitalGlances([at(glucose.loinc, '100', 5), at(mgdl.loinc!, '104', 2), at(mgdl.contexts!.fasting, '111', 1)], NOW)
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ key: 'glucose', value: '105.0', unit: 'mg/dL', basis: 'avg' })
  })

  it('averages blood pressure over the last week and trends vs the prior week', () => {
    const events = [
      // last 7 days: systolic mean 118, diastolic mean 76
      evt({ code: BP_SYSTOLIC, value: qty('116'), at: iso(1) }),
      evt({ code: BP_SYSTOLIC, value: qty('120'), at: iso(5) }),
      evt({ code: BP_DIASTOLIC, value: qty('74'), at: iso(1) }),
      evt({ code: BP_DIASTOLIC, value: qty('78'), at: iso(5) }),
      // prior week: systolic mean 124 (so recent is lower -> down)
      evt({ code: BP_SYSTOLIC, value: qty('122'), at: iso(9) }),
      evt({ code: BP_SYSTOLIC, value: qty('126'), at: iso(12) }),
      evt({ code: BP_DIASTOLIC, value: qty('80'), at: iso(9) }),
    ]
    const bp = vitalGlances(events, NOW).find((g) => g.key === 'bp')
    expect(bp).toMatchObject({ value: '118/76', basis: 'avg', trend: 'down' })
  })

  it('falls back to the latest reading when there is no recent week of data', () => {
    const hr = vitalGlances([evt({ code: HR, value: qty('64'), at: iso(9) })], NOW).find(
      (g) => g.key === 'hr',
    )
    expect(hr).toMatchObject({ value: '64', basis: 'latest', trend: null })
  })

  it('omits vitals the record has never had', () => {
    expect(vitalGlances([evt({ code: HR, value: qty('64'), at: iso(1) })], NOW)).toHaveLength(1)
  })
})

describe('recentSymptoms', () => {
  it('returns in-window symptoms, most severe first, with severity', () => {
    const events = [
      evt({ code: SYMPTOMS[0].snomed, value: qty('3'), at: iso(1) }), // Headache 3
      evt({ code: SYMPTOMS[1].snomed, value: qty('6'), at: iso(2) }), // Fatigue 6
      evt({ code: SYMPTOMS[2].snomed, value: qty('8'), at: iso(30) }), // Nausea, too old
    ]
    const out = recentSymptoms(events, NOW, 14)
    expect(out.map((s) => s.label)).toEqual(['Fatigue', 'Headache'])
    expect(out[0].severity).toBe(6)
  })

  it('keeps the worst reading of a repeated symptom', () => {
    const events = [
      evt({ code: SYMPTOMS[0].snomed, value: qty('2'), at: iso(1) }),
      evt({ code: SYMPTOMS[0].snomed, value: qty('7'), at: iso(3) }),
    ]
    expect(recentSymptoms(events, NOW, 14)).toEqual([{ label: 'Headache', severity: 7 }])
  })

  it('names an imported coded symptom through the dictionary', () => {
    const events = [evt({ code: IMPORTED, value: qty('4'), at: iso(1) })]
    expect(recentSymptoms(events, NOW, 14)[0].label).not.toBe('Fever')
    expect(recentSymptoms(events, NOW, 14, 5, DICT)).toEqual([{ label: 'Fever', severity: 4 }])
  })

  it('rows stay distinct per code even when nothing can name them', () => {
    const events = [
      evt({ code: IMPORTED, value: qty('3'), at: iso(1) }),
      evt({ code: { system: SNOMED, code: '271737000' }, value: qty('6'), at: iso(2) }),
    ]
    expect(recentSymptoms(events, NOW, 14)).toHaveLength(2)
  })
})

describe('recentActivity', () => {
  it('returns the newest entries first, capped at the limit', () => {
    const events = [
      evt({ code: HR, value: qty('60'), at: iso(5) }),
      evt({ code: HR, value: qty('61'), at: iso(1) }),
      evt({ code: HR, value: qty('62'), at: iso(3) }),
    ]
    const out = recentActivity(events, 2)
    expect(out).toHaveLength(2)
    expect(out[0].atIso).toBe(iso(1))
    expect(out[1].atIso).toBe(iso(3))
  })

  it('ignores undated events', () => {
    expect(recentActivity([evt({ code: HR, value: qty('60'), at: null })])).toHaveLength(0)
  })
})

describe('medicationGlance', () => {
  it('counts distinct medications, newest names first', () => {
    const med = (display: string, at: string) =>
      evt({
        kind: 'medication_statement',
        code: { system: 'http://www.nlm.nih.gov/research/umls/rxnorm', code: display, display },
        at,
      })
    const { count, names } = medicationGlance(
      [med('Lisinopril', iso(5)), med('Montelukast', iso(1)), med('Lisinopril', iso(9))],
      4,
    )
    expect(count).toBe(2)
    expect(names).toEqual(['Montelukast', 'Lisinopril'])
  })
})
