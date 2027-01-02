// What a co-manager wrote, pulled through the real engine and the real crypto.
// Every hostile case writes straight to the relay, as a changed app would, and
// assumes a relay that helps: nothing here leans on the relay's own check.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import init, { WasmDataKey, WasmIdentity, WasmKeyring, curation_id } from '../../wasm/svastha'

vi.mock('../session.svelte', () => ({ session: { identity: null } }))

import { deleteDb, del, get, getAll } from '../db'
import { KeyringBlobKey } from '../keyring'
import { applySealedBlob, configure, idsToPull, listLocalBlobIds, pullAll, sealLocalBlob, syncStatus, syncTeardown } from '../sync'
import { configureSharing, getShare, pullShared, putShare, sharedEventsFor, type SharingClient } from '../shared'
import { allEvents, type StoredEvent } from '../events'
import { allCurationByPrefix, getCuration, signerFor, writeCuration, type SignedCurationRecord } from '../curation'
import { CLOCK_SLACK_MS, coBlobId, OWN, parseCoId, sha256Hex, type CoKind } from '../co-entries'
import { settleOwn } from '../sync'
import { base64urlToBytes, signAsOwner } from '../doctorShare'
import { createLiveLink, refreshLiveLinks, type LiveRelay } from '../liveShare'
import { openShareBundle, verifyBundleCuration, verifyBundleEvents } from '../shareRecipient'
import { namesIn, namesInBundle } from '../logged-by'
import { LOINC } from '../codes'
import { conceptKey } from '../summary'
import { fromHex, toHex } from '../hex'
import { get as storeGet } from 'svelte/store'
import type { Category } from '../category'
import type { RoleStatement } from '../roles'

const utf8 = new TextEncoder()
let owner: WasmIdentity, co: WasmIdentity, other: WasmIdentity
let ring: WasmKeyring
let blobs: Map<string, Uint8Array>

const relay = {
  putBlob: async (id: string, blob: Uint8Array) => void blobs.set(id, blob),
  getBlob: async (id: string) => blobs.get(id) ?? null,
  listBlobs: async () => [...blobs.keys()].sort(),
}
const ed = (who: WasmIdentity) => who.ed25519_public_hex

beforeAll(async () => {
  await init({ module_or_path: readFileSync(fileURLToPath(new URL('../../wasm/svastha_bg.wasm', import.meta.url).href)) })
  owner = WasmIdentity.generate()
  co = WasmIdentity.generate()
  other = WasmIdentity.generate()
})

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  syncTeardown()
  await deleteDb()
  blobs = new Map()
  ring = WasmKeyring.genesis(WasmDataKey.generate(), fromHex(owner.x25519_public_hex))
  configure(relay, new KeyringBlobKey(ring, owner), ed(owner))
})

/** Anyone the record is shared with can do this: they hold its key. */
function seal(id: string, json: string, under: WasmKeyring = ring): void {
  blobs.set(id, under.seal_blob(owner, id, utf8.encode(json)))
}

const bp = (value: string, at = '2026-12-20T08:00:00+05:30') => ({
  kind: 'observation' as const,
  code: { system: LOINC, code: '8480-6' },
  effective_at: at,
  value: { quantity: { value, unit: null } },
  provenance: { source: 'self', source_doc: null },
})
const food = { ...bp('1'), kind: 'nutrition_intake' as const, code: null, value: { text: 'soup' } }

function event(who: WasmIdentity, content: object, under = ring, as = `co-${ed(who)}`): StoredEvent {
  const json = who.sign_event(JSON.stringify(content))
  const signed = JSON.parse(json) as StoredEvent
  const id = as.startsWith('co-') ? coBlobId(as.slice(3), 'ev', signed.event.id) : `${as}-${signed.event.id}`
  seal(id, json, under)
  return signed
}

async function curation(
  who: WasmIdentity,
  key: string,
  value: unknown,
  updated_at: number,
  under = ring,
): Promise<SignedCurationRecord> {
  const json = who.sign_curation(JSON.stringify({ key, value, updated_at }))
  seal(coBlobId(ed(who), 'cur', await sha256Hex(utf8.encode(key))), json, under)
  return JSON.parse(json) as SignedCurationRecord
}

let clock = 1
function role(
  categories: Category[] | 'closed',
  { by = owner, role = 'co_manager', accepted = [] as string[], grantee = ed(co), issued_at = clock++ } = {},
): RoleStatement {
  const open = categories !== 'closed'
  const json = by.sign_role(JSON.stringify({ grantee, role, categories: open ? categories : [], open, accepted, issued_at }))
  const signed = JSON.parse(json) as RoleStatement
  seal(`role-${signed.id}`, json)
  return signed
}

const ids = async () => (await allEvents()).map((e) => e.event.id).sort()

describe('blob ids', () => {
  const hash = 'ab'.repeat(32)

  it('fit the relay and the apps from before co-managers, which both stop at 128', () => {
    for (const kind of ['ev', 'cur', 'att'] as CoKind[]) {
      const id = coBlobId('c'.repeat(64), kind, hash)
      expect(id.length).toBeLessThanOrEqual(128)
      expect(id).toMatch(/^[A-Za-z0-9._-]+$/)
      expect(parseCoId(id)).toEqual({ writer: 'c'.repeat(64), kind, hash })
    }
  })

  it('have one spelling each', () => {
    const id = coBlobId('c'.repeat(64), 'ev', hash)
    const next = String.fromCharCode(id.charCodeAt(id.length - 1) + 1)
    expect(parseCoId(id.slice(0, -1) + next)).toBeNull()
  })
})

describe("a co-manager's entry in the owner's record", () => {
  it('joins the record, under its own signature', async () => {
    role(['vital'])
    const e = event(co, bp('150'))
    await pullAll()
    expect(await allEvents()).toEqual([e])
    expect((await allEvents())[0].author).toBe(ed(co))
    expect(await namesIn(OWN)).toEqual(new Map([[e.event.id, expect.stringMatching(/^[0-9a-f ]+$/)]]))
  })

  it('is never pushed back as one of the owner\'s', async () => {
    role(['vital'])
    event(co, bp('150'))
    const before = [...blobs.keys()].sort()
    await pullAll()
    await pullAll()
    expect([...blobs.keys()].sort()).toEqual(before)
    expect(await getAll('events')).toEqual([])
  })

  it('counts once its role arrives, whichever came first', async () => {
    const e = event(co, bp('150'))
    await pullAll()
    expect(await ids()).toEqual([])
    role(['vital'])
    await pullAll()
    expect(await ids()).toEqual([e.event.id])
  })

  it('is one entry where the owner logged the same thing', async () => {
    role(['vital'])
    const mine = event(owner, bp('150'), ring, 'ev')
    event(co, bp('150'))
    await pullAll()
    expect(await allEvents()).toEqual([mine])
    expect((await namesIn(OWN)).get(mine.event.id)).toBeUndefined()
  })

  it('travels in an encrypted backup', async () => {
    const statement = role(['vital'])
    const e = event(co, bp('150'))
    await pullAll()
    const key = new KeyringBlobKey(ring, owner)
    const backup = new Map<string, Uint8Array>()
    for (const id of await listLocalBlobIds()) backup.set(id, (await sealLocalBlob(id, key))!)
    expect([...backup.keys()].sort()).toEqual([coBlobId(ed(co), 'ev', e.event.id), `role-${statement.id}`].sort())

    await deleteDb()
    for (const [id, blob] of backup) await applySealedBlob(id, blob, key)
    await settleOwn()
    expect(await allEvents()).toEqual([e])
  })

  it('brings the page it points at, and no bytes that are not what their id says', async () => {
    role(['note'])
    const bytes = utf8.encode('a page')
    const sha256 = await sha256Hex(bytes)
    event(co, { ...bp('1'), kind: 'document', code: null, value: { attachment: { sha256, mime: 'image/jpeg', size: bytes.length } } })
    const page = JSON.stringify({ mime: 'image/jpeg', bytes: btoa('a page') })
    seal(coBlobId(ed(co), 'att', sha256), page)
    seal(coBlobId(ed(co), 'att', 'ab'.repeat(32)), page)
    await pullAll()
    expect(await get('attachments', sha256)).toMatchObject({ mime: 'image/jpeg' })
    expect(await getAll('attachments')).toHaveLength(1)
  })
})

describe('an entry that must not count', () => {
  const rejected = async () => {
    await pullAll()
    expect(await allEvents()).toEqual([])
  }

  it('by someone with no role, or with a lesser one', async () => {
    event(co, bp('150'))
    await rejected()
    role(['vital'], { role: 'contributor' })
    await rejected()
    role(['vital'], { role: 'overlord' })
    await rejected()
  })

  it('under a role its writer signed', async () => {
    role(['vital'], { by: co })
    event(co, bp('150'))
    await rejected()
  })

  it('under a role signed by another person the record is shared with', async () => {
    role(['vital'], { by: other })
    event(co, bp('150'))
    await rejected()
  })

  it('under a role altered after the owner signed it', async () => {
    const real = role(['food'])
    blobs.clear()
    seal(`role-${real.id}`, JSON.stringify({ ...real, categories: ['food', 'vital'] }))
    event(co, bp('150'))
    await rejected()
  })

  it("under someone else's role", async () => {
    role(['vital'], { grantee: ed(other) })
    event(co, bp('150'))
    await rejected()
  })

  it("signed by one person and filed under another's key", async () => {
    role(['vital'])
    event(other, bp('150'), ring, `co-${ed(co)}`)
    await rejected()
  })

  it('altered after it was signed', async () => {
    role(['vital'])
    const e = event(co, bp('150'))
    const altered = { ...e, event: { ...e.event, provenance: { source: 'Clinic', source_doc: null } } }
    seal(coBlobId(ed(co), 'ev', e.event.id), JSON.stringify(altered))
    await rejected()
  })

  it('under a closed role that still names categories', async () => {
    const json = owner.sign_role(
      JSON.stringify({ grantee: ed(co), role: 'co_manager', categories: ['vital'], open: false, issued_at: clock++ }),
    )
    seal(`role-${(JSON.parse(json) as RoleStatement).id}`, json)
    event(co, bp('150'))
    await rejected()
  })

  it("filed among the owner's own", async () => {
    role(['vital'])
    event(co, bp('150'), ring, 'ev')
    await rejected()
  })

  it('outside its writer\'s categories', async () => {
    role(['vital'])
    event(co, food)
    await rejected()
  })

  it('after the role ended, whatever its date and key', async () => {
    role(['vital'])
    const before = event(co, bp('120'))
    await pullAll()
    expect(await ids()).toEqual([before.event.id])
    role('closed', { accepted: [before.event.id] })
    const old = ring
    ring = ring.rotate(fromHex(owner.x25519_public_hex), Date.now())
    configure(relay, new KeyringBlobKey(ring, owner), ed(owner))
    event(co, bp('151'), ring)
    event(co, bp('152', '2026-01-01T08:00:00+05:30'), old)
    await pullAll()
    expect(await ids()).toEqual([before.event.id])
  })

  it('after the role was narrowed, except what the owner had accepted', async () => {
    role(['vital', 'food'])
    const soup = event(co, food)
    await pullAll()
    role(['vital'], { accepted: [soup.event.id] })
    event(co, { ...food, value: { text: 'late soup' } })
    const reading = event(co, bp('120'))
    await pullAll()
    expect(await ids()).toEqual([soup.event.id, reading.event.id].sort())
  })

  it("because someone else's list names it", async () => {
    const e = event(co, bp('150'))
    role('closed', { accepted: [e.event.id], grantee: ed(other) })
    role('closed', { accepted: [e.event.id], by: co })
    await rejected()
  })

  it('leaves nothing that reads as a failed sync', async () => {
    role(['vital'])
    const id = coBlobId(ed(co), 'ev', 'ab'.repeat(32))
    blobs.set(id, utf8.encode('not sealed at all'))
    seal(coBlobId(ed(co), 'ev', 'cd'.repeat(32)), 'not json')
    const good = event(co, bp('150'))
    await pullAll()
    expect(await ids()).toEqual([good.event.id])
    expect(storeGet(syncStatus).lastError).toBeNull()
  })
})

describe("a co-manager's curation", () => {
  const NOW = Date.now()
  const reading = bp('120')
  let id: string
  beforeEach(() => {
    id = event(owner, reading, ring, 'ev').event.id
  })
  const hidden = async (key = `hide:${id}`) => (await getCuration(key))?.value

  it('is last-writer-wins with the owner\'s', async () => {
    role(['vital'])
    const key = `name:${conceptKey(reading)}`
    await writeCuration(key, { display: 'mine' }, signerFor(owner), NOW - 3000)
    await curation(co, key, { display: 'theirs' }, NOW - 2000)
    await pullAll()
    expect((await getCuration(key))!.value).toEqual({ display: 'theirs' })
    expect(await allCurationByPrefix('name:')).toHaveLength(1)

    // The owner's next edit wins, though the clock that wrote it is behind.
    await writeCuration(key, { display: 'mine again' }, signerFor(owner), NOW - 2500)
    expect((await getCuration(key))!.value).toEqual({ display: 'mine again' })
  })

  it('never goes back to an older one the relay serves again', async () => {
    role(['vital'])
    await curation(co, `hide:${id}`, { hidden: true }, NOW - 2000)
    const old = new Map(blobs)
    await curation(co, `hide:${id}`, { hidden: false }, NOW - 1000)
    await pullAll()
    blobs = old
    await pullAll()
    expect(await hidden()).toEqual({ hidden: false })
  })

  it('does not win by being dated ahead', async () => {
    role(['vital'])
    await curation(co, `hide:${id}`, { hidden: true }, NOW + CLOCK_SLACK_MS + 60_000)
    await pullAll()
    expect(await hidden()).toBeUndefined()
  })

  it('covers a clock a little fast', async () => {
    role(['vital'])
    await curation(co, `hide:${id}`, { hidden: true }, NOW + 60_000)
    await pullAll()
    expect(await hidden()).toEqual({ hidden: true })
  })

  it('stays inside its categories', async () => {
    role(['food'])
    const concept = conceptKey(reading)
    const keys = [`hide:${id}`, `tag:${id}`, `note:${id}`, `label:${id}`, `name:${concept}`, `status:${concept}`, `priority:${concept}`, 'target:bp#systolic', 'target:glucose']
    for (const key of keys) await curation(co, key, { hidden: true }, NOW - 1)
    await pullAll()
    for (const key of keys) expect(await hidden(key), key).toBeUndefined()
    role(['food', 'vital'])
    await pullAll()
    for (const key of keys) expect(await hidden(key), key).toEqual({ hidden: true })
  })

  it('cannot touch what this device cannot place', async () => {
    role(['vital', 'food'])
    const keys = [`hide:${'ab'.repeat(32)}`, 'name:observation|x|y', 'target:http://x|y', 'reminder:r1']
    for (const key of keys) await curation(co, key, { log: 'nonsense' }, NOW - 1)
    await pullAll()
    for (const key of keys) expect(await hidden(key), key).toBeUndefined()
  })

  it("cannot write the owner's settings, or a role", async () => {
    role(['vital', 'note', 'other'])
    const keys = [`doc:${id}`, 'provider:r1', 'fav:vital:abc', `person:${ed(other)}`, `role:${ed(other)}`, 'live:x', 'anything']
    for (const key of keys) await curation(co, key, { removed: true }, NOW - 1)
    await pullAll()
    for (const key of keys) expect(await hidden(key), key).toBeUndefined()
  })

  it("cannot turn the owner's reminder about Mind into one about Vitals, or delete it", async () => {
    role(['vital'])
    await writeCuration('reminder:r1', { log: 'mind' }, signerFor(owner), NOW - 3000)
    await curation(co, 'reminder:r1', { log: 'vitals' }, NOW - 2000)
    await pullAll()
    expect(await hidden('reminder:r1')).toEqual({ log: 'mind' })
    await curation(co, 'reminder:r1', {}, NOW - 1000)
    await pullAll()
    expect(await hidden('reminder:r1')).toEqual({ log: 'mind' })
  })

  it('may change or delete a reminder in its categories', async () => {
    role(['vital'])
    await writeCuration('reminder:r1', { log: 'vitals' }, signerFor(owner), NOW - 3000)
    await curation(co, 'reminder:r1', {}, NOW - 2000)
    await pullAll()
    expect(await hidden('reminder:r1')).toEqual({})
  })

  it('outlives the role only as the owner accepted it', async () => {
    role(['vital'])
    const r = await curation(co, `hide:${id}`, { hidden: true }, NOW - 2000)
    await pullAll()
    role('closed', { accepted: [curation_id(JSON.stringify(r))] })
    await pullAll()
    expect(await hidden()).toEqual({ hidden: true })
    await curation(co, `hide:${id}`, { hidden: false }, NOW - 1000)
    await pullAll()
    expect(await hidden()).toBeUndefined()
  })

  it('must be what its id says, by who its id says', async () => {
    role(['vital'])
    const key = `hide:${id}`
    const at = coBlobId(ed(co), 'cur', await sha256Hex(utf8.encode(key)))
    const signed = (who: WasmIdentity, k: string) =>
      who.sign_curation(JSON.stringify({ key: k, value: { hidden: true }, updated_at: NOW - 1 }))
    const altered = { ...JSON.parse(signed(co, key)), updated_at: NOW - 2 }
    for (const json of [signed(other, key), signed(co, `tag:${id}`), JSON.stringify(altered)]) {
      seal(at, json)
      await pullAll()
      expect(await getAll('co_entries')).toEqual([])
    }
  })

  it("is dropped from among the owner's own", async () => {
    role(['vital'])
    const key = `hide:${id}`
    const json = co.sign_curation(JSON.stringify({ key, value: { hidden: true }, updated_at: NOW - 1 }))
    seal(`cur-${await sha256Hex(utf8.encode(key))}`, json)
    await pullAll()
    expect(await hidden()).toBeUndefined()
  })
})

describe('reading a record a co-manager writes in', () => {
  // `other` is someone the record is shared with, on their own device.
  const client: SharingClient = {
    listShared: async () => [ed(owner)],
    listSharedBlobs: async () => [...blobs.keys()].sort(),
    getSharedBlob: async (_, id) => blobs.get(id) ?? null,
    listMailbox: async () => [],
    getMailbox: async () => null,
    deleteMailbox: async () => false,
  }
  beforeEach(async () => {
    syncTeardown()
    const key = WasmDataKey.generate()
    // One data key wrapped to each: what the handoff does.
    ring = WasmKeyring.genesis(key, fromHex(owner.x25519_public_hex))
    const theirs = WasmKeyring.genesis(key, fromHex(other.x25519_public_hex))
    await putShare({
      ownerEd: ed(owner),
      ownerX: owner.x25519_public_hex,
      label: 'Asha',
      wrappedKeyHex: toHex(theirs.to_bytes()),
      hue: 'b',
      acceptedAt: '2026-12-01T00:00:00Z',
    })
    configureSharing(client, other)
  })
  const seen = async () => (await sharedEventsFor(ed(owner))).map((e) => e.event.id).sort()

  it('shows their entries beside the owner\'s, and drops the same ones the owner does', async () => {
    role(['vital'])
    const mine = event(owner, bp('118'), ring, 'ev')
    const theirs = event(co, bp('150'))
    event(co, food)
    event(co, bp('151'), ring, 'ev')
    event(other, bp('152'))
    await pullShared()
    expect(await seen()).toEqual([mine.event.id, theirs.event.id].sort())
    expect((await namesIn(ed(owner))).size).toBe(1)
  })

  it("never stores one outside the reader's own categories", async () => {
    role(['vital', 'food'])
    role(['vital'], { grantee: ed(other), role: 'viewer' })
    const reading = event(co, bp('150'))
    const soup = event(co, food)
    await pullShared()
    expect(await seen()).toEqual([reading.event.id])
    expect(await getAll('co_entries')).toHaveLength(1)
    expect((await getShare(ed(owner)))!.leftOut).toEqual([coBlobId(ed(co), 'ev', soup.event.id)])

    role(['food'], { grantee: ed(other), role: 'viewer' })
    await pullShared()
    expect(await seen()).toEqual([soup.event.id])
    expect(await getAll('co_entries')).toHaveLength(1)
  })
})

describe('an app from before co-managers', () => {
  it('asks for none of it: it pulls only the prefixes it has a codec for', () => {
    // As `co-` was to it, this prefix is to this build.
    expect(idsToPull([`later-${'c'.repeat(64)}-ev-x`], new Set())).toEqual([])
  })
})

describe('in a doctor share', () => {
  it('the owner signs what the co-manager wrote, and says who wrote it', () => {
    const mine = JSON.parse(owner.sign_event(JSON.stringify(bp('118')))) as StoredEvent
    const theirs = JSON.parse(co.sign_event(JSON.stringify(bp('150')))) as StoredEvent
    const record = JSON.parse(
      co.sign_curation(JSON.stringify({ key: 'name:x', value: { display: 'X' }, updated_at: 5 })),
    ) as SignedCurationRecord
    const bundle = signAsOwner([mine, theirs], [record], owner)

    expect(verifyBundleEvents(bundle.events, ed(owner))).toMatchObject({ verified: 2, dropped: 0 })
    expect(verifyBundleCuration(bundle.curation, ed(owner)).dropped).toBe(0)
    expect(bundle.events[0]).toBe(mine)
    expect(bundle.events[1].event.id).toBe(theirs.event.id)
    expect(namesInBundle(bundle.events, { [ed(co)]: 'Anand' })).toEqual(new Map([[theirs.event.id, 'Anand']]))

    // Taking the name off an entry breaks the owner's signature on it.
    const stripped = structuredClone(bundle.events[1])
    delete stripped.event.proposed
    expect(verifyBundleEvents([stripped], ed(owner)).dropped).toBe(1)
  })
})

describe('a live doctor link', () => {
  it('takes in what a co-manager logs, and settles', async () => {
    role(['vital'])
    await pullAll()
    let held: { bytes: Uint8Array; created_at: number } = { bytes: new Uint8Array(), created_at: 0 }
    let puts = 0
    const ORIGIN = 'https://relay.example'
    const doctor: LiveRelay = {
      endsForGood: async () => true,
      listShares: async () => [{ token: link.token, created_at: held.created_at, expires_at: 2 ** 40 }],
      putShare: async (_, bytes) => void (held = { bytes, created_at: ++puts }),
      fetchShare: async () => held.bytes,
      deleteShare: async () => true,
    }
    const ends = new Date(Date.now() + 86_400_000).toISOString()
    const link = { token: '' }
    const made = await createLiveLink({ relay: doctor, identity: owner, relayOrigin: ORIGIN, label: 'Dr. Rao', categories: ['vital'], months: null, pastMeds: false, ends })
    if (made.link.ended) throw new Error('ended at birth')
    const { token, key } = made.link
    link.token = token
    const refresh = () => refreshLiveLinks(doctor, owner, ORIGIN)
    await refresh()

    const logged = event(co, bp('150'))
    await curation(co, `tag:${logged.event.id}`, { tags: ['x'] }, Date.now())
    await curation(co, `name:${conceptKey(bp('1') as never)}`, { name: 'Systolic' }, Date.now())
    await pullAll()
    const before = puts
    await refresh()
    expect(puts).toBe(before + 1)
    const shown = openShareBundle(held.bytes, token, base64urlToBytes(key))!
    expect(shown.events.map((e) => [e.author, e.event.proposed?.by])).toEqual([[ed(owner), ed(co)]])
    // Another device works out the same version, so neither sends it again.
    await refresh()
    await del('prefs', 'liveLinkStates')
    await refresh()
    expect(puts).toBe(before + 1)
  })
})
