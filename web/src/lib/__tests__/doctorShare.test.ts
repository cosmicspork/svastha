import { describe, expect, it, vi } from 'vitest'

// doctorShare.ts imports the wasm `WasmDataKey` at module load, but these tests
// exercise only the pure builders (which never touch it). The wasm module needs
// a browser, so — as keyvault.test.ts does — stub it; a bare class is enough to
// satisfy the import since no test here calls the seal path (that runs against
// real wasm in e2e).
vi.mock('../svastha', () => ({ WasmDataKey: class {} }))

import {
  applyMedScope,
  base64url,
  base64urlToBytes,
  buildBundle,
  buildShareLink,
  curationForBundle,
  deriveShareCategories,
  filterEventsForScope,
  generateShareToken,
  referencedAttachmentShas,
  referencedDocumentShas,
  resolveShareScope,
  shareStatus,
  shareableEvents,
  SHARE_TOKEN_LEN,
  type DoctorShareRecord,
  type ShareScope,
} from '../doctorShare'
import { conceptKey } from '../summary'
import { toHex, fromHex } from '../hex'
import type { StoredEvent } from '../events'
import { hiddenConceptsFrom, priorityMapFrom, type ConceptStatus, type SignedCurationRecord } from '../curation'
import { CATEGORIES, CATEGORY_META, type Category } from '../category'
import { MOOD, BP_SYSTOLIC, CYCLE_START, OCCUPATION, OCCUPATIONAL_HAZARD } from '../codes'

const RXNORM = 'http://www.nlm.nih.gov/research/umls/rxnorm'

const NON_SENSITIVE = CATEGORIES.filter((c) => !CATEGORY_META[c].sensitive)
const set = (...cats: Category[]) => new Set<Category>(cats)

// The pure builders — token/key encoding, link assembly, bundle shape, and
// scope filtering — are the pinned contract the recipient view parses against,
// so they carry the coverage. The seal/upload path runs against real wasm and a
// live relay in e2e (doctor-share.spec.ts), mirroring how relay.spec.ts covers
// the seal/open codec rather than mocking the AEAD.

const TOKEN_RE = /^[A-Za-z0-9_-]+$/

/** A minimal stored event; only the fields categorize/filter read matter. */
function ev(
  id: string,
  kind: StoredEvent['event']['kind'],
  effective_at: string | null,
  code: StoredEvent['event']['code'] = null,
  value: StoredEvent['event']['value'] = null,
): StoredEvent {
  return {
    event: { id, kind, code, effective_at, value, provenance: { source: 'self', source_doc: null } },
    author: 'a'.repeat(64),
    signature: 'b'.repeat(128),
  }
}

describe('generateShareToken', () => {
  it('is 26 chars from the [A-Za-z0-9_-] alphabet, never a dot', () => {
    for (let i = 0; i < 200; i++) {
      const t = generateShareToken()
      expect(t).toHaveLength(SHARE_TOKEN_LEN)
      expect(SHARE_TOKEN_LEN).toBe(26)
      expect(t).toMatch(TOKEN_RE)
      expect(t).not.toContain('.')
    }
  })

  it('clears the relay ≥22-char unguessability floor', () => {
    expect(generateShareToken().length).toBeGreaterThanOrEqual(22)
  })

  it('is effectively unique across calls', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 1000; i++) seen.add(generateShareToken())
    expect(seen.size).toBe(1000)
  })
})

describe('base64url', () => {
  it('is unpadded and URL-safe, and round-trips', () => {
    // 0xfb 0xff force both a '-' (from '+') and '_' (from '/') and a pad-drop.
    const bytes = new Uint8Array([0xfb, 0xff, 0x00, 0x10])
    const s = base64url(bytes)
    expect(s).not.toContain('=')
    expect(s).not.toContain('+')
    expect(s).not.toContain('/')
    expect(base64urlToBytes(s)).toEqual(bytes)
  })

  it('round-trips a full 32-byte key at every residue length', () => {
    for (const n of [1, 2, 3, 31, 32, 33]) {
      const bytes = new Uint8Array(n).map((_, i) => (i * 37 + 11) & 0xff)
      expect(base64urlToBytes(base64url(bytes))).toEqual(bytes)
    }
  })
})

describe('buildShareLink', () => {
  const key = new Uint8Array(32).fill(7)
  const link = buildShareLink('https://app.example.org', 'TOKEN123456789012345678AB', key, 'https://relay.example.org')

  it('is three dot-separated segments after #/s/', () => {
    const [origin, frag] = link.split('/#/s/')
    expect(origin).toBe('https://app.example.org')
    const parts = frag.split('.')
    expect(parts).toHaveLength(3)
  })

  it('encodes token, key, and relay as the contract specifies', () => {
    const frag = link.split('/#/s/')[1]
    const [token, keySeg, relaySeg] = frag.split('.')
    expect(token).toBe('TOKEN123456789012345678AB')
    expect(base64urlToBytes(keySeg)).toEqual(key)
    expect(new TextDecoder().decode(base64urlToBytes(relaySeg))).toBe('https://relay.example.org')
  })
})

describe('buildBundle', () => {
  const signerHex = '3b'.repeat(32) // a plausible 32-byte Ed25519 public key
  const events = [ev('e1', 'observation', '2026-01-01T09:00:00Z', MOOD)]
  const bundle = buildBundle(events, signerHex, '2026-07-14T12:00:00.000Z')

  it('has the pinned top-level shape', () => {
    expect(bundle.v).toBe(1)
    expect(bundle.created_at).toBe('2026-07-14T12:00:00.000Z')
    expect(bundle.events).toBe(events)
  })

  it('carries the signer as base64url of the 32-byte Ed25519 public key', () => {
    const bytes = base64urlToBytes(bundle.signer)
    expect(bytes).toHaveLength(32)
    expect(toHex(bytes)).toBe(signerHex)
    expect(base64url(fromHex(signerHex))).toBe(bundle.signer)
  })

  it('serializes events in exactly the StoredEvent JSON shape', () => {
    const parsed = JSON.parse(JSON.stringify(bundle)) as typeof bundle
    expect(parsed.events[0]).toEqual(events[0])
  })

  it('omits attachments when there are none, and inlines them when given', () => {
    expect(bundle.attachments).toBeUndefined()
    const withAtt = buildBundle(events, signerHex, '2026-07-14T12:00:00.000Z', { aa: 'AQID' })
    expect(withAtt.attachments).toEqual({ aa: 'AQID' })
  })

  it('omits curation when empty, and inlines the array when given', () => {
    expect(bundle.curation).toBeUndefined()
    const curation = [
      { key: 'status:x', value: { status: 'inactive' }, updated_at: 1, author: 'aa', signature: 'ss' },
    ]
    const withCur = buildBundle(events, signerHex, '2026-07-14T12:00:00.000Z', {}, curation)
    expect(withCur.curation).toEqual(curation)
  })

  it('omits documents when there are none, and inlines them (name + bytes) when given', () => {
    expect(bundle.documents).toBeUndefined()
    const withDocs = buildBundle(events, signerHex, '2026-07-14T12:00:00.000Z', {}, [], {
      dd: { name: 'export.xml', bytes: 'AQID' },
    })
    expect(withDocs.documents).toEqual({ dd: { name: 'export.xml', bytes: 'AQID' } })
  })
})

describe('referencedAttachmentShas', () => {
  const att = (id: string, sha: string) =>
    ev(id, 'document', '2026-01-01T09:00:00Z', null, { attachment: { sha256: sha, mime: 'image/jpeg', size: 1 } })

  it('collects distinct attachment hashes in sha order', () => {
    const events = [att('a', 'bb'), att('b', 'aa'), att('c', 'aa'), ev('t', 'document', 'x', null, { text: 'note' })]
    expect(referencedAttachmentShas(events)).toEqual(['aa', 'bb'])
  })

  it('is empty when no event carries an attachment', () => {
    expect(referencedAttachmentShas([ev('t', 'document', 'x', null, { text: 'note' })])).toEqual([])
  })
})

describe('referencedDocumentShas', () => {
  /** `ev` always stamps `source_doc: null`; this overrides it for these tests. */
  function withSourceDoc(se: StoredEvent, sha: string | null): StoredEvent {
    return { ...se, event: { ...se.event, provenance: { source: 'import', source_doc: sha } } }
  }

  it('collects distinct source-doc hashes in sha order', () => {
    const events = [
      withSourceDoc(ev('a', 'condition', '2026-01-01T00:00:00Z'), 'bb'),
      withSourceDoc(ev('b', 'condition', '2026-01-01T00:00:00Z'), 'aa'),
      withSourceDoc(ev('c', 'condition', '2026-01-01T00:00:00Z'), 'aa'),
      ev('d', 'condition', '2026-01-01T00:00:00Z'),
    ]
    expect(referencedDocumentShas(events)).toEqual(['aa', 'bb'])
  })

  it('is empty when no event carries a source_doc', () => {
    expect(referencedDocumentShas([ev('t', 'condition', '2026-01-01T00:00:00Z')])).toEqual([])
  })
})

describe('filterEventsForScope', () => {
  const mood = ev('mood', 'observation', '2026-03-15T09:00:00Z', MOOD) // 'mind' — sensitive
  const cycleStart = ev('cyc', 'observation', '2026-02-01T09:00:00Z', CYCLE_START) // 'cycle' — sensitive
  const bpEarly = ev('bp-early', 'observation', '2026-02-15T09:00:00Z', BP_SYSTOLIC) // 'vital', in-window
  const bp = ev('bp', 'observation', '2026-06-20T09:00:00Z', BP_SYSTOLIC) // 'vital', out of window
  const undatedMed = ev('med', 'medication_statement', null, null, { text: 'aspirin' }) // 'med'
  const all = [mood, cycleStart, bpEarly, bp, undatedMed]

  const open: ShareScope = { fromIso: null, toIso: null, categories: null }

  it('excludes sensitive categories (cycle, mind) by default but includes every other one, undated included', () => {
    expect(new Set(filterEventsForScope(all, open).map((e) => e.event.id))).toEqual(
      new Set(['bp-early', 'bp', 'med']),
    )
  })

  it('applies a date window on top of the sensitive exclusion, and still drops undated events once bounded', () => {
    const scope: ShareScope = { fromIso: '2026-01-01T00:00:00', toIso: '2026-04-01T00:00:00', categories: null }
    const ids = filterEventsForScope(all, scope).map((e) => e.event.id)
    // mood and cycleStart fall in the window but are sensitive, so a null-scope
    // share excludes them anyway; bp is after the window; undated med is excluded.
    expect(ids).toEqual(['bp-early'])
  })

  it('filters by an explicit category list, which is honored verbatim', () => {
    const scope: ShareScope = { fromIso: null, toIso: null, categories: ['med'] }
    expect(filterEventsForScope(all, scope).map((e) => e.event.id)).toEqual(['med'])
  })

  it('an explicit list naming a sensitive category is the opt-in path — it includes it', () => {
    const scope: ShareScope = { fromIso: null, toIso: null, categories: ['cycle'] }
    expect(filterEventsForScope(all, scope).map((e) => e.event.id)).toEqual(['cyc'])
  })

  it('an explicit list that omits cycle still excludes it, like any other unlisted category', () => {
    const scope: ShareScope = { fromIso: null, toIso: null, categories: ['vital', 'med'] }
    const ids = new Set(filterEventsForScope(all, scope).map((e) => e.event.id))
    expect(ids).toEqual(new Set(['bp-early', 'bp', 'med']))
  })

  it('treats an empty category list as every non-sensitive category, not literally every category', () => {
    const scope: ShareScope = { fromIso: null, toIso: null, categories: [] }
    const ids = new Set(filterEventsForScope(all, scope).map((e) => e.event.id))
    expect(ids).toEqual(new Set(['bp-early', 'bp', 'med']))
  })
})

describe('deriveShareCategories', () => {
  it('materializes an explicit list of every non-sensitive category for the default full selection', () => {
    // The sheet opens with all non-sensitive chips selected and no opt-in on.
    const result = deriveShareCategories(set(...NON_SENSITIVE), set())
    expect(result).toEqual(NON_SENSITIVE)
    expect(result).not.toBeNull() // never rides on the null fallback
  })

  it('honors a subset of chips verbatim, in CATEGORIES order regardless of insertion order', () => {
    expect(deriveShareCategories(set('med', 'vital'), set())).toEqual(['vital', 'med'])
  })

  it('adds an opted-in sensitive category to the explicit list, in CATEGORIES order', () => {
    const result = deriveShareCategories(set(...NON_SENSITIVE), set('cycle'))
    expect(result).toContain('cycle')
    // cycle sits before note/clinical/other in CATEGORIES, so order is preserved.
    expect(result).toEqual(CATEGORIES.filter((c) => c !== 'mind'))
  })

  it('returns just the opted-in category when no chips are selected (opt-in only)', () => {
    expect(deriveShareCategories(set(), set('cycle'))).toEqual(['cycle'])
  })

  it('materializes both opt-ins plus the chips when everything is on', () => {
    expect(deriveShareCategories(set(...NON_SENSITIVE), set('cycle', 'mind'))).toEqual(CATEGORIES)
  })

  it('returns null — the empty sentinel — when nothing is selected and nothing is opted in', () => {
    // The sheet uses this to disable creation; it never becomes a share scope.
    expect(deriveShareCategories(set(), set())).toBeNull()
  })
})

describe('shareStatus', () => {
  const base: DoctorShareRecord = {
    token: 't',
    key: 'k',
    scopeDescription: 'All categories; all dates',
    createdAt: '2026-07-01T00:00:00.000Z',
    expiresAt: '2026-07-08T00:00:00.000Z',
  }
  const now = Date.parse('2026-07-05T00:00:00.000Z')

  it('is active before expiry', () => {
    expect(shareStatus(base, now)).toBe('active')
  })

  it('is expired once past expiresAt', () => {
    expect(shareStatus(base, Date.parse('2026-07-09T00:00:00.000Z'))).toBe('expired')
  })

  it('is revoked whenever revokedAt is set, even before expiry', () => {
    expect(shareStatus({ ...base, revokedAt: '2026-07-03T00:00:00.000Z' }, now)).toBe('revoked')
  })
})

// --- carrying signed curation in the bundle ---

const rec = (key: string, value: unknown, signature = 'sig'): SignedCurationRecord => ({
  key,
  value,
  updated_at: 1,
  author: '3b'.repeat(32),
  signature,
})

const med = (id: string, code: string) =>
  ev(id, 'medication_statement', '2024-01-01T00:00:00Z', { system: RXNORM, code })
const problem = (id: string, code: string) =>
  ev(id, 'condition', '2024-01-01T00:00:00Z', { system: 'snomed', code })

describe('applyMedScope', () => {
  const lisinopril = med('m1', '29046') // concept marked past (inactive)
  const metformin = med('m2', '6809') // current (unstatused → active)
  const cond = problem('c1', '111') // resolved, but always kept
  const bp = ev('bp', 'observation', '2024-01-01T00:00:00Z', BP_SYSTOLIC)
  const all = [lisinopril, metformin, cond, bp]

  const statuses = new Map<string, ConceptStatus>([
    [conceptKey(lisinopril.event), 'inactive'],
    [conceptKey(cond.event), 'inactive'], // a resolved problem — never dropped here
  ])

  it('drops a past medication event by default (current-only list)', () => {
    const ids = applyMedScope(all, statuses, false).map((se) => se.event.id)
    expect(ids).toEqual(['m2', 'c1', 'bp']) // m1 (past med) gone; resolved problem stays
  })

  it('keeps every event when past meds are opted in', () => {
    expect(applyMedScope(all, statuses, true)).toBe(all)
  })

  it('never drops a non-medication event, whatever its status', () => {
    const ids = applyMedScope([cond, bp], statuses, false).map((se) => se.event.id)
    expect(ids).toEqual(['c1', 'bp'])
  })

  it('treats an unstatused medication as current (kept)', () => {
    expect(applyMedScope([metformin], new Map(), false)).toEqual([metformin])
  })
})

describe('applyMedScope with logged doses', () => {
  const dose = (id: string, code: StoredEvent['event']['code'], value: StoredEvent['event']['value'] = null) =>
    ev(id, 'medication_dose', '2024-01-05T00:00:00Z', code, value)
  const lisinopril = med('m1', '29046') // past
  const metformin = med('m2', '6809') // current
  const lisDose = dose('d1', { system: RXNORM, code: '29046' })
  const metDose = dose('d2', { system: RXNORM, code: '6809' })
  const oneOff = dose('d3', null, { text: 'Ibuprofen' })
  const statuses = new Map<string, ConceptStatus>([[conceptKey(lisinopril.event), 'inactive']])

  it('drops a past medication’s doses with it, and keeps the rest', () => {
    const ids = applyMedScope([lisinopril, metformin, lisDose, metDose, oneOff], statuses, false).map(
      (se) => se.event.id,
    )
    expect(ids).toEqual(['m2', 'd2', 'd3'])
  })

  it('drops a past medication’s doses even when its statement is outside the date scope', () => {
    // The statement never reached this filter (a date range left it out); the
    // dose alone would still name the past medication.
    expect(applyMedScope([lisDose, metDose], statuses, false).map((se) => se.event.id)).toEqual(['d2'])
  })

  it('keeps a dose-only medication, which has no status to be past', () => {
    expect(applyMedScope([oneOff], statuses, false)).toEqual([oneOff])
  })

  // Adversarial: the past mark belongs to one exact concept. A dose whose code
  // shares only the system, or whose text differs in case, is someone else's.
  it('does not drop a dose that only resembles the past medication', () => {
    const textPast = ev('m3', 'medication_statement', '2024-01-01T00:00:00Z', null, { text: 'Ibuprofen' })
    const past = new Map<string, ConceptStatus>([
      [conceptKey(lisinopril.event), 'inactive'],
      [conceptKey(textPast.event), 'inactive'],
    ])
    const otherCode = dose('d4', { system: RXNORM, code: '290460' })
    const otherSystem = dose('d5', { system: 'http://hl7.org/fhir/sid/ndc', code: '29046' })
    const otherCase = dose('d6', null, { text: 'ibuprofen' })
    const sameText = dose('d7', null, { text: 'Ibuprofen' }) // the past med itself
    expect(
      applyMedScope([otherCode, otherSystem, otherCase, sameText], past, false).map((se) => se.event.id),
    ).toEqual(['d4', 'd5', 'd6'])
  })

  it('carries a medication’s name override for a bundle holding only its doses', () => {
    const kMet = conceptKey(metformin.event)
    const records = [rec(`name:${kMet}`, { display: 'Sugar pill' }), rec(`regimen:${kMet}`, { dose: '500 mg' })]
    expect(curationForBundle([metDose], records).map((r) => r.key)).toEqual([`name:${kMet}`, `regimen:${kMet}`])
    expect(curationForBundle([oneOff], records)).toEqual([])
  })
})

describe('curationForBundle', () => {
  const lisinopril = med('m1', '29046')
  const metformin = med('m2', '6809')
  const cond = problem('c1', '111')
  const events = [lisinopril, metformin, cond]

  const kLis = conceptKey(lisinopril.event)
  const kMet = conceptKey(metformin.event)
  const kCond = conceptKey(cond.event)

  it('carries only status:/name:/regimen: records for concepts present in the bundle', () => {
    const records: SignedCurationRecord[] = [
      rec(`status:${kLis}`, { status: 'inactive' }),
      rec(`name:${kMet}`, { display: 'BP + sugar combo' }),
      rec(`status:${kCond}`, { status: 'inactive' }),
      rec(`regimen:${kMet}`, { dose: '500 mg', schedule: 'twice a day', route: 'mouth' }),
      rec(`status:medication_statement|${RXNORM}|99999`, { status: 'inactive' }), // concept not in bundle
      rec(`tag:m1`, { tags: ['a'] }), // never carried, even for an included event
      rec(`hide:m1`, { hidden: true }), // never carried
      rec(`note:c1`, { text: 'x' }), // never carried
      rec(`label:m1`, { text: 'x' }), // never carried
    ]
    const carried = curationForBundle(events, records)
    expect(carried.map((r) => r.key).sort()).toEqual(
      [`status:${kLis}`, `name:${kMet}`, `status:${kCond}`, `regimen:${kMet}`].sort(),
    )
  })

  it('drops an unsigned regimen record, exactly as it does an unsigned status', () => {
    const unsigned = rec(`regimen:${kMet}`, { schedule: 'nightly' }, '')
    expect(curationForBundle(events, [unsigned])).toEqual([])
  })

  it('drops a regimen for a concept the bundle does not carry — the shape-leak guard', () => {
    // A regimen names a real medication in prose ("Warfarin 5 mg, nightly").
    // Carrying one for a concept the scope excluded would tell the recipient the
    // medication exists at all, which is precisely what the scope decided not to.
    const outside = rec(`regimen:medication_statement|${RXNORM}|99999`, {
      dose: '5 mg',
      prescriber: 'Dr. Who',
    })
    expect(curationForBundle(events, [outside])).toEqual([])
  })

  it('never carries a tag/hide/note, whatever else rides along', () => {
    const records: SignedCurationRecord[] = [
      rec(`tag:m2`, { tags: ['x'] }),
      rec(`hide:m2`, { hidden: true }),
      rec(`note:m2`, { text: 'private' }),
      rec(`fav:med:abc`, { label: 'x' }),
      rec(`regimen:${kMet}`, { schedule: 'nightly' }),
    ]
    expect(curationForBundle(events, records).map((r) => r.key)).toEqual([`regimen:${kMet}`])
  })

  it('carries targets only for measures in the bundle, and never a cleared or unsigned one', () => {
    const q = (code: string, unit: string) =>
      ev(`q${code}`, 'observation', '2026-01-01', { system: 'http://loinc.org', code }, {
        quantity: { value: '100', unit: { system: 'http://unitsofmeasure.org', code: unit } },
      } as StoredEvent['event']['value'])
    const bundle = [q('2339-0', 'mg/dL'), q('4548-4', '%'), q('8480-6', 'mm[Hg]')]
    const t = { high: '130', unit: 'mg/dL' }
    const records = [
      rec('target:glucose#fasting', t),
      rec('target:http://loinc.org|4548-4', { high: '6.9', unit: '%' }),
      rec('target:bp#systolic', t, ''), // unsigned
      rec('target:bp#diastolic', {}), // cleared
      rec('target:bp', t), // not a key any build writes
      rec('target:glucose#secret', t), // nor this
      rec('target:weight', t), // measure not in the bundle
      rec('target:http://loinc.org|62292-8', t), // nor this one
    ]
    expect(curationForBundle(bundle, records).map((r) => r.key)).toEqual([
      'target:glucose#fasting',
      'target:http://loinc.org|4548-4',
    ])
    expect(curationForBundle([], records)).toEqual([])
  })

  // The composition the sheet actually runs (applyMedScope → curationForBundle).
  // Ordering is the whole guarantee: scope first, then narrow curation to what
  // survived. Reverse them and the past med's regimen rides along.
  it('drops a past med\u2019s regimen when past meds are excluded', () => {
    const statuses = new Map<string, ConceptStatus>([[kLis, 'inactive']])
    const regimens = [rec(`regimen:${kLis}`, { dose: '10 mg' }), rec(`regimen:${kMet}`, { dose: '500 mg' })]

    const scoped = applyMedScope(events, statuses, false)
    expect(curationForBundle(scoped, regimens).map((r) => r.key)).toEqual([`regimen:${kMet}`])

    // Opting past meds in brings it back — the same records, a different scope.
    const withPast = applyMedScope(events, statuses, true)
    expect(curationForBundle(withPast, regimens).map((r) => r.key).sort()).toEqual(
      [`regimen:${kLis}`, `regimen:${kMet}`].sort(),
    )
  })

  it('drops an unsigned record — a recipient outside the vault can only trust a signature', () => {
    const unsigned = rec(`status:${kLis}`, { status: 'inactive' }, '') // empty signature
    expect(curationForBundle(events, [unsigned])).toEqual([])
  })

  it('is empty when no record matches an in-bundle concept', () => {
    expect(curationForBundle([cond], [rec(`status:${kLis}`, { status: 'inactive' })])).toEqual([])
  })
})

describe('resolveShareScope (locked)', () => {
  // The lock is the guarantee that a sheet opened to share one thing shares
  // only that thing. Every case here sets the hidden controls to something
  // wider than the preset: a resolver that read them would sweep the extra in.
  const wideOpen = {
    selected: set(...NON_SENSITIVE),
    sensitiveOn: set('cycle', 'mind'),
    fromDate: '2026-01-01',
    toDate: '2026-06-30',
  }

  it('ignores every selected chip and opt-in behind the lock', () => {
    const scope = resolveShareScope({ locked: true, preset: ['med'], ...wideOpen })
    expect(scope.categories).toEqual(['med'])
  })

  it('ignores the date pickers behind the lock', () => {
    const scope = resolveShareScope({ locked: true, preset: ['med'], ...wideOpen })
    expect(scope.fromIso).toBeNull()
    expect(scope.toIso).toBeNull()
  })

  it('returns the empty sentinel for an empty preset rather than everything', () => {
    // Null disables creation upstream; a fallthrough to "every non-sensitive
    // category" would turn a misconfigured lock into a full-record share.
    expect(resolveShareScope({ locked: true, preset: [], ...wideOpen }).categories).toBeNull()
    expect(resolveShareScope({ locked: true, preset: null, ...wideOpen }).categories).toBeNull()
  })

  it('normalizes a preset to CATEGORIES order without duplicates', () => {
    const scope = resolveShareScope({
      locked: true,
      preset: ['med', 'vital', 'med'],
      ...wideOpen,
    })
    expect(scope.categories).toEqual(['vital', 'med'])
  })

  it('scopes real events to the preset alone', () => {
    // End of the chain, not just the shape: a locked med scope over a mixed
    // record yields the med events and nothing else.
    const events = [
      ev('bp', 'observation', '2026-02-01T00:00:00+00:00', {
        system: 'http://loinc.org',
        code: '8480-6',
      }),
      ev('med', 'medication_statement', '2026-02-01T00:00:00+00:00'),
      ev('alg', 'allergy_intolerance', '2026-02-01T00:00:00+00:00'),
    ]
    const scope = resolveShareScope({ locked: true, preset: ['med'], ...wideOpen })
    expect(filterEventsForScope(events, scope).map((e) => e.event.id)).toEqual(['med'])
  })
})

describe('resolveShareScope (unlocked)', () => {
  it('derives from the controls exactly as the sheet always has', () => {
    const scope = resolveShareScope({
      locked: false,
      preset: ['med'],
      selected: set('vital'),
      sensitiveOn: set('cycle'),
      fromDate: '2026-01-01',
      toDate: '2026-06-30',
    })
    // The preset is initial UI state only; unlocked, the controls win.
    expect(scope.categories).toEqual(['vital', 'cycle'])
    expect(scope.fromIso).toBe('2026-01-01T00:00:00')
    expect(scope.toIso).toBe('2026-06-30T23:59:59.999')
  })

  it('keeps the empty-selection sentinel', () => {
    const scope = resolveShareScope({
      locked: false,
      preset: null,
      selected: set(),
      sensitiveOn: set(),
      fromDate: '',
      toDate: '',
    })
    expect(scope.categories).toBeNull()
    expect(scope.fromIso).toBeNull()
  })
})

describe('curationForBundle: priority:', () => {
  const cancer = problem('c1', '363346000')
  const knee = problem('c2', '239873007')
  const lisinopril = med('m1', '29046')
  const events = [cancer, knee, lisinopril]
  const kCancer = conceptKey(cancer.event)
  const kKnee = conceptKey(knee.event)

  it('carries a pinned record for a concept in the bundle', () => {
    const pinned = rec(`priority:${kCancer}`, { priority: 'pinned' })
    expect(curationForBundle(events, [pinned])).toEqual([pinned])
  })

  it('never carries a hidden record, even for a concept the bundle carries', () => {
    // The sheet drops a hidden concept's events before this runs, so in
    // practice the concept check already fails. This is the second lock: a
    // hide must not ride along even if a caller skipped that filter.
    expect(curationForBundle(events, [rec(`priority:${kKnee}`, { priority: 'hidden' })])).toEqual([])
  })

  it('never carries a pin for a concept outside the bundle', () => {
    const outside = rec('priority:condition|snomed|99999', { priority: 'pinned' })
    expect(curationForBundle(events, [outside])).toEqual([])
  })

  it('carries nothing for a cleared or malformed priority', () => {
    // Only exactly `{ priority: 'pinned' }` (plus ignored siblings) is a pin.
    for (const value of [{ priority: '' }, { priority: 'PINNED' }, { priority: true }, 'pinned', null, { pinned: true }]) {
      expect(curationForBundle(events, [rec(`priority:${kCancer}`, value)]), JSON.stringify(value)).toEqual([])
    }
  })

  it('drops an unsigned pin', () => {
    expect(curationForBundle(events, [rec(`priority:${kCancer}`, { priority: 'pinned' }, '')])).toEqual([])
  })

  // The composition the sheet runs: shareableEvents → (scope) → curationForBundle.
  // A hidden concept leaves the events, so nothing about it — not its status,
  // name, or priority — survives the concept check.
  it('carries nothing at all for a hidden concept once its events are dropped', () => {
    const records = [
      rec(`priority:${kKnee}`, { priority: 'hidden' }),
      rec(`status:${kKnee}`, { status: 'inactive' }),
      rec(`name:${kKnee}`, { display: 'Runner’s knee' }),
      rec(`priority:${kCancer}`, { priority: 'pinned' }),
    ]
    const hidden = hiddenConceptsFrom(priorityMapFrom(records))
    const visible = shareableEvents(events, new Set(), hidden)
    expect(curationForBundle(visible, records).map((r) => r.key)).toEqual([`priority:${kCancer}`])
  })
})

describe('shareableEvents', () => {
  const ICD10 = 'http://hl7.org/fhir/sid/icd-10-cm'
  const SNOMED_URI = 'http://snomed.info/sct'
  const knee = (id: string, at: string | null) => ev(id, 'condition', at, { system: SNOMED_URI, code: '239873007' })
  const kKnee = `condition|${SNOMED_URI}|239873007`

  it('drops every event of a hidden concept, across dates and undated', () => {
    const events = [
      knee('k1', '2019-03-01T00:00:00Z'),
      knee('k2', '2023-11-20T00:00:00Z'),
      knee('k3', null),
      problem('c1', '111'),
      med('m1', '29046'),
    ]
    const ids = shareableEvents(events, new Set(), new Set([kKnee])).map((se) => se.event.id)
    expect(ids).toEqual(['c1', 'm1'])
  })

  it('applies event-level hides and concept-level hides together', () => {
    const events = [knee('k1', '2019-03-01T00:00:00Z'), problem('c1', '111'), med('m1', '29046')]
    const ids = shareableEvents(events, new Set(['m1']), new Set([kKnee])).map((se) => se.event.id)
    expect(ids).toEqual(['c1'])
  })

  it('returns the input untouched when nothing is hidden', () => {
    const events = [knee('k1', null), med('m1', '29046')]
    expect(shareableEvents(events, new Set(), new Set())).toBe(events)
  })

  it('does not drop a concept that shares the code but not the system', () => {
    const events = [knee('k1', '2019-03-01T00:00:00Z'), ev('i1', 'condition', '2020-01-01T00:00:00Z', { system: ICD10, code: '239873007' })]
    const ids = shareableEvents(events, new Set(), new Set([kKnee])).map((se) => se.event.id)
    expect(ids).toEqual(['i1'])
  })

  it('does not drop a concept that shares the code but not the kind', () => {
    const events = [
      knee('k1', '2019-03-01T00:00:00Z'),
      ev('a1', 'allergy_intolerance', '2020-01-01T00:00:00Z', null, { coded: { system: SNOMED_URI, code: '239873007' } }),
    ]
    const ids = shareableEvents(events, new Set(), new Set([kKnee])).map((se) => se.event.id)
    expect(ids).toEqual(['a1'])
  })

  it('drops a free-text concept by its text, and not a neighbour with similar text', () => {
    const events = [
      ev('t1', 'condition', '2020-01-01T00:00:00Z', null, { text: 'Bad knee' }),
      ev('t2', 'condition', '2021-01-01T00:00:00Z', null, { text: 'Bad knee (left)' }),
      ev('t3', 'medication_statement', '2021-01-01T00:00:00Z', null, { text: 'Bad knee' }),
    ]
    const ids = shareableEvents(events, new Set(), new Set(['condition||Bad knee'])).map((se) => se.event.id)
    expect(ids).toEqual(['t2', 't3'])
  })
})

describe('work history in a doctor share', () => {
  const job = ev('job', 'observation', '2019-01-01T00:00:00+00:00', OCCUPATION, { text: 'welder' })
  const hazard = ev('haz', 'observation', '2019-01-01T00:00:00+00:00', OCCUPATIONAL_HAZARD, { text: 'asbestos' })
  const mood = ev('mood', 'observation', '2019-01-01T00:00:00+00:00', MOOD)

  it('is included by a default (null) scope, unlike the sensitive categories beside it', () => {
    const ids = filterEventsForScope([job, hazard, mood], { fromIso: null, toIso: null, categories: null }).map(
      (e) => e.event.id,
    )
    expect(ids).toEqual(['job', 'haz'])
  })

  it('carries a past-job status and a rename for the shared job, and nothing for a job left out', () => {
    const other = ev('job2', 'observation', '2012-01-01T00:00:00+00:00', OCCUPATION, { text: 'cook' })
    const kJob = conceptKey(job.event)
    const kOther = conceptKey(other.event)
    expect(kJob).not.toBe(kOther)
    const records = [
      rec(`status:${kJob}`, { status: 'inactive' }),
      rec(`name:${kJob}`, { display: 'Pipe welder' }),
      rec(`status:${kOther}`, { status: 'inactive' }),
    ]
    expect(curationForBundle([job, hazard], records).map((r) => r.key)).toEqual([
      `status:${kJob}`,
      `name:${kJob}`,
    ])
  })

  it('keeps a past job in the bundle: the meds-only past filter does not touch it', () => {
    const statuses = new Map<string, ConceptStatus>([[conceptKey(job.event), 'inactive']])
    expect(applyMedScope([job, hazard], statuses, false)).toEqual([job, hazard])
  })
})

describe('curationForBundle: allergy:', () => {
  const pen = ev('a1', 'allergy_intolerance', '2024-01-01T00:00:00Z', null, {
    coded: { system: 'rxnorm', code: '7980', display: 'Penicillin' },
  })
  const latex = ev('a2', 'allergy_intolerance', '2024-01-01T00:00:00Z', null, {
    coded: { system: 'snomed', code: '111088007', display: 'Latex' },
  })
  const events = [pen]
  const kPen = conceptKey(pen.event)
  const kLatex = conceptKey(latex.event)

  it('carries an allergy record for a concept in the bundle', () => {
    const r = rec(`allergy:${kPen}`, { category: 'medication', severity: 'severe' })
    expect(curationForBundle(events, [r])).toEqual([r])
  })

  it('never carries one for a concept outside the bundle', () => {
    expect(curationForBundle(events, [rec(`allergy:${kLatex}`, { severity: 'severe' })])).toEqual([])
  })

  it('drops an unsigned record', () => {
    expect(curationForBundle(events, [rec(`allergy:${kPen}`, { severity: 'severe' }, '')])).toEqual([])
  })

  it('never carries the details of a hidden allergy', () => {
    const records = [
      rec(`priority:${kLatex}`, { priority: 'hidden' }),
      rec(`allergy:${kLatex}`, { reaction: 'anaphylaxis', severity: 'severe' }),
      rec(`allergy:${kPen}`, { reaction: 'rash' }),
    ]
    const hidden = hiddenConceptsFrom(priorityMapFrom(records))
    const visible = shareableEvents([pen, latex], new Set(), hidden)
    expect(curationForBundle(visible, records).map((r) => r.key)).toEqual([`allergy:${kPen}`])
  })
})

describe('curationForBundle: documents and providers', () => {
  const page = (id: string) =>
    ev(id, 'document', '2026-03-14', null, { attachment: { sha256: id, mime: 'image/jpeg', size: 1 } })
  const visit = (id: string, text: string) => ev(id, 'encounter', '2026-03-14', null, { text })
  const keys = (events: StoredEvent[], records: SignedCurationRecord[]) =>
    curationForBundle(events, records).map((r) => r.key)
  const rao = { type: 'prescription', provider: 'Dr. Rao', date: '2026-03-14' }

  it('carries a description only with its own page', () => {
    const records = [rec('doc:p1', rao), rec('doc:p2', rao), rec('doc:n1', rao)]
    expect(keys([page('p1'), ev('n1', 'document', '2026-03-14', null, { text: 'a note' })], records)).toEqual(['doc:p1'])
    expect(keys([], records)).toEqual([])
  })

  it('carries no cleared, empty or unsigned description', () => {
    expect(keys([page('p1')], [rec('doc:p1', {})])).toEqual([])
    expect(keys([page('p1')], [rec('doc:p1', { provider: 7 })])).toEqual([])
    expect(keys([page('p1')], [rec('doc:p1', rao, '')])).toEqual([])
  })

  it('carries a provider only for a name already in the share', () => {
    const providers = [
      rec('provider:a', { name: 'Dr. Rao', display: 'Dr. Anita Rao' }),
      rec('provider:b', { name: 'Dr. Sen', kind: 'doctor' }),
      rec('provider:c', { name: 'Oncology Centre', kind: 'hospital' }),
    ]
    const described = [rec('doc:p1', rao), rec('doc:left-out', { provider: 'Oncology Centre' })]
    expect(keys([page('p1'), visit('v1', 'Dr. Sen — follow-up')], [...providers, ...described])).toEqual([
      'provider:a',
      'provider:b',
      'doc:p1',
    ])
    // Described, but the page stayed behind.
    expect(keys([visit('v2', 'Somebody else')], [...providers, ...described])).toEqual([])
  })

  it('does not let a visit reason or a shown name pull a provider in', () => {
    const providers = [
      rec('provider:a', { name: 'Oncology Centre' }),
      rec('provider:b', { name: 'Secret clinic', display: 'Dr. Sen' }),
    ]
    expect(keys([visit('v1', 'Dr. Sen — Oncology Centre')], providers)).toEqual([])
  })

  it('carries only the provider record that wins, not the name it replaced', () => {
    const old = { ...rec('provider:a', { name: 'Dr. Sen', display: 'Old name' }), updated_at: 1 }
    const now = { ...rec('provider:b', { name: 'Dr. Sen', display: 'New name' }), updated_at: 2 }
    expect(keys([visit('v1', 'Dr. Sen')], [old, now])).toEqual(['provider:b'])
  })
})
