// Spousal / caregiver / node sharing: accepted shares, the read-only event cache
// pulled from each, and the mailbox invite flow that creates them. Kept separate
// from sync.ts (which owns *this* device's own event log) because a share is a
// different trust boundary — read-only, someone else's vault keyring, someone
// else's signing identity — even though the wire mechanics (list, diff, fetch,
// open) are the same shape. See docs/ARCHITECTURE.md, "Vaults and grants".
//
// Like sync.ts, this module avoids importing session.svelte.ts's rune-based
// runtime directly: the relay/mailbox client and the identity are passed in
// explicitly via `configureSharing`, wired from vault.ts (which already holds the
// session) rather than read from it here.
import { get, put, del, mutate, getAll, getAllFromIndex } from './db'
import { accessFrom, admits, currentStatement, manages, type Access, type RoleStatement } from './roles'
import { verify_curation, verify_event, verify_role, WasmKeyring } from './svastha'
import type { WasmIdentity } from './svastha'
import { KeyringBlobKey, mergeWrappedKeyrings, keyringUnwrapsTo } from './keyring'
import { fromHex } from './hex'
import { base64ToBytes } from './base64'
import { dropIndex } from './meaning-store'
import { writable } from 'svelte/store'
import type { StoredEvent } from './events'
import type { SignedCurationRecord } from './curation'
import type { ConditionalBlob } from './relay'
import { BATCH_PULL_THRESHOLD, type BlobBodyPage } from './blob-batch'
import { coEvents, coRows, parseCoId, putCo, readCo, type CoRow } from './co-entries'

/** Local lowercase-hex SHA-256, duplicated (like sync.ts's own) to keep this
 * module free of an import cycle. Used to check a pulled `att-` blob's bytes
 * against the content hash its blob id claims. */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** The relay surface sharing needs — narrower than `RelayClient` so tests can
 * supply an in-memory fake, same reasoning as sync.ts's `BlobClient`. */
export interface SharingClient {
  listShared(): Promise<string[]>
  listSharedBlobs(ownerHex: string): Promise<string[] | null>
  getSharedBlob(ownerHex: string, id: string): Promise<Uint8Array | null>
  listMailbox(): Promise<{ id: string; from: string }[]>
  getMailbox(id: string): Promise<{ blob: Uint8Array; from: string } | null>
  deleteMailbox(id: string): Promise<boolean>
}

/** The optional batched-listing surface (`?include=body`), mirroring sync.ts's
 * own `BatchListClient`. Kept out of `SharingClient` on purpose: widening that
 * interface would force every in-memory test fake to grow a method it has no
 * use for, so this is probed for instead and the per-blob path stands in when
 * it is absent. */
interface BatchSharedListClient {
  listSharedBlobsWithBodies(
    ownerHex: string,
    cursor: string | null,
    limit?: number,
  ): Promise<BlobBodyPage | null>
}

function supportsBatchSharedList(
  client: SharingClient,
): client is SharingClient & BatchSharedListClient {
  return typeof (client as Partial<BatchSharedListClient>).listSharedBlobsWithBodies === 'function'
}

/** What co-managing a record needs beyond reading it. Probed for like the batched
 * listing, and for the same reason. */
export interface SharedWriteClient {
  putSharedBlob(ownerHex: string, id: string, blob: Uint8Array): Promise<void>
}
interface ConditionalSharedClient {
  getSharedBlobConditional(ownerHex: string, id: string, ifNoneMatch: string | null): Promise<ConditionalBlob>
}

/** The client, where it can write into someone else's record. */
export function sharedWriter(): SharedWriteClient | null {
  const client = sharingClient as Partial<SharedWriteClient> | null
  return typeof client?.putSharedBlob === 'function' ? (client as SharedWriteClient) : null
}

/** Opens and seals under a vault keyring; `KeyringBlobKey` satisfies this. */
export interface ShareKey {
  seal(plaintext: Uint8Array, aad: Uint8Array): Uint8Array
  open(sealed: Uint8Array, aad: Uint8Array): Uint8Array
}

/** One accepted share: someone else's vault, read-only. */
export interface Share {
  ownerEd: string
  ownerX: string
  label: string
  /** The owner's vault **keyring** re-wrapped to us (a legacy bare wrapped key
   * still reads as a genesis ring). A re-keying `key_handoff` after the owner
   * rotates is merged into this by union (see `handleIncomingKeyHandoff`), so it
   * always opens every epoch the owner has handed us. */
  wrappedKeyHex: string
  hue: 'a' | 'b'
  acceptedAt: string
  /** Set once a pull finds the grant gone (`listSharedBlobs` 404s) — cleared
   * again if a later pull succeeds. The record and its cached events are kept
   * either way; only the UI (person screen, record switcher) reads this to say
   * "no longer shared with you" instead of silently going stale. */
  stale?: boolean
  /** What the owner's statement in force gives us, as of the last pull. Absent
   * on a share from before roles: a viewer of everything. */
  access?: Access
  /** The id of that statement, to notice when another replaces it. */
  roleId?: string
  /** Ids of entries outside our categories. They are opened once to find that
   * out and never stored, so this is what keeps each pull from fetching them
   * again. */
  leftOut?: string[]
}

/** One event pulled from a share, keyed `[ownerEd, id]` in `shared_events` —
 * an id is only unique within one owner's log. */
interface SharedEventRow {
  ownerEd: string
  id: string
  event: StoredEvent
}

/** What the owner still gives us. Nothing once the grant is gone: the statement
 * that closed the role went with it, so the last one read here still says open. */
export function standingAccess(share: Share): Access | undefined {
  return share.stale ? undefined : share.access
}

export function listShares(): Promise<Share[]> {
  return getAll<Share>('shares')
}

export function getShare(ownerEd: string): Promise<Share | undefined> {
  return get<Share>('shares', ownerEd)
}

export function putShare(share: Share): Promise<void> {
  return put('shares', share)
}

/** Forget a share on this device only. Does not touch the relay grant — the
 * owner revokes that from their own Share screen; this just stops this
 * device from showing or pulling it. */
export async function removeShare(ownerEd: string): Promise<void> {
  await del('shares', ownerEd)
  await dropIndex(ownerEd)
  openKeys.delete(ownerEd)
}

/** What this device holds of someone's record: their own entries and a
 * co-manager's (callers sort/group as needed — same contract as `events.ts`'s
 * `allEvents`). */
export async function sharedEventsFor(ownerEd: string): Promise<StoredEvent[]> {
  const own = await ownerEventsFor(ownerEd)
  return [...own, ...(await coEvents(ownerEd, own))]
}

/** Their own entries alone. */
export async function ownerEventsFor(ownerEd: string): Promise<StoredEvent[]> {
  const rows = await getAllFromIndex<SharedEventRow>(
    'shared_events',
    'by-owner',
    IDBKeyRange.only(ownerEd),
  )
  return rows.map((r) => r.event)
}

/** Something last fetched from a mutable id in someone's record: a curation record
 * of theirs, or only the mark that an id holds nothing for us. Co-managers' own
 * records are in `co_entries`, with just the mark here. */
interface SharedCurationRow {
  ownerEd: string
  id: string
  etag?: string
  /** False for one outside the role, or about an entry not seen yet. */
  kept: boolean
  record?: SignedCurationRecord
}

/** The owner's own curation, all of it or under one key. Empty unless this device
 * co-manages the record: no one else is sent any. */
export async function ownerCuration(ownerEd: string, key?: string): Promise<SignedCurationRecord[]> {
  const rows = await (key === undefined
    ? getAllFromIndex<SharedCurationRow>('shared_curation', 'by-owner', IDBKeyRange.only(ownerEd))
    : getAllFromIndex<SharedCurationRow>('shared_curation', 'by-key', IDBKeyRange.only([ownerEd, key])))
  return rows.flatMap((r) => r.record ?? [])
}

// --- wiring ---

let sharingClient: SharingClient | null = null
let identity: WasmIdentity | null = null

/** Cached per-owner keyring open-keys, one keyring parse per share per session
 * rather than per pull. Invalidated when a re-keying handoff merges a new epoch
 * in (see `handleIncomingKeyHandoff`) and cleared on `teardownSharing`. */
const openKeys = new Map<string, ShareKey>()

export function configureSharing(client: SharingClient, id: WasmIdentity): void {
  sharingClient = client
  identity = id
}

export function teardownSharing(): void {
  sharingClient = null
  identity = null
  openKeys.clear()
  pendingInvites.set([])
}

/** Build (and cache) the keyring open-key for a share: the owner's keyring
 * re-wrapped to us, opened with our own identity. */
export function sharedKey(share: Share): ShareKey {
  let key = openKeys.get(share.ownerEd)
  if (!key) {
    key = new KeyringBlobKey(WasmKeyring.from_bytes(fromHex(share.wrappedKeyHex)), identity!)
    openKeys.set(share.ownerEd, key)
  }
  return key
}

// --- mailbox invites ---

/** A `key_handoff` (or grandfathered bare-key) mailbox item, verified but not yet
 * accepted or declined. Lives only in memory — nothing is written locally until
 * the user decides. */
export interface PendingInvite {
  mailboxId: string
  fromEd: string
  fromX: string
  label: string
  wrappedKeyHex: string
}

export const pendingInvites = writable<PendingInvite[]>([])

// The mailbox scan that surfaces these invites lives in mailbox.ts (the one
// mailbox-consumption layer): it verifies each item, routes a key_handoff or a
// grandfathered bare wrapped-key deposit through `handleIncomingKeyHandoff`
// below, and sets `pendingInvites` wholesale. This module keeps the invite
// *state*, the accept/decline actions, and the merge-or-invite decision, since a
// household share has its own trust boundary and lifecycle (`putShare`,
// `pullShared`) distinct from the envelope plumbing.

/** The outcome the mailbox layer acts on for one incoming key handoff. */
export type KeyHandoffOutcome = 'invite' | 'merged' | 'drop'

export interface KeyHandoffInfo {
  fromEd: string
  fromX: string
  label: string
  wrappedHex: string
  itemId: string
}

/**
 * Decide what to do with an incoming, already-verified `key_handoff` (or a
 * grandfathered bare-key deposit):
 *
 * - **From our own identity** → `drop`. Same-identity key material propagates to
 *   the owner's other devices through the `vault.key` reconcile (vault.ts), not
 *   as a share invite; surfacing it would read as "you shared with yourself".
 * - **Does not unwrap to us** → `drop` (sealed to someone else, or corrupt).
 * - **A share from this owner already exists** → `merged`: this is a re-keying
 *   after the owner rotated. Merge the new wrapped keyring into the existing one
 *   by union of epochs (every epoch key kept), update the share silently, and
 *   invalidate the cached open-key. No duplicate invite.
 * - **Otherwise** → `invite`: a fresh share the user must accept/decline.
 */
export async function handleIncomingKeyHandoff(info: KeyHandoffInfo): Promise<KeyHandoffOutcome> {
  if (!identity) return 'drop'
  if (info.fromEd === identity.ed25519_public_hex) return 'drop'
  if (!keyringUnwrapsTo(info.wrappedHex, identity)) return 'drop'

  const existing = await getShare(info.fromEd)
  if (existing) {
    const merged = mergeWrappedKeyrings(existing.wrappedKeyHex, info.wrappedHex)
    await putShare({ ...existing, wrappedKeyHex: merged, stale: false })
    openKeys.delete(info.fromEd)
    return 'merged'
  }
  return 'invite'
}

export async function acceptInvite(invite: PendingInvite, hue: 'a' | 'b'): Promise<void> {
  await putShare({
    ownerEd: invite.fromEd,
    ownerX: invite.fromX,
    label: invite.label,
    wrappedKeyHex: invite.wrappedKeyHex,
    hue,
    acceptedAt: new Date().toISOString(),
  })
  await sharingClient?.deleteMailbox(invite.mailboxId)
  pendingInvites.update((all) => all.filter((i) => i.mailboxId !== invite.mailboxId))
  await pullShared()
}

/** Decline: forget the mailbox item only — nothing is ever stored locally. */
export async function declineInvite(invite: PendingInvite): Promise<void> {
  await sharingClient?.deleteMailbox(invite.mailboxId)
  pendingInvites.update((all) => all.filter((i) => i.mailboxId !== invite.mailboxId))
}

// --- shared pull ---

/** AAD binding, identical in shape to sync.ts's own: the blob id itself. The
 * keyring open-key adds the epoch marker internally when a blob was sealed under a
 * rotated epoch, so a pre- and post-rotation blob both open. */
function aad(blobId: string): Uint8Array {
  return new TextEncoder().encode(blobId)
}

/**
 * Verify and store one sealed blob from a share — the single open/verify/store
 * path behind both the per-blob fetch loop and the batched walk below. Throws
 * on any integrity failure (content-hash mismatch, bad signature, embedded-id
 * mismatch, an author who is not the vault owner), which aborts the current
 * share's pull exactly as these checks did inline. A prefix outside
 * `att-`/`ev-` is a no-op.
 *
 * The cheap "already have it" checks stay at the call sites, where they can
 * skip the fetch (or drop the frame) before any of this work starts.
 */
async function applySharedSealed(
  share: Share,
  known: Set<string>,
  leftOut: Set<string>,
  blobId: string,
  sealed: Uint8Array,
): Promise<void> {
  // Captured paper records: mirror the owner's `att-` blobs into the same
  // content-addressed `attachments` store the owner's own device uses, so the
  // read-only spine's viewer loads them the same way (see Spine.svelte). A
  // household share carries the owner's keyring, so these open under the same
  // epoch their events do. Content-addressed, so once-and-done.
  if (blobId.startsWith('att-')) {
    const sha256 = blobId.slice('att-'.length)
    const { mime, bytes: b64 } = JSON.parse(
      new TextDecoder().decode(sharedKey(share).open(sealed, aad(blobId))),
    ) as { mime: string; bytes: string }
    const bytes = base64ToBytes(b64)
    if ((await sha256Hex(bytes)) !== sha256) {
      throw new Error(`shared blob ${blobId}: content hash does not match the blob id`)
    }
    await put('attachments', { sha256, mime, size: bytes.length, bytes, capturedAt: new Date().toISOString() })
    return
  }
  if (blobId.startsWith('co-')) {
    const read = await readCo(share.ownerEd, blobId, sharedKey(share).open(sealed, aad(blobId)))
    if (!read) throw new Error(`shared blob ${blobId}: not what its id says`)
    const { row, attachment } = read
    if (row.kind === 'ev' && share.access && !admits(share.access, (row.body as StoredEvent).event)) {
      leftOut.add(blobId)
      return
    }
    if (attachment) {
      const { mime, bytes } = attachment
      await put('attachments', { sha256: row.ref, mime, size: bytes.length, bytes, capturedAt: new Date().toISOString() })
    }
    await putCo(row)
    known.add(blobId)
    return
  }
  if (!blobId.startsWith('ev-')) return

  const eventId = blobId.slice('ev-'.length)
  const plaintext = sharedKey(share).open(sealed, aad(blobId))
  const json = new TextDecoder().decode(plaintext)
  if (!verify_event(json)) throw new Error(`shared blob ${blobId}: signature does not verify`)
  const signed = JSON.parse(json) as StoredEvent
  if (signed.event.id !== eventId) throw new Error(`shared blob ${blobId}: embedded id mismatch`)
  if (signed.author !== share.ownerEd) {
    throw new Error(`shared blob ${blobId}: author is not the vault owner`)
  }
  if (share.access && !admits(share.access, signed.event)) {
    leftOut.add(eventId)
    return
  }
  await put('shared_events', { ownerEd: share.ownerEd, id: eventId, event: signed })
  // Keep the caller's diff set true for the rest of this pull, so an id seen
  // twice (a relay listing a duplicate, or a re-walked page) isn't reopened.
  known.add(eventId)
}

/**
 * Apply one blob, or skip it and keep going. A blob this build can't apply —
 * an event shape from a newer contract version that `verify_event` can't
 * decode, a forged signature, a foreign author — is never stored, so it is
 * retried on the next pull, exactly as the own-vault pull treats a bad frame.
 * Letting it throw instead would abandon every blob listed after it, on every
 * pull, until this build updates.
 */
async function applyOrSkip(
  share: Share,
  known: Set<string>,
  leftOut: Set<string>,
  blobId: string,
  sealed: Uint8Array,
): Promise<void> {
  try {
    await applySharedSealed(share, known, leftOut, blobId, sealed)
  } catch (err) {
    console.warn(`shared blob ${blobId} from ${share.ownerEd} skipped:`, err)
  }
}

/**
 * Batched walk of one share's blobs (`?include=body`), applying each frame as
 * it streams. Returns `false` when the relay doesn't support batching, so the
 * caller falls back to its per-blob loop; `true` when this share is finished
 * for this pull — either the walk completed, or the grant vanished mid-walk
 * and the share was marked stale, as a null listing does.
 *
 * A frame that fails to apply is skipped (see {@link applyOrSkip}); only a
 * listing or transport failure reaches `pullShared`'s per-share catch.
 */
async function batchPullShare(
  client: SharingClient & BatchSharedListClient,
  share: Share,
  known: Set<string>,
  leftOut: Set<string>,
): Promise<boolean> {
  let cursor: string | null = null
  for (;;) {
    const page = await client.listSharedBlobsWithBodies(share.ownerEd, cursor)
    if (page === null) {
      // Revoked between the listing and now.
      await patchShare(share.ownerEd, { stale: true })
      return true
    }
    if (page.kind === 'unsupported') return false

    for await (const { id, blob } of page.blobs) {
      // The same pre-checks the per-blob loop makes before fetching; here they
      // drop the frame instead, before it is ever opened.
      if (id.startsWith('ev-')) {
        if (known.has(id.slice('ev-'.length)) || leftOut.has(id.slice('ev-'.length))) continue
      } else if (id.startsWith('att-')) {
        // Under a role, only once the entries that point at them are in.
        if (share.access?.categories) continue
        if ((await get('attachments', id.slice('att-'.length))) !== undefined) continue
      } else if (parseCoId(id)?.kind === 'ev') {
        if (known.has(id) || leftOut.has(id)) continue
      } else {
        continue
      }
      await applyOrSkip(share, known, leftOut, id, blob)
    }

    // Same non-advancing-cursor guard as sync.ts's own walk: a buggy relay
    // must not spin this loop forever.
    if (page.next === null || page.next === cursor) return true
    cursor = page.next
  }
}

/** Change some fields of a stored share and leave the rest as they are now: a
 * re-keying handoff can land while a pull is running. */
async function patchShare(ownerEd: string, patch: Partial<Share>): Promise<void> {
  await mutate<Share>('shares', ownerEd, (current) => (current ? { ...current, ...patch } : undefined))
}

interface SharedRoleRow {
  ownerEd: string
  id: string
  statement: RoleStatement
}

const attachmentOf = (e: StoredEvent): string | undefined =>
  e.event.value && 'attachment' in e.event.value ? e.event.value.attachment.sha256 : undefined

/**
 * Bring in the owner's new role statements and return the share as the one in
 * force leaves it, having removed from this device what it no longer covers.
 *
 * This runs before any entry is opened, and a statement that is listed but
 * cannot be fetched or decoded throws, which ends this share's pull: reading on
 * under the previous one could store what the owner has just taken back. One
 * that decodes and does not verify is not the owner's word, so it is skipped.
 */
async function applyRoles(client: SharingClient, share: Share, ids: string[]): Promise<Share> {
  const rows = await getAllFromIndex<SharedRoleRow>('shared_roles', 'by-owner', IDBKeyRange.only(share.ownerEd))
  const have = new Set(rows.map((r) => r.id))
  for (const blobId of ids) {
    const id = blobId.slice('role-'.length)
    if (!blobId.startsWith('role-') || have.has(id)) continue
    const sealed = await client.getSharedBlob(share.ownerEd, blobId)
    if (!sealed) throw new Error(`shared blob ${blobId}: listed but not served`)
    const json = new TextDecoder().decode(sharedKey(share).open(sealed, aad(blobId)))
    const verified = verify_role(json)
    const statement = JSON.parse(json) as RoleStatement
    if (!verified || statement.id !== id || statement.author !== share.ownerEd) {
      console.warn(`shared blob ${blobId} from ${share.ownerEd} skipped: not a role the owner signed`)
      continue
    }
    const row = { ownerEd: share.ownerEd, id, statement }
    await put('shared_roles', row)
    rows.push(row)
  }

  const statement = currentStatement(
    rows.map((r) => r.statement),
    share.ownerEd,
    identity!.ed25519_public_hex,
  )
  if (!statement || statement.id === share.roleId) return share
  const patch = { access: accessFrom(statement), roleId: statement.id, leftOut: [] }
  await patchShare(share.ownerEd, patch)
  // A closed role is a revocation, which leaves what was already read.
  if (patch.access.open) {
    await removeUncovered(share.ownerEd, patch.access)
    await forgetCuration(share.ownerEd)
  }
  return { ...share, ...patch }
}

/** Delete cached entries outside `access`, and their documents unless this
 * device holds the same bytes for another entry, its own or a shared one. */
async function removeUncovered(ownerEd: string, access: Access): Promise<void> {
  const rows = await getAll<SharedEventRow>('shared_events')
  const gone = rows.filter((r) => r.ownerEd === ownerEd && !admits(access, r.event.event))
  const goneCo = (await coRows(ownerEd)).filter(
    // One never sent is the only copy there is.
    (r) => r.kind === 'ev' && !r.unsent && !admits(access, (r.body as StoredEvent).event),
  )
  for (const r of gone) await del('shared_events', [ownerEd, r.id])
  for (const r of goneCo) await del('co_entries', [ownerEd, r.id])
  const removed = new Set(gone)
  const kept = new Set(
    [
      ...(await getAll<StoredEvent>('events')),
      ...rows.filter((r) => !removed.has(r)).map((r) => r.event),
      ...(await getAll<CoRow>('co_entries')).filter((r) => r.kind === 'ev').map((r) => r.body as StoredEvent),
    ].map(attachmentOf),
  )
  const events = [...gone.map((r) => r.event), ...goneCo.map((r) => r.body as StoredEvent)]
  for (const sha256 of new Set(events.map(attachmentOf))) {
    if (sha256 && !kept.has(sha256)) await del('attachments', sha256)
  }
}

/** Drop the overlay, so that the next pull fetches what the new role covers. */
async function forgetCuration(ownerEd: string): Promise<void> {
  const rows = await getAllFromIndex<SharedCurationRow>('shared_curation', 'by-owner', IDBKeyRange.only(ownerEd))
  for (const r of rows) await del('shared_curation', [ownerEd, r.id])
  for (const r of await coRows(ownerEd)) if (r.kind === 'cur' && !r.unsent) await del('co_entries', [ownerEd, r.id])
}

/**
 * Bring in the curation of a record this device co-manages: the owner's, and the
 * other co-managers'. Only what the role covers is kept. `grew` is whether new
 * entries came in, which can settle what an unplaced record is about.
 */
async function pullCuration(client: SharingClient, share: Share, ids: string[], grew: boolean): Promise<void> {
  const conditional = client as Partial<ConditionalSharedClient>
  const rows = await getAllFromIndex<SharedCurationRow>('shared_curation', 'by-owner', IDBKeyRange.only(share.ownerEd))
  const held = new Map(rows.map((r) => [r.id, r]))
  // Dynamic for the reason given in `settleShared`.
  const { inScope } = await import('./co-access')
  const events = await sharedEventsFor(share.ownerEd)

  for (const id of ids) {
    const co = parseCoId(id)
    if (!id.startsWith('cur-') && co?.kind !== 'cur') continue
    const before = held.get(id)
    const etag = grew && !before?.kept ? null : (before?.etag ?? null)
    try {
      let sealed: Uint8Array | null
      let now: string | undefined
      if (conditional.getSharedBlobConditional) {
        const got = await conditional.getSharedBlobConditional(share.ownerEd, id, etag)
        if (got.status !== 'ok') continue
        sealed = got.blob
        now = got.etag ?? undefined
      } else sealed = await client.getSharedBlob(share.ownerEd, id)
      if (!sealed) continue

      const plaintext = sharedKey(share).open(sealed, aad(id))
      const others = await ownerCuration(share.ownerEd)
      if (co) {
        const read = await readCo(share.ownerEd, id, plaintext)
        const kept = !!read && inScope(share.access!, read.row.body as SignedCurationRecord, events, others)
        if (kept) await putCo(read.row)
        await put('shared_curation', { ownerEd: share.ownerEd, id, etag: now, kept })
        continue
      }
      const fetched = await readOwnerCuration(share, id, plaintext)
      // A relay can serve an old one again.
      const older = fetched && before?.record && before.record.updated_at > fetched.updated_at
      const record = older ? before.record : fetched && inScope(share.access!, fetched, events, others) ? fetched : undefined
      await put('shared_curation', { ownerEd: share.ownerEd, id, etag: now, kept: !!record, ...(record && { record }) })
    } catch (err) {
      console.warn(`shared blob ${id} from ${share.ownerEd} skipped:`, err)
    }
  }
}

/** One the owner signed, under the id its key hashes to, or null. An unsigned one
 * is from before signing, and nothing but the seal says whose it is. */
async function readOwnerCuration(share: Share, id: string, plaintext: Uint8Array): Promise<SignedCurationRecord | null> {
  const json = new TextDecoder().decode(plaintext)
  if (!verify_curation(json)) return null
  const record = JSON.parse(json) as SignedCurationRecord
  const hash = await sha256Hex(new TextEncoder().encode(record.key))
  return record.author === share.ownerEd && id === `cur-${hash}` ? record : null
}

/** Decide which co-manager entries in someone's record count. */
export async function settleShared(ownerEd: string): Promise<void> {
  // Dynamic: co-access.ts reaches curation.ts, which needs sync.ts loaded first.
  const { settleCo } = await import('./co-access')
  const roles = await getAllFromIndex<SharedRoleRow>('shared_roles', 'by-owner', IDBKeyRange.only(ownerEd))
  await settleCo(ownerEd, {
    owner: ownerEd,
    statements: roles.map((r) => r.statement),
    events: await ownerEventsFor(ownerEd),
    curation: await ownerCuration(ownerEd),
  })
}

/**
 * Pull every accepted share's new events. Mirrors sync.ts's own-vault pull
 * (list, diff, fetch, open, verify) against the owner's keyring, plus an author
 * check: an event among the owner's that someone else signed is rejected, since
 * everyone the record is shared with could seal one. A co-manager's come under
 * their own prefix and count by the owner's role statements (co-access.ts).
 *
 * State tracking deliberately has no separate "sync" bookkeeping: the known set
 * for each owner is read straight from `shared_events`' `by-owner` index, which
 * already IS the diff state (an id present there has been pulled).
 */
export async function pullShared(): Promise<void> {
  if (!sharingClient || !identity) return

  const client = sharingClient
  for (const stored of await listShares()) {
    let share = stored
    const leftOut = new Set<string>()
    try {
      const ids = await client.listSharedBlobs(share.ownerEd)
      if (ids === null) {
        if (!share.stale) await patchShare(share.ownerEd, { stale: true })
        continue
      }
      share = await applyRoles(client, share, ids)
      const stale = share.access?.open === false
      if ((share.stale ?? false) !== stale) await patchShare(share.ownerEd, { stale })
      if (stale) continue
      share.leftOut?.forEach((id) => leftOut.add(id))

      const known = new Set([
        ...(await ownerEventsFor(share.ownerEd)).map((e) => e.event.id),
        ...(await coRows(share.ownerEd)).map((r) => r.id),
      ])

      // The blobs this pull is actually missing: how many there are is what
      // picks between the two paths below.
      const events = ids.filter((id) => {
        const key = id.startsWith('ev-') ? id.slice('ev-'.length) : parseCoId(id)?.kind === 'ev' ? id : null
        return key !== null && !known.has(key) && !leftOut.has(key)
      })
      const missingDocuments = async (): Promise<string[]> => {
        // Under a role, only the documents behind entries it let in.
        const held = new Set((await sharedEventsFor(share.ownerEd)).map(attachmentOf))
        const everything = !share.access?.categories
        const missing: string[] = []
        for (const id of ids) {
          const co = parseCoId(id)
          if (!id.startsWith('att-') && co?.kind !== 'att') continue
          const sha256 = co ? co.hash : id.slice('att-'.length)
          if (!held.has(sha256) && (co || !everything)) continue
          if ((await get('attachments', sha256)) === undefined) missing.push(id)
        }
        return missing
      }
      const fetchEach = async (blobIds: string[]): Promise<void> => {
        for (const blobId of blobIds) {
          const sealed = await client.getSharedBlob(share.ownerEd, blobId)
          if (sealed) await applyOrSkip(share, known, leftOut, blobId, sealed)
        }
      }

      const size = known.size
      const missing = events.length + (await missingDocuments()).length
      const walked =
        missing >= BATCH_PULL_THRESHOLD &&
        supportsBatchSharedList(client) &&
        (await batchPullShare(client, share, known, leftOut))
      if (!walked) await fetchEach(events)
      await settleShared(share.ownerEd)
      if (manages(share.access)) {
        await pullCuration(client, share, ids, known.size > size || share.roleId !== stored.roleId)
        await settleShared(share.ownerEd)
      }
      await fetchEach(await missingDocuments())
    } catch (err) {
      // Left for the next pull rather than aborting every other share.
      console.warn(`shared pull for ${share.ownerEd} failed:`, err)
    } finally {
      if (leftOut.size !== (share.leftOut?.length ?? 0)) {
        await patchShare(share.ownerEd, { leftOut: [...leftOut] })
      }
    }
  }
}
