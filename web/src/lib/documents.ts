// Captured documents and the owner's description of each: what it is, who it is
// from and the date on it. A description is a `doc:` curation record on every
// page's event, so the signed page is never touched. Storage and the pure shapes
// the Documents screens draw from; providers.ts has the names.
import {
  allCurationByPrefix,
  isCalendarDate,
  signerFor,
  writeCuration,
  type CurationRecord,
  type CurationSigner,
} from './curation'
import type { StoredEvent } from './events'
import {
  providersInUse,
  shownName,
  storedName,
  visitProvider,
  type ProviderInUse,
  type ProviderKind,
  type ProviderNames,
} from './providers'
import { buildTimeline, UNTITLED_RECORD, type AttachmentRef, type TimelineDay } from './timeline'

export const DOCUMENT_TYPES = ['prescription', 'lab_report', 'imaging', 'discharge_summary', 'bill', 'other'] as const
export type DocumentType = (typeof DOCUMENT_TYPES)[number]

export const DOCUMENT_TYPE_LABELS: Record<DocumentType, string> = {
  prescription: 'Prescription',
  lab_report: 'Lab report',
  imaging: 'Imaging',
  discharge_summary: 'Discharge summary',
  bill: 'Bill',
  other: 'Other',
}

export interface Description {
  type?: DocumentType
  /** As typed; `shownName` gives what to show. */
  provider?: string
  /** The date on the document, `YYYY-MM-DD`. */
  date?: string
}

/** Shape-check on read. The fields stand on their own, so one that cannot be
 * read is dropped and the rest kept. `undefined` when nothing is left, which is
 * also how a cleared description reads. */
export function normalizeDescription(value: unknown): Description | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const v = value as Record<string, unknown>
  const type = DOCUMENT_TYPES.find((t) => t === v.type)
  const provider = typeof v.provider === 'string' ? v.provider.trim() : ''
  const date = typeof v.date === 'string' && isCalendarDate(v.date) ? v.date : ''
  if (!type && !provider && !date) return undefined
  return { ...(type && { type }), ...(provider && { provider }), ...(date && { date }) }
}

/** Page event id -> description, cleared and malformed ones dropped. */
export function descriptionMapFrom(records: CurationRecord[]): Map<string, Description> {
  const map = new Map<string, Description>()
  for (const r of records) {
    if (!r.key.startsWith('doc:')) continue
    const description = normalizeDescription(r.value)
    if (description) map.set(r.key.slice('doc:'.length), description)
  }
  return map
}

export async function allDescriptions(): Promise<Map<string, Description>> {
  return descriptionMapFrom(await allCurationByPrefix('doc:'))
}

/** One clock for every page, so that two devices describing a document at once
 * agree on all of it rather than page by page. An empty description clears it. */
export async function writeDescription(
  pageIds: string[],
  description: Description,
  sign: CurationSigner,
): Promise<void> {
  const value = normalizeDescription(description) ?? {}
  const at = Date.now()
  for (const id of pageIds) await writeCuration(`doc:${id}`, value, sign, at)
}

export async function setDescription(pageIds: string[], description: Description): Promise<void> {
  const { session } = await import('./session.svelte')
  if (!session.identity) throw new Error('Session is locked — cannot write curation.')
  await writeDescription(pageIds, description, signerFor(session.identity))
}

export const isPage = (event: StoredEvent['event']): boolean => !!event.value && 'attachment' in event.value

export interface CapturedDocument {
  /** The first page's event id. */
  id: string
  pageIds: string[]
  /** Every event of the capture, its caption included. */
  eventIds: string[]
  pages: AttachmentRef[]
  caption: string
  capturedAt: string
  description?: Description
}

function described(eventIds: string[], descriptions: ReadonlyMap<string, Description>): Description | undefined {
  return eventIds.map((id) => descriptions.get(id)).find((d) => d !== undefined)
}

/** The owner's captured documents, newest capture first. A capture is what the
 * timeline shows as one row. */
export function capturedDocuments(
  events: StoredEvent[],
  descriptions: ReadonlyMap<string, Description>,
  hiddenIds: ReadonlySet<string>,
): CapturedDocument[] {
  const byId = new Map(events.map(({ event }) => [event.id, event]))
  return buildTimeline(events, 'note')
    .flatMap((day) => day.entries)
    .filter((e) => e.attachments && !e.eventIds.some((id) => hiddenIds.has(id)))
    .map((e) => {
      const pageIds = e.eventIds.filter((id) => isPage(byId.get(id)!)).sort()
      return {
        id: pageIds[0],
        pageIds,
        eventIds: e.eventIds,
        pages: e.attachments!,
        caption: pageIds.length < e.eventIds.length ? e.label : '',
        capturedAt: e.effective_at,
        description: described(pageIds, descriptions),
      }
    })
}

/** When to log a capture made at `at`. Entries are timed to the minute and the
 * same time makes one document, so a second capture in a minute takes the next
 * free second of it: its description must not land on the first. */
export function captureTime(at: string, events: StoredEvent[]): string {
  const taken = new Set(events.flatMap(({ event }) => (isPage(event) ? [event.effective_at] : [])))
  for (let s = Number(at.slice(17, 19)); s < 60; s++) {
    const time = `${at.slice(0, 17)}${String(s).padStart(2, '0')}${at.slice(19)}`
    if (!taken.has(time)) return time
  }
  return at
}

/** The one list of providers, over the documents and visits not hidden. */
export function providerList(
  documents: CapturedDocument[],
  events: StoredEvent[],
  hiddenIds: ReadonlySet<string>,
  names: ProviderNames,
): ProviderInUse[] {
  return providersInUse(
    names,
    documents.flatMap((d) => d.description?.provider ?? []),
    events.flatMap(({ event }) => (hiddenIds.has(event.id) ? [] : (visitProvider(event) ?? []))),
  )
}

// --- in words ---

/** "Other" says nothing on its own, so such a document goes by what it is. */
export function documentTitle(description: Description | undefined): string {
  const type = description?.type
  return type && type !== 'other' ? DOCUMENT_TYPE_LABELS[type] : UNTITLED_RECORD
}

export function documentDate(date: string): string {
  const local = new Date(`${date}T00:00:00`)
  return local.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

/** Who it is from and the date on it. */
export function descriptionText(description: Description, names: ProviderNames): string {
  const { provider, date } = description
  return [provider && shownName(names, provider), date && `Dated ${documentDate(date)}`].filter(Boolean).join(' · ')
}

export function pagesText(pages: AttachmentRef[]): string {
  const n = pages.length
  if (pages.every((p) => p.mime === 'application/pdf')) return n === 1 ? 'PDF' : `${n} PDFs`
  if (pages.every((p) => p.mime.startsWith('image/'))) return n === 1 ? '1 page' : `${n} pages`
  return `${n} items`
}

/** A described page's whole description, by event id, for search. */
export function describedPages(descriptions: ReadonlyMap<string, Description>, names: ProviderNames): Map<string, string> {
  return new Map(
    [...descriptions].map(([id, d]) => [id, [documentTitle(d), descriptionText(d, names)].filter(Boolean).join(' · ')]),
  )
}

/** The timeline with each described document saying so. Its place does not
 * change: that is when it was captured. */
export function describeTimeline(
  days: TimelineDay[],
  descriptions: ReadonlyMap<string, Description>,
  names: ProviderNames,
): TimelineDay[] {
  if (descriptions.size === 0) return days
  return days.map((day) => ({
    ...day,
    entries: day.entries.map((entry) => {
      const description = entry.attachments && described(entry.eventIds, descriptions)
      if (!description) return entry
      const title = documentTitle(description)
      const captioned = entry.label !== UNTITLED_RECORD
      const type = captioned && title !== UNTITLED_RECORD ? title : ''
      const value = [type, descriptionText(description, names)].filter(Boolean).join(' · ')
      return { ...entry, label: captioned ? entry.label : title, value }
    }),
  }))
}

// --- the form ---

/** The describe form. `kind` is asked only for a provider that has none. */
export interface DescriptionForm {
  type: DocumentType | ''
  provider: string
  date: string
  kind: ProviderKind | ''
}

export function descriptionForm(description: Description | undefined, names: ProviderNames): DescriptionForm {
  const { type = '', provider = '', date = '' } = description ?? {}
  return { type, provider: shownName(names, provider), date, kind: '' }
}

/** What a form would store; undefined for one left blank. */
export function readDescriptionForm(form: DescriptionForm, names: ProviderNames): Description | undefined {
  return normalizeDescription({ type: form.type, provider: storedName(names, form.provider), date: form.date })
}
