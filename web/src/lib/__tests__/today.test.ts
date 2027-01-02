import { describe, expect, it } from 'vitest'
import type { StoredEvent } from '../events'
import type { ConceptPriority, Target } from '../curation'
import { BP_DIASTOLIC, BP_SYSTOLIC, LOINC, UCUM, VITALS, type Code } from '../codes'
import { conceptKey } from '../summary'
import { ago, initials, measuresOnRecord, measureTile, pinsOf, SPARK_READINGS, watchedMeasures } from '../today'

const HR: Code = { system: LOINC, code: VITALS.find((v) => v.key === 'hr')!.loinc.code }
const GLUCOSE: Code = { system: LOINC, code: '2339-0' }
const GLUCOSE_MASS_FASTING: Code = { system: LOINC, code: '41604-0' }
const A1C: Code = { system: LOINC, code: '4548-4', display: 'Hemoglobin A1c' }
const unit = (code: string): Code => ({ system: UCUM, code })

let seq = 0
function reading(code: Code, value: string, at: string | null, u = '/min'): StoredEvent {
  return {
    event: {
      id: `e${String(seq++).padStart(3, '0')}`,
      kind: 'observation',
      code,
      effective_at: at,
      value: { quantity: { value, unit: unit(u) } },
      provenance: { source: 'self', source_doc: null },
    },
    author: 'a',
    signature: 's',
  }
}
const day = (n: number) => `2026-07-${String(n).padStart(2, '0')}T08:00:00+00:00`
const pinned = (...events: StoredEvent[]) =>
  new Map<string, ConceptPriority>(events.map((e) => [conceptKey(e.event), 'pinned']))

describe('watchedMeasures', () => {
  it('lists only what is pinned, vitals in their usual order first', () => {
    const a1c = reading(A1C, '6.1', day(1), '%')
    const hr = reading(HR, '61', day(1))
    const bp = reading(BP_SYSTOLIC, '118', day(1), 'mm[Hg]')
    const all = [a1c, hr, bp]
    expect(watchedMeasures(all, new Set(), new Map())).toEqual([])
    const order = VITALS.map((v) => v.key).filter((k) => k === 'bp' || k === 'hr')
    expect(watchedMeasures(all, new Set(), pinned(...all))).toEqual([...order, `${LOINC}|4548-4`])
  })

  it('counts a pin on any of a measure’s codes, and finds every one to clear', () => {
    const plain = reading(GLUCOSE, '100', day(1), 'mg/dL')
    const fasting = reading(GLUCOSE_MASS_FASTING, '90', day(2), 'mg/dL')
    expect(watchedMeasures([plain, fasting], new Set(), pinned(fasting))).toEqual(['glucose'])
    expect(pinsOf('glucose', [plain, fasting], pinned(plain, fasting))).toHaveLength(2)
  })

  it('a hidden concept is not a pinned one', () => {
    const hr = reading(HR, '61', day(1))
    expect(watchedMeasures([hr], new Set(), new Map([[conceptKey(hr.event), 'hidden']]))).toEqual([])
  })

  it('drops a measure whose only reading is hidden', () => {
    const hr = reading(HR, '61', day(1))
    expect(watchedMeasures([hr], new Set([hr.event.id]), pinned(hr))).toEqual([])
    expect(measuresOnRecord([hr], new Set([hr.event.id]))).toEqual([])
  })
})

describe('measureTile', () => {
  it('has a chart once two visible readings can be joined, oldest first', () => {
    const now = new Date('2026-07-05T12:00:00Z')
    const events = [reading(HR, '60', day(1)), reading(HR, '120', day(2))]
    const targets = new Map<string, Target>([['hr', { high: '100', unit: '/min' }]])
    const chart = measureTile('hr', events, { targets, now })!.chart!
    expect(chart.readings.map((r) => r.shown)).toEqual(['60', '120'])
    expect(chart.bands).toEqual([{ low: null, high: 100 }])
    expect(chart.standings.get(events[1].event.id)).toEqual(['above'])
    expect(measureTile('hr', events, { now, hiddenIds: new Set([events[0].event.id]) })!.chart).toBeNull()
  })

  it('shows the latest visible reading, whatever order the store gives', () => {
    const events = [reading(HR, '70', day(3)), reading(HR, '60', day(1)), reading(HR, '99', day(4))]
    const tile = measureTile('hr', events, { hiddenIds: new Set([events[2].event.id]) })!
    expect(tile.value).toBe('70')
    expect(tile.spark).toEqual([[60, 70]])
    expect(tile.flag).toBe('')
  })

  it('flags the latest reading against the target and carries its band', () => {
    const events = [reading(HR, '60', day(1)), reading(HR, '120', day(2))]
    const targets = new Map<string, Target>([['hr', { high: '100', unit: '/min' }]])
    const tile = measureTile('hr', events, { targets })!
    expect(tile.flag).toBe('Above target')
    expect(tile.target).toContain('100')
    expect(tile.bands).toEqual([{ low: null, high: 100 }])
    // An older reading out of range is not what the flag is about.
    expect(measureTile('hr', [...events, reading(HR, '80', day(3))], { targets })!.flag).toBe('')
  })

  it('draws blood pressure as two lines, with a gap where a half is missing', () => {
    const events = [
      reading(BP_SYSTOLIC, '118', day(1), 'mm[Hg]'),
      reading(BP_DIASTOLIC, '76', day(1), 'mm[Hg]'),
      reading(BP_SYSTOLIC, '121', day(2), 'mm[Hg]'),
    ]
    const tile = measureTile('bp', events)!
    expect(tile.spark).toEqual([[118, 121], [76, null]])
    expect(tile.value).toBe('121/–')
  })

  it('draws no more than the newest few', () => {
    const events = Array.from({ length: SPARK_READINGS + 5 }, (_, i) => reading(HR, String(50 + i), day(i + 1)))
    const [line] = measureTile('hr', events)!.spark
    expect(line).toHaveLength(SPARK_READINGS)
    expect(line.at(-1)).toBe(50 + SPARK_READINGS + 4)
  })

  it('shows an undated reading without drawing it', () => {
    const tile = measureTile('hr', [reading(HR, '61', null)])!
    expect(tile).toMatchObject({ value: '61', at: null, spark: [[]], bands: [] })
  })

  it('is null with nothing to show', () => {
    expect(measureTile('hr', [])).toBeNull()
  })
})

describe('ago', () => {
  const now = new Date('2026-07-10T12:00:00Z')
  it.each([
    ['2026-07-10T11:59:40Z', 'Just now'],
    ['2026-07-10T11:59:00Z', '1 minute ago'],
    ['2026-07-10T07:00:00Z', '5 hours ago'],
    ['2026-07-09T11:00:00Z', '1 day ago'],
  ])('%s is %s', (at, out) => expect(ago(at, now)).toBe(out))

  it('gives the year of a reading from another one, and of one dated ahead', () => {
    expect(ago('2026-05-04T12:00:00Z', now)).not.toContain('2026')
    expect(ago('2024-07-04T12:00:00Z', now)).toContain('2024')
    expect(ago('2031-07-04T12:00:00Z', now)).toContain('2031')
  })
})

describe('initials', () => {
  it.each([['Alex Rivera', 'AR'], ['bailey', 'B'], ['  a b c ', 'AB'], ['', ''], ['😀 x', '😀X']])('%j is %j', (name, out) =>
    expect(initials(name)).toBe(out),
  )
})
