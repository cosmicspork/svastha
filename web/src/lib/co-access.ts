// Which co-manager entries count in a record. One does when its writer is a
// co-manager now and the entry is in a category they have, or when the owner
// listed it while narrowing or ending the role (spec/README.md, "Co-manager
// entries"). Nothing here trusts the date on an entry: its writer chose it.
import { mutate } from './db'
import { accessFrom, currentStatement, manages, type Access, type RoleStatement } from './roles'
import { coRows, type CoRow } from './co-entries'
import { categorize, type Category } from './category'
import { curationKey } from './summary'
import { measureKey } from './measure'
import { targetKeysOf } from './targets'
import { LOG_KINDS } from './log-kinds'
import { VITALS } from './codes'
import type { CurationRecord, SignedCurationRecord } from './curation'
import type { StoredEvent } from './events'

/** What is known of the record the entries are in. */
export interface RecordSoFar {
  owner: string
  /** From that record; only the owner's count. */
  statements: RoleStatement[]
  /** The owner's own. */
  events: StoredEvent[]
  curation: CurationRecord[]
}

/** The namespaces a co-manager may write. Everything else in the overlay is the
 * owner's own setting. */
const BY_EVENT = ['hide:', 'tag:', 'note:', 'label:', 'doc:']
const BY_CONCEPT = ['status:', 'name:', 'regimen:', 'allergy:', 'priority:']

/**
 * The categories a curation record touches, or none when that cannot be told,
 * which puts it outside every role.
 */
function categoriesTouched(record: CurationRecord, events: StoredEvent[], others: CurationRecord[]): Category[] {
  const { key } = record
  const rest = key.slice(key.indexOf(':') + 1)
  const of = (matches: (e: StoredEvent['event']) => boolean) =>
    events.filter(({ event }) => matches(event)).map(({ event }) => categorize(event))
  if (BY_EVENT.some((p) => key.startsWith(p))) return of((e) => e.id === rest)
  if (BY_CONCEPT.some((p) => key.startsWith(p))) return of((e) => curationKey(e) === rest)
  if (key.startsWith('target:')) {
    if (VITALS.some((v) => targetKeysOf(v.key).includes(rest))) return ['vital']
    return of((e) => measureKey(e) === rest)
  }
  if (key.startsWith('reminder:')) {
    // By what it asks for, and by what it asked for before this record: one
    // about Mind is not theirs to turn into one about Vitals, or to delete.
    return [record, ...others.filter((r) => r.key === key)].flatMap((r) => {
      const log = (r.value as { log?: unknown } | null)?.log
      return LOG_KINDS.find((k) => k.kind === log)?.category ?? []
    })
  }
  return []
}

/** Whether a curation record is about what this access covers, and only that. */
export function inScope(
  access: Access,
  record: CurationRecord,
  events: StoredEvent[],
  others: CurationRecord[],
): boolean {
  return covers(access, categoriesTouched(record, events, others))
}

const covers = ({ categories }: Access, touched: Category[]): boolean =>
  touched.length > 0 && touched.every((c) => categories === null || categories.includes(c))

/** The rows that count. */
export function counting(rows: CoRow[], record: RecordSoFar): Set<CoRow> {
  const standing = new Map<string, { access: Access; listed: Set<string> }>()
  for (const writer of new Set(rows.map((r) => r.writer))) {
    const about = record.statements.filter((s) => s.author === record.owner && s.grantee === writer)
    const current = currentStatement(about, record.owner, writer)
    standing.set(writer, {
      // With no statement there is no such role: unlike reading, writing has no
      // grant from before statements to honour.
      access: current ? accessFrom(current) : { role: 'viewer', categories: [], open: false },
      listed: new Set(about.flatMap((s) => s.accepted ?? [])),
    })
  }
  const admitted = (row: CoRow, touched: Category[]): boolean => {
    const { access, listed } = standing.get(row.writer)!
    return listed.has(row.entryId) || (manages(access) && covers(access, touched))
  }

  const out = new Set(rows.filter((r) => r.kind === 'ev' && admitted(r, [categorize((r.body as StoredEvent).event)])))
  const entries = [...out].map((r) => r.body as StoredEvent)
  const events = [...record.events, ...entries]
  for (const row of rows) {
    if (row.kind !== 'cur') continue
    const body = row.body as SignedCurationRecord
    if (admitted(row, categoriesTouched(body, events, record.curation))) out.add(row)
  }
  const pages = new Set(
    entries.map(({ author, event }) =>
      event.value && 'attachment' in event.value ? `${author}|${event.value.attachment.sha256}` : '',
    ),
  )
  for (const row of rows) if (row.kind === 'att' && pages.has(`${row.writer}|${row.ref}`)) out.add(row)
  return out
}

/** Decide again which entries in `vault` count, and keep the answer. */
export async function settleCo(vault: string, record: RecordSoFar): Promise<void> {
  const rows = await coRows(vault)
  if (rows.length === 0) return
  const now = counting(rows, record)
  for (const row of rows) {
    if (row.counts === now.has(row)) continue
    // Not if a later write has replaced it since: that one was not judged here.
    await mutate<CoRow>('co_entries', [row.vault, row.id], (held) =>
      held?.entryId === row.entryId ? { ...held, counts: !row.counts } : undefined,
    )
  }
}
