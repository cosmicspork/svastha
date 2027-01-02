// One measure over time: every reading of a vital or a coded result, folded
// into series that can share an axis. Pure over the events passed in, like
// correlate.ts; the page (routes/Measure.svelte) only draws what this returns.
import {
  BP_DIASTOLIC,
  LOINC,
  VITALS,
  canonicalSystem,
  shortenSystem,
  unitLabel,
  vitalCodes,
  vitalContext,
  type Code,
  type VitalContext,
} from './codes'
import { resolveDisplay } from './code-names'
import type { StoredEvent } from './events'
import { dayKey, isoToMillis, windowStart } from './time'
import { convert, roundConverted, sameUnit } from './units'

type Ev = StoredEvent['event']

const VITAL_KEYS = new Map(
  VITALS.flatMap((v) => [...vitalCodes(v), ...(v.key === 'bp' ? [BP_DIASTOLIC.code] : [])].map((c) => [c, v.key])),
)

function quantity(e: Ev): { value: string; unit: Code | null } | null {
  if (e.kind !== 'observation' || !e.value || !('quantity' in e.value)) return null
  return Number.isFinite(Number(e.value.quantity.value)) ? e.value.quantity : null
}

/** Which measure an event is a reading of: a vital's key, or `system|code` for
 * any other coded number. Null for everything that is not a coded number. */
export function measureKey(e: Ev): string | null {
  if (!e.code || !quantity(e)) return null
  const system = canonicalSystem(e.code.system)
  return (system === LOINC && VITAL_KEYS.get(e.code.code)) || `${system}|${e.code.code}`
}

/** The substance a measure's mass and amount units convert through, if any. */
export function substanceOf(key: string): 'glucose' | null {
  return key === 'glucose' ? 'glucose' : null
}

/** In this device's own record, or in `ed`'s. */
export function measureHref(key: string, ed?: string): string {
  return `#/${ed ? `person/${ed}/` : ''}measure/${encodeURIComponent(key)}`
}

/** What a measure is called: the vital's label, else the code's best name, else
 * the code itself. */
export function measureName(
  key: string,
  /** `buildCodeNameIndex` over the whole record. */
  nameIndex: Map<string, string>,
  dictionary: Map<string, string> = new Map(),
): string {
  const vital = VITALS.find((v) => v.key === key)
  if (vital) return vital.label
  const split = key.lastIndexOf('|')
  if (split < 0) return 'Unknown measure'
  const code = { system: key.slice(0, split), code: key.slice(split + 1) }
  return resolveDisplay(nameIndex, code, dictionary) ?? `${shortenSystem(code.system)} ${code.code}`
}

/** The measures a group of events holds, for links from a reading to its page.
 * More than one when several things were measured at the same moment. */
export function measuresIn(events: Ev[]): string[] {
  return [...new Set(events.flatMap((e) => measureKey(e) ?? []))]
}

export interface Reading {
  /** The first event's id: what "open in timeline" focuses. */
  id: string
  event: Ev
  /** `effective_at`, or null for a reading the source did not date. */
  at: string | null
  /** When, as an instant. A reading with a date and no time counts as the
   * start of that day on this device. Null when undated. */
  ms: number | null
  /** One number per line, in the series' unit: [systolic, diastolic] for blood
   * pressure. Null where that half was not recorded. */
  values: (number | null)[]
  /** The values and unit exactly as stored. */
  stored: string
  /** The values in the series' unit, without the unit. */
  shown: string
  /** Whether `shown` differs from what was stored. */
  converted: boolean
  /** The stored numbers, one per line, and the unit they are in: what a target
   * is checked against, so no conversion for display can move a reading across
   * a limit. */
  numbers: (string | null)[]
  unit: Code | null
  /** Fasting or after a meal, where the reading says so. */
  context: VitalContext | null
}

export interface Series {
  unit: string
  /** {@link unit} as stored, for converting a target to it. */
  code: Code | null
  /** Newest first; undated readings last. */
  readings: Reading[]
}

export interface Measure {
  key: string
  /** What each of a reading's values is, when there is more than one. */
  lines: string[]
  /** The latest reading's series first. More than one only when some readings
   * are in a unit nothing here converts. */
  series: Series[]
}

interface Raw {
  events: (Ev | null)[]
  at: string | null
  ms: number | null
  unit: Code | null
  numbers: (string | null)[]
}

function instant(at: string | null): number | null {
  if (!at) return null
  const ms = isoToMillis(/^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T00:00:00` : at)
  return Number.isNaN(ms) ? null : ms
}

/** Blood pressure halves that share a time, a source and a writer are one reading. Two
 * pairs on one date (an export with no times) pair in the order they came. */
function pairBloodPressure(events: Ev[], authorOf: ReadonlyMap<Ev, string>): (Ev | null)[][] {
  const groups = new Map<string, { sys: Ev[]; dia: Ev[] }>()
  for (const e of events) {
    const { source, source_doc } = e.provenance
    const key = JSON.stringify([authorOf.get(e), e.effective_at, source, source_doc, quantity(e)!.unit?.code])
    const group = groups.get(key) ?? { sys: [], dia: [] }
    ;(e.code!.code === BP_DIASTOLIC.code ? group.dia : group.sys).push(e)
    groups.set(key, group)
  }
  return [...groups.values()].flatMap(({ sys, dia }) =>
    Array.from({ length: Math.max(sys.length, dia.length) }, (_, i) => [sys[i] ?? null, dia[i] ?? null]),
  )
}

/** Every reading of one measure. `hiddenIds` are the owner's hidden events;
 * `context` keeps only the readings taken in it. */
export function buildMeasure(
  key: string,
  events: StoredEvent[],
  hiddenIds: ReadonlySet<string> = new Set(),
  context: VitalContext | null = null,
): Measure {
  const mine = events
    .map((e) => e.event)
    .filter((e) => !hiddenIds.has(e.id) && measureKey(e) === key)
    .filter((e) => context === null || vitalContext(e.code) === context)
  const groups = key === 'bp' ? pairBloodPressure(mine, new Map(events.map((e) => [e.event, e.author]))) : mine.map((e) => [e])

  const raw: Raw[] = groups.map((group) => {
    const first = group.find((e) => e !== null)!
    return {
      events: group,
      at: first.effective_at,
      ms: instant(first.effective_at),
      unit: quantity(first)!.unit,
      numbers: group.map((e) => (e ? quantity(e)!.value : null)),
    }
  })
  // Ids break ties, so two readings at one moment keep the same order however
  // the store returned them.
  const idOf = (r: Raw): string => r.events.find((e) => e !== null)!.id
  raw.sort((a, b) => (b.ms ?? -Infinity) - (a.ms ?? -Infinity) || (idOf(a) < idOf(b) ? -1 : 1))

  const series: { unit: Code | null; readings: Reading[] }[] = []
  const substance = substanceOf(key)
  for (const r of raw) {
    const fits = (to: Code | null) => convert(0, r.unit, to, substance) !== null
    let home = series.find((s) => fits(s.unit))
    if (!home) series.push((home = { unit: r.unit, readings: [] }))
    const converted = !sameUnit(r.unit, home.unit)
    const values = r.numbers.map((n) => {
      if (n === null) return null
      const value = convert(Number(n), r.unit, home.unit, substance)!
      return value === Number(n) ? value : roundConverted(value)
    })
    const first = r.events.find((e) => e !== null)!
    const storedNumbers = r.numbers.map((n) => n ?? '–').join('/')
    home.readings.push({
      id: first.id,
      event: first,
      at: r.at,
      ms: r.ms,
      values,
      stored: `${storedNumbers} ${unitLabel(r.unit)}`.trim(),
      shown: converted ? values.map((v) => v ?? '–').join('/') : storedNumbers,
      converted,
      numbers: r.numbers,
      unit: r.unit,
      context: vitalContext(first.code),
    })
  }

  return {
    key,
    lines: key === 'bp' ? ['Systolic', 'Diastolic'] : [],
    series: series.map((s) => ({ unit: unitLabel(s.unit), code: s.unit, readings: s.readings })),
  }
}

// --- ranges ---

export type MeasureRange = '3m' | '1y' | 'all'

export const MEASURE_RANGES: { key: MeasureRange; label: string; days: number | null; words: string }[] = [
  { key: '3m', label: '3 months', days: 90, words: 'In the last 3 months' },
  { key: '1y', label: '1 year', days: 365, words: 'In the last year' },
  { key: 'all', label: 'All', days: null, words: 'In all' },
]

/** The dated readings a range covers, oldest first. Compared by the calendar
 * day each was recorded on, so neither a clock change nor a reading taken in
 * another time zone moves one across the edge. */
export function readingsIn(series: Series, range: MeasureRange, now: Date): Reading[] {
  const days = MEASURE_RANGES.find((r) => r.key === range)!.days
  const from = days === null ? '' : windowStart(days, now)
  return series.readings.filter((r) => r.ms !== null && dayKey(r.at!) >= from).reverse()
}

/** The span the chart's axis covers, in milliseconds. */
export function chartSpan(readings: Reading[], range: MeasureRange, now: Date): [number, number] {
  const days = MEASURE_RANGES.find((r) => r.key === range)!.days
  const last = readings.at(-1)?.ms ?? now.getTime()
  if (days === null) return [readings[0]?.ms ?? last, last]
  return [instant(windowStart(days, now))!, Math.max(now.getTime(), last)]
}

/** The narrowest range that has a line to draw. */
export function openingRange(series: Series | undefined, now: Date): MeasureRange {
  if (!series) return 'all'
  return MEASURE_RANGES.find((r) => readingsIn(series, r.key, now).length > 1)?.key ?? 'all'
}

/** The chart in words: how many readings, how low and high, and where the
 * latest stands against the first. States the numbers and leaves what they
 * mean to the reader. */
export function describeReadings(readings: Reading[], lines: string[], unit: string, range: MeasureRange): string {
  const { words } = MEASURE_RANGES.find((r) => r.key === range)!
  if (readings.length === 0) return `${words}: no readings.`
  const withUnit = (n: number): string => `${n} ${unit}`.trim()
  const count = `${words}: ${readings.length} ${readings.length === 1 ? 'reading' : 'readings'}`

  const parts = (lines.length > 0 ? lines : ['']).flatMap((line, i) => {
    const values = readings.flatMap((r) => r.values[i] ?? [])
    if (values.length === 0) return []
    const [low, high] = [Math.min(...values), Math.max(...values)]
    const [first, last] = [values[0], values.at(-1)!]
    const spread = low === high ? withUnit(low) : `from ${low} to ${withUnit(high)}`
    const trend =
      values.length < 2
        ? ''
        : first === last
          ? `; the latest, ${last}, is the same as the first`
          : `; ${last > first ? 'up' : 'down'} from ${first} at the start to ${last} now`
    return [`${line ? `${line} ` : ''}${spread}${trend}.`]
  })
  return lines.length > 0 ? `${count}. ${parts.join(' ')}` : `${count}, ${parts.join(' ')}`
}

/** Three to five round numbers that span the values, for the value axis. */
export function axisTicks(low: number, high: number): number[] {
  const pad = high > low ? (high - low) * 0.1 : Math.abs(high) * 0.05 || 1
  const [from, to] = [low - pad, high + pad]
  const rough = (to - from) / 3
  const power = 10 ** Math.floor(Math.log10(rough))
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= rough)!
  const first = Math.floor(from / step)
  const last = Math.ceil(to / step)
  return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)))
}
