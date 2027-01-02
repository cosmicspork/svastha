// Handing a held record to the person it belongs to, under a seed phrase only
// they have. Every entry has to be signed by the record's owner, so the record
// moves as a file: signed by the old identity, sealed to the new one, and signed
// again on the new owner's device. See docs/ARCHITECTURE.md, "Handing a record
// over".
import { curationBlobIdForKey, allCurationByPrefix, type SignedCurationRecord } from './curation'
import { referencedAttachmentShas, referencedDocumentShas, signAsOwner } from './doctorShare'
import { allEvents, type StoredEvent } from './events'
import { buildEncryptedExport, parseEncryptedExport, type EncryptedExport } from './export'
import { fromHex } from './hex'
import { applySealedBlob, drain, enqueue, sealLocalBlob } from './sync'
import { contract_version, verify_curation, verify_event, WasmDataKey, type WasmIdentity } from './svastha'

const FORMAT = 'svastha-handover'
const utf8 = new TextEncoder()
const text = new TextDecoder()

/** An encrypted backup's shape, with a key of its own wrapped to the new owner. */
type HandoverFile = Omit<EncryptedExport, 'format'> & { format: typeof FORMAT; from: string }

export class HandoverError extends Error {}

/** What is said about one entry names it by its id. */
const ABOUT_ENTRY = /^(tag|hide|note|label):(.+)$/

/** What moves of the curation. A `live:` record does not, in either direction:
 * the new owner's devices would go on sending their record to whoever made it. */
const MOVES = /^(tag|hide|note|label|fav|status|name|regimen|allergy|priority|target|reminder|person):/

/** Everything in the open record, for the holder of `toX25519Hex`. People it is
 * shared with, doctor links and the AI endpoint are not part of it. `missing`
 * counts the documents and photos its entries name that are not on this device. */
export async function buildHandover(
  identity: WasmIdentity,
  toX25519Hex: string,
  now = new Date(),
): Promise<{ file: string; missing: number }> {
  const before = await allEvents()
  // What a co-manager logged is signed by the owner here, as for a doctor, and
  // says who logged it. That changes its id.
  const { events, curation } = signAsOwner(before, (await allCurationByPrefix('')) as SignedCurationRecord[], identity)
  const renamed = new Map(before.map((e, i) => [e.event.id, events[i].event.id]))

  const plain = new Map<string, Uint8Array>()
  for (const e of events) plain.set(`ev-${e.event.id}`, utf8.encode(JSON.stringify(e)))
  for (const r of curation) {
    const about = ABOUT_ENTRY.exec(r.key)
    const id = about && renamed.get(about[2])
    const key = about && id ? `${about[1]}:${id}` : r.key
    if (!MOVES.test(key)) continue
    const record =
      key === r.key
        ? r
        : (JSON.parse(
            identity.sign_curation(JSON.stringify({ key, value: r.value, updated_at: r.updated_at })),
          ) as SignedCurationRecord)
    plain.set(await curationBlobIdForKey(key), utf8.encode(JSON.stringify(record)))
  }
  // Only the pages these entries point at: one added to someone else's record
  // from here is stored beside them.
  const shas = [...new Set([...referencedAttachmentShas(events), ...referencedDocumentShas(events)])]
  const files = shas.flatMap((sha) => [`att-${sha}`, `doc-${sha}`])

  const key = WasmDataKey.generate()
  const built = await buildEncryptedExport({
    ids: [...plain.keys(), ...files],
    seal: async (id) => {
      const bytes = plain.get(id)
      return bytes ? key.seal(bytes, utf8.encode(id)) : sealLocalBlob(id, key)
    },
    wrappedVaultKey: key.wrap_to(fromHex(toX25519Hex)),
    contractVersion: contract_version(),
    now,
  })
  const handover: HandoverFile = { ...built, format: FORMAT, from: identity.ed25519_public_hex }
  return {
    file: JSON.stringify(handover),
    missing: shas.filter((sha) => !(`att-${sha}` in built.blobs || `doc-${sha}` in built.blobs)).length,
  }
}

export interface Handover {
  /** The identity the record leaves. */
  from: string
  entries: number
  blobs: Map<string, Uint8Array>
  key: WasmDataKey
}

/** Open a handover file made for `identity`, without keeping any of it yet. */
export function readHandover(file: string, identity: WasmIdentity): Handover {
  let raw: Partial<HandoverFile> | null = null
  try {
    raw = JSON.parse(file) as Partial<HandoverFile>
  } catch {
    // Refused below.
  }
  if (raw?.format !== FORMAT || typeof raw.from !== 'string' || !/^[0-9a-f]{64}$/.test(raw.from)) {
    throw new HandoverError('This is not a handover file.')
  }
  const { wrappedVaultKey, blobs } = parseEncryptedExport(JSON.stringify({ ...raw, format: 'svastha-encrypted-export' }))
  let key: WasmDataKey
  try {
    key = identity.unwrap_key(wrappedVaultKey)
  } catch {
    throw new HandoverError('This file was made for someone else. Ask for one made with your sharing code.')
  }
  return { from: raw.from, entries: [...blobs.keys()].filter((id) => id.startsWith('ev-')).length, blobs, key }
}

/** Take a record in: check that its old identity signed each part, sign it again
 * as this one, and keep it. Safe to run again. Returns how many entries are here
 * from it, and how many parts were refused. */
export async function takeOver(
  { from, blobs, key }: Handover,
  identity: WasmIdentity,
): Promise<{ entries: number; refused: number }> {
  let entries = 0
  let refused = 0
  const kept: string[] = []
  // Opened here and sealed again only to go through the path every blob takes in.
  const own = WasmDataKey.generate()
  for (const [id, sealed] of blobs) {
    try {
      const signed = signAgain(id, text.decode(key.open(sealed, utf8.encode(id))), from, identity)
      const outcome = await applySealedBlob(
        id,
        signed === null ? sealed : own.seal(utf8.encode(signed), utf8.encode(id)),
        signed === null ? key : own,
      )
      if (outcome === 'unknown') continue
      if (id.startsWith('ev-')) entries++
      kept.push(id)
    } catch (err) {
      console.warn(`handover: ${id} refused:`, err)
      refused++
    }
  }
  await enqueue(kept)
  void drain()
  return { entries, refused }
}

/** An entry or a note about one, signed by `identity` in place of `from`; null
 * for a file, which its hash speaks for. */
function signAgain(id: string, json: string, from: string, identity: WasmIdentity): string | null {
  if (id.startsWith('ev-')) {
    if (!verify_event(json)) throw new Error('signature does not verify')
    const { event, author } = JSON.parse(json) as StoredEvent
    if (author !== from) throw new Error('not signed by the identity it comes from')
    return identity.sign_event(JSON.stringify(event))
  }
  if (id.startsWith('cur-')) {
    if (!verify_curation(json)) throw new Error('signature does not verify')
    const { key, value, updated_at, author } = JSON.parse(json) as SignedCurationRecord
    if (author !== from) throw new Error('not signed by the identity it comes from')
    if (!MOVES.test(key)) throw new Error('not part of what moves')
    return identity.sign_curation(JSON.stringify({ key, value, updated_at }))
  }
  if (!id.startsWith('att-') && !id.startsWith('doc-')) throw new Error('not part of a record')
  return null
}

export const handoverFilename = (now: Date): string => `svastha-handover-${now.toISOString().slice(0, 10)}.json`
