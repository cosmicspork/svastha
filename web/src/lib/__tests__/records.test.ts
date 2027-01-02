// Several records on one device. Each `page()` is a page load: every module starts
// over, and only what is in IndexedDB carries on, as when switching records.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UnlockedSession } from '../keyvault'
import type { Draft } from '../drafts'

const PASS = 'correct horse battery staple'
const wasm = readFileSync(fileURLToPath(new URL('../../wasm/svastha_bg.wasm', import.meta.url).href))

async function page() {
  vi.resetModules()
  const session: Record<string, unknown> = { identity: null, vaultKey: null }
  vi.doMock('../session.svelte', () => ({ session }))
  const core = await import('../../wasm/svastha')
  await core.default({ module_or_path: wasm })
  const lib = {
    ...core,
    db: await import('../db'),
    keyvault: await import('../keyvault'),
    records: await import('../records'),
    events: await import('../events'),
  }
  const open = (s: UnlockedSession) => (Object.assign(session, s), s)
  return {
    ...lib,
    enter: async (pass = PASS) => open(await lib.keyvault.unlock(pass)),
    enterWith: async (cred: string, secret: Uint8Array) => open(await lib.keyvault.unlockWithPasskey(cred, secret)),
  }
}
type Page = Awaited<ReturnType<typeof page>>

const meal = (text: string): Draft => ({ kind: 'nutrition_intake', effective_at: '2027-01-02T08:00:00+05:30', value: { text } }) as Draft
const secret = new Uint8Array(32).fill(7)
const phrase = (p: Page) => p.WasmIdentity.generate().mnemonic!
const texts = async (p: Page) => (await p.events.allEvents()).map((e) => (e.event.value as { text: string }).text)

/** A device with one record, open. */
async function device(): Promise<{ p: Page; session: UnlockedSession; mine: string }> {
  const p = await page()
  const mine = phrase(p)
  await p.keyvault.initVault(mine, PASS)
  return { p, session: await p.enter(), mine }
}

/** The same with a second one, named Ira. Returns the page that is open next. */
async function two() {
  const { p, session, mine } = await device()
  await p.events.logEvent([meal('mine')])
  const theirs = phrase(p)
  const { db } = await p.records.addRecord(session, theirs, 'Ira')
  await p.db.setNextRecord(db)
  return { before: p, next: await page(), db, mine, theirs }
}

beforeEach(async () => (await page()).db.deleteDb())

describe('one unlock over several records', () => {
  it('opens each with the passphrase the device already had', async () => {
    const { next, mine, theirs } = await two()
    const ira = await next.enter()
    expect(ira.identity.mnemonic).toBe(theirs)
    await next.db.setNextRecord('svastha')
    const back = await (await page()).enter()
    expect(back.identity.mnemonic).toBe(mine)
    // Each has a vault key of its own, so neither's blobs open with the other's.
    expect(back.vaultKey.to_bytes()).not.toEqual(ira.vaultKey.to_bytes())
  })

  it('opens each with a passkey enrolled before or after', async () => {
    const { p, session, mine } = await device()
    session.wrapKey = await p.keyvault.enrollPasskey(session, secret, { credId: 'early', rpId: 'x', label: 'early' })
    const theirs = phrase(p)
    const { db } = await p.records.addRecord(session, theirs, 'Ira')
    await p.db.setNextRecord(db)
    const ira = await page()
    const inIra = await ira.enterWith('early', secret)
    expect(inIra.identity.mnemonic).toBe(theirs)
    await ira.keyvault.enrollPasskey(inIra, secret, { credId: 'late', rpId: 'x', label: 'late' })
    await ira.db.setNextRecord('svastha')
    const back = await page()
    expect((await back.enterWith('late', secret)).identity.mnemonic).toBe(mine)
    expect((await back.keyvault.listPasskeys()).map((k) => k.credId).sort()).toEqual(['early', 'late'])
  })

  it('changes for all of them at once, and the old one opens nothing', async () => {
    const { next } = await two()
    await next.keyvault.changePassphrase(PASS, 'a new passphrase')
    for (const name of [await next.db.currentDb(), 'svastha']) {
      await next.db.setNextRecord(name)
      const p = await page()
      await expect(p.enter()).rejects.toBeInstanceOf(p.keyvault.WrongPassphraseError)
      await p.enter('a new passphrase')
      // No wrap under the old one is left in a record's own database.
      expect(await p.db.get('keyvault', 'mk:passphrase')).toBeUndefined()
      expect(await p.db.get('keyvault', 'check')).toBeUndefined()
    }
  })

  it('leaves a device with one record as it was', async () => {
    const { p } = await device()
    expect(await p.db.sharedApart()).toBe(false)
    expect(await p.records.listRecords()).toEqual([])
    expect(await p.db.get('keyvault', 'check')).toBeDefined()
  })

  it('survives a crash before the unlock has moved', async () => {
    const { p, session, mine } = await device()
    // The device database refuses the one transaction that moves it.
    await expect(
      p.keyvault.shareUnlock(session, [['theme', () => 'not storable']], [], ''),
    ).rejects.toThrow()
    const after = await page()
    expect(await after.db.sharedApart()).toBe(false)
    expect(await after.db.records.count('keyvault')).toBe(0)
    expect((await after.enter()).identity.mnemonic).toBe(mine)
  })
})

describe('keeping records apart', () => {
  it('never shows an entry of one in the storage, search or export of the other', async () => {
    const { next } = await two()
    await next.enter()
    expect(await texts(next)).toEqual([])
    await next.events.logEvent([meal('theirs')])
    const look = async (p: Page) => {
      const { searchEvents } = await import('../search')
      const { buildPlaintextExport } = await import('../export')
      const all = await p.events.allEvents()
      return {
        stored: await texts(p),
        found: ['mine', 'theirs'].map((q) => searchEvents(all, q).hits.length),
        exported: JSON.stringify(buildPlaintextExport(all, [], [], 1, new Date(0))),
      }
    }
    const theirs = await look(next)
    expect(theirs).toMatchObject({ stored: ['theirs'], found: [0, 1] })
    expect(theirs.exported).not.toContain('mine')
    await next.db.setNextRecord('svastha')
    const mine = await look(await page())
    expect(mine).toMatchObject({ stored: ['mine'], found: [1, 0] })
    expect(mine.exported).not.toContain('theirs')
  })

  it('writes to the record it started in, whatever is opened next', async () => {
    const { before, next, db } = await two()
    // The first page is still running when the second record opens.
    expect(await before.db.currentDb()).toBe('svastha')
    await before.events.logEvent([meal('late')])
    await next.enter()
    expect(await next.db.currentDb()).toBe(db)
    expect(await texts(next)).toEqual([])
    expect((await texts(before)).sort()).toEqual(['late', 'mine'])
  })

  it('shares how the app looks, and not where a record goes or what it agreed to', async () => {
    const { p, session } = await device()
    for (const key of p.records.SHARED_PREFS) await p.db.device.put('prefs', `set ${key}`, key)
    await p.db.device.put('dictionary', { system: 'loinc', codes: {} })
    for (const key of ['relayUrl', 'inference-url', 'inference-consent', 'grantMeta', 'displayName']) await p.db.put('prefs', 'mine', key)
    const { db } = await p.records.addRecord(session, phrase(p), 'Ira')
    await p.db.setNextRecord(db)
    const next = await page()
    for (const key of next.records.SHARED_PREFS) expect(await next.db.device.get('prefs', key)).toBe(`set ${key}`)
    expect(await next.db.device.count('dictionary')).toBe(1)
    for (const key of ['relayUrl', 'inference-url', 'inference-consent', 'grantMeta']) expect(await next.db.get('prefs', key)).toBeUndefined()
    expect(await next.db.get('prefs', 'displayName')).toBe('Ira')
    // And a change made in one is there in the other.
    await next.db.device.put('prefs', 'dark', 'theme')
    await next.db.setNextRecord('svastha')
    expect(await (await page()).db.device.get('prefs', 'theme')).toBe('dark')
  })
})

describe('leaving a page', () => {
  it('waits for a save of several writes to finish', async () => {
    const { p } = await device()
    let done = false
    const saving = (async () => {
      for (let i = 0; i < 20; i++) await p.events.logEvent([meal(`bite ${i}`)])
      done = true
    })()
    await p.db.writesSettled()
    expect(done).toBe(true)
    await saving
  })
})

describe('push, which the browser gives every record as one', () => {
  const sub = () => {
    const unsubscribe = vi.fn(async () => true)
    return { manager: { getSubscription: async () => ({ endpoint: 'https://push.example/1', unsubscribe }) }, unsubscribe }
  }
  const relay = { deletePushSubscription: vi.fn(async () => {}) }

  it('stays for another record when one turns it off, and goes with the last', async () => {
    const { before, next } = await two()
    await before.db.put('prefs', true, 'pushEnabled')
    const { disablePush, isPushEnabledPref } = await import('../push')
    expect(await next.db.currentDb()).not.toBe('svastha')
    await next.db.put('prefs', true, 'pushEnabled')
    const theirs = sub()
    await disablePush(theirs.manager as never, relay as never)
    expect(await isPushEnabledPref()).toBe(false)
    expect(theirs.unsubscribe).not.toHaveBeenCalled()
    expect(relay.deletePushSubscription).toHaveBeenCalled()
    await before.db.put('prefs', false, 'pushEnabled')
    const last = sub()
    await disablePush(last.manager as never, relay as never)
    expect(last.unsubscribe).toHaveBeenCalled()
  })
})

describe('the list of records', () => {
  it('names each, and the one that is open', async () => {
    const { next, db } = await two()
    expect((await next.records.listRecords()).map((r) => [r.db, r.name])).toEqual([['svastha', ''], [db, 'Ira']])
    await next.records.renameOpenRecord('Ira K')
    expect(await next.records.openRecord()).toMatchObject({ db, name: 'Ira K' })
  })

  it('does not take the same record twice', async () => {
    const { next, mine, theirs } = await two()
    const session = await next.enter()
    for (const again of [mine, theirs]) {
      await expect(next.records.addRecord(session, again, 'Again')).rejects.toThrow('already on this device')
    }
    expect(await next.records.listRecords()).toHaveLength(2)
  })

  it('keeps nothing of one that could not be added', async () => {
    const { p, session } = await device()
    const names = async () => (await indexedDB.databases()).map((d) => d.name).sort()
    await p.records.addRecord(session, phrase(p), 'Ira').then(({ wrapKey }) => (session.wrapKey = wrapKey))
    const before = await names()
    await expect(p.records.addRecord(session, phrase(p), (() => '') as never)).rejects.toThrow()
    expect(await names()).toEqual(before)
    expect(await p.records.listRecords()).toHaveLength(2)
  })
})

describe('taking a record off the device', () => {
  const reload = vi.fn()
  const names = async () => (await indexedDB.databases()).map((d) => d.name)
  beforeEach(() => {
    reload.mockClear()
    vi.stubGlobal('location', { reload, hash: '' })
    vi.stubGlobal('history', { replaceState: () => {} })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('removes its data and its sealed seed, and leaves the other as it was', async () => {
    const { next, db, mine } = await two()
    const ira = await next.enter()
    await next.events.logEvent([meal('theirs')])
    await next.records.removeOpenRecord(ira.wrapKey)
    expect(reload).toHaveBeenCalled()
    expect(await names()).not.toContain(db)
    const after = await page()
    expect(await after.records.listRecords()).toHaveLength(1)
    expect(await after.db.currentDb()).toBe('svastha')
    expect((await after.enter()).identity.mnemonic).toBe(mine)
    expect(await texts(after)).toEqual(['mine'])
  })

  it('can be the first one, whose database the device began with', async () => {
    const { before, db, theirs } = await two()
    await before.db.setNextRecord('svastha')
    const first = await page()
    await first.records.removeOpenRecord((await first.enter()).wrapKey)
    expect(await names()).not.toContain('svastha')
    const after = await page()
    expect(await after.db.currentDb()).toBe(db)
    expect((await after.enter()).identity.mnemonic).toBe(theirs)
  })

  it('is finished the next time the app opens if it was cut short', async () => {
    const { next, db, mine } = await two()
    await next.enter()
    await next.db.setNextRecord('svastha')
    await next.db.records.mutate('records', db, (row) => ({ ...(row as object), removing: true }) as never)
    const after = await page()
    expect(await after.records.listRecords()).toHaveLength(1)
    await after.records.finishRemovals()
    expect(await names()).not.toContain(db)
    expect(await after.db.records.count('records')).toBe(1)
    expect((await after.enter()).identity.mnemonic).toBe(mine)
  })

  it('does not come back when something on the old page writes late', async () => {
    const { next, db } = await two()
    await next.records.removeOpenRecord((await next.enter()).wrapKey)
    await expect(next.events.logEvent([meal('late')])).rejects.toThrow()
    expect(await names()).not.toContain(db)
  })

  it('refuses the only record', async () => {
    const { p, session } = await device()
    await p.events.logEvent([meal('mine')])
    await expect(p.records.removeOpenRecord(session.wrapKey)).rejects.toThrow('only record')
    expect(await texts(p)).toEqual(['mine'])
  })

  it('can be added again afterwards from its seed', async () => {
    const { next, theirs } = await two()
    await next.records.removeOpenRecord((await next.enter()).wrapKey)
    const after = await page()
    const { db } = await after.records.addRecord(await after.enter(), theirs, 'Ira')
    await after.db.setNextRecord(db)
    const again = await page()
    expect((await again.enter()).identity.mnemonic).toBe(theirs)
    expect(await texts(again)).toEqual([])
  })
})
