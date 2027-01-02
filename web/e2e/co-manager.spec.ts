import { test, expect, type Browser, type Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import {
  acceptInviteFrom,
  connectRelayViaUI,
  exchangeCode,
  logBP,
  logFood,
  onboardViaUI,
  PASSPHRASE,
  RELAY,
  restoreViaUI,
  revokePerson,
  shareWith,
  syncNowAndWait,
  syncUntil,
  waitForPushed,
} from './helpers'

// Two people onboarding, sharing and syncing in one test.
test.slow()

const go = async (page: Page, hash: string) => {
  await page.evaluate(() => (window.location.hash = '#/'))
  await page.evaluate((h) => (window.location.hash = h), hash)
}

const newPage = async (browser: Browser) => (await browser.newContext()).newPage()
const entry = (page: Page, text: string) => page.getByTestId('spine-entry').filter({ hasText: text })

/** Open a form that writes into the record of `ed`, from that record. */
async function openLogFor(page: Page, ed: string, kind: string): Promise<void> {
  await go(page, `#/person/${ed}`)
  await page.getByTestId('person-log').click()
  await page.getByTestId(`log-${kind}`).click()
  await expect(page.getByTestId('log-target')).toContainText('straight into')
}

async function logBPFor(page: Page, ed: string, systolic: string, diastolic: string): Promise<void> {
  await openLogFor(page, ed, 'vitals')
  await page.getByTestId('bp-systolic').fill(systolic)
  await page.getByTestId('bp-diastolic').fill(diastolic)
  await page.getByTestId('save').click()
  await expect(entry(page, `${systolic}/${diastolic}`)).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`#/person/${ed}/timeline$`))
}

const seesOnTimeline = (page: Page, text: string, by: string) =>
  syncUntil(page, async () => {
    await go(page, '#/timeline')
    await expect(entry(page, text).getByTestId('logged-by')).toContainText(by, { timeout: 2000 })
  })

async function coManagers(browser: Browser) {
  const a = await newPage(browser)
  const b = await newPage(browser)
  const words = await onboardViaUI(a)
  await onboardViaUI(b)
  for (const page of [a, b]) await connectRelayViaUI(page)
  await logBP(a, '118', '76')
  await logBP(b, '122', '81')
  for (const page of [a, b]) await waitForPushed(page)
  const codeA = await exchangeCode(a, 'Alex')
  const codeB = await exchangeCode(b, 'Bailey')
  const manage = (page: Page) => async () => {
    await page.getByTestId('role-co_manager').click()
    await expect(page.getByTestId('role-co-note')).toContainText('without your approval')
  }
  await shareWith(a, codeB, manage(a))
  await shareWith(b, codeA, manage(b))
  await acceptInviteFrom(b, 'Alex')
  await acceptInviteFrom(a, 'Bailey')
  return { a, b, words, edA: codeA.split(':')[1], edB: codeB.split(':')[1] }
}

test('two people co-manage each other, and every device says who logged what', async ({ browser }) => {
  const { a, b, words, edA, edB } = await coManagers(browser)

  await logBPFor(b, edA, '131', '85')
  await logBPFor(a, edB, '127', '83')
  await seesOnTimeline(a, '131/85', 'Bailey')
  await seesOnTimeline(b, '127/83', 'Alex')
  // Each landed in one record only, and their own readings name nobody.
  await expect(entry(a, '127/83')).toHaveCount(0)
  await expect(entry(b, '131/85')).toHaveCount(0)
  await expect(entry(a, '118/76').getByTestId('logged-by')).toHaveCount(0)

  // Their summary can be edited, and nothing on it leads to your own record.
  await go(b, `#/person/${edA}/summary`)
  await expect(b.getByTestId('clinician-summary')).toContainText('Blood pressure')
  await expect(b.getByTestId('all-medications-link')).toHaveCount(0)

  // What one tidies, the other sees: a pinned measure is on both Todays.
  await go(b, `#/person/${edA}`)
  await b.locator('[data-testid^="today-suggest-"]').first().click()
  await expect(b.getByTestId('measure-name')).toContainText('for Alex')
  await b.getByTestId('measure-watch').click()
  await syncUntil(a, async () => {
    await go(a, '#/')
    await expect(a.locator('[data-testid^="today-tile-"]')).toHaveCount(1, { timeout: 2000 })
  })

  // A page Bailey adds is Alex's to describe, and Bailey sees what Alex says.
  await openLogFor(b, edA, 'paper')
  await b.getByTestId('paper-file').setInputFiles(fileURLToPath(new URL('./fixtures/tiny.png', import.meta.url)))
  await expect(b.getByTestId('save')).toBeEnabled()
  await expect(b.getByTestId('describe-fields')).toHaveCount(0)
  await b.getByTestId('save').click()
  await expect(entry(b, 'Paper record')).toBeVisible()
  await seesOnTimeline(a, 'Paper record', 'Bailey')
  await a.evaluate(async () => {
    const { loadDocuments, saveDescriptionForm } = await import('/src/lib/document-store.ts')
    const { documents } = await loadDocuments()
    await saveDescriptionForm(documents[0].pageIds, { type: 'prescription', provider: 'Dr Rao', date: '', kind: '' })
  })
  await waitForPushed(a)
  await syncUntil(b, async () => {
    await go(b, `#/person/${edA}/timeline`)
    await expect(entry(b, 'Dr Rao')).toContainText('Prescription', { timeout: 2000 })
  })
  await entry(b, 'Dr Rao').getByTestId('spine-entry-menu').click()
  await expect(b.getByRole('menuitem', { name: 'View details' })).toBeVisible()
  await expect(b.getByRole('menuitem', { name: 'Describe document' })).toHaveCount(0)
  await b.keyboard.press('Escape')

  // A second device of the owner's has all of it, attributed the same way.
  const a2 = await newPage(browser)
  await restoreViaUI(a2, words, PASSPHRASE, RELAY)
  await seesOnTimeline(a2, '131/85', 'Bailey')
})

test('a revoked co-manager can neither read nor write, and what they logged stays', async ({ browser }) => {
  const { a, b, edA, edB } = await coManagers(browser)
  await logBPFor(b, edA, '131', '85')
  await seesOnTimeline(a, '131/85', 'Bailey')

  // B is out of reach of the relay, logging, when A revokes them.
  await b.context().route(`${RELAY}/**`, (route) => route.abort())
  await openLogFor(b, edA, 'symptom')
  await b.getByTestId('symptom-fatigue').click()
  await b.getByTestId('save').click()
  await expect(entry(b, 'Fatigue')).toBeVisible()
  await go(b, `#/person/${edA}`)
  await expect(b.getByTestId('person-waiting')).toContainText('Fatigue')
  await revokePerson(a, edB)
  await b.context().unroute(`${RELAY}/**`)
  await logFood(a, 'lentil soup')
  await waitForPushed(a)
  await syncUntil(b, async () => {
    await go(b, `#/person/${edA}`)
    await expect(b.getByTestId('person-stale')).toBeVisible({ timeout: 2000 })
  })
  await expect(b.getByTestId('person-log')).toHaveCount(0)
  await expect(b.getByTestId('person-refused')).toContainText('Fatigue')
  await go(b, `#/person/${edA}/timeline`)
  await expect(entry(b, '118/76')).toBeVisible()
  await expect(entry(b, 'lentil soup')).toHaveCount(0)
  await go(b, `#/person/${edA}/log/vitals`)
  await expect(b.getByText('Not something you can')).toBeVisible()

  await syncNowAndWait(a)
  await go(a, '#/timeline')
  await expect(entry(a, 'lentil soup')).toBeVisible()
  await expect(entry(a, 'Fatigue')).toHaveCount(0)
  await expect(entry(a, '131/85').getByTestId('logged-by')).toContainText('Bailey')
})
