// Converting a stored number to another unit, for display only. A stored value
// is part of a signed event and is never rewritten; whoever shows a converted
// number also shows the one that was stored.
import type { Code } from './codes'

/** Each group measures one thing. `scale` turns a number in that unit into the
 * group's base unit, after `offset` is added. Keys are UCUM codes. */
const DIMENSIONS: Record<string, { scale: number; offset?: number }>[] = [
  // mass, in kg
  { kg: { scale: 1 }, g: { scale: 1e-3 }, '[lb_av]': { scale: 0.45359237 }, '[oz_av]': { scale: 0.028349523125 } },
  // length, in cm
  { cm: { scale: 1 }, m: { scale: 100 }, mm: { scale: 0.1 }, '[in_i]': { scale: 2.54 }, '[ft_i]': { scale: 30.48 } },
  // temperature, in Cel
  { Cel: { scale: 1 }, '[degF]': { scale: 5 / 9, offset: -32 } },
  // mass concentration, in mg/L
  {
    'g/L': { scale: 1e3 },
    'g/dL': { scale: 1e4 },
    'mg/L': { scale: 1 },
    'mg/dL': { scale: 10 },
    'ug/mL': { scale: 1 },
    'ug/dL': { scale: 1e-2 },
    'ug/L': { scale: 1e-3 },
    'ng/mL': { scale: 1e-3 },
    'ng/dL': { scale: 1e-5 },
    'ng/L': { scale: 1e-6 },
    'pg/mL': { scale: 1e-6 },
  },
  // amount concentration, in mmol/L
  {
    'mol/L': { scale: 1e3 },
    'mmol/L': { scale: 1 },
    'umol/L': { scale: 1e-3 },
    'nmol/L': { scale: 1e-6 },
    'pmol/L': { scale: 1e-9 },
  },
  // cell counts, in 10*3/uL
  { '10*3/uL': { scale: 1 }, '10*9/L': { scale: 1 }, '10*6/uL': { scale: 1e3 }, '10*12/L': { scale: 1e3 }, '/uL': { scale: 1e-3 } },
]

/** mg/L in one mmol/L of glucose: its molar mass. Going between mass and
 * amount needs the substance, so this applies to glucose and nothing else. */
const GLUCOSE_MG_PER_MMOL = 180.16

/** UCUM's braces are notes with no meaning of their own: "{beats}/min" is the
 * same unit as "/min". */
function bare(unit: Code | null): string {
  return (unit?.code ?? '').replace(/\{[^}]*\}/g, '')
}

/** Whether two units are written the same, notes aside. */
export const sameUnit = (a: Code | null, b: Code | null): boolean =>
  (a?.code ?? '') === (b?.code ?? '') || (bare(a) !== '' && bare(a) === bare(b))

const dimensionOf = (unit: string) => DIMENSIONS.find((d) => Object.hasOwn(d, unit))

/** `value` in the unit `to`, or null when no fixed factor joins the two.
 * Case matters in UCUM, so codes are compared exactly. */
export function convert(
  value: number,
  from: Code | null,
  to: Code | null,
  substance: 'glucose' | null = null,
): number | null {
  if (sameUnit(from, to)) return value
  const [f, t] = [bare(from), bare(to)]
  const [df, dt] = [dimensionOf(f), dimensionOf(t)]
  if (!df || !dt) return null
  let base = (value + (df[f].offset ?? 0)) * df[f].scale
  if (df !== dt) {
    const [mass, amount] = [dimensionOf('mg/L'), dimensionOf('mmol/L')]
    if (substance !== 'glucose') return null
    if (df === amount && dt === mass) base *= GLUCOSE_MG_PER_MMOL
    else if (df === mass && dt === amount) base /= GLUCOSE_MG_PER_MMOL
    else return null
  }
  return base / dt[t].scale - (dt[t].offset ?? 0)
}

/** A converted number, without claiming more precision than a reading has. */
export function roundConverted(value: number): number {
  const size = Math.abs(value)
  if (size >= 10) return Number(value.toFixed(1))
  if (size >= 1) return Number(value.toFixed(2))
  return Number(value.toPrecision(3))
}
