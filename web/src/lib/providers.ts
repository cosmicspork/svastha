// The doctors, hospitals, labs and pharmacies the owner has named. A provider is
// a name as typed, on a document (documents.ts) or in a visit's signed text. A
// `provider:` record says what to show for one typed name, so a rename reaches a
// visit that cannot be edited. Two providers with the same name are one.
import { allCurationByPrefix, lwwMerge, setCuration, type CurationRecord } from './curation'
import type { StoredEvent } from './events'

export const PROVIDER_KINDS = ['doctor', 'hospital', 'lab', 'pharmacy'] as const
export type ProviderKind = (typeof PROVIDER_KINDS)[number]

export const PROVIDER_KIND_LABELS: Record<ProviderKind, string> = {
  doctor: 'Doctor',
  hospital: 'Hospital',
  lab: 'Lab',
  pharmacy: 'Pharmacy',
}

export const PROVIDER_NAME_MAX = 120

export interface ProviderRecord {
  /** The name as typed: what this record is about. */
  name: string
  /** What to show in its place. */
  display?: string
  kind?: ProviderKind
}

const trimmed = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** Shape-check on read. A record with no name is about nothing; any other field
 * that cannot be read is dropped on its own. */
export function normalizeProvider(value: unknown): ProviderRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const v = value as Record<string, unknown>
  const name = trimmed(v.name)
  if (!name) return undefined
  const display = trimmed(v.display)
  const kind = PROVIDER_KINDS.find((k) => k === v.kind)
  return { name, ...(display && { display }), ...(kind && { kind }) }
}

/** Typed name -> the record that decides how it shows. */
export type ProviderNames = ReadonlyMap<string, { value: ProviderRecord; record: CurationRecord }>

/** Two records can be about one name, when two devices each rename it before
 * they sync. The later one wins; {@link lwwMerge} compares a single key, so a
 * tie between two keys by one author is settled on the key. */
export function providerNamesFrom<R extends CurationRecord>(
  records: R[],
): Map<string, { value: ProviderRecord; record: R }> {
  const names = new Map<string, { value: ProviderRecord; record: R }>()
  const sorted = records
    .filter((r) => r.key.startsWith('provider:'))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  for (const record of sorted) {
    const value = normalizeProvider(record.value)
    if (!value) continue
    const held = names.get(value.name)
    if (!held || lwwMerge(held.record, record) === record) names.set(value.name, { value, record })
  }
  return names
}

export async function allProviderNames(): Promise<ProviderNames> {
  return providerNamesFrom(await allCurationByPrefix('provider:'))
}

export function shownName(names: ProviderNames, typed: string): string {
  return names.get(typed)?.value.display ?? typed
}

/** The name to store so that it shows as `input`. A name renamed away shows as
 * something else, so when another provider now goes by it, that one's is used. */
export function storedName(names: ProviderNames, input: string): string {
  const name = input.trim()
  if (shownName(names, name) === name) return name
  return [...names.keys()].find((typed) => shownName(names, typed) === name) ?? name
}

// --- visits ---

/** What `encounterDraft` puts between the provider and the reason. */
const REASON = ' — '

function splitVisit(text: string): [provider: string, rest: string] {
  const at = text.indexOf(REASON)
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at)]
}

/** The provider named in a visit logged on the visit form, or null. An imported
 * or extracted visit's text is whatever its source wrote, so it names nobody. */
export function visitProvider(event: StoredEvent['event']): string | null {
  if (event.kind !== 'encounter' || event.code || event.provenance.source !== 'self') return null
  if (!event.value || !('text' in event.value)) return null
  return splitVisit(event.value.text)[0].trim() || null
}

/** What followed the provider in a visit that {@link visitProvider} reads. */
export function visitReason(event: StoredEvent['event']): string {
  if (visitProvider(event) === null) return ''
  return splitVisit((event.value as { text: string }).text)[1].slice(REASON.length).trim()
}

/** {@link storedName} for the provider box of the visit form, which a recent
 * visit fills with its reason attached. */
export function storedVisitText(names: ProviderNames, input: string): string {
  const [provider, rest] = splitVisit(input.trim())
  return storedName(names, provider) + rest
}

export const shownVisitText = (names: ProviderNames, text: string): string => {
  const [provider, rest] = splitVisit(text)
  return shownName(names, provider.trim()) + rest
}

/** The same events with each visit's provider as it should show. For display
 * only: a changed copy no longer matches its id or signature. */
export function withShownProviders(events: StoredEvent[], names: ProviderNames): StoredEvent[] {
  if (names.size === 0) return events
  return events.map((stored) => {
    const typed = visitProvider(stored.event)
    if (typed === null || shownName(names, typed) === typed) return stored
    const { text } = stored.event.value as { text: string }
    return { ...stored, event: { ...stored.event, value: { text: shownVisitText(names, text) } } }
  })
}

// --- the list ---

export interface ProviderInUse {
  /** As shown. */
  name: string
  kind: ProviderKind | undefined
  documents: number
  visits: number
}

/** Every provider named on a document or a visit, by shown name. Takes the typed
 * names, one for each document and each visit. */
export function providersInUse(names: ProviderNames, documents: string[], visits: string[]): ProviderInUse[] {
  const found = new Map<string, ProviderInUse>()
  const count = (typed: string, what: 'documents' | 'visits') => {
    const name = shownName(names, typed)
    const entry = found.get(name) ?? { name, kind: kindOf(names, name), documents: 0, visits: 0 }
    entry[what] += 1
    found.set(name, entry)
  }
  for (const typed of documents) count(typed, 'documents')
  for (const typed of visits) count(typed, 'visits')
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** The kind set last among the names that show as this one. */
export function kindOf(names: ProviderNames, shown: string): ProviderKind | undefined {
  let last: CurationRecord | undefined
  let kind: ProviderKind | undefined
  for (const { value, record } of names.values()) {
    if (!value.kind || (value.display ?? value.name) !== shown) continue
    if (last && lwwMerge(last, record) !== record) continue
    last = record
    kind = value.kind
  }
  return kind
}

/** What to write so that the provider shown as `shown` reads as `to`: one record
 * for each name typed for it, because merged providers keep their own. `id` is
 * null for a name with no record yet. */
export function renameRecords(
  names: ProviderNames,
  inUse: string[],
  shown: string,
  to: ProviderRecord,
): { id: string | null; value: ProviderRecord }[] {
  const target = normalizeProvider(to)
  if (!target) return []
  const typed = [...new Set([...names.keys(), ...inUse])].filter((n) => shownName(names, n) === shown)
  return typed.flatMap((name) => {
    const held = names.get(name)
    const value: ProviderRecord = {
      name,
      ...(target.name !== name && { display: target.name }),
      ...(target.kind && { kind: target.kind }),
    }
    const before = held?.value ?? { name }
    if (shownName(names, name) === target.name && before.kind === value.kind) return []
    return [{ id: held ? held.record.key.slice('provider:'.length) : null, value }]
  })
}

/** The key is random because the relay sees a plain hash of it, and could test
 * that against a list of doctors' names. */
export async function renameProvider(
  names: ProviderNames,
  inUse: string[],
  shown: string,
  to: ProviderRecord,
): Promise<void> {
  for (const { id, value } of renameRecords(names, inUse, shown, to)) {
    await setCuration(`provider:${id ?? crypto.randomUUID()}`, value)
  }
}

const KIND_TITLES: [ProviderKind, string][] = [
  ['doctor', 'Doctors'],
  ['hospital', 'Hospitals'],
  ['lab', 'Labs'],
  ['pharmacy', 'Pharmacies'],
]

/** The providers whose name holds `query`, a group for each kind there is. */
export function groupProviders(
  providers: ProviderInUse[],
  query: string,
): { title: string; providers: ProviderInUse[] }[] {
  const wanted = query.trim().toLowerCase()
  const found = providers.filter((p) => p.name.toLowerCase().includes(wanted))
  const groups = KIND_TITLES.map(([kind, title]) => ({ title, providers: found.filter((p) => p.kind === kind) }))
  const rest = { title: providers.some((p) => p.kind) ? 'Other providers' : 'Providers', providers: found.filter((p) => !p.kind) }
  return [...groups, rest].filter((g) => g.providers.length > 0)
}

export const providerHref = (name: string): string => `#/documents/from/${encodeURIComponent(name)}`
