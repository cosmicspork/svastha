// The meaning index at rest: which rows there are, and dropping them. Apart from
// meaning.ts so that forgetting a record does not load the model code.
import { del, getAllFromIndex, putAll } from './db'

/** The owner key of this device's own vault. */
export const OWN = ''

export interface IndexRow {
  owner: string
  id: string
  /** The model files' revision. Vectors from two models do not compare. */
  revision: string
  /** Hash of the text embedded, so a rename or a new dictionary re-embeds. */
  source: string
  /** One vector per passage, end to end. */
  vectors: Int8Array
}

/** Moves whenever a record is dropped. An indexing run holds the value it
 * started with and stops writing once the two differ, so a run in flight cannot
 * bring back what was just removed. */
const epochs = new Map<string, number>()
let wiped = 0

export const epochOf = (owner: string) => `${wiped}.${epochs.get(owner) ?? 0}`

export function indexRows(owner: string): Promise<IndexRow[]> {
  return getAllFromIndex<IndexRow>('meaning_index', 'by-owner', IDBKeyRange.only(owner))
}

/** Write rows unless the record was dropped since `epoch`. Says whether it did. */
export async function putRows(owner: string, epoch: string, rows: IndexRow[]): Promise<boolean> {
  if (epochOf(owner) !== epoch) return false
  await putAll('meaning_index', rows)
  // A drop that began during that write may have listed the rows before it.
  if (epochOf(owner) === epoch) return true
  await dropRows(owner, rows.map((r) => r.id))
  return false
}

export async function dropRows(owner: string, ids: string[]): Promise<void> {
  for (const id of ids) await del('meaning_index', [owner, id])
}

/** Forget one record's index. */
export async function dropIndex(owner: string): Promise<void> {
  epochs.set(owner, (epochs.get(owner) ?? 0) + 1)
  await dropRows(owner, (await indexRows(owner)).map((r) => r.id))
}

/** Stop every indexing run, for when the whole database is about to go. */
export function abandonIndexing(): void {
  wiped++
}
