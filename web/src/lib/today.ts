// What the Today screen shows, worked out from the record. Pure: the page
// (routes/Today.svelte) loads the events and curation and draws this.
import { buildCodeNameIndex } from './code-names'
import { VITALS, type Code } from './codes'
import type { ConceptPriority, Target } from './curation'
import type { StoredEvent } from './events'
import {
  buildMeasure,
  chartSpan,
  measureKey,
  measureName,
  openingRange,
  readingsIn,
  substanceOf,
  type Reading,
} from './measure'
import { conceptKey } from './summary'
import { isoToMillis } from './time'
import { bandIn, flagText, readingStandings, sharedTarget, targetsText, type Band, type Standing } from './targets'

/** How many of the latest readings a tile's line is drawn from. */
export const SPARK_READINGS = 12

/** The concept keys under which this measure is pinned. A measure folds
 * several codes, so a pin on any of them pins it, and unpinning clears each. */
export function pinsOf(
  measure: string,
  events: StoredEvent[],
  priorities: ReadonlyMap<string, ConceptPriority>,
): string[] {
  const concepts = new Set(events.filter((e) => measureKey(e.event) === measure).map((e) => conceptKey(e.event)))
  return [...concepts].filter((c) => priorities.get(c) === 'pinned')
}

/** Every measure with a reading the owner has not hidden: the vitals in their
 * usual order, then the rest as they are met. */
export function measuresOnRecord(events: StoredEvent[], hiddenIds: ReadonlySet<string> = new Set()): string[] {
  const found = new Set(events.flatMap((e) => (hiddenIds.has(e.event.id) ? [] : (measureKey(e.event) ?? []))))
  const vitals = VITALS.map((v) => v.key).filter((k) => found.has(k))
  return [...vitals, ...[...found].filter((k) => !vitals.includes(k))]
}

/** The measures on the owner's Watched list. */
export function watchedMeasures(
  events: StoredEvent[],
  hiddenIds: ReadonlySet<string>,
  priorities: ReadonlyMap<string, ConceptPriority>,
): string[] {
  return measuresOnRecord(events, hiddenIds).filter((key) => pinsOf(key, events, priorities).length > 0)
}

export interface Tile {
  key: string
  /** The latest reading's entry. */
  id: string
  name: string
  value: string
  unit: string
  at: string | null
  /** "Above target", or '' when the latest reading has nothing to flag. */
  flag: string
  /** The owner's target in words, or ''. */
  target: string
  /** One line per value (two for blood pressure), oldest first. */
  spark: (number | null)[][]
  bands: (Band | null)[]
  /** The measure page's opening chart, for a screen with room for it. Null
   * until there are two readings to join. */
  chart: {
    readings: Reading[]
    lines: string[]
    unit: string
    span: [number, number]
    bands: (Band | null)[]
    standings: Map<string, (Standing | null)[]>
  } | null
}

function bandsOf(readings: Reading[], key: string, unit: Code | null, targets: ReadonlyMap<string, Target>) {
  const series = { unit: '', code: unit, readings }
  return readings[0].values.map((_, line) => bandIn(sharedTarget(readings, key, line, targets), series, substanceOf(key)))
}

/** A measure's tile, or null when nothing of it is left to show. */
export function measureTile(
  key: string,
  events: StoredEvent[],
  opts: {
    hiddenIds?: ReadonlySet<string>
    targets?: ReadonlyMap<string, Target>
    nameIndex?: Map<string, string>
    dictionary?: Map<string, string>
    now?: Date
  } = {},
): Tile | null {
  const { hiddenIds = new Set<string>(), targets = new Map<string, Target>(), dictionary, now = new Date() } = opts
  const { series, lines } = buildMeasure(key, events, hiddenIds)
  const latest = series[0]?.readings[0]
  if (!latest) return null
  const recent = series[0].readings
    .filter((r) => r.ms !== null)
    .slice(0, SPARK_READINGS)
    .reverse()
  const range = openingRange(series[0], now)
  const charted = readingsIn(series[0], range, now)
  const standings: (Standing | null)[] = readingStandings(latest, key, targets)
  return {
    key,
    id: latest.id,
    name: measureName(key, opts.nameIndex ?? buildCodeNameIndex(events), dictionary),
    value: latest.shown,
    unit: series[0].unit,
    at: latest.at,
    flag: flagText(standings, lines),
    target: targetsText(key, targets),
    spark: latest.values.map((_, line) => recent.map((r) => r.values[line])),
    bands: recent.length > 0 ? bandsOf(recent, key, series[0].code, targets) : [],
    chart:
      charted.length > 1
        ? {
            readings: charted,
            lines,
            unit: series[0].unit,
            span: chartSpan(charted, range, now),
            bands: bandsOf(charted, key, series[0].code, targets),
            standings: new Map(charted.map((r) => [r.id, readingStandings(r, key, targets)])),
          }
        : null,
  }
}

/** How long ago a reading was taken, in words, then the date past a week, with
 * its year once that is not this one: a two-year-old result must not read as a
 * recent one. */
export function ago(iso: string, now: Date = new Date()): string {
  const at = new Date(isoToMillis(iso))
  const mins = Math.floor((now.getTime() - at.getTime()) / 60_000)
  const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'} ago`
  if (mins >= 0 && mins < 7 * 24 * 60) {
    if (mins < 1) return 'Just now'
    if (mins < 60) return count(mins, 'minute')
    if (mins < 24 * 60) return count(Math.floor(mins / 60), 'hour')
    return count(Math.floor(mins / (24 * 60)), 'day')
  }
  return at.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: at.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  })
}

/** Up to two letters for a person's avatar. */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  return parts
    .slice(0, 2)
    .map((p) => [...p][0].toUpperCase())
    .join('')
}
