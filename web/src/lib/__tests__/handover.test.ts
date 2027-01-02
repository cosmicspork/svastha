// A record handed over as a file, through the real crypto and the real store. The
// hostile files are built the way a changed app on the sender's side would.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import init, { WasmDataKey, WasmIdentity } from '../../wasm/svastha'

vi.mock('../session.svelte', () => ({ session: { identity: null } }))

import { base64ToBytes, bytesToBase64 } from '../base64'
import { coBlobId, OWN, sha256Hex } from '../co-entries'
import { allLiveLinks, curationBlobIdForKey, getCuration, signerFor, tagsOf, writeCuration } from '../curation'
import { count, deleteDb, get, put } from '../db'
import { allEvents, type StoredEvent } from '../events'
import { allDescriptions } from '../documents'
import { allProviderNames, shownName } from '../providers'
import { buildHandover, readHandover, takeOver } from '../handover'
import { fromHex, toHex } from '../hex'
import { namesIn } from '../logged-by'
import { syncTeardown } from '../sync'

const utf8 = new TextEncoder()
const ed = (who: WasmIdentity) => who.ed25519_public_hex
let old: WasmIdentity, heir: WasmIdentity, co: WasmIdentity, other: WasmIdentity

beforeAll(async () => {
  await init({ module_or_path: readFileSync(fileURLToPath(new URL('../../wasm/svastha_bg.wasm', import.meta.url).href)) })
  ;[old, heir, co, other] = Array.from({ length: 4 }, () => WasmIdentity.generate())
})

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  syncTeardown()
  await deleteDb()
})

const food = (text: string) => ({
  kind: 'nutrition_intake',
  code: null,
  effective_at: '2026-12-20T08:00:00+05:30',
  value: { text },
  provenance: { source: 'self', source_doc: null as string | null },
})
const entry = (who: WasmIdentity, content: object) => JSON.parse(who.sign_event(JSON.stringify(content))) as StoredEvent
const text = (e: StoredEvent) => (e.event.value as { text?: string }).text

/** A record with an entry of its own, one a co-manager logged, and a photo. */
async function record() {
  const mine = entry(old, food('porridge'))
  const theirs = entry(co, food('mango'))
  await put('events', mine)
  await put('co_entries', {
    vault: OWN, id: coBlobId(ed(co), 'ev', theirs.event.id), writer: ed(co), kind: 'ev',
    ref: theirs.event.id, entryId: theirs.event.id, body: theirs, counts: true,
  })
  const bytes = utf8.encode('a photo')
  const sha = await sha256Hex(bytes)
  await put('attachments', { sha256: sha, mime: 'image/png', size: bytes.length, bytes, addedAt: '' })
  const page = entry(old, { ...food(''), kind: 'document', value: { attachment: { sha256: sha, mime: 'image/png', size: bytes.length } } })
  await put('events', page)
  const sign = signerFor(old)
  await writeCuration(`tag:${mine.event.id}`, { tags: ['breakfast'] }, sign)
  await writeCuration(`tag:${theirs.event.id}`, { tags: ['fruit'] }, sign)
  await writeCuration(`person:${ed(co)}`, { label: 'Devi' }, sign)
  return { mine, theirs, page, sha }
}

/** Change a file as its sender could, who knows its key. */
async function forge(file: string, change: (blobs: Record<string, string>, seal: (id: string, json: string) => string) => void | Promise<void>) {
  const raw = JSON.parse(file)
  const key = WasmDataKey.generate()
  const from = heir.unwrap_key(base64ToBytes(raw.vault_key))
  for (const id of Object.keys(raw.blobs)) {
    raw.blobs[id] = bytesToBase64(key.seal(from.open(base64ToBytes(raw.blobs[id]), utf8.encode(id)), utf8.encode(id)))
  }
  raw.vault_key = bytesToBase64(key.wrap_to(fromHex(heir.x25519_public_hex)))
  await change(raw.blobs, (id, json) => bytesToBase64(key.seal(utf8.encode(json), utf8.encode(id))))
  return JSON.stringify(raw)
}

const handed = async () => {
  const { file } = await buildHandover(old, heir.x25519_public_hex)
  await deleteDb()
  return file
}

describe('handing a record over', () => {
  it('moves every entry, photo and tag, signed by the new owner', async () => {
    const { mine, page, sha } = await record()
    const file = await handed()
    const offer = readHandover(file, heir)
    expect(offer).toMatchObject({ from: ed(old), entries: 3 })
    expect(await takeOver(offer, heir)).toEqual({ entries: 3, refused: 0 })

    const events = await allEvents()
    expect(events.map(text).sort()).toEqual(['mango', 'porridge', undefined])
    expect(new Set(events.map((e) => e.author))).toEqual(new Set([ed(heir)]))
    // The same entry keeps its id, and so what was said about it.
    expect(await get('events', page.event.id)).toBeDefined()
    expect(await tagsOf(mine.event.id)).toEqual(['breakfast'])
    expect((await getCuration(`tag:${mine.event.id}`))?.author).toBe(ed(heir))
    expect(toHex((await get<{ bytes: Uint8Array }>('attachments', sha))!.bytes)).toBe(toHex(utf8.encode('a photo')))
  })

  it('still says who logged what a co-manager did, with its tags', async () => {
    await record()
    await takeOver(readHandover(await handed(), heir), heir)
    const mango = (await allEvents()).find((e) => text(e) === 'mango')!
    expect(await namesIn(OWN)).toEqual(new Map([[mango.event.id, 'Devi']]))
    expect(await tagsOf(mango.event.id)).toEqual(['fruit'])
  })

  it('keeps what each document is, and what providers are called', async () => {
    const { page } = await record()
    await writeCuration(`doc:${page.event.id}`, { type: 'bill', provider: 'Dr Rao' }, signerFor(old))
    await writeCuration('provider:r1', { name: 'Dr Rao', display: 'Dr Mehta' }, signerFor(old))
    await takeOver(readHandover(await handed(), heir), heir)
    expect((await allDescriptions()).get(page.event.id)).toEqual({ type: 'bill', provider: 'Dr Rao' })
    expect(shownName(await allProviderNames(), 'Dr Rao')).toBe('Dr Mehta')
  })

  it('can be taken over twice without doubling anything', async () => {
    await record()
    const file = await handed()
    await takeOver(readHandover(file, heir), heir)
    const before = [await count('events'), await count('curation')]
    expect((await takeOver(readHandover(file, heir), heir)).refused).toBe(0)
    expect([await count('events'), await count('curation')]).toEqual(before)
  })

  it('counts what this device does not have', async () => {
    await put('events', entry(old, { ...food('lab'), provenance: { source: 'import:x', source_doc: 'ab'.repeat(32) } }))
    expect((await buildHandover(old, heir.x25519_public_hex)).missing).toBe(1)
  })

  it('leaves live doctor links behind', async () => {
    await record()
    await writeCuration('live:x', LIVE, signerFor(old))
    expect((await allLiveLinks()).size).toBe(1)
    await takeOver(readHandover(await handed(), heir), heir)
    expect(await getCuration('live:x')).toBeUndefined()
  })
})

const LIVE = {
  token: 'a'.repeat(26), key: 'b'.repeat(43), relay: 'https://relay.example', label: '', categories: ['vital'],
  months: null, past_meds: false, created: '2027-01-01T00:00:00.000Z', ends: '2027-06-01T00:00:00.000Z',
}

describe('a file that is not to be trusted', () => {
  it('opens only for the one it was made for', async () => {
    await record()
    const file = await handed()
    expect(() => readHandover(file, other)).toThrow('made for someone else')
    expect(() => readHandover(file, old)).toThrow('made for someone else')
  })

  it.each(['', '{}', 'null', '[]', '{"format":"svastha-encrypted-export"}', '{"format":"svastha-handover","from":"me"}'])(
    'refuses %s', (file) => expect(() => readHandover(file, heir)).toThrow())

  it('takes nothing another identity signed, or changed, or moved to another id', async () => {
    const { mine } = await record()
    const stranger = entry(other, food('poison'))
    const altered = structuredClone(mine)
    altered.event.value = { text: 'altered' }
    const unsigned = { ...entry(old, food('unsigned')), signature: '00'.repeat(64) }
    const file = await forge(await handed(), async (blobs, seal) => {
      blobs[`ev-${stranger.event.id}`] = seal(`ev-${stranger.event.id}`, JSON.stringify(stranger))
      blobs[`ev-${mine.event.id}`] = seal(`ev-${mine.event.id}`, JSON.stringify(altered))
      blobs[`ev-${unsigned.event.id}`] = seal(`ev-${unsigned.event.id}`, JSON.stringify(unsigned))
      blobs[`ev-${'0'.repeat(64)}`] = seal(`ev-${'0'.repeat(64)}`, JSON.stringify(mine))
      const key = `status:x`
      const id = await curationBlobIdForKey(key)
      blobs[id] = seal(id, other.sign_curation(JSON.stringify({ key, value: { status: 'inactive' }, updated_at: 1 })))
    })
    expect(await takeOver(readHandover(file, heir), heir)).toEqual({ entries: 2, refused: 5 })
    expect((await allEvents()).map(text).sort()).toEqual(['mango', undefined])
    expect(await getCuration('status:x')).toBeUndefined()
  })

  it('cannot plant a live link, which would send the new record to its maker', async () => {
    await record()
    const file = await forge(await handed(), async (blobs, seal) => {
      const id = await curationBlobIdForKey('live:x')
      blobs[id] = seal(id, old.sign_curation(JSON.stringify({ key: 'live:x', value: LIVE, updated_at: 1 })))
    })
    expect((await takeOver(readHandover(file, heir), heir)).refused).toBe(1)
    expect((await allLiveLinks()).size).toBe(0)
  })

  it('cannot plant a role, or an entry by a co-manager', async () => {
    const file = await forge(await handed(), (blobs, seal) => {
      const role = old.sign_role(
        JSON.stringify({ grantee: ed(other), role: 'co_manager', categories: [], open: true, accepted: [], issued_at: 1 }),
      )
      blobs[`role-${JSON.parse(role).id}`] = seal(`role-${JSON.parse(role).id}`, role)
      const e = entry(co, food('mango'))
      const id = coBlobId(ed(co), 'ev', e.event.id)
      blobs[id] = seal(id, JSON.stringify(e))
    })
    expect(await takeOver(readHandover(file, heir), heir)).toEqual({ entries: 0, refused: 2 })
    expect(await count('roles')).toBe(0)
    expect(await count('co_entries')).toBe(0)
  })

  it('cannot pass off one photo as another', async () => {
    const { sha } = await record()
    const file = await forge(await handed(), (blobs, seal) => {
      blobs[`att-${sha}`] = seal(`att-${sha}`, JSON.stringify({ mime: 'image/png', bytes: bytesToBase64(utf8.encode('another')) }))
    })
    expect((await takeOver(readHandover(file, heir), heir)).refused).toBe(1)
    expect(await count('attachments')).toBe(0)
  })
})
