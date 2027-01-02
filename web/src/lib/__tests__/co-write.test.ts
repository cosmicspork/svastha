// Co-managing from both sides, one device at a time over one relay, with the real
// engine and the real crypto. `as` switches whose device this is.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import init, { WasmDataKey, WasmIdentity, WasmKeyring } from '../../wasm/svastha'

const held = vi.hoisted(() => ({ session: { identity: null as unknown } }))
vi.mock('../session.svelte', () => held)

import { deleteDb, get, getAll, put } from '../db'
import { KeyringBlobKey } from '../keyring'
import { configure, pullAll, settleOwn, syncTeardown, takeIn } from '../sync'
import { configureSharing, getShare, ownerCuration, pullShared, putShare, sharedEventsFor } from '../shared'
import { allEvents, type StoredEvent } from '../events'
import { allReminders, getCuration, loadHiddenIds as allHidden, setCuration, setHidden, setName, setPersonLabel, setReminder, setTarget } from '../curation'
import { namesIn } from '../logged-by'
import { logFor, notArrived, sendCo } from '../co-write'
import { changeRole, closeRole, enrollGrantee, getGrantMeta, putGrantMeta, type ChangeDeps } from '../grants'
import { coBlobId, coRows, OWN, parseCoId } from '../co-entries'
import { conceptKey } from '../summary'
import { LOINC } from '../codes'
import { RelayError } from '../relay-error'
import { fromHex, toHex } from '../hex'
import type { Category } from '../category'
import type { Draft } from '../drafts'

let owner: WasmIdentity, co: WasmIdentity, other: WasmIdentity
let dataKey: WasmDataKey
let ring: WasmKeyring
let blobs: Map<string, Uint8Array>
let grants: Map<string, { prefixes?: string[]; expires_at?: number; write?: boolean }>
let offline: boolean
let fetched: string[]
const ed = (who: WasmIdentity) => who.ed25519_public_hex

/** The relay as `who` sees it, with the checks the real one makes. */
function relayFor(who: WasmIdentity) {
  const up = () => {
    if (offline) throw new TypeError('offline')
  }
  const admits = (id: string) => {
    const g = grants.get(ed(who))
    return !!g && (g.prefixes ?? ['']).some((p) => id.startsWith(p))
  }
  return {
    putBlob: async (id: string, blob: Uint8Array) => (up(), void blobs.set(id, blob)),
    getBlob: async (id: string) => (up(), blobs.get(id) ?? null),
    listBlobs: async () => (up(), [...blobs.keys()].sort()),
    putGrant: async (to: string, scope = {}) => (up(), void grants.set(to, scope)),
    listGrants: async () => (up(), [...grants.keys()]),
    putMailbox: async () => up(),
    listMailbox: async () => [],
    getMailbox: async () => null,
    deleteMailbox: async () => true,
    listShared: async () => [ed(owner)],
    listSharedBlobs: async () => (up(), grants.has(ed(who)) ? [...blobs.keys()].filter(admits).sort() : null),
    getSharedBlob: async (_: string, id: string) => (up(), admits(id) ? (blobs.get(id) ?? null) : null),
    getSharedBlobConditional: async (_: string, id: string, etag: string | null) => {
      up()
      const blob = admits(id) ? blobs.get(id) : undefined
      if (!blob) return { status: 'missing' as const }
      const now = toHex(blob.slice(0, 40))
      if (now === etag) return { status: 'not-modified' as const }
      fetched.push(id)
      return { status: 'ok' as const, blob, etag: now }
    },
    putSharedBlob: async (_: string, id: string, blob: Uint8Array) => {
      up()
      const g = grants.get(ed(who))
      if (!g) throw new RelayError('put', 404)
      if (!g.write || !id.startsWith(`co-${ed(who)}-`)) throw new RelayError('put', 403)
      blobs.set(id, blob)
    },
  }
}

/** Every device's storage, so that each comes back to its own. */
type Dump = Record<string, [IDBValidKey | undefined, unknown][]>
const KEPT = ['events', 'curation', 'roles', 'co_entries', 'shares', 'shared_events', 'shared_roles', 'shared_curation', 'sync', 'attachments']
const disks = new Map<string, Dump>()
let now: string | undefined

async function as(who: WasmIdentity): Promise<void> {
  await sendCo()
  if (now) {
    const dump: Dump = {}
    for (const s of KEPT) dump[s] = (await getAll(s)).map((v) => [undefined, v])
    dump.prefs = [['grantMeta', await getGrantMeta()]]
    disks.set(now, dump)
  }
  syncTeardown()
  await deleteDb()
  now = ed(who)
  for (const [s, rows] of Object.entries(disks.get(now) ?? {})) for (const [k, v] of rows) await put(s, v, k)
  held.session.identity = who
  const relay = relayFor(who)
  configureSharing(relay, who)
  const own = who === owner ? ring : WasmKeyring.genesis(WasmDataKey.generate(), fromHex(who.x25519_public_hex))
  // Only the owner's vault is at this relay.
  configure(who === owner ? relay : { ...relay, listBlobs: async () => (await relay.listBlobs(), []) }, new KeyringBlobKey(own, who), ed(who))
}

const deps = (): ChangeDeps => ({ relay: relayFor(owner), identity: owner, key: new KeyringBlobKey(ring, owner), takeIn })

/** The owner gives someone a role, and they accept the share. */
async function share(to: WasmIdentity, role: 'viewer' | 'co_manager', categories: Category[]): Promise<void> {
  await as(owner)
  await enrollGrantee({
    ...deps(),
    keyring: ring,
    ownerLabel: 'Anand',
    grantee: { ed: ed(to), x25519: to.x25519_public_hex, label: 'Meera', role, categories },
  } as unknown as Parameters<typeof enrollGrantee>[0])
  await as(to)
  await putShare({
    ownerEd: ed(owner),
    ownerX: owner.x25519_public_hex,
    label: 'Anand',
    wrappedKeyHex: toHex(WasmKeyring.genesis(dataKey, fromHex(to.x25519_public_hex)).to_bytes()),
    hue: 'b',
    acceptedAt: '2027-01-01T00:00:00Z',
  })
  await pullShared()
}

const bp = (value: string, at = '2026-12-20T08:00:00+05:30'): Draft => ({
  kind: 'observation',
  code: { system: LOINC, code: '8480-6' },
  effective_at: at,
  value: { quantity: { value, unit: null } },
})
const meal = (text: string): Draft => ({ kind: 'nutrition_intake', effective_at: '2026-12-20T09:00:00+05:30', value: { text } })
const mood: Draft = { ...bp('4'), code: { system: 'urn:svastha:lifestyle', code: 'mood' } }

async function log(d: Draft): Promise<string> {
  const [e] = await logFor(ed(owner), co, [d])
  await sendCo()
  return e.event.id
}
async function ownerLogs(d: Draft): Promise<string> {
  const json = owner.sign_event(
    JSON.stringify({ ...d, code: d.code ?? null, provenance: { source: 'self', source_doc: null } }),
  )
  const e = JSON.parse(json) as StoredEvent
  await put('events', e)
  await pullAll()
  await vi.waitFor(() => expect(blobs.has(`ev-${e.event.id}`)).toBe(true))
  return e.event.id
}
const ids = (events: StoredEvent[]) => events.map((e) => e.event.id).sort()

beforeAll(async () => {
  await init({ module_or_path: readFileSync(fileURLToPath(new URL('../../wasm/svastha_bg.wasm', import.meta.url).href)) })
  ;[owner, co, other] = [1, 2, 3].map(() => WasmIdentity.generate())
})

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  disks.clear()
  now = undefined
  blobs = new Map()
  grants = new Map()
  fetched = []
  offline = false
  dataKey = WasmDataKey.generate()
  ring = WasmKeyring.genesis(dataKey, fromHex(owner.x25519_public_hex))
})

describe('logging into a record you co-manage', () => {
  it('puts the entry in it, signed by you, on both sides', async () => {
    await share(co, 'co_manager', ['vital'])
    const id = await log(bp('150'))
    expect(ids(await sharedEventsFor(ed(owner)))).toEqual([id])
    expect(await allEvents()).toEqual([])
    await as(owner)
    await pullAll()
    expect(ids(await allEvents())).toEqual([id])
    expect((await allEvents())[0].author).toBe(ed(co))
  })

  it("is under the name the owner gave you on the owner's other devices", async () => {
    await share(co, 'co_manager', ['vital'])
    const id = await log(bp('150'))
    await as(owner)
    await setPersonLabel(ed(co), 'Meera')
    await vi.waitFor(() => expect([...blobs.keys()].some((b) => b.startsWith('cur-'))).toBe(true))
    await as(other) // leaves nothing of the first device behind
    disks.delete(ed(owner))
    await as(owner)
    await pullAll()
    expect((await namesIn(OWN)).get(id)).toBe('Meera')
  })

  it('shows at once and is sent once there is a connection', async () => {
    await share(co, 'co_manager', ['vital'])
    offline = true
    const id = await log(bp('150'))
    expect(ids(await sharedEventsFor(ed(owner)))).toEqual([id])
    expect(ids((await notArrived(ed(owner), ed(co))).waiting)).toEqual([id])
    offline = false
    await pullAll()
    await sendCo()
    expect(await notArrived(ed(owner), ed(co))).toEqual({ waiting: [], refused: [] })
    expect([...blobs.keys()].filter((b) => parseCoId(b)?.writer === ed(co))).toHaveLength(1)
  })

  it('sends a document with the entry that points at it', async () => {
    await share(co, 'co_manager', ['note'])
    const bytes = new TextEncoder().encode('a page')
    const sha256 = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
    await put('attachments', { sha256, mime: 'image/jpeg', size: bytes.length, bytes, capturedAt: '' })
    const value = { attachment: { sha256, mime: 'image/jpeg', size: bytes.length } }
    await logFor(ed(owner), co, [{ kind: 'document', effective_at: '2026-12-20', value }], [sha256])
    await as(owner)
    await pullAll()
    expect((await get<{ bytes: Uint8Array }>('attachments', sha256))?.bytes).toEqual(bytes)
  })

  it('refuses a category you do not have, and a role that does not log', async () => {
    await share(co, 'co_manager', ['vital'])
    await expect(logFor(ed(owner), co, [bp('150'), meal('soup')])).rejects.toThrow('does not let you log in Food')
    await share(other, 'viewer', ['vital'])
    await expect(logFor(ed(owner), other, [bp('150')])).rejects.toThrow('no longer co-manage')
    expect(await coRows(ed(owner))).toEqual([])
  })

  it('keeps an entry the owner never got, and says so, when the role ends first', async () => {
    await share(co, 'co_manager', ['vital', 'food'])
    offline = true
    const id = await log(bp('150'))
    await as(owner)
    offline = false
    await changeRole(deps(), ed(co), 'co_manager', ['food'])
    await as(co)
    await pullAll()
    expect(ids((await notArrived(ed(owner), ed(co))).refused)).toEqual([id])
    expect(ids(await sharedEventsFor(ed(owner)))).toEqual([])
    expect([...blobs.keys()].some((b) => parseCoId(b))).toBe(false)
  })
})

describe('editing a record you co-manage', () => {
  it("starts from the owner's own overlay, and the later edit wins on both sides", async () => {
    await as(owner)
    const id = await ownerLogs(bp('120'))
    const concept = conceptKey(bp('120') as never)
    await setName(concept, 'Mine')
    await pullAll()
    await vi.waitFor(() => expect([...blobs.keys()].some((b) => b.startsWith('cur-'))).toBe(true))
    await share(co, 'co_manager', ['vital'])
    expect((await getCuration(`name:${concept}`, ed(owner)))?.value).toEqual({ display: 'Mine' })

    await setName(concept, 'Theirs', ed(owner))
    await setHidden(id, true, ed(owner))
    await setTarget('bp#systolic', { high: '130' }, ed(owner))
    await setReminder('r', { log: 'vitals', repeat: 'daily', start: '2027-01-01', at: '08:00' }, ed(owner))
    expect((await getCuration(`name:${concept}`, ed(owner)))?.value).toEqual({ display: 'Theirs' })
    // Nothing of it is in this device's own record.
    expect(await getAll('curation')).toEqual([])

    await as(owner)
    await pullAll()
    expect((await getCuration(`name:${concept}`))?.value).toEqual({ display: 'Theirs' })
    expect(await allHidden()).toEqual(new Set([id]))
    expect((await getCuration('target:bp#systolic'))?.author).toBe(ed(co))
    expect((await getCuration('reminder:r'))?.author).toBe(ed(co))
  })

  it('can delete a reminder a co-manager made', async () => {
    await share(co, 'co_manager', ['vital'])
    const made = { log: 'vitals', repeat: 'daily', start: '2027-01-01', at: '08:00' } as const
    await setReminder('r', made, ed(owner))
    await setReminder('r', null, ed(owner))
    expect((await allReminders(ed(owner))).size).toBe(0)
    await as(owner)
    await pullAll()
    expect((await getCuration('reminder:r'))?.author).toBe(ed(co))
    expect((await allReminders()).size).toBe(0)
  })

  it('refuses what is outside your categories, and the settings of the owner', async () => {
    await as(owner)
    const id = await ownerLogs(meal('soup'))
    await share(co, 'co_manager', ['vital'])
    for (const key of [`hide:${id}`, 'fav:vital:x', 'reminder:x'])
      await expect(setCuration(key, { log: 'food' }, ed(owner))).rejects.toThrow('does not let you change this')
    expect(await coRows(ed(owner))).toEqual([])
  })

  it("is never sent, by the owner's app, for the categories left out", async () => {
    await as(owner)
    const [seen, secret] = [await ownerLogs(bp('120')), await ownerLogs(mood)]
    await setCuration(`note:${seen}`, { text: 'ok' })
    await setCuration(`note:${secret}`, { text: 'private' })
    await setCuration('fav:mind:x', { label: 'private' })
    await vi.waitFor(() => expect([...blobs.keys()].filter((b) => b.startsWith('cur-'))).toHaveLength(3))
    await share(co, 'co_manager', ['vital'])
    expect((await ownerCuration(ed(owner))).map((r) => r.key)).toEqual([`note:${seen}`])
  })

  it('gives a viewer none of it', async () => {
    await as(owner)
    const id = await ownerLogs(bp('120'))
    await setCuration(`note:${id}`, { text: 'ok' })
    await share(other, 'viewer', ['vital'])
    expect(grants.get(ed(other))).toEqual({ prefixes: ['ev-', 'att-', 'role-', 'co-'], expires_at: undefined })
    expect(await getAll('shared_curation')).toEqual([])
  })

  it('takes no overlay signed by anyone but the owner, and no older one', async () => {
    await as(owner)
    const id = await ownerLogs(bp('120'))
    await setCuration(`note:${id}`, { text: 'first' })
    await vi.waitFor(() => expect([...blobs.keys()].some((b) => b.startsWith('cur-'))).toBe(true))
    const at = [...blobs.keys()].find((b) => b.startsWith('cur-'))!
    const first = blobs.get(at)!
    await share(co, 'co_manager', ['vital'])
    await as(owner)
    await setCuration(`note:${id}`, { text: 'second' })
    await vi.waitFor(() => expect(blobs.get(at)).not.toBe(first))
    const note = async () => (await getCuration(`note:${id}`, ed(owner)))?.value
    await as(co)
    await pullShared()
    expect(await note()).toEqual({ text: 'second' })
    blobs.set(at, first)
    await pullShared()
    expect(await note()).toEqual({ text: 'second' })
    const forged = other.sign_curation(JSON.stringify({ key: `note:${id}`, value: { text: 'no' }, updated_at: Date.now() + 1000 }))
    blobs.set(at, ring.seal_blob(owner, at, new TextEncoder().encode(forged)))
    await pullShared()
    expect(await note()).not.toEqual({ text: 'no' })
  })

  it('is fetched again only when it changed', async () => {
    await as(owner)
    const id = await ownerLogs(bp('120'))
    await setCuration(`note:${id}`, { text: 'ok' })
    await setCuration('fav:vital:x', { label: 'x' })
    await vi.waitFor(() => expect([...blobs.keys()].filter((b) => b.startsWith('cur-'))).toHaveLength(2))
    await share(co, 'co_manager', ['vital'])
    fetched = []
    await pullShared()
    expect(fetched).toEqual([])
  })
})

/** Put something at the relay as the owner's vault would hold it. */
const plant = (at: string, json: string) => void blobs.set(at, ring.seal_blob(owner, at, new TextEncoder().encode(json)))
const sign = (who: WasmIdentity, key: string, value: unknown, updated_at = Date.now()) =>
  who.sign_curation(JSON.stringify({ key, value, updated_at }))
const hashOf = async (key: string) =>
  toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))))

describe('the overlay of a record you co-manage', () => {
  const key = `name:${conceptKey(bp('120') as never)}`
  const name = async () => (await getCuration(key, ed(owner)))?.value
  const start = async (categories: Category[] = ['vital']) => {
    await as(owner)
    const id = await ownerLogs(bp('120'))
    await share(co, 'co_manager', categories)
    return id
  }

  it('takes your edit over one from a clock a little ahead', async () => {
    await start()
    plant(`cur-${await hashOf(key)}`, sign(owner, key, { display: 'ahead' }, Date.now() + 60_000))
    await pullShared()
    await setName(key.slice('name:'.length), 'mine', ed(owner))
    expect(await name()).toEqual({ display: 'mine' })
  })

  it('takes nothing altered after the owner signed it, or moved to another id', async () => {
    const id = await start()
    const real = sign(owner, key, { display: 'real' })
    plant(`cur-${await hashOf(key)}`, JSON.stringify({ ...JSON.parse(real), value: { display: 'altered' } }))
    plant(`cur-${await hashOf(`note:${id}`)}`, real)
    await pullShared()
    expect(await name()).toBeUndefined()
    expect(await ownerCuration(ed(owner))).toEqual([])
  })

  it('leaves out what another co-manager said about a category you do not have', async () => {
    await as(owner)
    const food = await ownerLogs(meal('soup'))
    await start()
    const note = `note:${food}`
    plant(coBlobId(ed(other), 'cur', await hashOf(note)), sign(other, note, { text: 'private' }))
    plant(coBlobId(ed(other), 'cur', await hashOf(key)), sign(other, key, { display: 'theirs' }))
    await pullShared()
    expect((await coRows(ed(owner))).map((r) => r.ref)).toEqual([key])
  })

  it('is cut back with the role', async () => {
    const id = await start(['vital', 'food'])
    await as(owner)
    await setCuration(`note:${id}`, { text: 'private' })
    await vi.waitFor(() => expect([...blobs.keys()].some((b) => b.startsWith('cur-'))).toBe(true))
    await as(co)
    await pullShared()
    expect(await ownerCuration(ed(owner))).toHaveLength(1)
    await as(owner)
    await changeRole(deps(), ed(co), 'co_manager', ['food'])
    await as(co)
    await pullShared()
    expect(await ownerCuration(ed(owner))).toEqual([])
  })

  it('places a record once the entry it is about arrives', async () => {
    await start()
    const json = owner.sign_event(JSON.stringify({ ...bp('130'), provenance: { source: 'self', source_doc: null } }))
    const id = (JSON.parse(json) as StoredEvent).event.id
    plant(`cur-${await hashOf(`note:${id}`)}`, sign(owner, `note:${id}`, { text: 'early' }))
    await pullShared()
    expect(await ownerCuration(ed(owner))).toEqual([])
    plant(`ev-${id}`, json)
    await pullShared()
    expect((await getCuration(`note:${id}`, ed(owner)))?.value).toEqual({ text: 'early' })
  })
})

describe('ending or cutting back the role', () => {
  it('lists nothing of theirs that did not count', async () => {
    await share(co, 'co_manager', ['vital'])
    const json = co.sign_event(JSON.stringify({ ...meal('soup'), code: null, provenance: { source: 'self', source_doc: null } }))
    plant(coBlobId(ed(co), 'ev', (JSON.parse(json) as StoredEvent).event.id), json)
    await as(owner)
    await closeRole(deps(), ed(co))
    await settleOwn()
    expect(await coRows('own')).toHaveLength(1)
    expect(await allEvents()).toEqual([])
  })

  it('takes in what was written first, and nothing after', async () => {
    await share(co, 'co_manager', ['vital', 'food'])
    const kept = [await log(bp('150')), await log(meal('soup'))].sort()
    await as(owner)
    // Not pulled since: closing has to fetch them itself.
    await closeRole(deps(), ed(co))
    await settleOwn()
    expect(ids(await allEvents())).toEqual(kept)
    expect(grants.get(ed(co))?.write).toBeUndefined()

    // With the relay helping them, and their old key.
    await as(co)
    grants.get(ed(co))!.write = true
    const late = co.sign_event(JSON.stringify({ ...bp('199', '2020-01-01'), provenance: { source: 'self', source_doc: null } }))
    const at = coBlobId(ed(co), 'ev', (JSON.parse(late) as StoredEvent).event.id)
    blobs.set(at, ring.seal_blob(owner, at, new TextEncoder().encode(late)))
    await as(owner)
    await pullAll()
    expect(ids(await allEvents())).toEqual(kept)
  })

  it('keeps their edits that counted', async () => {
    await as(owner)
    const id = await ownerLogs(bp('120'))
    await share(co, 'co_manager', ['vital'])
    await setHidden(id, true, ed(owner))
    await as(owner)
    await closeRole(deps(), ed(co))
    await settleOwn()
    expect(await allHidden()).toEqual(new Set([id]))
  })

  it('stops the relay taking writes before it lists what counts', async () => {
    await share(co, 'co_manager', ['vital'])
    await as(owner)
    let wrote: boolean | undefined
    await closeRole({ ...deps(), takeIn: async () => ((wrote = grants.get(ed(co))?.write), []) }, ed(co))
    expect(wrote).toBeUndefined()
    expect(grants.has(ed(co))).toBe(true)
  })

  it('does not close while the relay cannot be asked', async () => {
    await share(co, 'co_manager', ['vital'])
    await as(owner)
    offline = true
    await expect(closeRole(deps(), ed(co))).rejects.toThrow()
    const roles = await getAll<{ open: boolean }>('roles')
    expect(roles.every((r) => r.open)).toBe(true)
  })

  it('closes over a blob of theirs that does not open', async () => {
    await share(co, 'co_manager', ['vital'])
    const id = await log(bp('150'))
    const at = [...blobs.keys()].find((b) => parseCoId(b))!
    blobs.set(at.slice(0, -3) + 'AAA', new Uint8Array([1, 2, 3]))
    blobs.set(at.replace('-ev-', '-cur-'), new Uint8Array([1, 2, 3]))
    await as(owner)
    await closeRole(deps(), ed(co))
    await settleOwn()
    expect(ids(await allEvents())).toEqual([id])
  })
})

describe('the grants of the others', () => {
  it('let them read what a new co-manager writes, and bring back no revoked one', async () => {
    await as(owner)
    const old = (who: string) => ({
      ed: who, x25519: 'x', label: who, kind: 'household' as const, prefixes: ['ev-', 'att-', 'role-'], expiresAt: 42, issuedAt: '',
    })
    await putGrantMeta(old('live'))
    await putGrantMeta(old('revoked-elsewhere'))
    grants.set('live', { prefixes: ['ev-', 'att-', 'role-'], expires_at: 42 })
    await share(co, 'co_manager', ['vital'])
    expect(grants.get('live')).toEqual({ prefixes: ['ev-', 'att-', 'role-', 'co-'], expires_at: 42, write: undefined })
    expect(grants.has('revoked-elsewhere')).toBe(false)
  })

  it('leave alone one whose role is closed, while its revocation is unfinished', async () => {
    await share(other, 'viewer', ['vital'])
    await as(owner)
    await closeRole(deps(), ed(other))
    const before = { ...(await getGrantMeta())[ed(other)], prefixes: ['ev-', 'role-'] }
    await putGrantMeta(before)
    grants.set(ed(other), { prefixes: before.prefixes })
    await share(co, 'co_manager', ['vital'])
    expect(grants.get(ed(other))).toEqual({ prefixes: before.prefixes })
  })

  it('go back to reading only, when a co-manager becomes a viewer', async () => {
    await share(co, 'co_manager', ['vital'])
    expect(grants.get(ed(co))).toMatchObject({ write: true, prefixes: expect.arrayContaining(['cur-']) })
    const id = await log(bp('150'))
    await as(owner)
    await changeRole(deps(), ed(co), 'viewer', ['vital'])
    expect(grants.get(ed(co))).toEqual({ prefixes: ['ev-', 'att-', 'role-', 'co-'], expires_at: undefined })
    await settleOwn()
    expect(ids(await allEvents())).toEqual([id])
    await as(co)
    await pullShared()
    expect(await getAll('shared_curation')).toEqual([])
    expect((await getShare(ed(owner)))?.access?.role).toBe('viewer')
  })
})
