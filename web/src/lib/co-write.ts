// Writing into a record this device co-manages. Each entry is signed with this
// identity, kept in `co_entries` so it shows at once, and sent to the owner's
// vault under this identity's own prefix (spec/README.md, "Co-manager entries").
import { get, getAllFromIndex, mutate } from './db'
import { coBlobId, coCuration, coRows, putCo, sha256Hex, type CoKind, type CoRow } from './co-entries'
import { curation_id, type WasmIdentity } from './svastha'
import { bytesToBase64 } from './base64'
import { CATEGORY_META, categorize } from './category'
import { fingerprint } from './exchange'
import { RelayError } from './relay-error'
import { manages, mayLog } from './roles'
import { getShare, ownerCuration, settleShared, sharedEventsFor, sharedKey, sharedWriter, standingAccess, type Share } from './shared'
import type { AttachmentRecord } from './attachments'
import type { SignedCurationRecord } from './curation'
import type { Draft } from './drafts'
import type { StoredEvent } from './events'

const utf8 = new TextEncoder()

/** The share, if its owner still lets this device write into it. */
async function managed(ownerEd: string): Promise<{ share: Share; name: string }> {
  const share = await getShare(ownerEd)
  const name = share?.label || fingerprint(ownerEd)
  if (!share || !manages(standingAccess(share))) throw new Error(`You no longer co-manage ${name}'s record.`)
  return { share, name }
}

/** Sign entries into `ownerEd`'s record. `pages` are the hashes of documents
 * they point at, already in the `attachments` store. */
export async function logFor(
  ownerEd: string,
  identity: WasmIdentity,
  drafts: Draft[],
  pages: string[] = [],
): Promise<StoredEvent[]> {
  const { share, name } = await managed(ownerEd)
  // One form can write into more than one category.
  const outside = drafts.find((d) => !mayLog(standingAccess(share), d))
  if (outside) throw new Error(`${name} does not let you log in ${CATEGORY_META[categorize(outside)].label}.`)

  const writer = identity.ed25519_public_hex
  const row = (kind: CoKind, hash: string): CoRow => ({
    vault: ownerEd,
    id: coBlobId(writer, kind, hash),
    writer,
    kind,
    ref: hash,
    entryId: '',
    counts: false,
    unsent: 1,
  })
  const signed = drafts.map(
    (d) =>
      JSON.parse(
        identity.sign_event(
          JSON.stringify({
            kind: d.kind,
            code: d.code ?? null,
            effective_at: d.effective_at,
            value: d.value,
            provenance: { source: 'self', source_doc: null },
          }),
        ),
      ) as StoredEvent,
  )
  for (const sha256 of pages) await putCo(row('att', sha256))
  for (const e of signed) await putCo({ ...row('ev', e.event.id), entryId: e.event.id, body: e })
  await settleShared(ownerEd)
  void sendCo()
  return signed
}

/** Sign a curation record into `ownerEd`'s record. */
export async function curateFor(
  ownerEd: string,
  identity: WasmIdentity,
  key: string,
  value: unknown,
  now = Date.now(),
): Promise<void> {
  const { share, name } = await managed(ownerEd)
  const held = [...(await ownerCuration(ownerEd, key)), ...(await coCuration(ownerEd, key))]
  // Later than the one it replaces, whose writer's clock may be ahead.
  const updated_at = Math.max(now, ...held.map((r) => r.updated_at + 1))
  const json = identity.sign_curation(JSON.stringify({ key, value, updated_at }))
  const body = JSON.parse(json) as SignedCurationRecord

  // Dynamic for the reason shared.ts gives.
  const { inScope } = await import('./co-access')
  if (!inScope(standingAccess(share)!, body, await sharedEventsFor(ownerEd), await ownerCuration(ownerEd))) {
    throw new Error(`${name} does not let you change this.`)
  }
  const writer = identity.ed25519_public_hex
  await putCo({
    vault: ownerEd,
    id: coBlobId(writer, 'cur', await sha256Hex(utf8.encode(key))),
    writer,
    kind: 'cur',
    ref: key,
    entryId: curation_id(json),
    body,
    counts: false,
    unsent: 1,
  })
  await settleShared(ownerEd)
  void sendCo()
}

let sending: Promise<void> = Promise.resolve()

/** Send what the relay does not have yet. One run at a time, each after the last,
 * so a call made during one still sends what was written just before it. */
export function sendCo(): Promise<void> {
  return (sending = sending.then(sendUnsent).catch((err) => console.warn('sending to a co-managed record:', err)))
}

/** A document before the entry that points at it, and an entry before what is
 * said about it. */
const ORDER: CoKind[] = ['att', 'ev', 'cur']

async function sendUnsent(): Promise<void> {
  const client = sharedWriter()
  if (!client) return
  // One that does not count is out of the role by now, and its owner's app
  // would drop it.
  const rows = (await getAllFromIndex<CoRow>('co_entries', 'by-unsent')).filter((r) => r.counts)
  rows.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
  const refused = new Set<string>()
  for (const row of rows) {
    const share = await getShare(row.vault)
    if (refused.has(row.vault) || !share || !manages(standingAccess(share))) continue
    const plaintext = await plaintextOf(row)
    if (!plaintext) continue
    const sealed = sharedKey(share).seal(plaintext, utf8.encode(row.id))
    try {
      await client.putSharedBlob(row.vault, row.id, sealed)
    } catch (err) {
      if (!(err instanceof RelayError)) throw err // offline: the next pull tries again
      // The role or the grant may have just ended; the next pull will say.
      console.warn(`co- blob ${row.id} refused:`, err)
      refused.add(row.vault)
      continue
    }
    await mutate<CoRow>('co_entries', [row.vault, row.id], (held) => {
      // Not if it was written again meanwhile.
      if (!held || held.entryId !== row.entryId) return undefined
      const { unsent: _, ...sent } = held
      return sent
    })
  }
}

async function plaintextOf(row: CoRow): Promise<Uint8Array | null> {
  if (row.kind !== 'att') return utf8.encode(JSON.stringify(row.body))
  const page = await get<AttachmentRecord>('attachments', row.ref)
  return page ? utf8.encode(JSON.stringify({ mime: page.mime, bytes: bytesToBase64(page.bytes) })) : null
}

/** This identity's own entries in `ownerEd`'s record that have not reached it:
 * those still to be sent, and those the role no longer lets in. */
export async function notArrived(ownerEd: string, me: string): Promise<{ waiting: StoredEvent[]; refused: StoredEvent[] }> {
  const share = await getShare(ownerEd)
  const open = !!share && manages(standingAccess(share))
  const mine = (await coRows(ownerEd)).filter((r) => r.writer === me && r.kind === 'ev' && r.unsent)
  const events = (rows: CoRow[]) => rows.map((r) => r.body as StoredEvent)
  return {
    waiting: events(mine.filter((r) => open && r.counts)),
    refused: events(mine.filter((r) => !open || !r.counts)),
  }
}
