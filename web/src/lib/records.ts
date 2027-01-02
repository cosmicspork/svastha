// The records this device holds: each with its own seed, database and relay, and
// one unlock over them all. See docs/ARCHITECTURE.md, "Several records on one
// device".
import { BLOOM_ORDER_ON_PREF, BLOOM_ORDER_PREF } from './bloom-order'
import {
  currentDb,
  device,
  dropRecord,
  get,
  recordDb,
  records,
  setNextRecord,
  sharedApart,
  writesSettled,
  type RecordRow,
} from './db'
import { leaveKey } from './handoff'
import { sealRecord, shareUnlock, type UnlockedSession } from './keyvault'
import { toHex } from './hex'
import { WasmIdentity } from './svastha'

export type { RecordRow }

/** Settings of the device rather than of one record: how the app looks, and the
 * files it downloaded. Each is read through `device`. */
export const SHARED_PREFS = [
  'theme',
  'install-nudge-dismissed',
  'nav-destinations',
  'fab-hand',
  BLOOM_ORDER_PREF,
  BLOOM_ORDER_ON_PREF,
  'dict-enabled',
  'dict-manifest',
  'ocr-enabled',
  'ocr-manifest',
]

/** Every record held here, oldest first. Empty while there is only one. */
export async function listRecords(): Promise<RecordRow[]> {
  return (await records.getAll<RecordRow>('records')).filter((r) => !r.removing).sort((a, b) => a.added - b.added)
}

/** The one this page has open, or undefined while there is only one. */
export async function openRecord(): Promise<RecordRow | undefined> {
  return records.get<RecordRow>('records', await currentDb())
}

/** Keep the list's name for the open record in step with its own. */
export async function renameOpenRecord(name: string): Promise<void> {
  await records.mutate<RecordRow>('records', await currentDb(), (row) => row && { ...row, name })
}

/** Open another record: a new page, still unlocked where that is possible. What
 * this page is still writing finishes first, in this page's record. */
export async function switchTo(db: string, wrapKey: Uint8Array): Promise<void> {
  const { syncTeardown } = await import('./sync')
  syncTeardown()
  await writesSettled()
  await leaveKey(wrapKey)
  await setNextRecord(db)
  history.replaceState(null, '', '#/')
  location.reload()
}

/** Take the open record off this device: its database, and the seed sealed in it.
 * Opens one of the others. */
export async function removeOpenRecord(wrapKey: Uint8Array): Promise<void> {
  const here = await currentDb()
  const next = (await listRecords()).find((r) => r.db !== here)
  if (!next) throw new Error('This is the only record on this device.')
  const { syncTeardown } = await import('./sync')
  syncTeardown()
  await writesSettled()
  await setNextRecord(next.db)
  await records.mutate<RecordRow>('records', here, (row) => row && { ...row, removing: true })
  await finishRemovals()
  await leaveKey(wrapKey)
  history.replaceState(null, '', '#/')
  location.reload()
}

/** Also run when the app starts, for a removal that was cut short. */
export async function finishRemovals(): Promise<void> {
  for (const row of await records.getAll<RecordRow>('records')) {
    if (!row.removing) continue
    await dropRecord(row.db)
    await records.del('records', row.db)
  }
}

/** Whether another record here has push on. The browser holds one subscription
 * for all of them. */
export async function othersHavePush(pref: string): Promise<boolean> {
  const here = await currentDb()
  for (const { db } of await listRecords()) {
    if (db !== here && (await recordDb(db).get<boolean>('prefs', pref))) return true
  }
  return false
}

/** Hold another record here, from its seed phrase. Returns its database. The
 * session's `wrapKey` must be replaced with the one returned. */
export async function addRecord(
  session: UnlockedSession,
  mnemonic: string,
  name: string,
  relayUrl = '',
): Promise<{ db: string; wrapKey: Uint8Array }> {
  const ed = WasmIdentity.from_mnemonic(mnemonic, '').ed25519_public_hex
  if (ed === session.identity.ed25519_public_hex || (await listRecords()).some((r) => r.ed === ed)) {
    throw new Error('That record is already on this device.')
  }

  let wrapKey = session.wrapKey
  if (!(await sharedApart())) {
    const prefs: [string, unknown][] = []
    for (const key of SHARED_PREFS) {
      const value = await get('prefs', key)
      if (value !== undefined) prefs.push([key, value])
    }
    const ownName = (await get<string>('prefs', 'displayName'))?.trim() ?? ''
    wrapKey = await shareUnlock(session, prefs, await device.getAll('dictionary'), ownName)
  }

  const db = `svastha-${toHex(crypto.getRandomValues(new Uint8Array(8)))}`
  const to = recordDb(db)
  try {
    await sealRecord(to, wrapKey, mnemonic)
    await to.put('prefs', ed, 'ed25519-pub')
    await to.put('prefs', name, 'displayName')
    await to.put('prefs', 'b', 'hue')
    if (relayUrl) await to.put('prefs', relayUrl, 'relayUrl')
    await records.put('records', { db, ed, name, added: Date.now(), held: true } satisfies RecordRow)
  } catch (err) {
    await dropRecord(db).catch(() => {})
    throw err
  }
  return { db, wrapKey }
}
