// Signing and persistence for quick-log drafts, plus the event queries the
// timeline and recents chips read. Depends on the unlocked session (wasm
// identity) — the pure builders live in ./drafts.ts.
import { get, put, putAll, getAll, getAllFromIndex } from './db'
import { coEvents, OWN } from './co-entries'
import { session } from './session.svelte'
import type { Code } from './codes'
import type { Draft, DraftTemplate, EventKind, EventValue } from './drafts'
import { categorize, type Category } from './category'
import { isTranscript } from './transcripts'

/** The JSON form of core's `SignedEvent`, as stored in the `events` store
 * (keyed on `event.id`). */
export interface StoredEvent {
  event: {
    id: string
    kind: EventKind
    code: Code | null
    effective_at: string | null
    value: EventValue | null
    provenance: { source: string; source_doc: string | null }
    /** Set when the owner approved this from a suggestion or a page read. */
    proposed?: ProposedProvenance
  }
  author: string
  signature: string
}

/** Called after every successful `logEvent` with the freshly stored events.
 * A no-op today, reassigned via `setOnEventsLogged` when sync arrives (push to
 * the relay) — a mutable hook keeps this module from depending on code that
 * doesn't exist yet. */
export let onEventsLogged: (events: StoredEvent[]) => void = () => {}

export function setOnEventsLogged(hook: (events: StoredEvent[]) => void): void {
  onEventsLogged = hook
}

/** Sign each draft with the session identity and store it. Ids are
 * content-addressed, so re-saving an identical draft is an idempotent `put`,
 * not a duplicate. */
export async function logEvent(drafts: Draft[]): Promise<StoredEvent[]> {
  const identity = session.identity
  if (!identity) throw new Error('Session is locked — cannot sign events.')

  const stored: StoredEvent[] = []
  for (const draft of drafts) {
    const content = {
      kind: draft.kind,
      code: draft.code ?? null,
      effective_at: draft.effective_at,
      value: draft.value,
      provenance: { source: 'self', source_doc: null },
    }
    const signed = JSON.parse(identity.sign_event(JSON.stringify(content))) as StoredEvent
    await put('events', signed)
    stored.push(signed)
  }
  onEventsLogged(stored)
  return stored
}

/** The event content the owner signs, minus the derived id — the shape a
 * proposal draft carries and an edit-then-approve produces. `provenance` is
 * the draft's own (the proposer's), preserved on approval. */
export interface ApprovableContent {
  kind: EventKind
  code?: Code | null
  effective_at?: string | null
  value?: EventValue | null
  provenance: { source: string; source_doc: string | null }
}

/** The `proposed` provenance the owner stamps when approving a draft: who
 * proposed it (the envelope `from`) and what the extraction drew from. */
export interface ProposedProvenance {
  by: string
  source_blob?: string
  method?: string
  model?: string
}

/**
 * Sign approved (or edited-then-approved) proposal drafts with the session
 * identity, stamping `proposed` so the owner's signature attests to the
 * proposal provenance. `proposed` is excluded from the content id (see
 * `spec/README.md`, "Proposal provenance"), so an approved fact keeps the same
 * id as the same fact logged directly — approving a duplicate is an idempotent
 * `put`. Stored and pushed exactly like self-logged events: the whole batch is
 * signed first, written in one transaction, and handed to `onEventsLogged`
 * once, so a bulk approval enqueues its `ev-` blobs as a single sync batch.
 */
export async function approveProposedEvents(
  batch: { content: ApprovableContent; proposed: ProposedProvenance }[],
): Promise<StoredEvent[]> {
  const identity = session.identity
  if (!identity) throw new Error('Session is locked — cannot sign events.')
  const stored = batch.map(
    ({ content, proposed }) =>
      JSON.parse(identity.sign_event(JSON.stringify({ ...content, proposed }))) as StoredEvent,
  )
  await putAll('events', stored)
  if (stored.length > 0) onEventsLogged(stored)
  return stored
}

export async function approveProposedEvent(
  content: ApprovableContent,
  proposed: ProposedProvenance,
): Promise<StoredEvent> {
  const [stored] = await approveProposedEvents([{ content, proposed }])
  return stored
}

/** Everything in this record: the owner's own entries, and a co-manager's. */
export async function allEvents(): Promise<StoredEvent[]> {
  const own = await getAll<StoredEvent>('events')
  return [...own, ...(await coEvents(OWN, own))]
}

export async function eventById(id: string): Promise<StoredEvent | undefined> {
  return (await get<StoredEvent>('events', id)) ?? (await allEvents()).find((e) => e.event.id === id)
}

/** Events with `fromIso <= effective_at <= toIso`, via the effective_at index.
 * Undated events have no index entry and are correctly excluded. */
export function eventsBetween(fromIso: string, toIso: string): Promise<StoredEvent[]> {
  return getAllFromIndex<StoredEvent>('events', 'effective_at', IDBKeyRange.bound(fromIso, toIso))
}

/** A human label for a template chip: prefer the code's display, fall back to
 * the text value. */
export function templateLabel(template: DraftTemplate): string {
  if (template.code?.display) return template.code.display
  if (template.value && 'text' in template.value) return template.value.text
  return template.code?.code ?? template.kind
}

function templateKey(t: DraftTemplate): string {
  // Recents dedupe on what a chip would re-log: the code identifies coded
  // entries regardless of the measured value; text entries ARE their value.
  if (t.code) return `${t.kind}|${t.code.system}|${t.code.code}`
  return `${t.kind}|${t.value && 'text' in t.value ? t.value.text.toLowerCase() : JSON.stringify(t.value)}`
}

/** Per-category event counts over the last `days` days: the Log
 * sheet's frequency ordering reads this so it reflects recent habits, not
 * once-off history from months ago. */
export async function categoryLogCounts(days = 90): Promise<Partial<Record<Category, number>>> {
  const events = await allEvents()
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000

  const counts: Partial<Record<Category, number>> = {}
  for (const { event } of events) {
    if (!event.effective_at || new Date(event.effective_at).getTime() < cutoff) continue
    const category = categorize(event)
    counts[category] = (counts[category] ?? 0) + 1
  }
  return counts
}

/** Distinct recently-logged combos in a category, newest first — the source of
 * the recents chips. */
export async function recentDrafts(category: Category, limit: number): Promise<DraftTemplate[]> {
  return recentTemplates(await allEvents(), category, limit)
}

/** The pure half of {@link recentDrafts}. */
export function recentTemplates(events: StoredEvent[], category: Category, limit: number): DraftTemplate[] {
  // A work entry is a job plus its exposures; a coded-template recent would
  // show one job or one hazard on its own and re-log it detached.
  if (category === 'work') return []
  events = [...events].sort((a, b) => (b.event.effective_at ?? '').localeCompare(a.event.effective_at ?? ''))

  const seen = new Set<string>()
  const out: DraftTemplate[] = []
  for (const { event } of events) {
    // The Meds form logs doses, so only doses are its recents: a statement is
    // a standing medication (imported, or added on the Medications page), and
    // offering one here would re-log "I take this" as if it were "I took it".
    // A coded dose with no amount has a null value and is still a recent.
    if (category === 'med' && event.kind !== 'medication_dose') continue
    if ((event.value === null && event.kind !== 'medication_dose') || categorize(event) !== category) continue
    // The words on one page, not something to write again.
    if (isTranscript(event)) continue
    const template: DraftTemplate = {
      kind: event.kind,
      ...(event.code ? { code: event.code } : {}),
      value: event.value,
    }
    const key = templateKey(template)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(template)
    if (out.length >= limit) break
  }
  return out
}
