// What a co-manager wrote, kept apart from what the owner wrote. A co-manager's
// blobs sit under `co-{their key}-…` in the owner's namespace (spec/README.md,
// "Co-manager entries"). Each one is opened and checked here, and stored whether
// or not it counts: `co-access.ts` decides that from the owner's role
// statements, which can arrive after the entry or change later.
//
// The same store holds the entries in this device's own record and in each
// record shared with it, told apart by `vault`.
import { getAllFromIndex, mutate } from './db'
import { curation_id, verify_curation, verify_event } from './svastha'
import { base64ToBytes, bytesToBase64 } from './base64'
import { fromHex, toHex } from './hex'
import type { StoredEvent } from './events'
import type { SignedCurationRecord } from './curation'

/** This device's own record; any other `vault` is the owner's key. */
export const OWN = 'own'

export type CoKind = 'ev' | 'cur' | 'att'

export interface CoRow {
  vault: string
  /** The blob id. */
  id: string
  writer: string
  kind: CoKind
  /** The event id, the curation key, or the document's hash. */
  ref: string
  /** What a closing statement would list it by. Empty for a document, which
   * counts when an entry that counts points at it. */
  entryId: string
  /** Absent for a document, whose bytes are in `attachments`. */
  body?: StoredEvent | SignedCurationRecord
  /** As co-access.ts last decided. */
  counts: boolean
  /** On what this device wrote, until the relay has it. A number because
   * IndexedDB does not index booleans. */
  unsent?: 1
}

const CO_ID = /^co-([0-9a-f]{64})-(ev|cur|att)-([A-Za-z0-9_-]{43})$/

const toBase64Url = (hex: string) =>
  bytesToBase64(fromHex(hex)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** The hash is in base64url because a relay id stops at 128 characters, and an
 * app from before co-managers gives up on a listing with a longer one in it. */
export function coBlobId(writer: string, kind: CoKind, hashHex: string): string {
  return `co-${writer}-${kind}-${toBase64Url(hashHex)}`
}

export function parseCoId(id: string): { writer: string; kind: CoKind; hash: string } | null {
  const m = CO_ID.exec(id)
  if (!m) return null
  const hash = toHex(base64ToBytes(`${m[3].replace(/-/g, '+').replace(/_/g, '/')}=`))
  const parsed = { writer: m[1], kind: m[2] as CoKind, hash }
  // The last character has two bits to spare, so four spellings decode alike.
  return coBlobId(parsed.writer, parsed.kind, hash) === id ? parsed : null
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)))
}

const verifies = (check: (json: string) => boolean, json: string): boolean => {
  try {
    return check(json)
  } catch {
    // A shape from a newer build, or no shape at all.
    return false
  }
}

/**
 * Check an opened blob against its id, or null when it is not what the id says:
 * the writer named there must have signed it, and its content must hash to it.
 * Anyone with the vault key can seal a blob, so the seal says nothing about who.
 */
export async function readCo(
  vault: string,
  id: string,
  plaintext: Uint8Array,
): Promise<{ row: CoRow; attachment?: { mime: string; bytes: Uint8Array } } | null> {
  const parsed = parseCoId(id)
  if (!parsed) return null
  const { writer, kind, hash } = parsed
  const json = new TextDecoder().decode(plaintext)
  try {
    if (kind === 'att') {
      const { mime, bytes: b64 } = JSON.parse(json) as { mime: string; bytes: string }
      const bytes = base64ToBytes(b64)
      if ((await sha256Hex(bytes)) !== hash) return null
      return { row: { vault, id, writer, kind, ref: hash, entryId: '', counts: false }, attachment: { mime, bytes } }
    }
    if (kind === 'ev') {
      if (!verifies(verify_event, json)) return null
      const body = JSON.parse(json) as StoredEvent
      if (body.author !== writer || body.event.id !== hash) return null
      return { row: { vault, id, writer, kind, ref: hash, entryId: hash, body, counts: false } }
    }
    if (!verifies(verify_curation, json)) return null
    const body = JSON.parse(json) as SignedCurationRecord
    if (body.author !== writer || (await sha256Hex(new TextEncoder().encode(body.key))) !== hash) return null
    return { row: { vault, id, writer, kind, ref: body.key, entryId: curation_id(json), body, counts: false } }
  } catch {
    return null
  }
}

const updatedAt = (row: CoRow): number => (row.body as SignedCurationRecord).updated_at

/** Keep a row, unless this device has a later write by the same person under
 * the same key: a relay can serve an old blob again. */
export async function putCo(row: CoRow): Promise<void> {
  await mutate<CoRow>('co_entries', [row.vault, row.id], (held) =>
    held && (held.kind !== 'cur' || updatedAt(held) >= updatedAt(row)) ? undefined : row,
  )
}

export function coRows(vault: string): Promise<CoRow[]> {
  return getAllFromIndex<CoRow>('co_entries', 'by-vault', IDBKeyRange.only(vault))
}

/** The entries by co-managers that count in a record, leaving out any the
 * record already has under the same content id. */
export async function coEvents(vault: string, held: StoredEvent[]): Promise<StoredEvent[]> {
  const seen = new Set(held.map((e) => e.event.id))
  const out: StoredEvent[] = []
  for (const row of await coRows(vault)) {
    if (row.kind !== 'ev' || !row.counts || seen.has(row.ref)) continue
    seen.add(row.ref)
    out.push(row.body as StoredEvent)
  }
  return out
}

/** How far ahead of this clock a record by someone else may be dated. Within it,
 * two people's clocks disagree; past it, a date would win over every later edit. */
export const CLOCK_SLACK_MS = 5 * 60 * 1000

export async function coCuration(vault: string, key?: string, now = Date.now()): Promise<SignedCurationRecord[]> {
  const rows =
    key === undefined
      ? await coRows(vault)
      : await getAllFromIndex<CoRow>('co_entries', 'by-ref', IDBKeyRange.only([vault, 'cur', key]))
  return rows
    .filter((r) => r.kind === 'cur' && r.counts && updatedAt(r) <= now + CLOCK_SLACK_MS)
    .map((r) => r.body as SignedCurationRecord)
}
