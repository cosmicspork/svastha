// Hand-rolled IndexedDB wrapper: promise-based helpers plus a migration list,
// so schema changes are additive and ordered instead of one big
// upgradeneeded switch. No dependency — the API surface we need (single-store
// get/put/getAll) is small enough that a wrapper library isn't worth the
// weight.

/** The first record's database, which is the only one until a second record is
 * added. */
export const FIRST_DB = 'svastha'
/** What the records on this device share (see lib/records.ts). */
const DEVICE_DB = 'svastha-device'

/** One migration per version bump; `db.version` (below) is derived from the
 * array length, so adding a migration is the only thing a schema change needs. */
export const MIGRATIONS: ((db: IDBDatabase, tx: IDBTransaction) => void)[] = [
  // v1: the initial event log, key custody, sync cursor, provenance blobs, and
  // small local prefs.
  (db) => {
    const events = db.createObjectStore('events', { keyPath: 'event.id' })
    events.createIndex('effective_at', 'event.effective_at')
    events.createIndex('kind', 'event.kind')

    db.createObjectStore('keyvault')
    db.createObjectStore('sync', { keyPath: 'id' })
    db.createObjectStore('provenance', { keyPath: 'sha256' })
    db.createObjectStore('prefs')
  },
  // v2: spousal sharing — accepted shares (one row per person who shared their
  // vault with this device) and the read-only event cache pulled from each.
  (db) => {
    db.createObjectStore('shares', { keyPath: 'ownerEd' })

    // Compound keyPath: an id is only unique within one owner's log, and a
    // device may hold events from several shares, so the key must be the pair.
    const sharedEvents = db.createObjectStore('shared_events', { keyPath: ['ownerEd', 'id'] })
    sharedEvents.createIndex('by-owner', 'ownerEd')
  },
  // v3: the curation overlay (see lib/curation.ts) — the store's only mutable
  // records (tags, notes, hides, favorites), keyed on the curation record's
  // own namespaced `key` (e.g. `tag:{event_id}`). `updated_at` is indexed so a
  // future admin/debug view can page through the most recently touched
  // records without a full scan.
  (db) => {
    const curation = db.createObjectStore('curation', { keyPath: 'key' })
    curation.createIndex('updated_at', 'updated_at')
  },
  // v4: doctor shares (see lib/doctorShare.ts) — device-local records of the
  // sealed bundles this device uploaded to the relay for a clinician, keyed by
  // the share's bearer token. Holds the per-share key so an active share's
  // link/QR can be re-shown until expiry; this store never syncs (cross-device
  // manage is deferred by design).
  (db) => {
    db.createObjectStore('doctor_shares', { keyPath: 'token' })
  },
  // v5: the optional offline code dictionary (see lib/dictionary.ts) — one row
  // per terminology system, each holding that system's whole `{code: name}` map
  // as a single blob. Public reference data, never synced and never sensitive;
  // stored as per-system blobs (not row-per-code) so a download is one put, a
  // removal one clear, and unlock hydrates the lot with a single getAll.
  (db) => {
    db.createObjectStore('dictionary', { keyPath: 'system' })
  },
  // v6: captured-document bytes (see lib/attachments.ts) — one row per
  // photographed paper record, keyed by the content hash of its plaintext
  // bytes, exactly as the `provenance` store holds imported source documents.
  // The bytes are at rest as plaintext (origin isolation + OS disk encryption
  // are the boundary, same as `events`/`provenance`); the `att-` sync codec
  // seals them under the vault key only for transport.
  (db) => {
    db.createObjectStore('attachments', { keyPath: 'sha256' })
  },
  // v7: local notifications (see lib/notifications.ts) — device-local, never
  // synced. One row per notification keyed by a caller-supplied stable id (so a
  // re-derived source can't duplicate); `createdAt` is indexed so the store can
  // read newest-first and prune past the cap without a full-scan sort.
  (db) => {
    const notifications = db.createObjectStore('notifications', { keyPath: 'id' })
    notifications.createIndex('createdAt', 'createdAt')
  },
  // v8: the proposal inbox (see lib/proposals.ts) — device-local, never synced.
  // `proposals` holds one row per received proposal *message*, keyed by the
  // envelope message id (the spec's dedupe identity), so a re-pull of the same
  // mailbox item never re-processes it; `from` indexes the proposer for the
  // grouped inbox. `proposers` is the small identity directory the inbox
  // resolves a proposer's label and X25519 reply key from (populated by node
  // enrollment; read here to seal the proposal_result back to the proposer).
  (db) => {
    const proposals = db.createObjectStore('proposals', { keyPath: 'id' })
    proposals.createIndex('from', 'fromEd')
    proposals.createIndex('receivedAt', 'receivedAt')

    db.createObjectStore('proposers', { keyPath: 'ed' })
  },
  // v9: the ask screen (see lib/chat.ts) and the processing-node admin log,
  // which nothing reads or writes since the node was retired — both device-local, never synced; the medical content in
  // a chat turn is sealed on the mailbox and only ever at rest here (same
  // boundary as `events`). `chat` holds one row per conversation turn, keyed by
  // the mailbox envelope message id (the spec's dedupe identity, so a re-pulled
  // answer never doubles), `createdAt` indexed for chronological render.
  // `admin_log` holds one row per owner→node `admin_cmd`, keyed by that
  // command's envelope id so the node's `admin_reply` (which carries
  // `in_reply_to`) folds back onto it; `sentAt` indexed for newest-first.
  (db) => {
    const chat = db.createObjectStore('chat', { keyPath: 'id' })
    chat.createIndex('createdAt', 'createdAt')

    const adminLog = db.createObjectStore('admin_log', { keyPath: 'id' })
    adminLog.createIndex('sentAt', 'sentAt')
  },
  // v10: relay-less file shares (see lib/fileShare.ts) — device-local history of
  // shares exported as a handed-over file, keyed by a synthetic id. Distinct
  // from `doctor_shares` on purpose: a file share holds no bearer token, no key
  // material, and no expiry, is unrevocable by construction, and so must never
  // be swept by the relay-link tombstone purge. Never synced.
  (db) => {
    db.createObjectStore('file_shares', { keyPath: 'id' })
  },
  // v11: device-local bearer credentials (see lib/inference.ts) — sealed under
  // the session's vault key, never in `prefs`, which is plaintext at rest. Keyed
  // by a short name. Never synced: these authenticate *this device* to a service
  // the owner chose, so they are not vault content and must not travel to other
  // devices, where they could not be scoped or revoked independently anyway.
  (db) => {
    db.createObjectStore('secrets')
  },
  // v12: search by meaning (see lib/meaning.ts) — device-local, never synced and
  // never exported. `meaning_index` holds the vectors of one entry per row, at
  // rest as the entries they derive from are; `owner` is '' for this vault, or
  // the person who shared theirs, since an id is only unique within one log.
  // `meaning_model` holds the downloaded model's files, which are public.
  (db) => {
    const index = db.createObjectStore('meaning_index', { keyPath: ['owner', 'id'] })
    index.createIndex('by-owner', 'owner')
    db.createObjectStore('meaning_model', { keyPath: 'path' })
  },
  // v13: signed role statements (see lib/roles.ts): the ones this record's owner
  // made, and the ones in each record shared with this device. Apart, like
  // `events` and `shared_events`, because only the first is this vault's own.
  (db) => {
    db.createObjectStore('roles', { keyPath: 'id' })
    const shared = db.createObjectStore('shared_roles', { keyPath: ['ownerEd', 'id'] })
    shared.createIndex('by-owner', 'ownerEd')
  },
  // v13: what this device suggested for other people's records (see
  // lib/suggestions.ts). Never synced: the entries belong to the record they
  // were sent to, and join it only when its owner signs them.
  (db) => {
    const suggestions = db.createObjectStore('suggestions', { keyPath: 'id' })
    suggestions.createIndex('by-owner', 'ownerEd')
  },
  // v14: what co-managers wrote, in this record and in each one shared with this
  // device (see lib/co-entries.ts). Apart from `events` and `curation`, which are
  // pushed as the owner's own.
  (db) => {
    const entries = db.createObjectStore('co_entries', { keyPath: ['vault', 'id'] })
    entries.createIndex('by-vault', 'vault')
    entries.createIndex('by-ref', ['vault', 'kind', 'ref'])
  },
  // v15: co-managing someone else's record. `shared_curation` is that record's
  // overlay as last fetched (see lib/shared.ts), and the index finds what this
  // device wrote into one and has not sent yet.
  (db, tx) => {
    const overlay = db.createObjectStore('shared_curation', { keyPath: ['ownerEd', 'id'] })
    overlay.createIndex('by-owner', 'ownerEd')
    overlay.createIndex('by-key', ['ownerEd', 'record.key'])
    tx.objectStore('co_entries').createIndex('by-unsent', 'unsent')
  },
]

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** One record this device holds. */
export interface RecordRow {
  /** Its database, which also stands for the record on this device. */
  db: string
  ed: string
  /** Readable while the record is closed, like `displayName` inside it. */
  name: string
  added: number
  /** Someone else's record, held for them. */
  held?: boolean
  /** Set first, so that a removal cut short is finished later. */
  removing?: boolean
}

type Migrations = typeof MIGRATIONS

/** `keyvault`, `prefs` and `dictionary` are shaped as in a record's database, so
 * that {@link device} can stand in front of either. */
const DEVICE_MIGRATIONS: Migrations = [
  (db) => {
    db.createObjectStore('keyvault')
    db.createObjectStore('prefs')
    db.createObjectStore('dictionary', { keyPath: 'system' })
    db.createObjectStore('records', { keyPath: 'db' })
  },
]

/** In the device database's `prefs`: the record to open, set once there are
 * several. Its presence is what says the device database is in use. */
const OPEN_KEY = 'open'

const handles = new Map<string, Promise<IDBDatabase>>()

function connect(name: string, migrations: Migrations): Promise<IDBDatabase> {
  const held = handles.get(name)
  if (held) return held
  const opened = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name, migrations.length)
    req.onupgradeneeded = (event) => {
      const db = req.result
      const tx = req.transaction!
      const newVersion = event.newVersion ?? migrations.length
      for (let v = event.oldVersion; v < newVersion; v++) {
        migrations[v](db, tx)
      }
    }
    req.onsuccess = () => {
      const db = req.result
      // Another tab is deleting it. The closed handle stays, so that nothing
      // here can open the name again and leave an empty database behind.
      db.onversionchange = (e) => {
        if (e.newVersion === null) db.close()
      }
      resolve(db)
    }
    req.onerror = () => reject(req.error)
  })
  handles.set(name, opened)
  return opened
}

const deviceDb = (): Promise<IDBDatabase> => connect(DEVICE_DB, DEVICE_MIGRATIONS)

async function openName(): Promise<string | undefined> {
  const db = await deviceDb()
  return requestToPromise<string | undefined>(db.transaction('prefs').objectStore('prefs').get(OPEN_KEY))
}

/** Whether this device holds its unlock and shared settings apart from any one
 * record, which it does from the second record on. */
export const sharedApart = async (): Promise<boolean> => (await openName()) !== undefined

// Settled once for the life of the page: work begun in a record can only ever
// reach that record. Opening another one is a new page (lib/records.ts).
let current: Promise<string> | null = null

/** The database of the record this page has open. */
export const currentDb = (): Promise<string> => (current ??= openName().then((name) => name ?? FIRST_DB))

/** Open (and lazily migrate) this page's record. Memoized — safe to call anywhere. */
export async function openDb(): Promise<IDBDatabase> {
  return connect(await currentDb(), MIGRATIONS)
}

async function drop(name: string): Promise<void> {
  const held = handles.get(name)
  handles.delete(name)
  if (held) (await held).close()
  await requestToPromise(indexedDB.deleteDatabase(name))
}

/** Drop everything on this device, every record included (e.g.
 * restore-over-existing). A later `openDb()` starts fresh. */
export async function deleteDb(): Promise<void> {
  const names = (await records.getAll<RecordRow>('records')).map((r) => r.db)
  current = null
  for (const name of new Set([FIRST_DB, ...names, DEVICE_DB])) await drop(name)
}

/** Put what the records share into the device database, with the first record's
 * row, in one transaction: a crash leaves it all there or none of it. */
export async function shareApart(
  keyvault: [IDBValidKey, unknown][],
  prefs: [IDBValidKey, unknown][],
  dictionary: unknown[],
  first: RecordRow,
): Promise<void> {
  const db = await deviceDb()
  const tx = db.transaction(['keyvault', 'prefs', 'dictionary', 'records'], 'readwrite')
  try {
    for (const [key, value] of keyvault) tx.objectStore('keyvault').put(value, key)
    for (const [key, value] of prefs) tx.objectStore('prefs').put(value, key)
    for (const row of dictionary) tx.objectStore('dictionary').put(row)
    tx.objectStore('records').put(first)
    tx.objectStore('prefs').put(first.db, OPEN_KEY)
  } catch (err) {
    tx.abort()
    throw err
  }
  await committed(tx, 'sharing the unlock')
}

/** The record the next page opens. */
export const setNextRecord = (name: string): Promise<void> => records.put('prefs', name, OPEN_KEY)

const writing = new Set<Promise<unknown>>()

function tracked<T>(write: Promise<T>): Promise<T> {
  writing.add(write)
  const done = () => writing.delete(write)
  write.then(done, done)
  return write
}

/** Resolves once nothing is being written and nothing follows at once, so that
 * leaving the page does not cut a save short. Waits a few seconds at most. */
export async function writesSettled(): Promise<void> {
  const end = Date.now() + 3000
  do {
    await Promise.race([Promise.allSettled([...writing]), new Promise((r) => setTimeout(r, 1000))])
    await new Promise((r) => setTimeout(r, 50))
  } while (writing.size > 0 && Date.now() < end)
}

function committed(tx: IDBTransaction, what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error(`${what} aborted`))
  })
}

/** The helpers below, over whichever database `open` gives. */
function on(open: () => Promise<IDBDatabase>) {
  async function store(name: string, mode: IDBTransactionMode): Promise<IDBObjectStore> {
    const db = await open()
    return db.transaction(name, mode).objectStore(name)
  }

  /**
   * One request in its own `readwrite` transaction, settled when the transaction
   * **commits**. A request's `success` only means the write is queued: unloading
   * the page before the commit aborts the transaction and drops the write, so a
   * caller that awaits a write and then reloads, or a UI that flips on it and is
   * closed, would otherwise lose it. The explicit `commit()` sends the commit
   * with the request instead of after the request's own round trip; without it,
   * a reload issued straight after a tap lost the write most of the time in the
   * e2e browser.
   */
  function writeOne(name: string, request: (s: IDBObjectStore) => IDBRequest): Promise<void> {
    return tracked(writeNow(name, request))
  }

  async function writeNow(name: string, request: (s: IDBObjectStore) => IDBRequest): Promise<void> {
    const db = await open()
    const tx = db.transaction(name, 'readwrite')
    const done = committed(tx, `write to ${name}`)
    request(tx.objectStore(name))
    tx.commit()
    await done
  }

  async function get<T>(storeName: string, key: IDBValidKey): Promise<T | undefined> {
    const s = await store(storeName, 'readonly')
    return requestToPromise(s.get(key))
  }

  /** Put a record. For stores without a `keyPath` (keyvault, prefs), pass `key`. */
  async function put(
    storeName: string,
    value: unknown,
    key?: IDBValidKey,
  ): Promise<void> {
    await writeOne(storeName, (s) => s.put(value, key))
  }

  /**
   * Put a batch of records in a **single** `readwrite` transaction — one commit
   * instead of one per record. The puts are issued synchronously: an `await`
   * between requests would let the transaction auto-commit under the remaining
   * ones. Only for stores with a `keyPath` (no out-of-line keys).
   */
  function putAll(storeName: string, values: unknown[]): Promise<void> {
    if (values.length === 0) return Promise.resolve()
    return tracked(open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite')
          const s = tx.objectStore(storeName)
          for (const value of values) s.put(value)
          tx.commit()
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
          tx.onabort = () => reject(tx.error ?? new Error('putAll aborted'))
        }),
    ))
  }

  /**
   * Read-modify-write one record inside a **single** `readwrite` transaction.
   *
   * `get` then `put` as two calls is two transactions, so another tab (or another
   * in-flight task in this one) can land between them and be overwritten. This
   * keeps both in one transaction, which is what makes a compare-and-update
   * actually compare: `mutate` can read the stored value, decide it is not the one
   * it meant to update, and decline — with no window in which that decision goes
   * stale.
   *
   * `fn` must be **synchronous**. It runs inside the transaction's request
   * callback; an `await` in there would let the transaction auto-commit and the
   * `put` would throw `TransactionInactiveError`. It must not mutate `current` in
   * place (return a new value instead), but it is called exactly once per
   * `mutate`, so capturing what it decided into a local is sound. Deliberately
   * built on raw request callbacks rather than the promise helper above so there is
   * no microtask hop between the read and the write to reason about.
   *
   * Returning `undefined` from `fn` declines the write and leaves the stored value
   * untouched; `written` says which happened, and `value` is the stored value
   * afterwards either way.
   *
   * Works on both store shapes: an out-of-line-key store (keyvault, prefs,
   * secrets) is written under `key`, while an in-line-key store (proposals,
   * events, …) derives its key from the record — passing one explicitly there is a
   * `DataError` that aborts the transaction.
   */
  function mutate<T>(
    storeName: string,
    key: IDBValidKey,
    fn: (current: T | undefined) => T | undefined,
  ): Promise<{ written: boolean; value: T | undefined }> {
    return tracked(open().then(
      (db) =>
        new Promise((resolve, reject) => {
          let outcome: { written: boolean; value: T | undefined } | undefined
          let failure: unknown
          const tx = db.transaction(storeName, 'readwrite')
          const s = tx.objectStore(storeName)
          const read = s.get(key)
          read.onsuccess = () => {
            let next: T | undefined
            try {
              next = fn(read.result as T | undefined)
            } catch (e) {
              // A throwing mutator must not commit a half-decided write.
              failure = e
              tx.abort()
              return
            }
            if (next === undefined) {
              outcome = { written: false, value: read.result as T | undefined }
              return
            }
            const write = s.keyPath === null ? s.put(next, key) : s.put(next)
            write.onsuccess = () => (outcome = { written: true, value: next })
            tx.commit()
          }
          tx.oncomplete = () =>
            outcome
              ? resolve(outcome)
              : reject(failure ?? tx.error ?? new Error('mutate completed without a result'))
          tx.onerror = () => reject(failure ?? tx.error)
          tx.onabort = () => reject(failure ?? tx.error ?? new Error('mutate aborted'))
        }),
    ))
  }

  async function del(storeName: string, key: IDBValidKey): Promise<void> {
    await writeOne(storeName, (s) => s.delete(key))
  }

  async function clear(storeName: string): Promise<void> {
    await writeOne(storeName, (s) => s.clear())
  }

  async function getAll<T>(storeName: string): Promise<T[]> {
    const s = await store(storeName, 'readonly')
    return requestToPromise(s.getAll())
  }

  async function getAllFromIndex<T>(
    storeName: string,
    indexName: string,
    range?: IDBKeyRange,
  ): Promise<T[]> {
    const s = await store(storeName, 'readonly')
    return requestToPromise(s.index(indexName).getAll(range))
  }

  async function count(storeName: string, range?: IDBKeyRange): Promise<number> {
    const s = await store(storeName, 'readonly')
    return requestToPromise(s.count(range))
  }

  return { get, put, putAll, mutate, del, clear, getAll, getAllFromIndex, count }
}

/** The record this page has open. */
export const { get, put, putAll, mutate, del, clear, getAll, getAllFromIndex, count } = on(openDb)

/** What belongs to the device, whichever record is open: the unlock, the
 * dictionary, and how the app looks. With one record it is all still in that
 * record's own database, so a device that never adds another changes nothing. */
export const device = on(async () => ((await sharedApart()) ? deviceDb() : openDb()))

/** The list of records, in the device database's `records` store. */
export const records = on(deviceDb)

/** One particular record, open or not. */
export const recordDb = (name: string) => on(() => connect(name, MIGRATIONS))
export type Stores = ReturnType<typeof on>

/** Delete one record's database. Its closed handle stays, as it does when another
 * tab deletes it, so that nothing on this page can bring it back empty. */
export async function dropRecord(name: string): Promise<void> {
  const held = handles.get(name)
  await drop(name)
  if (held) handles.set(name, held)
}
