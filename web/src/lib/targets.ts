// The owner's own targets: which ones a measure can have, which one a reading
// answers to, and where the reading stands. Storage is curation.ts's `target:`
// namespace; this is pure.
import { LOINC, MMHG, UCUM, VITAL_CONTEXTS, unitLabel, type Code, type VitalContext } from './codes'
import { normalizeTarget, type Target } from './curation'
import type { StoredEvent } from './events'
import { buildMeasure, substanceOf, type Reading, type Series } from './measure'
import { convert, roundConverted } from './units'

/** One target a measure can have. */
export interface TargetSlot {
  /** What follows `target:` in the curation key: the measure's key, with
   * `#part` where the target covers only part of it. Part of the synced
   * contract (docs/ARCHITECTURE.md), so never renamed. */
  key: string
  /** '' when the measure has only one target. */
  label: string
}

const BP_PARTS = ['systolic', 'diastolic'] as const

/** Every target a measure can have. Blood pressure has one for each number;
 * glucose has one for each context, and one for everything else. */
export function targetSlots(measure: string): TargetSlot[] {
  if (measure === 'bp') {
    return [
      { key: 'bp#systolic', label: 'Systolic' },
      { key: 'bp#diastolic', label: 'Diastolic' },
    ]
  }
  if (measure === 'glucose') {
    return [
      ...VITAL_CONTEXTS.map((c) => ({ key: `glucose#${c.key}`, label: c.label })),
      { key: 'glucose', label: 'All other readings' },
    ]
  }
  return [{ key: measure, label: '' }]
}

export const targetKeysOf = (measure: string): string[] => targetSlots(measure).map((s) => s.key)

/** The target that covers line `line` of a reading taken in `context`. A
 * target for the context wins over the measure's own. */
export function targetFor(
  targets: ReadonlyMap<string, Target>,
  measure: string,
  line: number,
  context: VitalContext | null,
): Target | undefined {
  if (measure === 'bp') return targets.get(`bp#${BP_PARTS[line]}`)
  return (context && targets.get(`${measure}#${context}`)) || targets.get(measure)
}

const unitOf = (target: Target): Code | null => (target.unit ? { system: UCUM, code: target.unit } : null)

export type Standing = 'above' | 'below' | 'within'

/** Where one stored number stands, or null when its unit does not convert to
 * the target's. Checked in the target's unit and unrounded; the limits
 * themselves are within. */
export function standingOf(
  number: string,
  unit: Code | null,
  target: Target,
  substance: 'glucose' | null = null,
): Standing | null {
  const value = convert(Number(number), unit, unitOf(target), substance)
  if (value === null) return null
  // A converted value that should equal a limit can miss it in the last digit.
  const slack = Math.abs(value) * 1e-9
  if (target.high !== undefined && value > Number(target.high) + slack) return 'above'
  if (target.low !== undefined && value < Number(target.low) - slack) return 'below'
  return 'within'
}

/** A reading's standing per line, null where nothing can be said. */
export function readingStandings(
  reading: Reading,
  measure: string,
  targets: ReadonlyMap<string, Target>,
): (Standing | null)[] {
  return reading.numbers.map((number, line) => {
    const target = targetFor(targets, measure, line, reading.context)
    return number === null || !target ? null : standingOf(number, reading.unit, target, substanceOf(measure))
  })
}

/** The one target that covers line `line` of every reading given, so a band can
 * stand for it; undefined when the readings answer to different ones. */
export function sharedTarget(
  readings: Reading[],
  measure: string,
  line: number,
  targets: ReadonlyMap<string, Target>,
): Target | undefined {
  const found = new Set(readings.map((r) => targetFor(targets, measure, line, r.context)))
  return found.size === 1 ? [...found][0] : undefined
}

/** The flag for a measure's newest reading, or ''. */
export function latestFlag(
  measure: string,
  events: StoredEvent[],
  hiddenIds: ReadonlySet<string>,
  targets: ReadonlyMap<string, Target>,
): string {
  const { series, lines } = buildMeasure(measure, events, hiddenIds)
  const latest = series[0]?.readings[0]
  return latest ? flagText(readingStandings(latest, measure, targets), lines) : ''
}

/** The flag beside a reading, or '' when it has nothing to say. Blood pressure
 * names the half that is out, unless both are out the same way. */
export function flagText(standings: (Standing | null)[], lines: string[]): string {
  const out = standings.flatMap((s, i) => (s === 'above' || s === 'below' ? [{ side: s, line: lines[i] }] : []))
  if (out.length === 0) return ''
  const sides = new Set(out.map((o) => o.side))
  const text =
    sides.size === 1 && out.length === standings.length
      ? `${out[0].side} target`
      : out.map((o) => `${o.line} ${o.side} target`).join(', ')
  return text[0].toUpperCase() + text.slice(1)
}

export interface Band {
  low: number | null
  high: number | null
}

/** A target's limits on a series' axis, or null when there is none to draw. */
export function bandIn(target: Target | undefined, series: Series, substance: 'glucose' | null): Band | null {
  if (!target) return null
  const on = (limit: string | undefined): number | null =>
    limit === undefined ? null : convert(Number(limit), unitOf(target), series.code, substance)
  const band = { low: on(target.low), high: on(target.high) }
  return band.low === null && band.high === null ? null : band
}

/** "80 to 130 mg/dL", "129 mm[Hg] or lower". */
export function targetText(target: Target): string {
  const unit = unitLabel(unitOf(target))
  const withUnit = (n: string): string => `${n} ${unit}`.trim()
  if (target.low !== undefined && target.high !== undefined) return `${target.low} to ${withUnit(target.high)}`
  return target.high !== undefined ? `${withUnit(target.high)} or lower` : `${withUnit(target.low!)} or higher`
}

/** Every target set on a measure, in words; '' when there is none. */
export function targetsText(measure: string, targets: ReadonlyMap<string, Target>): string {
  const set = targetSlots(measure).flatMap(({ key, label }) => {
    const target = targets.get(key)
    return target ? [{ key, label, text: targetText(target) }] : []
  })
  // Alone, "All other readings" would be other than nothing.
  if (set.length === 1 && set[0].key === measure) return set[0].text
  return set.map(({ label, text }) => `${label}: ${text}`).join('; ')
}

/** How many of a chart's readings are outside their target, in words; '' when
 * none of them has one. */
export function describeStandings(
  readings: Reading[],
  measure: string,
  targets: ReadonlyMap<string, Target>,
): string {
  const judged = readings
    .map((r) => readingStandings(r, measure, targets).filter((s) => s !== null))
    .filter((s) => s.length > 0)
  if (judged.length === 0) return ''
  const count = (side: Standing): number => judged.filter((s) => s.includes(side)).length
  const [above, below] = [count('above'), count('below')]
  const of = judged.length === 1 ? 'The one reading with a target' : `Of ${judged.length} readings with a target`
  if (judged.length === 1) return `${of} was ${above ? 'above it' : below ? 'below it' : 'within it'}.`
  if (above + below === 0) return `${of}, none was outside it.`
  const were = (n: number, side: Standing): string[] => (n ? [`${n} ${n === 1 ? 'was' : 'were'} ${side}`] : [])
  const parts = [...were(above, 'above'), ...were(below, 'below')]
  return `${of}, ${parts.join(' and ')} it.`
}

// --- starting points ---

export interface StartingPoint {
  target: Target
  /** Who the numbers are a common starting point for. */
  who: string
}

const DIABETES = 'adults with diabetes'

/** Common starting points, to fill the form with and nothing more: none is
 * stored until the owner saves it. Guidance that says "under" a number becomes
 * the last value under it, because a target includes its limits.
 *
 * Glucose and HbA1c: American Diabetes Association, Standards of Care (before
 * a meal 80 to 130 mg/dL, after a meal under 180 mg/dL, HbA1c under 7%). Blood
 * pressure: 2025 AHA/ACC guideline, under 130/80 mmHg. */
const STARTING_POINTS: Record<string, StartingPoint[]> = {
  'bp#systolic': [{ target: { high: '129', unit: MMHG.code }, who: 'adults' }],
  'bp#diastolic': [{ target: { high: '79', unit: MMHG.code }, who: 'adults' }],
  'glucose#fasting': [
    { target: { low: '80', high: '130', unit: 'mg/dL' }, who: DIABETES },
    { target: { low: '4.4', high: '7.2', unit: 'mmol/L' }, who: DIABETES },
  ],
  'glucose#after-meal': [
    { target: { high: '179', unit: 'mg/dL' }, who: DIABETES },
    { target: { high: '9.9', unit: 'mmol/L' }, who: DIABETES },
  ],
  [`${LOINC}|4548-4`]: [{ target: { high: '6.9', unit: '%' }, who: DIABETES }],
}

/** Only for the exact unit asked for: a starting point is never converted. */
export function startingPoint(targetKey: string, unit: string | undefined): StartingPoint | undefined {
  return STARTING_POINTS[targetKey]?.find((s) => s.target.unit === unit)
}

// --- the form ---

/** One target as typed. `unit` is a UCUM code, '' for none. */
export interface TargetForm {
  low: string
  high: string
  unit: string
}

export const targetForm = (target: Target): TargetForm => ({
  low: target.low ?? '',
  high: target.high ?? '',
  unit: target.unit ?? '',
})

/** What a form would save: a target, null for one left blank, or what is wrong. */
export function readTargetForm(form: TargetForm): { target: Target | null } | { error: string } {
  const [low, high] = [form.low.trim(), form.high.trim()]
  if (!low && !high) return { target: null }
  const target: Target = { ...(low && { low }), ...(high && { high }), ...(form.unit && { unit: form.unit }) }
  if (normalizeTarget(target)) return { target }
  const numbers = [low, high].every((n) => !n || normalizeTarget({ low: n }))
  return { error: numbers ? 'The lower limit is above the upper one.' : 'Use plain numbers, like 80 or 7.2.' }
}

/** The form after its unit changes. A starting point nobody edited becomes the
 * new unit's own; anything else is converted, or kept where nothing converts. */
export function changeFormUnit(slotKey: string, form: TargetForm, unit: string, substance: 'glucose' | null): TargetForm {
  const old = startingPoint(slotKey, form.unit || undefined)
  const next = startingPoint(slotKey, unit || undefined)
  const untouched = old && (old.target.low ?? '') === form.low && (old.target.high ?? '') === form.high
  if (untouched && next) return targetForm(next.target)
  const code = (u: string): Code | null => (u ? { system: UCUM, code: u } : null)
  const move = (n: string): string => {
    if (!n.trim() || !Number.isFinite(Number(n))) return n
    const value = convert(Number(n), code(form.unit), code(unit), substance)
    return value === null ? n : String(roundConverted(value))
  }
  return { low: move(form.low), high: move(form.high), unit }
}
