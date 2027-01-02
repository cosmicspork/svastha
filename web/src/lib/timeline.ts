// Shapes stored events into the spine's day/entry structure. Grouping key is
// (effective_at, category): that is what re-pairs a BP reading's two
// observations and a meal's per-item events into one visual entry, since the
// builders deliberately stamp them with one shared timestamp.
import {
  VITALS,
  vitalCodes,
  vitalContext,
  vitalLabel,
  BP_SYSTOLIC,
  BP_DIASTOLIC,
  EXERCISE_DURATION,
  MOOD,
  MOOD_NOTE,
  CYCLE_START,
  CYCLE_END,
  CYCLE_FLOW,
  CYCLE_CLOTS,
  shortenSystem,
  unitLabel,
  type Code,
} from './codes'
import { categorize, type Category } from './category'
import { buildCodeNameIndex, resolveDisplay } from './code-names'
import { asPrescribed, renderDosage } from './dosage'
import type { EventKind } from './drafts'
import type { StoredEvent } from './events'
import { friendlySource } from './provenance'
import { dayKey, formatDay } from './time'
import { isTranscript } from './transcripts'

/** The first event's raw provenance/coding, carried through for the spine
 * row's inline detail panel (SpineEntry). A group can fold several events
 * (a BP pair, a multi-item meal); the panel shows the shared fields of the
 * first, so only the first event's metadata travels here. */
export interface EntryDetail {
  kind: EventKind
  code: Code | null
  source: string
  sourceDoc: string | null
}

/** A note (a document+text event) carried by an entry: an imported visit
 * note's section title + prose, or a standalone personal note's own text. An
 * office-visit encounter folds its visit notes here (decision C2) instead of
 * their standing as separate spine rows; a standalone note carries its own
 * single ref. `eventIds` is the note event's id, for its own curation. */
export interface NoteRef {
  label: string
  text: string
  eventIds: string[]
}

/** A captured page referenced by a paper-record entry: its content address and
 * type, enough for the viewer to load and render it. */
export interface AttachmentRef {
  sha256: string
  mime: string
}

export interface TimelineEntry {
  effective_at: string
  category: Category
  label: string
  /** Present (and non-empty) when this entry is a captured paper record: the
   * pages, sha-sorted for a stable order (per-item events carry no sequence).
   * Drives the camera hint and, on tap, the full-screen viewer. */
  attachments?: AttachmentRef[]
  /** Formatted measurement, rendered in --font-data; '' when the label says it
   * all (a note, a meal). */
  value: string
  /** A single muted secondary slot for the coded/clinical rows whose label
   * degraded to the bare kind word, or that carry context the label can't
   * (a shortened coding, or the provenance source). Undefined when the label
   * already says everything. */
  hint?: string
  /** How often this record says the medication is taken. This entry's own sig,
   * never the owner's current schedule: the entry is dated, and today's schedule
   * under an old date would misstate what was prescribed then. */
  frequency?: string
  /** First-event provenance/coding for the inline detail panel. */
  detail: EntryDetail
  /** Symptom severity >= 7 — the amber correlation marker. */
  flare: boolean
  /** Every raw event id folded into this entry (a BP pair, a multi-item meal,
   * or, the common case, just one), hidden ones included. Curation is keyed
   * per event, so `parts` says which ids make up each item. */
  eventIds: string[]
  /** Notes this entry carries: an office-visit encounter's folded visit notes
   * (decision C2), or a standalone note's own single ref. Empty for every
   * other row. Rendered as titled prose (with a read-more) in the detail
   * panel; an encounter with notes also shows a "N notes" hint. */
  notes: NoteRef[]
  /** What was recorded as part of a visit, each a full entry of its own so it
   * keeps its own detail, tags and hide. Empty for every row that is not a
   * visit card. `eventIds` never includes these; see {@link entryEventIds}. */
  items: TimelineEntry[]
  /** The items folded into this row, hidden ones included: what the owner can
   * hide, tag or rename one at a time. A row that is one fact has one. */
  parts: EntryPart[]
  /** Every part is hidden, so the row collapses. */
  hidden: boolean
}

/** One item of a row: a dish of a meal, one reading among several vitals. */
export interface EntryPart {
  /** A blood pressure pair has two. Curation reads and writes the first,
   * except a hide, which covers them all. */
  eventIds: string[]
  label: string
  value: string
  hidden: boolean
  /** The name alone. Usually the label, but an uncoded clinical entry is
   * labelled by its kind ("condition") and named by its value. */
  named: string
  /** What the entry says under the owner's own name for it. */
  recordedAs?: string
  /** False where there is no single name to replace (a mood, a note). */
  renamable: boolean
}

/** The owner's per-event curation, as the timeline applies it. */
export interface TimelineCuration {
  /** From `hide:` records. */
  hidden: Set<string>
  /** From `label:` records: event id to the owner's name for it. */
  labels: Map<string, string>
}

/** Every event an entry shows as a row, its visit items included. */
export function entryEventIds(entry: TimelineEntry): string[] {
  return [...entry.eventIds, ...entry.items.flatMap((i) => i.eventIds)]
}

/** The events to hide, or show again, to do so to a whole row. Not `eventIds`,
 * which also has a page's transcripts. */
export function hideIds(entry: TimelineEntry): string[] {
  return entry.parts.flatMap((p) => p.eventIds)
}

export interface TimelineDay {
  day: string
  label: string
  entries: TimelineEntry[]
}

type Ev = StoredEvent['event']

/** Pull a Quantity's value/unit out of an event — a quantity value, or a
 * dosage's dose — or null when there is none. Exported so summary.ts formats
 * measurements exactly as the spine does rather than re-deriving the shape. */
export function quantityOf(e: Ev): { value: string; unit: string } | null {
  if (!e.value) return null
  const q = 'quantity' in e.value ? e.value.quantity : 'dosage' in e.value ? e.value.dosage.dose : null
  return q ? { value: q.value, unit: unitLabel(q.unit) } : null
}

/** `value unit`, unit-optional — the one place a Quantity becomes a string, so
 * vitals and the clinical/other rows render measurements identically. Exported
 * for summary.ts, which renders the same measurements in the clinician view. */
export function renderQuantity(q: { value: string; unit: string }): string {
  return `${q.value} ${q.unit}`.trim()
}

function textOf(e: Ev): string | null {
  return e.value && 'text' in e.value ? e.value.text : null
}

/** The attachment pages in a group, sha-sorted so page order is stable (the
 * per-item events share an effective_at but carry no sequence). */
function attachmentRefs(events: Ev[]): AttachmentRef[] {
  return events
    .flatMap((e) => (e.value && 'attachment' in e.value ? [e.value.attachment] : []))
    .map((a) => ({ sha256: a.sha256, mime: a.mime }))
    .sort((a, b) => a.sha256.localeCompare(b.sha256))
}

const VITAL_BY_CODE = new Map(VITALS.flatMap((v) => vitalCodes(v).map((code) => [code, v] as const)))

function vitalName(code: Code | null | undefined): string | null {
  const vital = VITAL_BY_CODE.get(code?.code ?? '')
  return vital ? vitalLabel(vital, vitalContext(code)) : null
}

function formatVitals(
  events: Ev[],
  nameIndex: Map<string, string>,
  dictionary: Map<string, string>,
  labels: Map<string, string>,
): { label: string; value: string } {
  const systolic = events.find((e) => e.code?.code === BP_SYSTOLIC.code)
  const diastolic = events.find((e) => e.code?.code === BP_DIASTOLIC.code)
  const parts: { label: string; value: string }[] = []

  const paired = systolic && diastolic
  if (paired) {
    const s = quantityOf(systolic)
    const d = quantityOf(diastolic)
    if (s && d) parts.push({ label: labels.get(systolic.id) ?? 'Blood pressure', value: `${s.value}/${d.value} ${s.unit}`.trim() })
  }
  for (const e of events) {
    if (paired && (e === systolic || e === diastolic)) continue
    const q = quantityOf(e)
    if (!q) continue
    parts.push({
      label:
        labels.get(e.id) ??
        // Half a blood pressure by itself has to say which half.
        (e === systolic ? BP_SYSTOLIC.display : e === diastolic ? BP_DIASTOLIC.display : vitalName(e.code)) ??
        e.code?.display ??
        resolveDisplay(nameIndex, e.code, dictionary) ??
        'Vital',
      value: renderQuantity(q),
    })
  }
  if (parts.length === 0) return { label: 'Vitals', value: '' }
  if (parts.length === 1) return parts[0]
  return { label: 'Vitals', value: parts.map((p) => `${p.label} ${p.value}`).join(' · ') }
}

/** What a symptom is called, here and in the symptom log. */
export function symptomName(e: Ev, nameIndex: Map<string, string>, dictionary: Map<string, string>): string {
  return e.code?.display ?? resolveDisplay(nameIndex, e.code, dictionary) ?? textOf(e) ?? 'Symptom'
}

function formatSymptoms(
  events: Ev[],
  nameIndex: Map<string, string>,
  dictionary: Map<string, string>,
): { label: string; value: string; flare: boolean } {
  const names: string[] = []
  let maxSeverity: number | null = null
  for (const e of events) {
    names.push(symptomName(e, nameIndex, dictionary))
    const q = quantityOf(e)
    if (q) {
      const n = Number(q.value)
      if (Number.isFinite(n)) maxSeverity = Math.max(maxSeverity ?? 0, n)
    }
  }
  return {
    label: names.join(', '),
    value: maxSeverity === null ? '' : `${maxSeverity}/10`,
    flare: maxSeverity !== null && maxSeverity >= 7,
  }
}

function formatExercise(events: Ev[]): { label: string; value: string } {
  const activity = events.map(textOf).find((t) => t !== null)
  const duration = events.find((e) => e.code?.code === EXERCISE_DURATION.code)
  const q = duration ? quantityOf(duration) : null
  return { label: activity ?? 'Exercise', value: q ? renderQuantity(q) : '' }
}

/** Ordinal mood score -> the mockup's waxing-moon word. Single source: the
 * form's button labels, its favorite label, and this timeline formatting all
 * read off the same mapping. */
export const MOOD_WORDS: Record<number, string> = {
  1: 'rough',
  2: 'low',
  3: 'even',
  4: 'good',
  5: 'bright',
}

function formatMind(events: Ev[]): { label: string; value: string } {
  const mood = events.find((e) => e.code?.code === MOOD.code)
  if (mood) {
    const q = quantityOf(mood)
    const score = q ? Number(q.value) : NaN
    const word = MOOD_WORDS[score] ?? q?.value ?? ''
    const note = events.find((e) => e.code?.code === MOOD_NOTE.code)
    const noteText = note ? textOf(note) : null
    return { label: 'Mood', value: noteText ? `${word} — ${noteText}` : word }
  }
  // No mood observation in the group means it's a gratitude entry — every
  // gratitude item shares an effective_at, same as a multi-item meal.
  const items = events.map(textOf).filter((t): t is string => t !== null)
  return { label: 'Gratitude', value: items.join(' · ') }
}

/** Ordinal flow score (1–4, spotting..heavy) -> its word. Single source: the
 * cycle form's picker labels, its favorite label, and this timeline
 * formatting all read off the same mapping (same convention as MOOD_WORDS). */
export const FLOW_WORDS: Record<number, string> = {
  1: 'Spotting',
  2: 'Light',
  3: 'Moderate',
  4: 'Heavy',
}

/** A cycle group folds a marker (start/end), an optional flow reading, and an
 * optional clots sibling sharing one effective_at. A start marker with a flow
 * sibling reads as one line ("Period started · Moderate"); clots always
 * appends as a trailing " · clots" rather than a joined part, since it's a
 * modifier on the flow/marker, not a fact of its own. */
function formatCycle(events: Ev[]): { label: string; value: string } {
  const parts: string[] = []
  if (events.some((e) => e.code?.code === CYCLE_START.code)) parts.push('Period started')
  if (events.some((e) => e.code?.code === CYCLE_END.code)) parts.push('Period ended')
  const flow = events.find((e) => e.code?.code === CYCLE_FLOW.code)
  if (flow) {
    const q = quantityOf(flow)
    const level = q ? Number(q.value) : NaN
    parts.push(FLOW_WORDS[level] ?? q?.value ?? 'Flow')
  }
  let label = parts.length > 0 ? parts.join(' · ') : 'Cycle'
  if (events.some((e) => e.code?.code === CYCLE_CLOTS.code)) label += ' · clots'
  return { label, value: '' }
}

/** Several entries on one row, each by name and amount. No hint: one entry's
 * code would read as if it covered them all. */
function formatTogether(
  events: Ev[],
  nameIndex: Map<string, string>,
  dictionary: Map<string, string>,
): { label: string; value: string; frequency?: string; flare: false } {
  const named = events
    .map((e) => {
      const coded = e.value && 'coded' in e.value ? e.value.coded : null
      const name =
        e.code?.display ??
        coded?.display ??
        resolveDisplay(nameIndex, e.code, dictionary) ??
        resolveDisplay(nameIndex, coded, dictionary) ??
        textOf(e) ??
        e.kind.replace(/_/g, ' ')
      const q = quantityOf(e)
      const sig = e.value && 'dosage' in e.value ? renderDosage(e.value.dosage) : ''
      return { label: q ? `${name} ${renderQuantity(q)}` : name, sig: sig && `${name} ${sig}` }
    })
    .sort((a, b) => a.label.localeCompare(b.label))
  const rest = named.length - NAMED_TOGETHER
  const shown = named.slice(0, NAMED_TOGETHER)
  const label = shown.map((n) => n.label).join(', ') + (rest > 0 ? ` and ${rest} more` : '')
  const sigs = shown.map((n) => n.sig).filter(Boolean)
  return { label, value: '', ...(sigs.length > 0 ? { frequency: asPrescribed(sigs.join(' · ')) } : {}), flare: false }
}

function formatMedOrFood(
  events: Ev[],
  nameIndex: Map<string, string>,
  dictionary: Map<string, string>,
): { label: string; value: string; hint?: string; frequency?: string; flare: false } {
  // Per-item events carry no sequence (the store returns id order, i.e.
  // hash order), so sort for a stable join rather than a shuffling one.
  const texts = events
    .map(textOf)
    .filter((t): t is string => t !== null)
    .sort((a, b) => a.localeCompare(b))
  if (texts.length === events.length) return { label: texts.join(', '), value: '', flare: false }
  if (events.length > 1) return formatTogether(events, nameIndex, dictionary)

  // Quick-logged food and free-text meds write a text value, but imported
  // medications (and the doses logged against them) carry the name in
  // code.display (and sometimes the dose as a quantity), so
  // without this fallback an imported med renders as a blank row.
  const first = events[0]
  const label =
    first.code?.display ?? resolveDisplay(nameIndex, first.code, dictionary) ?? first.kind.replace(/_/g, ' ')
  const q = quantityOf(first)
  const coding = first.code ? `${shortenSystem(first.code.system)} ${first.code.code}` : null
  const hint = coding && coding !== label ? coding : undefined
  const sig = first.value && 'dosage' in first.value ? renderDosage(first.value.dosage) : ''
  return {
    label,
    value: q ? renderQuantity(q) : '',
    hint,
    ...(sig ? { frequency: asPrescribed(sig) } : {}),
    flare: false,
  }
}

/** Entries named on one timeline row before the rest are counted. */
const NAMED_TOGETHER = 4

/** Several results off one report share its date, so they share a row: name
 * them, where the single-event format below would show only the first. */
function formatResults(
  events: Ev[],
  nameIndex: Map<string, string>,
  dictionary: Map<string, string>,
): { label: string; value: string; flare: false } | null {
  if (events.length < 2) return null
  const parts: string[] = []
  for (const e of events) {
    const q = quantityOf(e)
    if (e.kind !== 'observation' || !q) return null
    const name = e.code?.display ?? resolveDisplay(nameIndex, e.code, dictionary) ?? 'Result'
    parts.push(`${name} ${renderQuantity(q)}`)
  }
  // The store returns hash order, so sort for a row that stays put.
  parts.sort((a, b) => a.localeCompare(b))
  const rest = parts.length - NAMED_TOGETHER
  const named = parts.slice(0, NAMED_TOGETHER).join(' · ')
  return { label: `${parts.length} results`, value: rest > 0 ? `${named} · and ${rest} more` : named, flare: false }
}

/** The event as the owner named it: its label goes wherever the formatters
 * below look first for a name. Only ever formatted, never stored. */
function withLabel(e: Ev, label: string | undefined): Ev {
  if (!label) return e
  if (e.code) return { ...e, code: { ...e.code, display: label } }
  if (e.value && 'text' in e.value) return { ...e, value: { text: label } }
  if (e.value && 'coded' in e.value) return { ...e, value: { coded: { ...e.value.coded, display: label } } }
  return e
}

function formatGroup(
  category: Category,
  recorded: Ev[],
  nameIndex: Map<string, string>,
  dictionary: Map<string, string>,
  labels: Map<string, string> = new Map(),
): Omit<TimelineEntry, 'effective_at' | 'category' | 'eventIds' | 'detail' | 'notes' | 'items' | 'parts' | 'hidden'> {
  const events = recorded.map((e) => withLabel(e, labels.get(e.id)))
  switch (category) {
    case 'vital':
      return { ...formatVitals(events, nameIndex, dictionary, labels), flare: false }
    case 'symptom':
      return formatSymptoms(events, nameIndex, dictionary)
    case 'exercise':
      return { ...formatExercise(events), flare: false }
    case 'mind':
      return { ...formatMind(events), flare: false }
    case 'cycle':
      return { ...formatCycle(events), flare: false }
    case 'med': {
      const med = formatMedOrFood(events, nameIndex, dictionary)
      // A dose is a moment, and the row says so; a statement keeps its bare
      // name ("I take this"). buildTimeline never groups the two together;
      // describeEvent hands over one event at a time.
      return events.every((e) => e.kind === 'medication_dose') ? { ...med, label: `Took ${med.label}` } : med
    }
    case 'food':
      return formatMedOrFood(events, nameIndex, dictionary)
    default: {
      // Encounters, conditions, immunizations, procedures, and uncoded
      // observations. The source often sends no display name, so the label can
      // degrade to the bare kind word — the hint then carries the coding or
      // provenance the label dropped.
      const results = formatResults(events, nameIndex, dictionary)
      if (results) return results
      if (events.length > 1) return formatTogether(events, nameIndex, dictionary)
      const first = events[0]
      const coded = first.value && 'coded' in first.value ? first.value.coded : null
      // A visit logged by hand is one text value: "Visit", then who and why.
      const humanKind = first.kind === 'encounter' && textOf(first) ? 'Visit' : first.kind.replace(/_/g, ' ')
      const resolved =
        resolveDisplay(nameIndex, first.code, dictionary) ?? resolveDisplay(nameIndex, coded, dictionary)
      const label = first.code?.display ?? coded?.display ?? resolved ?? humanKind
      const q = quantityOf(first)
      const value = textOf(first) ?? (q ? renderQuantity(q) : '')

      // First match wins: a shortened coding is the more precise anchor; the
      // provenance source is the fallback when the event carries no code.
      const coding = first.code ? `${shortenSystem(first.code.system)} ${first.code.code}` : null
      const source = first.provenance.source
      let hint: string | undefined
      if (coding && coding !== label) hint = coding
      else if (source && source !== 'self') hint = friendlySource(source)

      return { label, value, hint, flare: false }
    }
  }
}

/** Longest first-line preview shown on a note row before eliding; the full
 * prose lives in the detail panel. */
const NOTE_PREVIEW_MAX = 90

function firstLinePreview(text: string): string {
  const firstLine =
    text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  return firstLine.length > NOTE_PREVIEW_MAX
    ? `${firstLine.slice(0, NOTE_PREVIEW_MAX).trimEnd()}…`
    : firstLine
}

/** One `NoteRef` per text-bearing event in a note group — a visit note commonly
 * has several narrative sections (plan of care, assessment, ...) sharing the
 * visit date, so they land in one group but stay individually titled. */
function noteRefsOf(events: Ev[]): NoteRef[] {
  return events
    .map((e): NoteRef | null => {
      const text = textOf(e)
      if (text === null) return null
      return { label: e.code?.display ?? 'Note', text, eventIds: [e.id] }
    })
    .filter((n): n is NoteRef => n !== null)
}

/** A note row: a first-line preview label (full prose lives in the detail
 * panel via the entry's `notes`), no measurement value. */
function formatNote(
  events: Ev[],
  notes: NoteRef[],
): Omit<TimelineEntry, 'effective_at' | 'category' | 'eventIds' | 'detail' | 'notes' | 'items' | 'parts' | 'hidden'> {
  const preview = notes.length > 0 ? firstLinePreview(notes[0].text) : events[0].kind.replace(/_/g, ' ')
  return { label: preview, value: '', hint: undefined, flare: false }
}

/** What a captured record with no caption is called. */
export const UNTITLED_RECORD = 'Paper record'

/** A captured paper record: N photo events (attachment values) plus an
 * optional caption sibling (a text document). The caption is the label; the
 * camera hint carries the page count and the presence of `attachments` is
 * what opens the viewer on tap. */
function formatPaperRecord(
  events: Ev[],
  attachments: AttachmentRef[],
): Omit<TimelineEntry, 'effective_at' | 'category' | 'eventIds' | 'detail' | 'notes' | 'items' | 'parts' | 'hidden'> {
  const caption = events
    .filter((e) => !isTranscript(e))
    .map(textOf)
    .filter((t): t is string => t !== null)
    .join(', ')
  const count = attachments.length
  // Photos-only records keep the camera + "pages" wording; the moment a
  // non-image (a PDF) is in the mix, "pages" is wrong, so shift to the neutral
  // paperclip + "items".
  const allImages = attachments.every((a) => a.mime.startsWith('image/'))
  const hint = allImages
    ? `📷 ${count} ${count === 1 ? 'page' : 'pages'}`
    : `📎 ${count} ${count === 1 ? 'item' : 'items'}`
  return {
    label: caption || UNTITLED_RECORD,
    value: '',
    hint,
    attachments,
    flare: false,
  }
}

/** What a visit card holds, in the order it lists them. A symptom or a meal
 * logged in the same minute is its own moment and keeps its own row. */
const VISIT_ITEM_CATEGORIES: Category[] = ['vital', 'med', 'clinical']

/** The visits that can own a card, by timestamp: logged by hand, and the only
 * one at that instant. An import's timestamp is often just a date, so sharing
 * one says nothing about belonging to the visit. */
function visitsByTime(events: Ev[]): Map<string, Ev> {
  const visits = new Map<string, Ev | null>()
  for (const e of events) {
    if (e.kind !== 'encounter' || !e.effective_at || e.provenance.source !== 'self') continue
    visits.set(e.effective_at, visits.has(e.effective_at) ? null : e)
  }
  return new Map([...visits].filter((v): v is [string, Ev] => v[1] !== null))
}

/** One list per visit item: a blood pressure pair is one reading, everything
 * else stands alone. Two pairs in one minute can't be matched up, so their
 * halves stay apart rather than being paired by guesswork. */
function splitItems(events: Ev[]): Ev[][] {
  const systolic = events.filter((e) => e.code?.code === BP_SYSTOLIC.code)
  const diastolic = events.filter((e) => e.code?.code === BP_DIASTOLIC.code)
  const pair = systolic.length === 1 && diastolic.length === 1 ? [systolic[0], diastolic[0]] : []
  const singles = events.filter((e) => !pair.includes(e)).map((e) => [e])
  return pair.length > 0 ? [pair, ...singles] : singles
}

/** A row's events as the items a person would name. A mood with its note, an
 * activity with its duration and a period marker with its flow are each one
 * fact; so is a note, and the pages of a paper record. */
function unitsOf(category: Category, events: Ev[]): Ev[][] {
  const whole =
    category === 'note' ||
    category === 'cycle' ||
    category === 'exercise' ||
    (category === 'mind' && events.some((e) => e.code?.code === MOOD.code))
  return whole ? [events] : splitItems(events)
}

/** The events a hide is read from and written to. Not a page's transcripts when
 * the page is there too: a hidden transcript is one that a correction replaced,
 * which says nothing about the page. */
function hideable(unit: Ev[]): Ev[] {
  const own = unit.filter((e) => !isTranscript(e))
  return own.length > 0 ? own : unit
}

const RENAMABLE: Category[] = ['vital', 'symptom', 'med', 'food', 'work', 'clinical', 'other']

/** An entry plus the scratch a nesting pass needs; the `entry` is what ships. */
interface Built {
  entry: TimelineEntry
  isEncounter: boolean
  sourceDoc: string | null
  nested: boolean
}

/** Decision C2: fold each note into an office-visit encounter when one clearly
 * owns it — same source document (a per-encounter Summary of Care carries the
 * encounter and its notes together), else the sole encounter on the note's
 * day. A note no encounter owns stands alone. */
function nestNotesUnderEncounters(built: Built[]): void {
  const encounters = built.filter((b) => b.isEncounter)
  if (encounters.length === 0) return

  for (const b of built) {
    if (b.entry.category !== 'note') continue
    // A paper record (or any note with no prose to carry over) keeps its own
    // row: folding it would hide the tap target that opens the photo viewer.
    if (b.entry.notes.length === 0 || (b.entry.attachments?.length ?? 0) > 0) continue
    const target = pickEncounterForNote(b, encounters)
    if (!target) continue
    target.entry.notes.push(...b.entry.notes)
    b.nested = true
  }

  // A subtle hint that the encounter row carries notes; occupies the muted
  // hint slot (overriding any coding/source hint — the note count is the more
  // useful anchor here).
  for (const enc of encounters) {
    const n = enc.entry.notes.length
    if (n > 0) enc.entry.hint = `${n} note${n === 1 ? '' : 's'}`
  }
}

function pickEncounterForNote(note: Built, encounters: Built[]): Built | undefined {
  const day = dayKey(note.entry.effective_at)
  // (a) same source document AND same day. Day agreement is required even on a
  // doc match: a longitudinal summary can hold dozens of encounters, and its
  // narrative dated to none of them belongs to no single visit — filing it
  // under an arbitrary one would move it off its own date. Unowned notes
  // stand alone instead.
  if (note.sourceDoc) {
    const owned = encounters.find(
      (e) => e.sourceDoc === note.sourceDoc && dayKey(e.entry.effective_at) === day,
    )
    if (owned) return owned
  }
  const sameDay = encounters.filter((e) => dayKey(e.entry.effective_at) === day)
  return sameDay.length === 1 ? sameDay[0] : undefined
}

/** Group, nest visit notes under their encounter (decision C2), then sort
 * (days desc, entries desc within a day) and format. Undated events can't be
 * placed on a timeline and are skipped. */
export function buildTimeline(
  events: StoredEvent[],
  filter: Category | 'all',
  // The offline code dictionary (see dictionary.ts), hydrated once per session
  // and passed in — never rebuilt here. Empty by default (feature off), which
  // reduces resolveDisplay's dictionary layer to a no-op.
  dictionary: Map<string, string> = new Map(),
  curation: TimelineCuration = { hidden: new Set(), labels: new Map() },
): TimelineDay[] {
  // Built once from the full event set passed in, before filtering — a code's
  // display can live on an event of a different category or date than the row
  // rendering it (e.g. a lab named once at import, repeated undisplayed
  // afterward).
  const nameIndex = buildCodeNameIndex(events)
  const visits = visitsByTime(
    events.map(({ event }) => event).filter((e) => filter === 'all' || categorize(e) === filter),
  )
  const visitItems = new Map<string, Ev[]>()
  const groups = new Map<string, { effective_at: string; category: Category; events: Ev[] }>()
  for (const { event, author } of events) {
    if (!event.effective_at) continue
    const category = categorize(event)
    if (filter !== 'all' && category !== filter) continue
    const visit = visits.get(event.effective_at)
    if (visit && visit !== event && event.provenance.source === 'self' && VISIT_ITEM_CATEGORIES.includes(category)) {
      visitItems.set(visit.id, [...(visitItems.get(visit.id) ?? []), event])
      continue
    }
    // A dose and a statement logged in the same minute are different facts
    // ("I took this" / "I take this") and get a row each.
    // Likewise a result and the diagnosis or visit a source dated the same day.
    const own = event.kind === 'medication_dose' ? '|dose' : category === 'clinical' && quantityOf(event) ? '|result' : ''
    // And two people's entries: a row says who logged it.
    const key = `${event.effective_at}|${category}${own}|${author}`
    const group = groups.get(key) ?? { effective_at: event.effective_at, category, events: [] }
    group.events.push(event)
    groups.set(key, group)
  }

  const entryFor = (group: { effective_at: string; category: Category; events: Ev[] }): TimelineEntry => {
    // Tags are kept under a row's first event, and events arrive in hash order,
    // so a transcript saved later could take that place and lose the document
    // its tags.
    group.events.sort((a, b) => Number(isTranscript(a)) - Number(isTranscript(b)))
    const units = unitsOf(group.category, group.events)
    // One hidden half hides a blood pressure pair: a lone diastolic is not a
    // reading. Older hides were written against a row's first event only.
    const isHidden = (unit: Ev[]) => hideable(unit).some((e) => curation.hidden.has(e.id))
    const allHidden = units.every(isHidden)
    const shown = new Set((allHidden ? units : units.filter((u) => !isHidden(u))).flat())
    const events = group.events.filter((e) => shown.has(e))
    const first = events[0]
    const attachments = group.category === 'note' ? attachmentRefs(events) : []
    // A paper record's caption text event is its label, not detail-panel
    // prose, so an attachment group carries no NoteRefs.
    const notes = group.category === 'note' && attachments.length === 0 ? noteRefsOf(events) : []
    const formatted =
      group.category === 'note'
        ? attachments.length > 0
          ? formatPaperRecord(events, attachments)
          : formatNote(events, notes)
        : formatGroup(group.category, events, nameIndex, dictionary, curation.labels)
    return {
      effective_at: group.effective_at,
      category: group.category,
      eventIds: group.events.map((e) => e.id),
      detail: {
        kind: first.kind,
        code: first.code,
        source: first.provenance.source,
        sourceDoc: first.provenance.source_doc,
      },
      notes,
      items: group.events.flatMap((e) => itemsOf(e)),
      parts: units.length === 1 ? [partOf(group.category, units[0], allHidden, formatted)] : sortedParts(group.category, units, isHidden),
      hidden: allHidden,
      ...formatted,
    }
  }
  const partOf = (
    category: Category,
    unit: Ev[],
    hidden: boolean,
    { label, value }: { label: string; value: string },
  ): EntryPart => {
    const e = unit[0]
    const renamable = RENAMABLE.includes(category) && (e.code !== null || (!!e.value && !('quantity' in e.value)))
    const recorded =
      (e.code ? null : textOf(e)) ?? formatGroup(category, unit, nameIndex, dictionary).label.replace(/^Took /, '')
    const own = renamable ? curation.labels.get(e.id) : undefined
    const part: EntryPart = {
      eventIds: hideable(unit).map((u) => u.id),
      label,
      value,
      hidden,
      renamable,
      named: own ?? recorded,
    }
    return own ? { ...part, recordedAs: recorded } : part
  }
  // The store returns hash order, so sort for a list that stays put.
  const sortedParts = (category: Category, units: Ev[][], isHidden: (unit: Ev[]) => boolean): EntryPart[] =>
    units
      .map((u) => partOf(category, u, isHidden(u), formatGroup(category, u, nameIndex, dictionary, curation.labels)))
      .sort((a, b) => `${a.label} ${a.value}`.localeCompare(`${b.label} ${b.value}`))
  const itemsOf = (visit: Ev): TimelineEntry[] =>
    splitItems(visitItems.get(visit.id) ?? [])
      .map((item) => entryFor({ effective_at: visit.effective_at!, category: categorize(item[0]), events: item }))
      // The store returns hash order, so sort for a card that stays put.
      .sort(
        (a, b) =>
          VISIT_ITEM_CATEGORIES.indexOf(a.category) - VISIT_ITEM_CATEGORIES.indexOf(b.category) ||
          `${a.label} ${a.value}`.localeCompare(`${b.label} ${b.value}`),
      )

  const built: Built[] = [...groups.values()].map((group) => ({
    entry: entryFor(group),
    isEncounter: group.events.some((e) => e.kind === 'encounter'),
    sourceDoc: group.events[0].provenance.source_doc,
    nested: false,
  }))

  nestNotesUnderEncounters(built)

  const days = new Map<string, TimelineDay>()
  const visible = built
    .filter((b) => !b.nested)
    .map((b) => b.entry)
    .sort((a, b) => b.effective_at.localeCompare(a.effective_at))
  for (const entry of visible) {
    const key = dayKey(entry.effective_at)
    const day = days.get(key) ?? { day: key, label: formatDay(key), entries: [] }
    day.entries.push(entry)
    days.set(key, day)
  }
  return [...days.values()].sort((a, b) => b.day.localeCompare(a.day))
}

/** A one-event summary — label, measurement value, and the muted hint — using
 * the exact formatting the spine gives that event, but without the timeline's
 * day/group machinery (and without requiring an `effective_at`, which
 * `buildTimeline` needs but a proposal draft may lack). The proposal inbox
 * renders each draft's extracted fact through this so a pending proposal reads
 * the same way the approved event will once it lands on the spine. */
export function describeEvent(
  event: Ev,
  dictionary: Map<string, string> = new Map(),
): { label: string; value: string; hint?: string } {
  return describeEvents([event], dictionary)
}

/** The same for entries of one category and moment: a blood pressure reads as
 * one reading, not two. */
export function describeEvents(
  events: Ev[],
  dictionary: Map<string, string> = new Map(),
): { label: string; value: string; hint?: string } {
  const nameIndex = buildCodeNameIndex(events.map((event) => ({ event }) as StoredEvent))
  const { label, value, hint } = formatGroup(categorize(events[0]), events, nameIndex, dictionary)
  return { label, value, hint }
}

/** Which categories have any data — drives the filter chip row. */
export function categoriesPresent(events: StoredEvent[]): Category[] {
  const present = new Set<Category>()
  for (const { event } of events) {
    if (event.effective_at) present.add(categorize(event))
  }
  return [...present]
}
