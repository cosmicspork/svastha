import { test, expect, type Page } from '@playwright/test'
import { onboardViaUI, connectRelayViaUI, logBP, logFood, PASSPHRASE, RELAY } from './helpers'

const RXNORM = 'http://www.nlm.nih.gov/research/umls/rxnorm'

// Relative to the cwd Playwright runs from (`web/`), same fixture import.spec.ts
// uses.
const FHIR_BUNDLE = '../fixtures/fhir/bundle-minimal.json'

// Owner-side doctor share, end to end against the live relay: log an event,
// mint a share through the real UI, then confirm the relay serves the sealed
// bundle by its bearer token and that it opens under the link's key with the
// AAD the contract pins (the token bytes). This is the seal + upload half of
// the pinned share contract the recipient view consumes.
test('create a doctor share and fetch the sealed bundle from the relay', async ({ page }) => {
  await onboardViaUI(page)
  await connectRelayViaUI(page)
  await logBP(page, '128', '82')

  await page.evaluate(() => {
    window.location.hash = '#/share/doctor'
  })
  await page.getByTestId('new-doctor-link').click()

  // Default scope (everything), default 7-day expiry.
  await page.getByTestId('share-create').click()

  await expect(page.getByTestId('share-link')).toBeVisible()
  await expect(page.getByTestId('share-qr').locator('svg')).toBeVisible()
  const link = (await page.getByTestId('share-link').innerText()).trim()

  // Link shape: {origin}/#/s/{token}.{key}.{relay}, three dot segments.
  const frag = link.split('/#/s/')[1]
  const [token, keySeg, relaySeg] = frag.split('.')
  expect(token.length).toBeGreaterThanOrEqual(22)
  expect(token).toMatch(/^[A-Za-z0-9_-]+$/)

  // The relay serves the bundle unauthenticated by token, and it opens under
  // the key + token-AAD from the link into the pinned bundle JSON.
  const bundle = await page.evaluate(
    async ({ relay, token, keySeg, relaySeg }) => {
      const b64urlToBytes = (s: string) => {
        const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
        const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4))
        const bin = atob(b64 + pad)
        return Uint8Array.from(bin, (c) => c.charCodeAt(0))
      }
      const relayOrigin = new TextDecoder().decode(b64urlToBytes(relaySeg))
      const res = await fetch(`${relayOrigin}/v0/share/${token}`)
      if (res.status !== 200) return { status: res.status }
      const sealed = new Uint8Array(await res.arrayBuffer())

      const { initSvastha, WasmDataKey } = await import('/src/lib/svastha.ts')
      await initSvastha()
      const key = WasmDataKey.from_bytes(b64urlToBytes(keySeg))
      const aad = new TextEncoder().encode(token)
      const json = new TextDecoder().decode(key.open(sealed, aad))
      const parsed = JSON.parse(json)
      return {
        status: 200,
        relayMatches: relayOrigin === relay,
        v: parsed.v,
        signerLen: b64urlToBytes(parsed.signer).length,
        eventCount: parsed.events.length,
        firstAuthorIsHex: /^[0-9a-f]{64}$/.test(parsed.events[0]?.author ?? ''),
      }
    },
    { relay: RELAY, token, keySeg, relaySeg },
  )

  expect(bundle.status).toBe(200)
  expect(bundle.relayMatches).toBe(true)
  expect(bundle.v).toBe(1)
  expect(bundle.signerLen).toBe(32) // 32-byte Ed25519 public key
  expect(bundle.eventCount).toBeGreaterThanOrEqual(2) // the BP pair
  expect(bundle.firstAuthorIsHex).toBe(true)

  // Revoke, and the relay stops serving the bundle (410 Gone). The manage list
  // lives on the Doctor screen now, so close the sheet (Done) to reveal it.
  await page.getByTestId('share-done').click()
  await page.getByTestId(`revoke-${token}`).click()
  await expect(page.getByTestId(`share-status-${token}`)).toHaveText('revoked')
  const afterRevoke = await page.request.get(`${RELAY}/v0/share/${token}`, { failOnStatusCode: false })
  expect(afterRevoke.status()).toBe(410)
})

// Sensitive-by-default: cycle rides along only when the owner opts it in. The
// default share must not carry a period-start event, and the preview must not
// grow a cycle section until the opt-in toggle is on. This is the privacy
// guarantee of the sensitive-sharing work, exercised end to end against the
// live relay.
test('doctor share opt-in: cycle is excluded by default and included only when toggled on', async ({
  page,
}) => {
  await onboardViaUI(page)
  await connectRelayViaUI(page)
  await logBP(page, '118', '76')

  // The cycle log form lands in a sibling PR, so seed a period-start event
  // through the same signed-append path the UI uses (logEvent), not the DB
  // directly — a real signed StoredEvent is what the share must exclude.
  await page.evaluate(async () => {
    const { logEvent } = await import('/src/lib/events.ts')
    const { CYCLE_START } = await import('/src/lib/codes.ts')
    await logEvent([
      { kind: 'observation', code: CYCLE_START, effective_at: '2026-07-01T09:00:00+00:00', value: null },
    ])
  })

  await page.evaluate(() => {
    window.location.hash = '#/share/doctor'
  })
  await page.getByTestId('new-doctor-link').click()

  // Default scope (all non-sensitive chips selected, opt-in off): the preview
  // carries no cycle section.
  await page.getByTestId('share-preview-toggle').click()
  await expect(page.getByTestId('clinician-summary')).toBeVisible()
  await expect(page.getByTestId('summary-section-cycle')).toHaveCount(0)

  await page.getByTestId('share-create').click()
  await expect(page.getByTestId('share-link')).toBeVisible()
  const link = (await page.getByTestId('share-link').innerText()).trim()
  const frag = link.split('/#/s/')[1]
  const [token, keySeg, relaySeg] = frag.split('.')

  const defaultBundle = await page.evaluate(
    async ({ token, keySeg, relaySeg }) => {
      const b64urlToBytes = (s: string) => {
        const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
        const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4))
        return Uint8Array.from(atob(b64 + pad), (c) => c.charCodeAt(0))
      }
      const relayOrigin = new TextDecoder().decode(b64urlToBytes(relaySeg))
      const res = await fetch(`${relayOrigin}/v0/share/${token}`)
      const sealed = new Uint8Array(await res.arrayBuffer())
      const { initSvastha, WasmDataKey } = await import('/src/lib/svastha.ts')
      await initSvastha()
      const key = WasmDataKey.from_bytes(b64urlToBytes(keySeg))
      const json = new TextDecoder().decode(key.open(sealed, new TextEncoder().encode(token)))
      const parsed = JSON.parse(json)
      return {
        eventCount: parsed.events.length,
        hasCycle: parsed.events.some((e: { event?: { code?: { code?: string } } }) => e?.event?.code?.code === 'cycle-start'),
      }
    },
    { token, keySeg, relaySeg },
  )

  expect(defaultBundle.hasCycle).toBe(false) // the privacy guarantee
  expect(defaultBundle.eventCount).toBeGreaterThanOrEqual(2) // the BP pair, cycle excluded

  // Turn Cycle on and the preview grows a cycle section over the same events.
  await page.getByTestId('share-another').click()
  await page.getByTestId('optin-cycle').click()
  await page.getByTestId('share-preview-toggle').click()
  await expect(page.getByTestId('summary-section-cycle')).toBeVisible()
})

// The create half above and share-recipient.spec.ts's cold-load half were each
// written on their own branch, so neither could exercise the seam: a real
// share minted through the UI, opened by a browser that never ran Svastha, and
// reading data it actually decrypted. This is that seam, plus revocation
// closing the door on an already-open recipient tab.
test('doctor share: create in one browser, read decrypted data in a fresh one, then revoke closes the door', async ({
  browser,
}) => {
  const ownerContext = await browser.newContext()
  const ownerPage = await ownerContext.newPage()
  await onboardViaUI(ownerPage)
  await connectRelayViaUI(ownerPage)

  // Two events of different kinds so the shared bundle is more than the BP
  // pair alone.
  await logBP(ownerPage, '128', '82')
  await logFood(ownerPage, 'oatmeal')

  await ownerPage.evaluate(() => {
    window.location.hash = '#/share/doctor'
  })
  await ownerPage.getByTestId('new-doctor-link').click()
  await ownerPage.getByTestId('share-create').click()

  await expect(ownerPage.getByTestId('share-link')).toBeVisible()
  const link = (await ownerPage.getByTestId('share-link').innerText()).trim()
  const token = link.split('/#/s/')[1].split('.')[0]

  // A fresh context, standing in for the doctor's browser: it has never run
  // Svastha and holds no vault of its own.
  const doctorContext = await browser.newContext()
  const doctorPage = await doctorContext.newPage()
  await doctorPage.goto(link)

  await expect(doctorPage.getByRole('heading', { name: 'Shared medical record' })).toBeVisible({
    timeout: 15_000,
  })
  // The BP (2 events) plus the food log (1 event): all three verify.
  await expect(doctorPage.getByTestId('share-verify')).toContainText('3 records verified')
  await expect(doctorPage.getByTestId('clinician-summary')).toContainText('128/82')

  // Cold load: nothing vault-like ever booted in the doctor's tab.
  await expect(doctorPage.getByTestId('generate-mnemonic')).toHaveCount(0)
  await expect(doctorPage.getByTestId('nav-settings')).toHaveCount(0)

  // Owner revokes from the manage list on the Doctor screen (close the result
  // sheet with Done first, same as the create-only test above).
  await ownerPage.getByTestId('share-done').click()
  await ownerPage.getByTestId(`revoke-${token}`).click()
  await expect(ownerPage.getByTestId(`share-status-${token}`)).toHaveText('revoked')

  // The doctor's already-open tab, reloaded, now gets the honest
  // expired-or-withdrawn state instead of data.
  await doctorPage.reload()
  await expect(doctorPage.getByTestId('share-error')).toBeVisible({ timeout: 15_000 })
  await expect(doctorPage.getByTestId('share-error')).toContainText('expired or was withdrawn')

  await ownerContext.close()
  await doctorContext.close()
})

// The split puts management first: existing links live on the Doctor screen,
// not behind the create sheet. A fresh visit lists them and revokes in place —
// no need to open "New link" at all.
test('the Doctor screen lists and revokes an existing link without opening the create sheet', async ({
  page,
}) => {
  await onboardViaUI(page)
  await connectRelayViaUI(page)
  await logBP(page, '118', '76')

  // Mint one link, then close the sheet so only the manage list remains.
  await page.evaluate(() => {
    window.location.hash = '#/share/doctor'
  })
  await page.getByTestId('new-doctor-link').click()
  await page.getByTestId('share-create').click()
  await expect(page.getByTestId('share-link')).toBeVisible()
  const link = (await page.getByTestId('share-link').innerText()).trim()
  const token = link.split('/#/s/')[1].split('.')[0]
  await page.getByTestId('share-done').click()

  // Re-enter the screen cold: the create sheet is not open (no create button on
  // screen), yet the link is listed and shows the honest revocation caveat.
  await page.evaluate(() => {
    window.location.hash = '#/'
  })
  await page.evaluate(() => {
    window.location.hash = '#/share/doctor'
  })
  await expect(page.getByTestId(`share-status-${token}`)).toHaveText('active')
  await expect(page.getByTestId('share-create')).toHaveCount(0)
  await expect(page.getByTestId('doctor-honest')).toBeVisible()

  await expect(page.getByTestId(`reshow-copy-${token}`)).toBeVisible()
  await page.getByTestId(`reshow-qr-${token}`).click()
  await expect(page.getByTestId(`reshow-qr-svg-${token}`).locator('svg')).toBeVisible()

  await page.getByTestId(`revoke-${token}`).click()
  await expect(page.getByTestId(`share-status-${token}`)).toHaveText('revoked')
  const afterRevoke = await page.request.get(`${RELAY}/v0/share/${token}`, {
    failOnStatusCode: false,
  })
  expect(afterRevoke.status()).toBe(410)
})

// The finale: the owner's signed concept curation crosses the vault boundary
// inside a share, and the recipient renders the owner's real Current/Past split
// and name override — verified against the same signer that signed the events.
// Exercises the whole chain end to end: mark a med past and rename another
// through the owner's summary (real signed `cur-` writes), then mint two shares
// (default current-only, and include-past) and read each in a fresh browser.
test('doctor share carries verified curation: current-only by default, past on opt-in, and a name override', async ({
  browser,
}) => {
  const ownerContext = await browser.newContext()
  const ownerPage = await ownerContext.newPage()
  await onboardViaUI(ownerPage)

  // Two coded meds (the quick-log form only writes free-text meds, which carry
  // no code line to demote under a rename), seeded through the signing path.
  await ownerPage.evaluate(
    async ({ rxnorm }) => {
      const { logEvent } = await import('/src/lib/events.ts')
      await logEvent([
        { kind: 'medication_statement', code: { system: rxnorm, code: '29046', display: 'Lisinopril' }, effective_at: '2024-01-01T00:00:00+00:00', value: null },
        { kind: 'medication_statement', code: { system: rxnorm, code: '6809', display: 'Metformin' }, effective_at: '2024-02-01T00:00:00+00:00', value: null },
      ])
    },
    { rxnorm: RXNORM },
  )

  // Reload so the seeded events hydrate the summary from IndexedDB, then curate.
  await ownerPage.reload()
  await unlock(ownerPage)
  await openSummary(ownerPage)
  await expect(currentMeds(ownerPage).filter({ hasText: 'Lisinopril' })).toHaveCount(1)

  // Mark Lisinopril past (leaves Current for the collapsed Past group). A short
  // press expands the row; the status sheet is behind its panel's curate button.
  const lisinopril = currentMeds(ownerPage).filter({ hasText: 'Lisinopril' })
  await lisinopril.getByTestId('summary-row-trigger').click()
  await lisinopril.getByTestId('summary-row-curate').click()
  await ownerPage.getByTestId('action-toggle-status').click()
  await expect(currentMeds(ownerPage).filter({ hasText: 'Lisinopril' })).toHaveCount(0)

  // Rename Metformin — the override leads, the code stays in its panel.
  const metformin = currentMeds(ownerPage).filter({ hasText: 'Metformin' })
  await metformin.getByTestId('summary-row-trigger').click()
  await metformin.getByTestId('summary-row-curate').click()
  await ownerPage.getByTestId('action-name-input').fill('BP + sugar combo')
  await ownerPage.getByTestId('action-save').click()
  await expect(currentMeds(ownerPage).filter({ hasText: 'BP + sugar combo' })).toHaveCount(1)

  // Connect the relay now (after curating) and open the share screen.
  await connectRelayViaUI(ownerPage)
  await ownerPage.evaluate(() => (window.location.hash = '#/share/doctor'))

  // --- Default scope: current-only. The recipient sees the renamed current med
  // and NO past med at all. ---
  await ownerPage.getByTestId('new-doctor-link').click()
  await ownerPage.getByTestId('share-create').click()
  await expect(ownerPage.getByTestId('share-link')).toBeVisible()
  const defaultLink = (await ownerPage.getByTestId('share-link').innerText()).trim()

  // A meds-only bundle renders as the pharmacy list, so the curation is read
  // there — same records, same verify-or-drop path, a reader-facing layout.
  const defaultDoc = await openAsRecipient(browser, defaultLink)
  const defaultMeds = defaultDoc.getByTestId('pharmacy-list')
  await expect(defaultMeds).toContainText('BP + sugar combo')
  // The override leads; the source code rides along beside it (#86 rendering,
  // threaded through the read-only recipient path).
  const renamedRow = defaultDoc
    .getByTestId('pharmacy-row')
    .filter({ hasText: 'BP + sugar combo' })
  await expect(renamedRow.getByTestId('pharmacy-code')).toContainText('RxNorm 6809')
  // Lisinopril is past — excluded entirely from the default share.
  await expect(defaultMeds).not.toContainText('Lisinopril')
  await expect(defaultDoc.getByTestId('pharmacy-past-toggle')).toHaveCount(0)
  await defaultDoc.context().close()

  // --- Include past on: the recipient now sees a Past group with Lisinopril. ---
  await ownerPage.getByTestId('share-another').click()
  await ownerPage.getByTestId('share-include-past-meds').click()
  await ownerPage.getByTestId('share-create').click()
  await expect(ownerPage.getByTestId('share-link')).toBeVisible()
  const pastLink = (await ownerPage.getByTestId('share-link').innerText()).trim()

  const pastDoc = await openAsRecipient(browser, pastLink)
  await expect(pastDoc.getByTestId('pharmacy-list')).toContainText('BP + sugar combo')
  const pastToggle = pastDoc.getByTestId('pharmacy-past-toggle')
  await expect(pastToggle).toContainText('1 stopped')
  await pastToggle.click()
  const pastRow = pastDoc.getByTestId('pharmacy-row').filter({ hasText: 'Lisinopril' })
  await expect(pastRow).toHaveCount(1)
  await expect(pastRow).toHaveAttribute('data-past', 'true')
  // Nothing failed verification — no dropped-curation warning.
  await expect(pastDoc.getByTestId('share-curation-warning')).toHaveCount(0)
  await pastDoc.context().close()

  await ownerContext.close()
})

// The imported source document (a `doc-` blob) rides along in a doctor share
// the same way a captured paper record (`att-`) already does: the recipient
// gets a "Source documents" row and can open the same in-app viewer over the
// bundle's inlined bytes, with no vault key or relay access of their own.
test('doctor share carries the imported source document, openable by a cold recipient', async ({
  page,
  browser,
}) => {
  await onboardViaUI(page)
  await connectRelayViaUI(page)

  await page.evaluate(() => {
    window.location.hash = '#/import'
  })
  await page.getByTestId('import-file-input').setInputFiles([FHIR_BUNDLE])
  await page.getByTestId('import-commit').click()
  await expect(page.getByTestId('import-done')).toBeVisible()

  await page.evaluate(() => {
    window.location.hash = '#/share/doctor'
  })
  await page.getByTestId('new-doctor-link').click()

  // The source document rides along by default (no category/date narrowing
  // excludes it), and the create screen counts it honestly alongside the
  // entry count.
  await expect(page.getByTestId('share-documents')).toContainText('1 document')

  await page.getByTestId('share-create').click()
  await expect(page.getByTestId('share-link')).toBeVisible()
  const link = (await page.getByTestId('share-link').innerText()).trim()

  const doctorPage = await openAsRecipient(browser, link)
  const docRow = doctorPage.getByTestId('share-source-doc-row')
  await expect(docRow).toContainText('bundle-minimal.json')
  await docRow.click()

  // Rendered as text (application/json, pretty-printed) — the same viewer the
  // owner's own Spine uses, over the bundle's inlined bytes rather than the
  // local `provenance` store.
  await expect(doctorPage.getByTestId('viewer-text')).toContainText('Body temperature')
  await doctorPage.getByTestId('viewer-close').click()

  await doctorPage.context().close()
})

// PR3 of the medications arc: the owner's `regimen:` curation is the third
// namespace to cross the vault boundary, and the only one whose value is prose
// about a drug. This walks the whole chain in the real UI — curate three meds,
// preview, share, open cold — and pins the two things that can go wrong
// silently: the sheet must actually LOAD `regimen:` records (narrowing them for
// the bundle is not fetching them), and a past med excluded from the scope must
// leave no regimen behind to hint that it exists.
test('doctor share carries the curated regimen, and never a past med’s', async ({ browser }) => {
  const ownerContext = await browser.newContext()
  const ownerPage = await ownerContext.newPage()
  await onboardViaUI(ownerPage)

  await ownerPage.evaluate(
    async ({ rxnorm }) => {
      const { logEvent } = await import('/src/lib/events.ts')
      await logEvent([
        { kind: 'medication_statement', code: { system: rxnorm, code: '6809', display: 'Metformin' }, effective_at: '2024-02-01T00:00:00+00:00', value: null },
        { kind: 'medication_statement', code: { system: rxnorm, code: '5640', display: 'Ibuprofen' }, effective_at: '2024-03-01T00:00:00+00:00', value: null },
        { kind: 'medication_statement', code: { system: rxnorm, code: '11289', display: 'Warfarin' }, effective_at: '2024-04-01T00:00:00+00:00', value: null },
      ])
    },
    { rxnorm: RXNORM },
  )

  await ownerPage.reload()
  await unlock(ownerPage)
  await openSummary(ownerPage)

  // A scheduled med: schedule + prescriber make the row's sub-line, the rest
  // fill its panel.
  await openRowSheet(ownerPage, currentMeds(ownerPage).filter({ hasText: 'Metformin' }))
  await ownerPage.getByTestId('action-dose-input').fill('500 mg')
  await ownerPage.getByTestId('action-schedule-input').fill('twice a day')
  await ownerPage.getByTestId('action-route-select').selectOption('mouth')
  await ownerPage.getByTestId('action-prescriber-input').fill('Dr. Ada Lovelace')
  await ownerPage.getByTestId('action-instructions-input').fill('with food')
  await ownerPage.getByTestId('action-save').click()
  await expect(ownerPage.getByTestId('row-action-sheet')).toHaveCount(0)

  // A PRN med: as-needed is a chip and its own sub-group, not a past med.
  await openRowSheet(ownerPage, currentMeds(ownerPage).filter({ hasText: 'Ibuprofen' }))
  await ownerPage.getByTestId('action-schedule-input').fill('up to 3 times a day')
  await ownerPage.getByTestId('action-as-needed').check()
  await ownerPage.getByTestId('action-save').click()
  await expect(
    ownerPage.getByTestId('summary-section-as-needed').getByTestId('summary-row').filter({ hasText: 'Ibuprofen' }),
  ).toHaveCount(1)

  // A med the owner then marks past. Its regimen names a prescriber that must
  // never appear anywhere in a default (current-only) share.
  await openRowSheet(ownerPage, currentMeds(ownerPage).filter({ hasText: 'Warfarin' }))
  await ownerPage.getByTestId('action-schedule-input').fill('5 mg every evening')
  await ownerPage.getByTestId('action-prescriber-input').fill('Dr. Pastonly')
  await ownerPage.getByTestId('action-save').click()
  await openRowSheet(ownerPage, currentMeds(ownerPage).filter({ hasText: 'Warfarin' }))
  await ownerPage.getByTestId('action-toggle-status').click()
  await expect(currentMeds(ownerPage).filter({ hasText: 'Warfarin' })).toHaveCount(0)

  await connectRelayViaUI(ownerPage)
  await ownerPage.evaluate(() => (window.location.hash = '#/share/doctor'))
  await ownerPage.getByTestId('new-doctor-link').click()

  // The owner's preview is the load-bearing check on the sheet's curation READ:
  // it renders from `curationForBundle(scopedEvents, curationRecords)`, so if
  // the sheet never fetched `regimen:` records this sub-line is simply absent.
  await ownerPage.getByTestId('share-preview-toggle').click()
  const preview = ownerPage.getByTestId('share-preview')
  await expect(preview.getByTestId('pharmacy-list')).toBeVisible()
  // The body, not the whole list: the preview hides the size control, and the
  // comparison below is about the content a reader gets.
  const previewList = (await preview.getByTestId('pharmacy-body').innerText()).trim()
  expect(previewList).toContain('twice a day · with food')
  expect(previewList).toContain('Dr. Ada Lovelace')
  expect(previewList).toContain('As needed')
  await expect(preview.getByTestId('pharmacy-list')).not.toContainText('Dr. Pastonly')

  await ownerPage.getByTestId('share-create').click()
  await expect(ownerPage.getByTestId('share-link')).toBeVisible()
  const link = (await ownerPage.getByTestId('share-link').innerText()).trim()

  const doc = await openAsRecipient(browser, link)
  const list = doc.getByTestId('pharmacy-list')

  // Dose, directions, route grouping and prescriber, rendered from the
  // bundle's verified curation by the same component the owner previewed.
  const metRow = doc.getByTestId('pharmacy-row').filter({ hasText: 'Metformin' })
  await expect(metRow.getByTestId('pharmacy-dose')).toHaveText('500 mg')
  await expect(metRow.getByTestId('pharmacy-sig')).toHaveText('twice a day · with food')
  await expect(metRow.getByTestId('pharmacy-prescriber')).toHaveText('Dr. Ada Lovelace')
  await expect(doc.getByTestId('pharmacy-group').filter({ has: metRow })).toHaveAttribute(
    'data-group',
    'mouth',
  )

  // As-needed stays a chip on the row, never a group of its own.
  const ibuRow = doc.getByTestId('pharmacy-row').filter({ hasText: 'Ibuprofen' })
  await expect(ibuRow).toHaveCount(1)
  await expect(ibuRow.getByText('As needed')).toBeVisible()

  // No trace of the past med: not the drug, not its schedule, not its
  // prescriber. A regimen carried for an out-of-scope concept would announce a
  // medication the owner chose not to share.
  await expect(list).not.toContainText('Warfarin')
  await expect(list).not.toContainText('Dr. Pastonly')
  await expect(list).not.toContainText('5 mg every evening')
  // Everything that did cross verified — no dropped-curation warning.
  await expect(doc.getByTestId('share-curation-warning')).toHaveCount(0)

  // What the owner previewed is what the recipient got, character for
  // character, bar the provenance stamp: the preview is stamped when it renders
  // and the bundle when it is minted, and the two can straddle a minute.
  const unstamped = (text: string) =>
    text.replace(/as recorded on this device, .+\./, 'as recorded on this device, <stamp>.')
  expect(unstamped((await doc.getByTestId('pharmacy-body').innerText()).trim())).toBe(
    unstamped(previewList),
  )

  await doc.context().close()
  await ownerContext.close()
})

/** Open one summary row's curation sheet. The curate button lives in the row's
 * expand panel, and a row may already be expanded from an earlier visit, so key
 * off the trigger's `aria-expanded` rather than clicking it blind — an
 * unconditional click on an open row would collapse it. */
async function openRowSheet(page: Page, row: ReturnType<Page['getByTestId']>): Promise<void> {
  const trigger = row.getByTestId('summary-row-trigger')
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await row.getByTestId('summary-row-curate').click()
  await expect(page.getByTestId('row-action-sheet')).toBeVisible()
}

async function unlock(page: Page): Promise<void> {
  await page.getByTestId('unlock-passphrase').fill(PASSPHRASE)
  await page.getByTestId('unlock-submit').click()
}

async function openSummary(page: Page): Promise<void> {
  // Summary is its own page now (the Home view-toggle is gone).
  await page.evaluate(() => {
    window.location.hash = '#/summary'
  })
  await expect(page.getByTestId('clinician-summary')).toBeVisible()
}

/** The Current meds group is the SummarySection titled "Medications". */
function currentMeds(page: Page) {
  return page.getByTestId('summary-section-medications').getByTestId('summary-row')
}

/** Open a share link in a fresh, account-less browser context and wait for the
 * decrypted record to render. Returns the recipient page (close its context). */
async function openAsRecipient(
  browser: import('@playwright/test').Browser,
  link: string,
): Promise<Page> {
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.goto(link)
  await expect(page.getByRole('heading', { name: 'Shared medical record' })).toBeVisible({
    timeout: 15_000,
  })
  return page
}

// Hiding an entry is how someone takes it off their own screens. A share that
// carried it anyway would hand a stranger exactly what the owner had put away,
// so the sheet filters hidden events before it scopes anything: the count, the
// preview and the sealed bundle all see one visible set.
test('a hidden entry never reaches the bundle', async ({ page }) => {
  await onboardViaUI(page)
  await connectRelayViaUI(page)
  await logFood(page, 'Porridge')
  await logFood(page, 'Walnuts')

  // The sheet reads events once, on mount, so each pass reopens it rather than
  // expecting a live update.
  const openSheet = async (): Promise<void> => {
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('share-count')).toBeHidden()
    await page.evaluate(() => {
      window.location.hash = '#/share/doctor'
    })
    // Same allowance openAsRecipient uses: the first paint of a screen can be
    // slow when the whole suite has been hammering one dev server.
    await page.getByTestId('new-doctor-link').click({ timeout: 15_000 })
    await expect(page.getByTestId('share-count')).toBeVisible({ timeout: 15_000 })
  }

  // The count reads "0 entries selected" until the sheet's mount-time read
  // lands, so only a retrying assertion on the settled text is sound here: a
  // snapshot taken on first paint compares one zero against another.
  await openSheet()
  await expect(page.getByTestId('share-count')).toHaveText('2 entries selected')

  // Hide one of the two, through the same signed curation path the row action
  // uses, then reopen the sheet.
  const hiddenId = await page.evaluate(async () => {
    const { allEvents } = await import('/src/lib/events.ts')
    const { setHidden } = await import('/src/lib/curation.ts')
    const walnuts = (await allEvents()).find((se) =>
      JSON.stringify(se.event.value ?? '').includes('Walnuts'),
    )
    await setHidden(walnuts!.event.id, true)
    return walnuts!.event.id
  })

  await openSheet()
  await expect(page.getByTestId('share-count')).toHaveText('1 entry selected')

  await page.getByTestId('share-create').click()
  await expect(page.getByTestId('share-link')).toBeVisible()
  const link = (await page.getByTestId('share-link').innerText()).trim()
  const [token, keySeg] = link.split('/#/s/')[1].split('.')

  // The sealed bundle itself, not just the count: open it under the link's key
  // and look for the hidden id and its text.
  const bundle = await page.evaluate(
    async ({ relay, token, keySeg }) => {
      const b64urlToBytes = (s: string) => {
        const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
        const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4))
        const bin = atob(b64 + pad)
        return Uint8Array.from(bin, (c) => c.charCodeAt(0))
      }
      const sealed = new Uint8Array(await (await fetch(`${relay}/v0/share/${token}`)).arrayBuffer())
      const { initSvastha, WasmDataKey } = await import('/src/lib/svastha.ts')
      await initSvastha()
      const key = WasmDataKey.from_bytes(b64urlToBytes(keySeg))
      const json = new TextDecoder().decode(key.open(sealed, new TextEncoder().encode(token)))
      // A bundle event is a StoredEvent: the signed envelope wraps the event,
      // so the id is one level in. Reading `e.id` here would make the
      // absence check below pass against every bundle.
      const parsed = JSON.parse(json) as { events: { event: { id: string } }[] }
      return { json, ids: parsed.events.map((e) => e.event.id) }
    },
    { relay: RELAY, token, keySeg },
  )

  expect(bundle.ids).toHaveLength(1)
  expect(bundle.ids).not.toContain(hiddenId)
  expect(bundle.json).not.toContain('Walnuts')
  expect(bundle.json).toContain('Porridge')

  // Un-hiding puts it back: the filter reads the current hide state, it does
  // not remember that an entry was once hidden.
  await page.evaluate(async ({ hiddenId }) => {
    const { setHidden } = await import('/src/lib/curation.ts')
    await setHidden(hiddenId, false)
  }, { hiddenId })
  await openSheet()
  await expect(page.getByTestId('share-count')).toContainText('2')
})

const SNOMED = 'http://snomed.info/sct'

/** Seed problems through the signing path: Hypertension once, and a minor
 * complaint recorded on two different dates (two events, one concept). */
async function seedProblems(page: Page): Promise<void> {
  await page.evaluate(
    async ({ snomed }) => {
      const { logEvent } = await import('/src/lib/events.ts')
      const toenail = { system: snomed, code: '400200009', display: 'Ingrown toenail' }
      await logEvent([
        { kind: 'condition', code: { system: snomed, code: '38341003', display: 'Hypertension' }, effective_at: '2019-01-01T00:00:00+00:00', value: null },
        { kind: 'condition', code: { system: snomed, code: '73211009', display: 'Diabetes' }, effective_at: '2021-01-01T00:00:00+00:00', value: null },
        { kind: 'condition', code: toenail, effective_at: '2018-01-01T00:00:00+00:00', value: null },
        { kind: 'condition', code: toenail, effective_at: '2023-06-01T00:00:00+00:00', value: null },
      ])
    },
    { snomed: SNOMED },
  )
}

/** Open the sealed bundle behind a share link under the link's key. */
async function openBundle(page: Page, link: string): Promise<{ json: string; ids: string[]; curationKeys: string[] }> {
  const [token, keySeg] = link.split('/#/s/')[1].split('.')
  return page.evaluate(
    async ({ relay, token, keySeg }) => {
      const b64urlToBytes = (s: string) => {
        const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
        const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4))
        const bin = atob(b64 + pad)
        return Uint8Array.from(bin, (c) => c.charCodeAt(0))
      }
      const sealed = new Uint8Array(await (await fetch(`${relay}/v0/share/${token}`)).arrayBuffer())
      const { initSvastha, WasmDataKey } = await import('/src/lib/svastha.ts')
      await initSvastha()
      const key = WasmDataKey.from_bytes(b64urlToBytes(keySeg))
      const json = new TextDecoder().decode(key.open(sealed, new TextEncoder().encode(token)))
      const parsed = JSON.parse(json) as { events: { event: { id: string } }[]; curation?: { key: string }[] }
      return {
        json,
        ids: parsed.events.map((e) => e.event.id),
        curationKeys: (parsed.curation ?? []).map((r) => r.key),
      }
    },
    { relay: RELAY, token, keySeg },
  )
}

// The concept-level twin of "a hidden entry never reaches the bundle". A
// hidden problem leaves the owner's summary and every doctor share; the sheet
// drops every event of the concept before it scopes anything, so the count,
// the preview, the sealed bundle, and what a cold recipient sees all agree.
test('a hidden problem never reaches the bundle', async ({ browser }) => {
  const ownerContext = await browser.newContext()
  const page = await ownerContext.newPage()
  await onboardViaUI(page)
  await connectRelayViaUI(page)
  await seedProblems(page)

  const openSheet = async (): Promise<void> => {
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('share-count')).toBeHidden()
    await page.evaluate(() => {
      window.location.hash = '#/share/doctor'
    })
    await page.getByTestId('new-doctor-link').click({ timeout: 15_000 })
    await expect(page.getByTestId('share-count')).toBeVisible({ timeout: 15_000 })
  }

  await openSheet()
  await expect(page.getByTestId('share-count')).toHaveText('4 entries selected')

  // Hide the concept through the same signed curation path the action sheet
  // uses: both of its events go, whatever their dates.
  await page.evaluate(
    async ({ snomed }) => {
      const { setPriority } = await import('/src/lib/curation.ts')
      await setPriority(`condition|${snomed}|400200009`, 'hidden')
    },
    { snomed: SNOMED },
  )

  await openSheet()
  await expect(page.getByTestId('share-count')).toHaveText('2 entries selected')
  await page.getByTestId('share-preview-toggle').click()
  const preview = page.getByTestId('share-preview')
  await expect(preview.getByTestId('summary-section-problems')).toContainText('Hypertension')
  await expect(preview).not.toContainText('Ingrown toenail')
  // The preview is a recipient's view: no way to manage what was hidden.
  await expect(preview.getByTestId('hidden-problems')).toHaveCount(0)

  await page.getByTestId('share-create').click()
  await expect(page.getByTestId('share-link')).toBeVisible()
  const link = (await page.getByTestId('share-link').innerText()).trim()

  const bundle = await openBundle(page, link)
  expect(bundle.ids).toHaveLength(2)
  expect(bundle.json).not.toContain('Ingrown toenail')
  expect(bundle.json).not.toContain('400200009')
  // Nothing about the concept rides along either — not even its hide.
  expect(bundle.curationKeys.filter((k) => k.startsWith('priority:'))).toEqual([])

  const doc = await openAsRecipient(browser, link)
  await expect(doc.getByTestId('share-verify')).toContainText('2 records verified')
  await expect(doc.getByTestId('summary-section-problems')).toContainText('Hypertension')
  await expect(doc.getByTestId('clinician-summary')).not.toContainText('Ingrown toenail')

  await doc.context().close()
  await ownerContext.close()
})

test('a pinned problem leads the recipient’s Problems list', async ({ browser }) => {
  const ownerContext = await browser.newContext()
  const page = await ownerContext.newPage()
  await onboardViaUI(page)
  await seedProblems(page)

  // Pin a problem that does not lead by date, from the action sheet, as the
  // owner would.
  await page.reload()
  await unlock(page)
  await openSummary(page)
  const ownerProblems = page.getByTestId('summary-section-problems').getByTestId('summary-row')
  await openRowSheet(page, ownerProblems.filter({ hasText: 'Hypertension' }))
  await page.getByTestId('action-priority-pinned').click()
  await page.getByTestId('action-save').click()
  await expect(page.getByTestId('row-action-sheet')).toHaveCount(0)
  await expect(ownerProblems.first()).toContainText('Hypertension')

  await connectRelayViaUI(page)
  await page.evaluate(() => (window.location.hash = '#/share/doctor'))
  await page.getByTestId('new-doctor-link').click()
  // The preview reads the carried curation, so a missing `priority:` load in
  // the sheet would show here as the default newest-first order.
  await page.getByTestId('share-preview-toggle').click()
  const previewProblems = page.getByTestId('share-preview').getByTestId('summary-section-problems').getByTestId('summary-label')
  await expect.poll(() => previewProblems.allInnerTexts()).toEqual(['Hypertension', 'Diabetes', 'Ingrown toenail'])

  await page.getByTestId('share-create').click()
  await expect(page.getByTestId('share-link')).toBeVisible()
  const link = (await page.getByTestId('share-link').innerText()).trim()

  const bundle = await openBundle(page, link)
  expect(bundle.curationKeys).toEqual([`priority:condition|${SNOMED}|38341003`])

  const doc = await openAsRecipient(browser, link)
  const rows = doc.getByTestId('summary-section-problems').getByTestId('summary-row')
  // Without the pin this list is newest-first by onset: Diabetes (2021),
  // Hypertension (2019), Ingrown toenail (2018).
  await expect.poll(() => rows.getByTestId('summary-label').allInnerTexts()).toEqual([
    'Hypertension',
    'Diabetes',
    'Ingrown toenail',
  ])
  await expect(rows.first()).toHaveAttribute('data-pinned', 'true')
  await expect(doc.getByTestId('share-curation-warning')).toHaveCount(0)
  // Read-only: no action sheet, no hidden-concept list.
  await expect(doc.getByTestId('summary-row-curate')).toHaveCount(0)

  await doc.context().close()
  await ownerContext.close()
})
