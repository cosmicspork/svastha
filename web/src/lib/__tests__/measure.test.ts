// Pinned to a zone with a known clock change, before any import reads a clock
// (see dst.test.ts).
declare const process: { env: Record<string, string | undefined> }
process.env.TZ = 'America/New_York'

import { beforeEach, describe, expect, it } from 'vitest'
import { BP_DIASTOLIC, BP_SYSTOLIC, LOINC, MMHG, MOOD, SNOMED, UCUM, VITALS, vitalCode, vitalCodes, type Code } from '../codes'
import type { StoredEvent } from '../events'
import {
  axisTicks,
  buildMeasure,
  chartSpan,
  describeReadings,
  measureHref,
  measureKey,
  measureName,
  measuresIn,
  openingRange,
  readingsIn,
} from '../measure'
import { matchRoute } from '../router-match'

const u = (code: string): Code => ({ system: UCUM, code })
const A1C = { system: LOINC, code: '4548-4' }
const glucose = VITALS.find((v) => v.key === 'glucose')!

let seq = 0
beforeEach(() => (seq = 0))
function reading(
  code: Code | null,
  value: string,
  unit: Code | null,
  at: string | null,
  over: Partial<StoredEvent['event']> = {},
): StoredEvent {
  return {
    event: {
      id: `e${seq++}`,
      kind: 'observation',
      code,
      effective_at: at,
      value: { quantity: { value, unit } },
      provenance: { source: 'self', source_doc: null },
      ...over,
    },
    author: 'a',
    signature: 's',
  }
}

describe('measureKey', () => {
  it('gives every vital, under every code and unit it is stored in, a key a route can carry', () => {
    for (const vital of VITALS) {
      for (const { unit } of vital.units) {
        expect(measureKey(reading(vitalCode(vital, unit), '5', unit, null).event)).toBe(vital.key)
      }
      for (const code of vitalCodes(vital)) {
        expect(measureKey(reading({ system: LOINC, code }, '5', null, null).event)).toBe(vital.key)
      }
    }
    expect(measureKey(reading(BP_DIASTOLIC, '70', MMHG, null).event)).toBe('bp')
  })

  it('gives every other coded number its own key, one per concept however its system is spelled', () => {
    const key = measureKey(reading(A1C, '7', u('%'), null).event)!
    expect(measureKey(reading({ system: 'urn:oid:2.16.840.1.113883.6.1', code: '4548-4' }, '7', null, null).event)).toBe(key)
    expect(matchRoute(measureHref(key))).toEqual({ path: '/measure/:key', params: { key } })
    for (const code of [{ system: SNOMED, code: '25064002' }, MOOD]) {
      expect(measureKey(reading(code, '4', null, null).event)).toBe(`${code.system}|${code.code}`)
    }
  })

  it('does not take a vital code from another system for the vital', () => {
    expect(measureKey(reading({ system: 'urn:other', code: '8867-4' }, '5', null, null).event)).toBe('urn:other|8867-4')
  })

  it('has none for what is not a coded number', () => {
    expect(measureKey(reading(null, '5', null, null).event)).toBeNull()
    expect(measureKey(reading(A1C, 'high', null, null).event)).toBeNull()
    expect(measureKey(reading(A1C, '5', null, null, { value: { text: '5' } }).event)).toBeNull()
    expect(measureKey(reading(A1C, '5', null, null, { kind: 'procedure' }).event)).toBeNull()
  })

  it('lists each measure of a group once', () => {
    const at = '2026-07-01T08:00:00+00:00'
    const group = [reading(BP_SYSTOLIC, '120', MMHG, at), reading(BP_DIASTOLIC, '80', MMHG, at), reading(A1C, '7', u('%'), at)]
    expect(measuresIn(group.map((e) => e.event))).toEqual(['bp', `${LOINC}|4548-4`])
  })
})

it('names a measure by its vital, the record, the dictionary, then the code', () => {
  const key = `${LOINC}|4548-4`
  expect(measureName('bp', new Map())).toBe('Blood pressure')
  expect(measureName(key, new Map([[key, 'HbA1c']]), new Map([[key, 'Hemoglobin A1c']]))).toBe('HbA1c')
  expect(measureName(key, new Map(), new Map([[key, 'Hemoglobin A1c']]))).toBe('Hemoglobin A1c')
  expect(measureName(key, new Map())).toBe('LOINC 4548-4')
  expect(measureName('nonsense', new Map())).toBe('Unknown measure')
})

describe('buildMeasure', () => {
  it('puts typed, imported and page-read readings in one series, newest first', () => {
    const from = (source: string) => ({ provenance: { source, source_doc: null } })
    const { series } = buildMeasure(`${LOINC}|4548-4`, [
      reading(A1C, '7.9', u('%'), '2026-01-05', from('import:Mercy.xml')),
      reading(A1C, '7.0', u('%'), '2026-09-05T09:00:00+00:00'),
      reading(A1C, '7.2', u('%'), '2026-05-05', from('ocr')),
      reading({ system: LOINC, code: '718-7' }, '14', u('g/dL'), '2026-05-05'),
    ])
    expect(series).toHaveLength(1)
    expect(series[0].readings.map((r) => [r.shown, r.event.provenance.source])).toEqual([
      ['7.0', 'self'],
      ['7.2', 'ocr'],
      ['7.9', 'import:Mercy.xml'],
    ])
  })

  it('draws mixed glucose units in the latest unit and keeps each stored value', () => {
    const [mmol, mgdl] = glucose.units.map((x) => x.unit)
    const events = [
      reading(vitalCode(glucose, mmol), '7.4', mmol, '2026-07-01T08:00:00+00:00'),
      reading(vitalCode(glucose, mgdl), '121', mgdl, '2026-07-03T08:00:00+00:00'),
      // Before the codes were split, mg/dL was stored under the moles code.
      reading(glucose.loinc, '118', mgdl, '2026-07-02T08:00:00+00:00'),
    ]
    const before = structuredClone(events)
    const { series } = buildMeasure('glucose', events)
    expect(series).toHaveLength(1)
    expect(series[0].unit).toBe('mg/dL')
    expect(series[0].readings.map((r) => [r.values, r.stored, r.converted])).toEqual([
      [[121], '121 mg/dL', false],
      [[118], '118 mg/dL', false],
      [[133.3], '7.4 mmol/L', true],
    ])
    expect(events).toEqual(before)

    events.push(reading(vitalCode(glucose, mmol), '6', mmol, '2026-07-04T08:00:00+00:00'))
    expect(buildMeasure('glucose', events).series.map((s) => s.unit)).toEqual(['mmol/L'])
  })

  it('keeps readings with no known conversion apart, never dropped and never mixed in', () => {
    const { series } = buildMeasure(`${LOINC}|4548-4`, [
      reading(A1C, '7.0', u('%'), '2026-09-05'),
      reading(A1C, '53', u('mmol/mol'), '2026-08-05'),
      reading(A1C, '7.4', null, '2026-07-05'),
      reading(A1C, '7.2', u('%'), '2026-06-05'),
    ])
    expect(series.map((s) => [s.unit, s.readings.map((r) => r.shown)])).toEqual([
      ['%', ['7.0', '7.2']],
      ['mmol/mol', ['53']],
      ['', ['7.4']],
    ])
  })

  it('pairs blood pressure by time and source, and keeps a lone half', () => {
    const doc = (d: string) => ({ provenance: { source: `import:${d}`, source_doc: d } })
    const at = '2026-07-01T08:00:00+00:00'
    const { series, lines } = buildMeasure('bp', [
      reading(BP_DIASTOLIC, '80', MMHG, at),
      reading(BP_SYSTOLIC, '120', MMHG, at),
      // Another source, same moment: not this pair's other half.
      reading(BP_SYSTOLIC, '150', MMHG, at, doc('a')),
      // A date-only export with two pairs on one day.
      reading(BP_SYSTOLIC, '131', MMHG, '2026-06-01', doc('b')),
      reading(BP_DIASTOLIC, '81', MMHG, '2026-06-01', doc('b')),
      reading(BP_SYSTOLIC, '132', MMHG, '2026-06-01', doc('b')),
      reading(BP_DIASTOLIC, '82', MMHG, '2026-06-01', doc('b')),
    ])
    expect(lines).toEqual(['Systolic', 'Diastolic'])
    expect(series).toHaveLength(1)
    expect(series[0].readings.map((r) => r.shown).sort()).toEqual(['120/80', '131/81', '132/82', '150/–'])
    expect(series[0].readings.find((r) => r.shown === '150/–')!.values).toEqual([150, null])
  })

  it('never pairs halves two people logged', () => {
    const at = '2026-03-01T08:00:00-05:00'
    const halves = [reading(BP_SYSTOLIC, '120', MMHG, at), { ...reading(BP_DIASTOLIC, '80', MMHG, at), author: 'co' }]
    expect(buildMeasure('bp', halves).series[0].readings).toHaveLength(2)
  })

  it('leaves out hidden readings and lists undated ones last', () => {
    const events = [
      reading(A1C, '9', u('%'), null),
      reading(A1C, '7', u('%'), '2026-06-05'),
      reading(A1C, '8', u('%'), '2026-07-05'),
    ]
    const [s] = buildMeasure(`${LOINC}|4548-4`, events, new Set(['e2'])).series
    expect(s.readings.map((r) => r.shown)).toEqual(['7', '9'])
    expect(readingsIn(s, 'all', new Date()).map((r) => r.shown)).toEqual(['7'])
  })

  it('orders by the instant, not the text, where the clocks change', () => {
    // 1:50 before the clocks go back is earlier than 1:10 after.
    const [s] = buildMeasure('hr', [
      reading(vitalCode(VITALS.find((v) => v.key === 'hr')!, u('/min')), '60', u('/min'), '2026-11-01T01:50:00-04:00'),
      reading(vitalCode(VITALS.find((v) => v.key === 'hr')!, u('/min')), '61', u('/min'), '2026-11-01T01:10:00-05:00'),
    ]).series
    expect(s.readings.map((r) => r.shown)).toEqual(['61', '60'])
  })
})

describe('ranges', () => {
  const weight = (at: string, value = '70') => reading(VITALS.find((v) => v.key === 'weight')!.loinc, value, u('kg'), at)
  const only = (events: StoredEvent[]) => buildMeasure('weight', events).series[0]

  it('covers 90 calendar days across a clock change', () => {
    // Nov 1, 2026 is 25 hours long here, so 90 times 24 hours back from half
    // past midnight would land on the wrong day.
    const now = new Date(2026, 10, 2, 0, 30)
    expect(now.getTimezoneOffset()).not.toBe(new Date(2026, 9, 31).getTimezoneOffset())
    const s = only([
      weight('2026-08-04T23:59:00-04:00', '1'),
      weight('2026-08-05T00:00:00-04:00', '2'),
      weight('2026-08-05', '3'),
      weight('2026-11-02T00:10:00-05:00', '4'),
    ])
    expect(readingsIn(s, '3m', now).map((r) => r.shown).sort()).toEqual(['2', '3', '4'])
    const [from, to] = chartSpan(readingsIn(s, '3m', now), '3m', now)
    expect(new Date(from).toString()).toContain('Aug 05 2026 00:00:00')
    expect(to).toBe(now.getTime())
  })

  it('keeps a reading on the day it was recorded in another time zone', () => {
    const now = new Date(2026, 10, 2, 12)
    // Aug 5 in Kolkata, still Aug 4 in New York.
    expect(readingsIn(only([weight('2026-08-05T06:00:00+05:30')]), '3m', now)).toHaveLength(1)
  })

  it('opens on the narrowest range with a line in it', () => {
    const now = new Date(2026, 10, 2, 12)
    expect(openingRange(only([weight('2026-10-01'), weight('2026-10-02')]), now)).toBe('3m')
    expect(openingRange(only([weight('2026-10-01'), weight('2026-02-02')]), now)).toBe('1y')
    expect(openingRange(only([weight('2026-10-01'), weight('2020-02-02')]), now)).toBe('all')
    expect(openingRange(undefined, now)).toBe('all')
  })

  it('draws every reading inside the span, a future-dated one included', () => {
    const now = new Date(2026, 10, 2, 12)
    for (const range of ['3m', '1y', 'all'] as const) {
      const shown = readingsIn(only([weight('2026-10-01'), weight('2026-12-25')]), range, now)
      const [from, to] = chartSpan(shown, range, now)
      expect(shown).toHaveLength(2)
      expect(shown.every((r) => r.ms! >= from && r.ms! <= to)).toBe(true)
    }
  })
})

describe('describeReadings', () => {
  const say = (values: string[]) => {
    const [s] = buildMeasure(
      'weight',
      values.map((v, i) => reading(VITALS.find((x) => x.key === 'weight')!.loinc, v, u('kg'), `2026-10-0${i + 1}`)),
    ).series
    return describeReadings(readingsIn(s, 'all', new Date(2026, 10, 1)), [], 'kg', 'all')
  }

  it('names the values and the trend', () => {
    expect(say(['73', '74', '71.6'])).toBe('In all: 3 readings, from 71.6 to 74 kg; down from 73 at the start to 71.6 now.')
    expect(say(['73', '75'])).toContain('up from 73 at the start to 75 now')
    expect(say(['73', '75', '73'])).toContain('the latest, 73, is the same as the first')
    expect(say(['73'])).toBe('In all: 1 reading, 73 kg.')
    expect(describeReadings([], [], 'kg', '3m')).toBe('In the last 3 months: no readings.')
  })

  it('names both halves of a blood pressure, skipping a missing one', () => {
    const { series, lines } = buildMeasure('bp', [
      reading(BP_SYSTOLIC, '140', MMHG, '2026-07-01'),
      reading(BP_DIASTOLIC, '90', MMHG, '2026-07-01'),
      reading(BP_SYSTOLIC, '120', MMHG, '2026-08-01'),
    ])
    expect(describeReadings(readingsIn(series[0], 'all', new Date(2026, 9, 1)), lines, 'mmHg', 'all')).toBe(
      'In all: 2 readings. Systolic from 120 to 140 mmHg; down from 140 at the start to 120 now. Diastolic 90 mmHg.',
    )
  })
})

it.each([
  [110, 140],
  [7, 7.9],
  [0, 0],
  [0.0012, 0.0013],
  [120, 120],
  [-5, 3],
])('axis ticks from %d to %d are few, even and wide enough', (low, high) => {
  const ticks = axisTicks(low, high)
  expect(ticks[0]).toBeLessThan(low)
  expect(ticks.at(-1)).toBeGreaterThan(high)
  expect(ticks.length).toBeGreaterThanOrEqual(3)
  expect(ticks.length).toBeLessThanOrEqual(6)
  expect(new Set(ticks).size).toBe(ticks.length)
})
