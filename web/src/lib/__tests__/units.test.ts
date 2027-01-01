import { describe, expect, it } from 'vitest'
import { UCUM } from '../codes'
import { convert, roundConverted } from '../units'

const u = (code: string) => ({ system: UCUM, code })

describe('convert', () => {
  it.each([
    [100, 'kg', '[lb_av]', 220.462],
    [212, '[degF]', 'Cel', 100],
    [37, 'Cel', '[degF]', 98.6],
    [-40, 'Cel', '[degF]', -40],
    [70, '[in_i]', 'cm', 177.8],
    [1.2, 'mg/dL', 'mg/L', 12],
    [5, 'ng/mL', 'ug/L', 5],
    [250, '10*9/L', '10*3/uL', 250],
  ])('%d %s in %s is %d', (value, from, to, expected) => {
    expect(convert(value, u(from), u(to))).toBeCloseTo(expected, 2)
  })

  it('treats a UCUM annotation as no difference', () => {
    expect(convert(62, u('{beats}/min'), u('/min'))).toBe(62)
  })

  it('refuses what has no fixed factor', () => {
    expect(convert(5, u('kg'), u('cm'))).toBeNull()
    expect(convert(5, u('mg/dL'), null)).toBeNull()
    expect(convert(5, u('%'), u('mmol/mol'))).toBeNull()
    // Two annotations are two different notes, not one unit.
    expect(convert(5, u('{score}'), u('{puff}'))).toBeNull()
    expect(convert(5, u('{score}'), null)).toBeNull()
    // UCUM is case sensitive: Mg is a megagram here, not a milligram.
    expect(convert(5, u('Mg/dL'), u('mg/L'))).toBeNull()
    expect(convert(5, u('toString'), u('constructor'))).toBeNull()
  })

  it('crosses between mass and amount for glucose only', () => {
    expect(convert(7.4, u('mmol/L'), u('mg/dL'), 'glucose')).toBeCloseTo(133.3, 1)
    expect(convert(90, u('mg/dL'), u('mmol/L'), 'glucose')).toBeCloseTo(5, 1)
    expect(convert(7.4, u('mmol/L'), u('mg/dL'))).toBeNull()
    expect(convert(7.4, u('mmol/L'), u('kg'), 'glucose')).toBeNull()
  })
})

it('rounds a converted number without inventing precision', () => {
  expect([220.462, 98.6000001, 4.99556, 0.0123456, 0].map(roundConverted)).toEqual([220.5, 98.6, 5, 0.0123, 0])
})
