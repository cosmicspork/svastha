import { describe, expect, it } from 'vitest'
import {
  allergyMapFrom,
  normalizeTarget,
  priorityMapFrom,
  regimenMapFrom,
  targetChanged,
  targetMapFrom,
  type CurationRecord,
  type Target,
} from '../curation'
import { buildMeasure, type Reading } from '../measure'
import type { StoredEvent } from '../events'
import { LOINC, UCUM } from '../codes'
import {
  bandIn,
  changeFormUnit,
  describeStandings,
  flagText,
  latestFlag,
  readTargetForm,
  readingStandings,
  sharedTarget,
  standingOf,
  startingPoint,
  targetKeysOf,
  targetsText,
  targetText,
} from '../targets'

let n = 0
function ev(code: string, value: string, unit: string | null, at = '2026-12-01T08:00:00+00:00'): StoredEvent {
  return {
    event: {
      id: `e${n++}`,
      kind: 'observation',
      code: { system: LOINC, code },
      effective_at: at,
      value: { quantity: { value, unit: unit ? { system: UCUM, code: unit } : null } },
      provenance: { source: 'self', source_doc: null },
    },
    author: '',
    signature: '',
  } as StoredEvent
}
const ucum = (code: string) => ({ system: UCUM, code })
const only = (key: string, e: StoredEvent[]): Reading => buildMeasure(key, e).series[0].readings[0]
const FASTING_MGDL = '41604-0'
const AFTER_MEAL_MGDL = '6689-4'
const PLAIN_MGDL = '2339-0'

describe('normalizeTarget', () => {
  it('keeps either limit alone, and a measure with no unit', () => {
    expect(normalizeTarget({ low: '80', high: '130', unit: 'mg/dL' })).toEqual({ low: '80', high: '130', unit: 'mg/dL' })
    expect(normalizeTarget({ high: '6.9', unit: '%' })).toEqual({ high: '6.9', unit: '%' })
    expect(normalizeTarget({ low: '-1.5' })).toEqual({ low: '-1.5' })
  })

  it('ignores a field it does not know', () => {
    expect(normalizeTarget({ high: '130', unit: 'mg/dL', note: 'x' })).toEqual({ high: '130', unit: 'mg/dL' })
  })

  // Each of these would otherwise leave a target the owner never set.
  it.each([
    ['a cleared value', {}],
    ['a unit alone', { unit: 'mg/dL' }],
    ['a number for a limit', { low: 80, high: '130', unit: 'mg/dL' }],
    ['one malformed limit beside a good one', { low: 'eighty', high: '130', unit: 'mg/dL' }],
    ['an empty limit', { low: '', high: '130' }],
    ['a null limit', { low: null, high: '130' }],
    ['exponent notation', { high: '1e3' }],
    ['infinity', { high: 'Infinity' }],
    ['hex', { high: '0x80' }],
    ['a comma decimal', { high: '7,2' }],
    ['padding', { high: ' 130' }],
    ['a trailing newline', { high: '130\n' }],
    ['non-ASCII digits', { high: '१३०' }],
    ['a low above its high', { low: '130', high: '80' }],
    ['a low above its high only as numbers', { low: '100', high: '99' }],
    ['a malformed unit', { high: '130', unit: { code: 'mg/dL' } }],
    ['an empty unit', { high: '130', unit: '' }],
    ['an array', ['80', '130']],
    ['text', '80-130'],
    ['null', null],
  ])('voids the whole target: %s', (_, value) => {
    expect(normalizeTarget(value)).toBeUndefined()
  })
})

describe('targetChanged', () => {
  it('sees a set, a change, a clear, and nothing else', () => {
    const t: Target = { high: '130', unit: 'mg/dL' }
    expect(targetChanged(undefined, t)).toBe(true)
    expect(targetChanged(t, { ...t, high: '140' })).toBe(true)
    expect(targetChanged(t, { ...t, unit: 'mmol/L' })).toBe(true)
    expect(targetChanged(t, {})).toBe(true)
    expect(targetChanged(t, { ...t })).toBe(false)
    expect(targetChanged(undefined, {})).toBe(false)
  })
})

describe('targetMapFrom', () => {
  const rec = (key: string, value: unknown, updated_at: number): CurationRecord => ({ key, value, updated_at, author: 'a' })

  it('reads only its own namespace, and a later clear wins in either order', () => {
    const set = rec('target:weight', { high: '70', unit: 'kg' }, 1)
    const clear = rec('target:weight', {}, 2)
    const others = [rec('status:x', { status: 'inactive' }, 1), rec('target:bp#systolic', { high: '129' }, 1)]
    for (const records of [[set, clear, ...others], [clear, set, ...others]]) {
      expect([...targetMapFrom(records).keys()]).toEqual(['bp#systolic'])
    }
  })

  it('is not read by the reducers a client without targets has', () => {
    const records = [rec('target:glucose', { high: '130', unit: 'mg/dL' }, 1)]
    for (const reduce of [regimenMapFrom, allergyMapFrom, priorityMapFrom]) expect(reduce(records).size).toBe(0)
  })

  it('does not fall back to an older record when the newest is malformed', () => {
    const records = [rec('target:weight', { high: '70', unit: 'kg' }, 1), rec('target:weight', { high: 'x' }, 2)]
    expect(targetMapFrom(records).size).toBe(0)
  })
})

describe('which target covers a reading', () => {
  const targets = new Map<string, Target>([
    ['glucose#fasting', { low: '80', high: '130', unit: 'mg/dL' }],
    ['glucose', { high: '200', unit: 'mg/dL' }],
  ])
  const standing = (code: string, map = targets) => readingStandings(only('glucose', [ev(code, '150', 'mg/dL')]), 'glucose', map)

  it('uses the context target for its own readings, and the general one for the rest', () => {
    expect(standing(FASTING_MGDL)).toEqual(['above'])
    expect(standing(AFTER_MEAL_MGDL)).toEqual(['within'])
    expect(standing(PLAIN_MGDL)).toEqual(['within'])
  })

  it('never applies a fasting target to a reading that is not fasting', () => {
    const fasting = new Map([['glucose#fasting', targets.get('glucose#fasting')!]])
    expect(standing(AFTER_MEAL_MGDL, fasting)).toEqual([null])
    expect(standing(PLAIN_MGDL, fasting)).toEqual([null])
  })

  it('reads blood pressure halves against their own targets, never a plain bp one', () => {
    const r = only('bp', [ev('8480-6', '140', 'mm[Hg]'), ev('8462-4', '75', 'mm[Hg]')])
    const bp = new Map<string, Target>([['bp#systolic', { high: '129', unit: 'mm[Hg]' }], ['bp#diastolic', { high: '79', unit: 'mm[Hg]' }]])
    expect(readingStandings(r, 'bp', bp)).toEqual(['above', 'within'])
    expect(readingStandings(r, 'bp', new Map([['bp', { high: '1', unit: 'mm[Hg]' }]]))).toEqual([null, null])
    expect(targetKeysOf('bp')).toEqual(['bp#systolic', 'bp#diastolic'])
  })

  it('draws a band only for a target every reading shown answers to', () => {
    const fasting = only('glucose', [ev(FASTING_MGDL, '100', 'mg/dL')])
    const plain = only('glucose', [ev(PLAIN_MGDL, '100', 'mg/dL')])
    expect(sharedTarget([fasting], 'glucose', 0, targets)?.low).toBe('80')
    expect(sharedTarget([fasting, plain], 'glucose', 0, targets)).toBeUndefined()
    expect(sharedTarget([], 'glucose', 0, targets)).toBeUndefined()
  })
})

describe('standingOf', () => {
  it('counts the limits as within', () => {
    const t: Target = { low: '80', high: '130', unit: 'mg/dL' }
    expect(['79.9', '80', '130', '130.1'].map((v) => standingOf(v, ucum('mg/dL'), t))).toEqual(['below', 'within', 'within', 'above'])
  })

  it('compares unrounded, so a display conversion cannot hide a reading just outside', () => {
    // 7.217 mmol/L is 130.02 mg/dL, shown as 130.
    const t: Target = { high: '130', unit: 'mg/dL' }
    expect(standingOf('7.217', ucum('mmol/L'), t, 'glucose')).toBe('above')
    expect(standingOf('7.21', ucum('mmol/L'), t, 'glucose')).toBe('within')
  })

  it('does not let float error push a converted value over its limit', () => {
    expect(standingOf('98.6', ucum('[degF]'), { high: '37', unit: 'Cel' })).toBe('within')
    expect(standingOf('98.6', ucum('[degF]'), { low: '37', unit: 'Cel' })).toBe('within')
  })

  it('says nothing when the units do not convert', () => {
    const t: Target = { high: '130', unit: 'mg/dL' }
    expect(standingOf('500', null, t, 'glucose')).toBeNull()
    expect(standingOf('500', ucum('%'), t, 'glucose')).toBeNull()
    expect(standingOf('500', ucum('mmol/L'), t)).toBeNull()
  })
})

describe('bandIn', () => {
  const series = buildMeasure('glucose', [ev('15074-8', '6', 'mmol/L')]).series[0]
  it('puts the limits in the unit the chart is in', () => {
    const band = bandIn({ low: '80', high: '130', unit: 'mg/dL' }, series, 'glucose')!
    expect(band.low).toBeCloseTo(4.44, 2)
    expect(band.high).toBeCloseTo(7.216, 2)
  })
  it('is absent with no target or no conversion', () => {
    expect(bandIn(undefined, series, 'glucose')).toBeNull()
    expect(bandIn({ high: '7', unit: '%' }, series, 'glucose')).toBeNull()
  })
})

describe('words', () => {
  it('flags a reading, naming the half that is out', () => {
    const bp = ['Systolic', 'Diastolic']
    expect(flagText(['above'], [])).toBe('Above target')
    expect(flagText(['within'], [])).toBe('')
    expect(flagText([null], [])).toBe('')
    expect(flagText(['above', 'within'], bp)).toBe('Systolic above target')
    expect(flagText(['above', 'above'], bp)).toBe('Above target')
    expect(flagText(['above', 'below'], bp)).toBe('Systolic above target, Diastolic below target')
  })

  it('writes one-sided and two-sided targets', () => {
    expect(targetText({ low: '80', high: '130', unit: 'mg/dL' })).toBe('80 to 130 mg/dL')
    expect(targetText({ high: '6.9', unit: '%' })).toBe('6.9 % or lower')
    expect(targetText({ low: '95', unit: '%' })).toBe('95 % or higher')
    expect(targetsText('weight', new Map([['weight', { high: '70', unit: 'kg' }]]))).toBe('70 kg or lower')
    expect(targetsText('weight', new Map())).toBe('')
    const glucose = new Map<string, Target>([['glucose', { high: '200', unit: 'mg/dL' }]])
    expect(targetsText('glucose', glucose)).toBe('200 mg/dL or lower')
    glucose.set('glucose#fasting', { high: '130', unit: 'mg/dL' })
    expect(targetsText('glucose', glucose)).toBe('Fasting: 130 mg/dL or lower; All other readings: 200 mg/dL or lower')
  })

  it('counts only the readings that have a target', () => {
    const readings = buildMeasure('glucose', [
      ev(FASTING_MGDL, '150', 'mg/dL'),
      ev(FASTING_MGDL, '100', 'mg/dL'),
      ev(FASTING_MGDL, '60', 'mg/dL'),
      ev(PLAIN_MGDL, '300', 'mg/dL'),
    ]).series[0].readings
    const targets = new Map<string, Target>([['glucose#fasting', { low: '80', high: '130', unit: 'mg/dL' }]])
    expect(describeStandings(readings, 'glucose', targets)).toBe('Of 3 readings with a target, 1 was above and 1 was below it.')
    expect(describeStandings(readings, 'glucose', new Map())).toBe('')
  })

  it('flags the newest reading, not a hidden or an older one', () => {
    const old = ev('29463-7', '90', 'kg', '2026-11-01')
    const mid = ev('29463-7', '65', 'kg', '2026-11-15')
    const top = ev('29463-7', '90', 'kg', '2026-12-01')
    const targets = new Map<string, Target>([['weight', { high: '70', unit: 'kg' }]])
    expect(latestFlag('weight', [old, mid, top], new Set(), targets)).toBe('Above target')
    expect(latestFlag('weight', [old, mid, top], new Set([top.event.id]), targets)).toBe('')
    expect(latestFlag('weight', [], new Set(), targets)).toBe('')
  })
})

describe('the form', () => {
  it('reads limits, and says what is wrong', () => {
    expect(readTargetForm({ low: ' 80 ', high: '', unit: 'mg/dL' })).toEqual({ target: { low: '80', unit: 'mg/dL' } })
    expect(readTargetForm({ low: '', high: ' ', unit: 'kg' })).toEqual({ target: null })
    expect(readTargetForm({ low: '130', high: '80', unit: '' })).toEqual({ error: expect.stringContaining('above') })
    expect(readTargetForm({ low: '8o', high: '130', unit: '' })).toEqual({ error: expect.stringContaining('numbers') })
  })

  it('swaps an untouched starting point for the new unit’s own, and converts an edited one', () => {
    const point = { low: '80', high: '130', unit: 'mg/dL' }
    expect(changeFormUnit('glucose#fasting', point, 'mmol/L', 'glucose')).toEqual({ low: '4.4', high: '7.2', unit: 'mmol/L' })
    expect(changeFormUnit('glucose#fasting', { ...point, high: '140' }, 'mmol/L', 'glucose')).toEqual({
      low: '4.44',
      high: '7.77',
      unit: 'mmol/L',
    })
    expect(changeFormUnit('weight', { low: '', high: 'x', unit: 'kg' }, '[lb_av]', null)).toEqual({ low: '', high: 'x', unit: '[lb_av]' })
  })

  it('has starting points only where one is commonly used, each of them valid', () => {
    expect(startingPoint('weight', 'kg')).toBeUndefined()
    expect(startingPoint('glucose', 'mg/dL')).toBeUndefined()
    for (const [key, unit] of [['bp#systolic', 'mm[Hg]'], ['bp#diastolic', 'mm[Hg]'], ['glucose#fasting', 'mg/dL'], ['glucose#after-meal', 'mmol/L'], [`${LOINC}|4548-4`, '%']]) {
      const { target } = startingPoint(key, unit)!
      expect(normalizeTarget(target)).toEqual(target)
    }
  })
})
