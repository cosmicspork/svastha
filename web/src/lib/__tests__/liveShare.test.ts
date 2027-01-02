import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The seal itself runs against real wasm in e2e/live-share.spec.ts. This one
// still binds the key and the AAD, so a bundle opens only as it was sealed.
vi.mock('../svastha', () => ({
  verify_event: () => true,
  verify_curation: () => true,
  WasmDataKey: class {
    constructor(private key: string) {}
    static from_bytes(bytes: Uint8Array) {
      return new this(Array.from(bytes).join())
    }
    seal(plaintext: Uint8Array, aad: Uint8Array) {
      return new TextEncoder().encode(JSON.stringify([this.key, Array.from(aad).join(), new TextDecoder().decode(plaintext)]))
    }
    open(sealed: Uint8Array, aad: Uint8Array) {
      const [key, bound, text] = JSON.parse(new TextDecoder().decode(sealed))
      if (key !== this.key || bound !== Array.from(aad).join()) throw new Error('does not open')
      return new TextEncoder().encode(text)
    }
  },
}))

vi.mock('../session.svelte', () => ({ session: { identity: null } }))

import type { WasmIdentity } from '../svastha'
import { allLiveLinks, getCuration, normalizeLiveLink, writeCuration, signerFor, type LiveLink } from '../curation'
import { deleteDb, del, get, put } from '../db'
import { curationForBundle } from '../doctorShare'
import { buildPlaintextExport } from '../export'
import { CATEGORIES, type Category } from '../category'
import { CYCLE_START } from '../codes'
import type { StoredEvent } from '../events'
import {
  clearLiveLink,
  createLiveLink,
  liveLinkStates,
  liveScope,
  refreshLiveLinks,
  revokeLiveLink,
  type LiveRelay,
} from '../liveShare'
import { notifications } from '../notifications'
import { get as storeGet } from 'svelte/store'
import { RelayError } from '../relay-error'
import { openShareBundle } from '../shareRecipient'
import { base64urlToBytes } from '../doctorShare'

const AUTHOR = 'ab'.repeat(32)
const identity = {
  ed25519_public_hex: AUTHOR,
  sign_curation: (json: string) => JSON.stringify({ ...JSON.parse(json), author: AUTHOR, signature: 'sig' }),
} as unknown as WasmIdentity
const sign = signerFor(identity)

const DAY = 86_400
const secs = () => Math.floor(Date.now() / 1000)
const ORIGIN = 'https://relay.example'

/** The relay's own share rules, as crates/relay/tests/shares.rs pins them. */
class FakeRelay implements LiveRelay {
  shares = new Map<string, { bytes: Uint8Array; created_at: number; expires_at: number; ended: boolean }>()
  final = true
  puts = 0
  fetches = 0
  beforePut: (() => Promise<void>) | null = null
  live(token: string) {
    const s = this.shares.get(token)
    return s && !s.ended && s.expires_at > secs() ? s : undefined
  }
  async endsForGood() {
    return this.final
  }
  async listShares() {
    return [...this.shares].filter(([t]) => this.live(t)).map(([token, { created_at, expires_at }]) => ({ token, created_at, expires_at }))
  }
  async putShare(token: string, bytes: Uint8Array, expires: number) {
    await this.beforePut?.()
    if (this.shares.has(token) && !this.live(token)) throw new RelayError('putShare', 410)
    this.puts++
    this.shares.set(token, { bytes, created_at: secs(), expires_at: Math.min(expires, secs() + 30 * DAY), ended: false })
  }
  async deleteShare(token: string) {
    const s = this.shares.get(token)
    if (s) s.ended = true
    return !!s
  }
  async fetchShare(token: string) {
    this.fetches++
    return this.live(token)?.bytes ?? null
  }
}

const RXNORM = 'http://www.nlm.nih.gov/research/umls/rxnorm'
const event = (id: string, at: string | null, over: Partial<StoredEvent['event']> = {}): StoredEvent => ({
  event: {
    id,
    kind: 'observation',
    code: { system: 'http://loinc.org', code: '8480-6' },
    effective_at: at,
    value: { quantity: { value: '120', unit: null } },
    provenance: { source: 'self', source_doc: null },
    ...over,
  },
  author: AUTHOR,
  signature: 'sig',
})
const med = (id: string, code: string, at: string) =>
  event(id, at, { kind: 'medication_statement', code: { system: RXNORM, code }, value: null })

let relay: FakeRelay
const run = () => refreshLiveLinks(relay, identity, ORIGIN)
const hours = (n: number) => vi.setSystemTime(Date.now() + n * 3_600_000)

async function create(over: { categories?: Category[]; months?: LiveLink['months']; pastMeds?: boolean; ends?: string } = {}) {
  const { id } = await createLiveLink({
    relay,
    identity,
    relayOrigin: ORIGIN,
    label: 'Dr. Rao',
    categories: over.categories ?? ['vital', 'med'],
    months: over.months === undefined ? null : over.months,
    pastMeds: over.pastMeds ?? false,
    ends: over.ends ?? '2027-06-01T00:00:00.000Z',
  })
  const link = (await allLiveLinks()).get(id)!
  if (link.ended) throw new Error('ended at birth')
  const { token, key } = link
  const shown = () => openShareBundle(relay.shares.get(token)!.bytes, token, base64urlToBytes(key))!
  return { id, token, key, shown, ids: () => shown().events.map((e) => e.event.id).sort() }
}

beforeEach(async () => {
  await deleteDb()
  notifications.set([])
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-02T12:00:00Z') })
  relay = new FakeRelay()
  await put('events', event('bp1', '2027-01-01T08:00:00Z'))
})
afterEach(() => void vi.useRealTimers())

describe('keeping a link current', () => {
  it('sends what was logged later under the same token and key', async () => {
    const link = await create()
    expect(link.ids()).toEqual(['bp1'])
    await put('events', event('bp2', '2027-01-02T11:00:00Z'))
    hours(1)
    await run()
    expect(link.ids()).toEqual(['bp1', 'bp2'])
    expect(link.shown().createdAt).toBe('2027-01-02T13:00:00.000Z')
    expect(link.shown().live).toEqual({ ends: '2027-06-01T00:00:00.000Z' })
  })

  it('sends nothing when nothing in scope changed', async () => {
    await create()
    await put('events', event('mood', '2027-01-02T11:00:00Z', { code: CYCLE_START, value: null }))
    hours(1)
    await run()
    await run()
    expect(relay.puts).toBe(1)
    expect(relay.fetches).toBe(0)
  })

  it('drops a concept hidden since, and an entry hidden since, even when that leaves nothing', async () => {
    await put('events', med('m1', '1', '2026-12-01T00:00:00Z'))
    const link = await create()
    expect(link.ids()).toEqual(['bp1', 'm1'])
    await writeCuration(`priority:medication_statement|${RXNORM}|1`, { priority: 'hidden' }, sign)
    await run()
    expect(link.ids()).toEqual(['bp1'])
    await writeCuration('hide:bp1', { hidden: true }, sign)
    await run()
    expect(link.ids()).toEqual([])
  })

  it('follows a page described later, and its provider renamed later', async () => {
    await put(
      'events',
      event('page', '2027-01-01T09:00:00Z', {
        kind: 'document',
        code: null,
        value: { attachment: { sha256: 'a'.repeat(64), mime: 'image/jpeg', size: 1 } },
      }),
    )
    const link = await create({ categories: [...CATEGORIES] })
    expect(link.ids()).toContain('page')
    const keys = () => link.shown().curation.map((r) => r.key).sort()
    expect(keys()).toEqual([])
    await writeCuration('doc:page', { provider: 'Dr. Rao' }, sign)
    await run()
    expect(keys()).toEqual(['doc:page'])
    await writeCuration('provider:x', { name: 'Dr. Rao', display: 'Dr. Anita Rao' }, sign)
    await run()
    expect(keys()).toEqual(['doc:page', 'provider:x'])
  })

  it('moves the window with the calendar', async () => {
    await put('events', event('edge', '2026-10-05T00:00:00Z'))
    await put('events', event('undated', null))
    const link = await create({ months: 3 })
    expect(link.ids()).toEqual(['bp1', 'edge'])
    hours(24 * 5)
    await run()
    expect(link.ids()).toEqual(['bp1'])
  })

  it('leaves out stopped medications unless they were asked for', async () => {
    await put('events', med('m1', '1', '2026-12-01T00:00:00Z'))
    await writeCuration(`status:medication_statement|${RXNORM}|1`, { status: 'inactive' }, sign)
    expect((await create()).ids()).toEqual(['bp1'])
    expect((await create({ pastMeds: true })).ids()).toEqual(['bp1', 'm1'])
  })

  it('renews the 30 days daily, and never past the end date', async () => {
    const link = await create({ ends: '2027-02-10T00:00:00.000Z' })
    hours(25)
    await run()
    expect(relay.shares.get(link.token)!.expires_at).toBe(secs() + 30 * DAY)
    for (let i = 0; i < 20; i++) {
      hours(25)
      await run()
    }
    expect(relay.shares.get(link.token)!.expires_at).toBe(Date.parse('2027-02-10T00:00:00Z') / 1000)
    const puts = relay.puts
    hours(25)
    await run()
    expect(relay.puts).toBe(puts)
  })
})

describe('ending a link', () => {
  const wiped = async (id: string, ended: string) => {
    const value = (await getCuration(`live:${id}`))!.value as Record<string, unknown>
    expect(value.ended).toBe(ended)
    expect(value).not.toHaveProperty('token')
    expect(value).not.toHaveProperty('key')
  }

  it('revoking wipes the key and stops the updates', async () => {
    const link = await create()
    await revokeLiveLink(relay, identity, link.id)
    await wiped(link.id, 'revoked')
    await put('events', event('bp2', '2027-01-02T11:00:00Z'))
    await run()
    expect(relay.puts).toBe(1)
    expect(relay.live(link.token)).toBeUndefined()
  })

  it('a failed revocation leaves the link as it was', async () => {
    const link = await create()
    relay.deleteShare = () => Promise.reject(new TypeError('Failed to fetch'))
    await expect(revokeLiveLink(relay, identity, link.id)).rejects.toThrow()
    expect((await allLiveLinks()).get(link.id)!.ended).toBeUndefined()
  })

  it('a device that had not heard of the revocation stops at the listing', async () => {
    const link = await create()
    await relay.deleteShare(link.token)
    await put('events', event('bp2', '2027-01-02T11:00:00Z'))
    await run()
    await wiped(link.id, 'revoked')
    expect(relay.puts).toBe(1)
  })

  it('a revocation that lands during an update wins', async () => {
    const link = await create()
    await put('events', event('bp2', '2027-01-02T11:00:00Z'))
    relay.beforePut = async () => void (await relay.deleteShare(link.token))
    await run()
    await wiped(link.id, 'revoked')
    expect(relay.live(link.token)).toBeUndefined()
  })

  it('one that no device updated for 30 days has expired', async () => {
    const link = await create()
    hours(24 * 31)
    await run()
    await wiped(link.id, 'expired')
  })

  it('one past its end date has expired, whatever the relay says', async () => {
    const link = await create({ ends: '2027-01-05T00:00:00.000Z' })
    hours(24 * 3)
    relay.listShares = () => Promise.reject(new TypeError('offline'))
    await run()
    await wiped(link.id, 'expired')
  })

  it('an unreachable relay ends nothing', async () => {
    const link = await create()
    relay.listShares = () => Promise.reject(new TypeError('offline'))
    await run()
    expect((await allLiveLinks()).get(link.id)!.ended).toBeUndefined()
  })

  it('a link this relay does not hold, made on another relay, is left alone', async () => {
    const link = await create()
    await refreshLiveLinks(new FakeRelay(), identity, 'https://other.example')
    expect((await allLiveLinks()).get(link.id)!.ended).toBeUndefined()
    // The same relay under another address still holds it.
    await put('events', event('bp2', '2027-01-02T11:00:00Z'))
    await refreshLiveLinks(relay, identity, 'http://192.168.1.2:8787')
    expect(link.ids()).toEqual(['bp1', 'bp2'])
  })

  it('clears only an ended link from the list', async () => {
    const link = await create()
    await clearLiveLink(identity, link.id)
    expect((await allLiveLinks()).has(link.id)).toBe(true)
    await revokeLiveLink(relay, identity, link.id)
    await clearLiveLink(identity, link.id)
    expect((await allLiveLinks()).has(link.id)).toBe(false)
  })
})

describe('a relay that would reopen an ended link', () => {
  it('gets no live link', async () => {
    relay.final = false
    await expect(create()).rejects.toThrow(/relay/i)
    expect(relay.puts).toBe(0)
    expect((await allLiveLinks()).size).toBe(0)
  })

  it('gets no update', async () => {
    await create()
    relay.final = false
    await put('events', event('bp2', '2027-01-02T11:00:00Z'))
    await run()
    expect(relay.puts).toBe(1)
  })
})

describe('several devices', () => {
  // The second device has the same record and has never updated the link.
  const otherDevice = () => del('prefs', 'liveLinkStates')

  it('a second device that agrees does not send it again', async () => {
    await create()
    await otherDevice()
    await run()
    await run()
    expect(relay.puts).toBe(1)
    expect(relay.fetches).toBe(1)
  })

  it('a second device with newer data sends it', async () => {
    const link = await create()
    await otherDevice()
    await put('events', event('bp2', '2027-01-02T11:00:00Z'))
    await run()
    expect(link.ids()).toEqual(['bp1', 'bp2'])
  })

  it('an older upload from another device is corrected, at most hourly', async () => {
    const link = await create()
    const stale = relay.shares.get(link.token)!.bytes
    await put('events', event('bp2', '2027-01-02T11:00:00Z'))
    hours(1)
    await run()
    const overwrite = async () => {
      vi.setSystemTime(Date.now() + 60_000)
      await relay.putShare(link.token, stale, secs() + 30 * DAY)
    }
    await overwrite()
    await run()
    expect(link.ids()).toEqual(['bp1', 'bp2'])
    await overwrite()
    await run()
    expect(link.ids()).toEqual(['bp1'])
    hours(1)
    await run()
    expect(link.ids()).toEqual(['bp1', 'bp2'])
  })

  it('leaves alone a version with a document this device never received', async () => {
    const sha = 'c'.repeat(64)
    await put('events', event('bp1', '2027-01-01T08:00:00Z', { provenance: { source: 'import', source_doc: sha } }))
    await put('provenance', { sha256: sha, name: 'a.xml', bytes: new Uint8Array([1]), importedAt: '' })
    const link = await create()
    await otherDevice()
    await del('provenance', sha)
    await run()
    expect(relay.puts).toBe(1)
    expect(Object.keys(link.shown().documents)).toEqual([sha])
  })

  it('sends a document that arrives after its entry', async () => {
    const sha = 'c'.repeat(64)
    await put('events', event('bp1', '2027-01-01T08:00:00Z', { provenance: { source: 'import', source_doc: sha } }))
    const link = await create()
    await put('provenance', { sha256: sha, name: 'a.xml', bytes: new Uint8Array([1]), importedAt: '' })
    await run()
    expect(Object.keys(link.shown().documents)).toEqual([sha])
  })
})

describe('an update that is too large', () => {
  it('leaves the last version up, says so once, and recovers', async () => {
    const link = await create()
    const sha = 'd'.repeat(64)
    await put('provenance', { sha256: sha, name: 'big.pdf', bytes: new Uint8Array(7_000_000), importedAt: '' })
    await put('events', event('big', '2027-01-02T09:00:00Z', { provenance: { source: 'import', source_doc: sha } }))
    await run()
    await run()
    expect(link.ids()).toEqual(['bp1'])
    expect((await liveLinkStates())[link.id].problem).toBe('too-large')
    expect(storeGet(notifications).filter((n) => n.kind === 'live-link-stuck')).toHaveLength(1)
    await writeCuration('hide:big', { hidden: true }, sign)
    await run()
    expect((await liveLinkStates())[link.id].problem).toBeUndefined()
  })
})

describe('the synced record', () => {
  const good = {
    token: 'A'.repeat(26),
    key: 'B'.repeat(43),
    relay: ORIGIN,
    label: 'Dr. Rao',
    categories: ['vital'],
    months: 6,
    past_meds: false,
    created: '2027-01-02T12:00:00.000Z',
    ends: '2027-06-01T00:00:00.000Z',
  }

  it('reads back what was written, ignoring fields it does not know', () => {
    expect(normalizeLiveLink({ ...good, later: 1 })).toEqual(good)
  })

  it('is void when any part of it is damaged, never a wider scope', () => {
    for (const damage of [
      { categories: undefined },
      { categories: null },
      { categories: [] },
      { categories: 'vital' },
      { categories: ['vital', 'not-a-category'] },
      { months: undefined },
      { months: 0 },
      { months: '6' },
      { months: 7 },
      { past_meds: undefined },
      { past_meds: 'false' },
      { ends: undefined },
      { ends: 'never' },
      { ends: '2027-06-01' },
      { created: 5 },
      { token: 'short' },
      { token: `${'A'.repeat(25)}/` },
      { key: '' },
      { key: undefined },
      { relay: 'javascript:alert(1)' },
      { label: 3 },
      { ended: 'maybe' },
    ]) {
      expect(normalizeLiveLink({ ...good, ...damage }), JSON.stringify(damage)).toBeUndefined()
    }
    for (const value of [{}, null, [], 'x']) expect(normalizeLiveLink(value)).toBeUndefined()
  })

  it('drops a token or key left on an ended record', () => {
    const ended = normalizeLiveLink({ ...good, ended: 'revoked' })!
    expect(ended).toMatchObject({ ended: 'revoked', label: 'Dr. Rao' })
    expect(ended).not.toHaveProperty('token')
    expect(ended).not.toHaveProperty('key')
  })

  it('a damaged record is never published', async () => {
    const link = await create()
    await writeCuration(`live:${link.id}`, { ...good, token: link.token, key: link.key, categories: [] }, sign, Date.now() + 1)
    await put('events', event('bp2', '2027-01-02T11:00:00Z'))
    await run()
    expect(relay.puts).toBe(1)
  })

  it('leaves the vault in neither a bundle nor a plaintext export', async () => {
    const link = await create()
    const record = (await getCuration(`live:${link.id}`))! as never
    expect(curationForBundle([event('bp1', null)], [record])).toEqual([])
    const text = JSON.stringify(buildPlaintextExport([], [record], [], 1, new Date()))
    expect(text).not.toContain(link.key)
    expect(text).not.toContain(link.token)
  })

  it('is filed under an id the relay cannot derive from the token', async () => {
    const link = await create()
    expect(link.id).not.toContain(link.token)
    expect(await get('curation', `live:${link.token}`)).toBeUndefined()
  })
})

describe('liveScope', () => {
  it('counts months back by the UTC calendar, clamped to the month', () => {
    const from = (months: LiveLink['months'], now: string) => liveScope({ categories: ['vital'], months }, new Date(now)).fromIso
    expect(from(3, '2027-05-31T23:00:00Z')).toBe('2027-02-28T00:00:00Z')
    expect(from(12, '2028-02-29T00:00:00Z')).toBe('2027-02-28T00:00:00Z')
    expect(from(6, '2027-01-02T12:00:00Z')).toBe('2026-07-02T00:00:00Z')
    expect(from(null, '2027-01-02T12:00:00Z')).toBeNull()
  })
})
