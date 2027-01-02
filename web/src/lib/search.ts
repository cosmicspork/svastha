// Local, on-device full-text search across a record. Pure over its inputs so it
// unit-tests without a browser, and it reuses the same label resolution the
// timeline/summary use (a med matches and shows by its resolved name, not a raw
// code). This is the always-available half of the Search screen; the AI half
// lives in routes/Search.svelte and ask.ts — deliberately not here.
import type { StoredEvent } from './events'
import { buildCodeNameIndex, resolveDisplay } from './code-names'
import { shortenSystem, type Code } from './codes'
import { categorize, CATEGORY_META } from './category'
import { isoToMillis } from './time'
import { isTranscript } from './transcripts'

/** Cap on returned hits — a search box wants the strongest matches, not the
 * whole record; the UI notes when more were elided. */
export const SEARCH_CAP = 50

export interface SearchHit {
  event: StoredEvent
  /** Best display label for the row (resolved name, else the free text, else
   * the category). */
  label: string
  /** Short coding hint, e.g. "RxNorm 313782"; empty when the event has no code. */
  coding: string
  /** Human category label, e.g. "Meds". */
  category: string
}

type Ev = StoredEvent['event']

function codeSearchText(
  code: Code | null | undefined,
  index: Map<string, string>,
  dictionary: Map<string, string>,
): string {
  if (!code) return ''
  const display = code.display ?? resolveDisplay(index, code, dictionary) ?? ''
  return `${display} ${shortenSystem(code.system)} ${code.code}`
}

function valueSearchText(
  value: Ev['value'],
  index: Map<string, string>,
  dictionary: Map<string, string>,
): string {
  if (!value) return ''
  if ('text' in value) return value.text
  if ('coded' in value) return codeSearchText(value.coded, index, dictionary)
  if ('quantity' in value) return `${value.quantity.value} ${value.quantity.unit?.code ?? ''}`
  if ('dosage' in value) return value.dosage.text ?? ''
  return ''
}

/** Everything about an event a user might search by, lowercased into one blob. */
function haystack(ev: Ev, index: Map<string, string>, dictionary: Map<string, string>): string {
  const category = CATEGORY_META[categorize(ev)].label
  return [
    codeSearchText(ev.code, index, dictionary),
    valueSearchText(ev.value, index, dictionary),
    ev.kind,
    category,
  ]
    .join(' ')
    .toLowerCase()
}

/** A transcript is a whole page, so its row shows the line that matched. */
function matchingLine(text: string, terms: string[]): string {
  const lines = text.split('\n')
  const matches = (line: string) => terms.filter((t) => line.toLowerCase().includes(t)).length
  return lines.reduce((best, line) => (matches(line) > matches(best) ? line : best), lines[0])
}

function labelFor(
  ev: Ev,
  index: Map<string, string>,
  dictionary: Map<string, string>,
  terms: string[],
): string {
  if (isTranscript(ev) && ev.value && 'text' in ev.value) return matchingLine(ev.value.text, terms)
  const resolved = ev.code?.display ?? resolveDisplay(index, ev.code, dictionary)
  if (resolved) return resolved
  if (ev.value && 'text' in ev.value && ev.value.text.trim()) return ev.value.text
  return CATEGORY_META[categorize(ev)].label
}

function hitFor(
  e: StoredEvent,
  index: Map<string, string>,
  dictionary: Map<string, string>,
  described: ReadonlyMap<string, string>,
  terms: string[],
): SearchHit {
  const ev = e.event
  return {
    event: e,
    label: described.get(ev.id) ?? labelFor(ev, index, dictionary, terms),
    coding: ev.code ? `${shortenSystem(ev.code.system)} ${ev.code.code}` : '',
    category: CATEGORY_META[categorize(ev)].label,
  }
}

/** Cap on entries found by meaning alone. Lower than {@link SEARCH_CAP}: past
 * the first screen these are guesses. */
export const MEANING_CAP = 20

/**
 * The entries close to the query in meaning that the keyword hits do not already
 * show, closest first. `scores` and `floor` come from the index (meaning.ts).
 */
export function closeInMeaning(
  events: StoredEvent[],
  scores: Map<string, number>,
  floor: number,
  shown: SearchHit[],
  dictionary: Map<string, string> = new Map(),
  described: ReadonlyMap<string, string> = new Map(),
): SearchHit[] {
  const taken = new Set(shown.map((h) => h.event.event.id))
  const scoreOf = (e: StoredEvent) => scores.get(e.event.id) ?? -1
  const index = buildCodeNameIndex(events)
  return events
    .filter((e) => scoreOf(e) >= floor && !taken.has(e.event.id))
    .sort((a, b) => scoreOf(b) - scoreOf(a))
    .slice(0, MEANING_CAP)
    .map((e) => hitFor(e, index, dictionary, described, []))
}

/**
 * Case-insensitive, AND-of-terms match over the record. An empty query returns
 * nothing (the screen shows a prompt, not the whole record). Results are newest
 * first (by `effective_at`, undated last) and capped at {@link SEARCH_CAP}; the
 * returned `truncated` says whether more matched than were returned.
 */
export function searchEvents(
  events: StoredEvent[],
  query: string,
  // The offline code dictionary (see dictionary.ts), same as buildTimeline
  // takes. Empty by default (feature off). Without it, a code that carries no
  // display of its own — every quick-logged symptom since SNOMED names moved to
  // the dictionary — would be findable only by its raw code.
  dictionary: Map<string, string> = new Map(),
  /** What the owner said a captured page is, by event id. */
  described: ReadonlyMap<string, string> = new Map(),
): { hits: SearchHit[]; truncated: boolean } {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return { hits: [], truncated: false }

  const index = buildCodeNameIndex(events)
  const matched: SearchHit[] = []
  for (const e of events) {
    const ev = e.event
    const said = described.get(ev.id)
    const blob = `${haystack(ev, index, dictionary)} ${said?.toLowerCase() ?? ''}`
    if (!terms.every((t) => blob.includes(t))) continue
    matched.push(hitFor(e, index, dictionary, described, terms))
  }

  matched.sort((a, b) => {
    const am = a.event.event.effective_at ? isoToMillis(a.event.event.effective_at) : -Infinity
    const bm = b.event.event.effective_at ? isoToMillis(b.event.event.effective_at) : -Infinity
    return bm - am
  })

  return { hits: matched.slice(0, SEARCH_CAP), truncated: matched.length > SEARCH_CAP }
}
