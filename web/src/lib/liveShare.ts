// Live doctor links: a share whose bundle the owner's devices keep replacing
// under the same token and key, until it is revoked or reaches its end date. The
// link syncs as a `live:` curation record, so any device can update or revoke
// it. The rules are in docs/ARCHITECTURE.md's "Vaults and grants"; the relay's
// half is spec/README.md's "Live links".
import { writable } from 'svelte/store'
import type { Category } from './category'
import {
  allLiveLinks,
  getCuration,
  normalizeLiveLink,
  sha256Hex,
  signerFor,
  writeCuration,
  type LiveLink,
  type LiveMonths,
  type SignedCurationRecord,
} from './curation'
import { get, mutate } from './db'
import {
  assembleShareBundle,
  base64url,
  base64urlToBytes,
  generateShareKey,
  generateShareToken,
  loadShareSource,
  sealBundle,
  selectForShare,
  TOO_LARGE,
  type ShareBundle,
  type ShareScope,
} from './doctorShare'
import { addNotification } from './notifications'
import type { RelayShareInfo } from './relay'
import { RelayError } from './relay-error'
import { openShareBundle } from './shareRecipient'
import type { WasmIdentity } from './svastha'

/** What this needs of a relay; `RelayClient` satisfies it. */
export interface LiveRelay {
  endsForGood(): Promise<boolean>
  listShares(): Promise<RelayShareInfo[]>
  putShare(token: string, sealed: Uint8Array, expiresAt: number): Promise<void>
  fetchShare(token: string): Promise<Uint8Array | null>
  deleteShare(token: string): Promise<boolean>
}

const DAY = 86_400
/** The relay's cap on any share's lifetime, which an update renews. */
const RELAY_TTL = 30 * DAY
/** How often this device sends its version over a different one from another
 * device when nothing changed here. Two devices that cannot agree (an older app,
 * say) would otherwise answer each other for ever. */
const CORRECT_EVERY = 3600

/** The furthest end date a live link can have. */
export const LIVE_MAX_DAYS = 365

export const RELAY_TOO_OLD = 'Your relay needs an update before it can keep a link current.'

// --- this device's side of each link ---

/** What this device last saw the link serve. Never synced. */
export interface LiveLinkState {
  /** {@link contentHash} of the version the link serves. */
  hash: string
  /** The document and photo hashes that version carries. */
  blobs: string[]
  /** The relay's time for that upload, and its expiry, in Unix seconds. */
  uploadedAt: number
  expiresAt: number
  correctedAt?: number
  problem?: 'too-large'
}

const STATES = 'liveLinkStates'

export async function liveLinkStates(): Promise<Record<string, LiveLinkState>> {
  return (await get<Record<string, LiveLinkState>>('prefs', STATES)) ?? {}
}

async function saveState(id: string, state: LiveLinkState): Promise<void> {
  await mutate<Record<string, LiveLinkState>>('prefs', STATES, (all) => ({ ...all, [id]: state }))
}

/** Goes up whenever a link may have been updated or ended here. */
export const liveLinksChanged = writable(0)

// --- pure parts ---

/** The scope as of `now`. By the UTC calendar, so that two devices in different
 * time zones work out the same one. */
export function liveScope({ categories, months }: { categories: Category[]; months: LiveMonths }, now: Date): ShareScope {
  let fromIso: string | null = null
  if (months !== null) {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1))
    const lastDay = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 0)).getUTCDate()
    from.setUTCDate(Math.min(now.getUTCDate(), lastDay))
    fromIso = `${from.toISOString().slice(0, 10)}T00:00:00Z`
  }
  return { fromIso, toIso: null, categories }
}

/** How far back a link reaches, in words. */
export const liveReach = (months: LiveMonths): string => (months === null ? 'all dates' : `the last ${months} months`)

/** What a version says, apart from when it was sent and the documents in it,
 * which not every device holds. */
function contentHash(events: ShareBundle['events'], curation: SignedCurationRecord[]): Promise<string> {
  const content = [events.map((e) => e.event.id).sort(), curation.map((r) => `${r.key} ${r.signature}`).sort()]
  return sha256Hex(new TextEncoder().encode(JSON.stringify(content)))
}

const blobsOf = (b: Pick<ShareBundle, 'attachments' | 'documents'>): string[] =>
  [...Object.keys(b.attachments ?? {}), ...Object.keys(b.documents ?? {})].sort()

const nowSecs = (): number => Math.floor(Date.now() / 1000)
const endSecs = (link: { ends: string }): number => Math.floor(Date.parse(link.ends) / 1000)

// --- writing the record ---

/** Write over the link's current record. Dated after it even when this device's
 * clock is behind, or a revocation could lose the merge to what it revokes. */
async function write(identity: WasmIdentity, id: string, value: unknown): Promise<void> {
  const current = await getCuration(`live:${id}`)
  await writeCuration(`live:${id}`, value, signerFor(identity), Math.max(Date.now(), (current?.updated_at ?? 0) + 1))
}

/** Record that the link is over, without its token and key. */
async function end(identity: WasmIdentity, id: string, ended: 'revoked' | 'expired'): Promise<void> {
  const link = (await allLiveLinks()).get(id)
  if (!link || link.ended) return
  const { label, categories, months, past_meds, created, ends } = link
  await write(identity, id, { label, categories, months, past_meds, created, ends, ended })
}

// --- create, revoke, clear ---

export async function createLiveLink(params: {
  relay: LiveRelay
  identity: WasmIdentity
  relayOrigin: string
  label: string
  categories: Category[]
  months: LiveMonths
  pastMeds: boolean
  ends: string
}): Promise<{ id: string; link: LiveLink }> {
  const { relay, identity } = params
  if (!(await relay.endsForGood())) throw new Error(RELAY_TOO_OLD)
  const keyBytes = generateShareKey()
  const link = normalizeLiveLink({
    token: generateShareToken(),
    key: base64url(keyBytes),
    relay: params.relayOrigin,
    label: params.label.trim(),
    categories: params.categories,
    months: params.months,
    past_meds: params.pastMeds,
    created: new Date().toISOString(),
    ends: params.ends,
  })
  const left = link ? endSecs(link) - nowSecs() : 0
  if (!link || link.ended || left <= 0 || left > (LIVE_MAX_DAYS + 1) * DAY) {
    throw new Error('Choose what to share, and an end date within a year.')
  }
  const id = crypto.randomUUID()
  const version = await currentVersion(link, identity)
  const sealed = sealBundle(version.bundle, link.token, keyBytes)
  if (!sealed) throw new Error(TOO_LARGE)
  await relay.putShare(link.token, sealed, endSecs(link))
  try {
    await write(identity, id, link)
  } catch (err) {
    // A link nobody can see is one nobody can revoke.
    await relay.deleteShare(link.token)
    throw err
  }
  await noteUpload(relay, id, link, version).catch(() => {})
  liveLinksChanged.update((n) => n + 1)
  return { id, link }
}

/** Stop the link opening, then forget its key. In that order: if the relay
 * cannot be reached the link is still live, and still has to say so. */
export async function revokeLiveLink(
  relay: Pick<LiveRelay, 'deleteShare'>,
  identity: WasmIdentity,
  id: string,
): Promise<void> {
  const link = (await allLiveLinks()).get(id)
  if (!link || link.ended) return
  await relay.deleteShare(link.token)
  await end(identity, id, 'revoked')
  liveLinksChanged.update((n) => n + 1)
}

/** Take an ended link off the list, on every device. */
export async function clearLiveLink(identity: WasmIdentity, id: string): Promise<void> {
  if ((await allLiveLinks()).get(id)?.ended) await write(identity, id, {})
}

// --- keeping links current ---

interface Version {
  bundle: ShareBundle
  hash: string
  blobs: string[]
}

async function currentVersion(link: LiveLink, identity: WasmIdentity): Promise<Version> {
  const now = new Date()
  const { events, curation } = selectForShare(await loadShareSource(), liveScope(link, now), link.past_meds)
  const live = { ends: link.ends }
  const bundle = await assembleShareBundle(events, identity, curation, now.toISOString(), live)
  // Of what the bundle says: an entry a co-manager logged has another id in it.
  return { bundle, hash: await contentHash(bundle.events, bundle.curation ?? []), blobs: blobsOf(bundle) }
}

/** Remember an upload by the relay's own time for it, which is how another
 * device's upload is told apart from this one's. */
async function noteUpload(
  relay: LiveRelay,
  id: string,
  link: LiveLink,
  { hash, blobs }: Version,
  correctedAt?: number,
): Promise<void> {
  const info = (await relay.listShares()).find((s) => s.token === link.token)
  if (info) await saveState(id, { hash, blobs, uploadedAt: info.created_at, expiresAt: info.expires_at, correctedAt })
}

/** What the link serves now, or null when it cannot be read. */
async function servedVersion(relay: LiveRelay, link: LiveLink): Promise<Omit<Version, 'bundle'> | null> {
  const sealed = await relay.fetchShare(link.token)
  const bundle = sealed && openShareBundle(sealed, link.token, base64urlToBytes(link.key))
  return bundle ? { hash: await contentHash(bundle.events, bundle.curation), blobs: blobsOf(bundle) } : null
}

async function refreshOne(
  relay: LiveRelay,
  identity: WasmIdentity,
  id: string,
  link: LiveLink,
  info: RelayShareInfo,
): Promise<void> {
  const mine = await currentVersion(link, identity)
  let state: LiveLinkState | undefined = (await liveLinkStates())[id]
  const covers = (served: Omit<Version, 'bundle'>) =>
    served.hash === mine.hash && mine.blobs.every((b) => served.blobs.includes(b))

  const changed = !state || !covers(state)
  // Daily while the relay's cap is what ends it, then once more to the end date.
  const reach = nowSecs() + RELAY_TTL
  const renew = info.expires_at < (endSecs(link) <= reach ? endSecs(link) : reach - DAY)
  const foreign = state?.uploadedAt !== info.created_at
  if (!renew && !changed && !foreign && !state?.problem) return

  if (foreign && !renew) {
    const served = await servedVersion(relay, link)
    if (served && covers(served)) {
      await saveState(id, { ...served, uploadedAt: info.created_at, expiresAt: info.expires_at })
      return
    }
    if (!changed && nowSecs() - (state?.correctedAt ?? 0) < CORRECT_EVERY) return
  }

  const sealed = sealBundle(mine.bundle, link.token, base64urlToBytes(link.key))
  if (!sealed) {
    state ??= { hash: '', blobs: [], uploadedAt: info.created_at, expiresAt: info.expires_at }
    await saveState(id, { ...state, problem: 'too-large' })
    await addNotification({
      // One for each version left standing, however often this is tried again.
      id: `live-link-stuck:${id}:${state.uploadedAt}`,
      kind: 'live-link-stuck',
      title: 'A doctor link could not be updated',
      body: 'It has grown too large for one link. The doctor still sees the last version.',
      createdAt: new Date().toISOString(),
      data: { action: 'View', href: '#/share/doctor' },
    })
    return
  }
  // Revoked here while the bundle was being put together.
  const still = (await allLiveLinks()).get(id)
  if (!still || still.ended) return
  try {
    await relay.putShare(link.token, sealed, endSecs(link))
  } catch (err) {
    if (!(err instanceof RelayError) || err.status !== 410) throw err
    await end(identity, id, info.expires_at > nowSecs() ? 'revoked' : 'expired')
    return
  }
  await noteUpload(relay, id, link, mine, foreign ? nowSecs() : state?.correctedAt)
}

async function refreshAll(relay: LiveRelay, identity: WasmIdentity, relayOrigin: string): Promise<void> {
  const open: [string, LiveLink][] = []
  for (const [id, link] of await allLiveLinks()) {
    if (link.ended) continue
    if (endSecs(link) <= nowSecs()) await end(identity, id, 'expired')
    else open.push([id, link])
  }
  if (open.length === 0) return

  const shares = await relay.listShares()
  const final = await relay.endsForGood()
  for (const [id, link] of open) {
    const info = shares.find((s) => s.token === link.token)
    if (info) {
      if (final) await refreshOne(relay, identity, id, link, info).catch((err) => console.warn('live link:', err))
    } else if (link.relay === relayOrigin) {
      // Ended, and not by this device. The relay does not say which way, but one
      // that ends before its time was revoked.
      const state = (await liveLinkStates())[id]
      const due = state?.expiresAt ?? Math.min(endSecs(link), Math.floor(Date.parse(link.created) / 1000) + RELAY_TTL)
      await end(identity, id, due > nowSecs() ? 'revoked' : 'expired')
    }
    // Else another relay holds it, and only that one can say.
  }
}

let refreshing: Promise<void> | null = null
let again = false

/**
 * Bring every live link up to date with this device's record: send what changed,
 * renew what is running out, and mark as ended what the relay no longer serves.
 * Called after each pull that reached everything (see sync.ts), so a device that
 * was away catches up before it speaks. Never throws; the next pull tries again.
 */
export function refreshLiveLinks(relay: LiveRelay, identity: WasmIdentity, relayOrigin: string): Promise<void> {
  if (refreshing) {
    again = true
    return refreshing
  }
  return (refreshing = (async () => {
    try {
      do {
        again = false
        await refreshAll(relay, identity, relayOrigin).catch((err) => console.warn('live links:', err))
      } while (again)
    } finally {
      refreshing = null
      liveLinksChanged.update((n) => n + 1)
    }
  })())
}
