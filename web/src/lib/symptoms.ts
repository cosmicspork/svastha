// The symptom log: one list to read aloud, grouped by day, with a count for each
// symptom over the same entries. Pure over its inputs; Symptoms.svelte loads them.
import { isTranscript } from './transcripts'
import type { StoredEvent } from './events'
import { categorize } from './category'
import { buildCodeNameIndex } from './code-names'
import { canonicalSystem } from './codes'
import { quantityOf, symptomName } from './timeline'
import { withoutHiddenConcepts } from './summary'
import { dayKey, isoToMillis, windowStart } from './time'

export interface SymptomEntry {
  id: string
  /** What {@link SymptomCount.key} and the filter match on. */
  key: string
  name: string
  /** Null for an undated import. */
  at: string | null
  /** 0–10, or null for a symptom logged in words. */
  severity: number | null
  /** What the owner wrote at the same moment, or ''. */
  note: string
}

export interface SymptomDay {
  /** `YYYY-MM-DD`, or '' for entries with no date. */
  day: string
  entries: SymptomEntry[]
}

export interface SymptomCount {
  key: string
  name: string
  count: number
}

export type SymptomWindow = '14d' | '3m' | 'all'

export const SYMPTOM_WINDOWS: { key: SymptomWindow; label: string; within: string; days: number | null }[] = [
  { key: '14d', label: '14 days', within: 'in 14 days', days: 14 },
  { key: '3m', label: '3 months', within: 'in 3 months', days: 91 },
  { key: 'all', label: 'All', within: 'in all', days: null },
]

/** Every symptom the owner has not hidden, newest first and undated last. Only
 * the symptom category: cycle and mind entries never appear here. */
export function symptomEntries(
  events: StoredEvent[],
  hidden: { events: Set<string>; concepts: Set<string> },
  dictionary: Map<string, string> = new Map(),
): SymptomEntry[] {
  const nameIndex = buildCodeNameIndex(events)
  const visible = withoutHiddenConcepts(events, hidden.concepts).filter((e) => !hidden.events.has(e.event.id))

  // A note is its own event; sharing the timestamp is what ties the two.
  const notes = new Map<string, string[]>()
  for (const { event } of visible) {
    if (isTranscript(event)) continue
    if (categorize(event) !== 'note' || !event.effective_at || !event.value || !('text' in event.value)) continue
    notes.set(event.effective_at, [...(notes.get(event.effective_at) ?? []), event.value.text])
  }

  return visible
    .filter(({ event }) => categorize(event) === 'symptom')
    .map(({ event }): SymptomEntry => {
      const name = symptomName(event, nameIndex, dictionary)
      const severity = Number(quantityOf(event)?.value ?? NaN)
      return {
        id: event.id,
        key: event.code
          ? `${canonicalSystem(event.code.system)}|${event.code.code}`
          : name.trim().toLowerCase(),
        name,
        at: event.effective_at,
        severity: Number.isFinite(severity) ? severity : null,
        note: event.effective_at ? (notes.get(event.effective_at) ?? []).join('\n') : '',
      }
    })
    .sort((a, b) => millis(b.at) - millis(a.at) || a.name.localeCompare(b.name))
}

const millis = (at: string | null): number => (at ? isoToMillis(at) : -Infinity)

/** The entries a window covers. Undated ones belong to no window but "all". */
export function withinWindow(entries: SymptomEntry[], window: SymptomWindow, now: Date): SymptomEntry[] {
  const days = SYMPTOM_WINDOWS.find((w) => w.key === window)!.days
  if (days === null) return entries
  const start = windowStart(days, now)
  return entries.filter((e) => e.at !== null && dayKey(e.at) >= start)
}

/** How often each symptom appears, most often first. */
export function symptomCounts(entries: SymptomEntry[]): SymptomCount[] {
  const counts = new Map<string, SymptomCount>()
  for (const { key, name } of entries) {
    const entry = counts.get(key) ?? { key, name, count: 0 }
    entry.count += 1
    counts.set(key, entry)
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}

/** Grouped by the day written on each entry, newest day first. */
export function symptomDays(entries: SymptomEntry[]): SymptomDay[] {
  const days = new Map<string, SymptomEntry[]>()
  for (const e of entries) {
    const day = e.at ? dayKey(e.at) : ''
    days.set(day, [...(days.get(day) ?? []), e])
  }
  return [...days]
    .map(([day, list]) => ({ day, entries: list }))
    .sort((a, b) => b.day.localeCompare(a.day))
}
