import { test, expect, type Browser, type Page } from '@playwright/test'
import { onboardViaUI, connectRelayViaUI, restoreViaUI, openLog, syncUntil, syncNowAndWait, PASSPHRASE, RELAY } from './helpers'

// A live doctor link, end to end against the real relay and real crypto. The
// doctor is always a cold browser context that holds nothing but the link.

/** Log a reading taken some minutes ago: two from the same minute would share
 * one timeline entry and one point on the chart. */
async function logBP(page: Page, systolic: string, diastolic: string, minutesAgo: number): Promise<void> {
  const d = new Date(Date.now() - minutesAgo * 60_000)
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
  await openLog(page, 'vitals')
  await page.getByTestId('bp-systolic').fill(systolic)
  await page.getByTestId('bp-diastolic').fill(diastolic)
  await page.getByTestId('time-earlier').click()
  await page.getByTestId('effective-at').fill(local)
  await page.getByTestId('save').click()
  await expect(page.getByTestId('spine-entry').filter({ hasText: `${systolic}/${diastolic}` })).toBeVisible()
}

const go = (page: Page, hash: string) => page.evaluate((h) => void (window.location.hash = h), hash)

async function createLive(page: Page, label = 'Dr. Rao'): Promise<string> {
  await go(page, '#/share/doctor')
  await page.getByTestId('new-doctor-link').click()
  await page.getByTestId('share-keep-current').click()
  await page.getByTestId('share-live-label').fill(label)
  await page.getByTestId('share-create').click()
  await expect(page.getByTestId('share-live-ready')).toBeVisible()
  const link = (await page.getByTestId('share-link').innerText()).trim()
  await page.getByTestId('share-done').click()
  return link
}

async function doctorOpens(browser: Browser, link: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage()
  await page.goto(link)
  return page
}

/** Reload the doctor's page until it shows what is expected. */
const reloadsUntil = (doctor: Page, check: () => Promise<void>) =>
  expect(async () => {
    await doctor.reload()
    await expect(doctor.getByTestId('share-live').or(doctor.getByTestId('share-error'))).toBeVisible()
    await check()
  }).toPass({ timeout: 30_000 })

const pin = (page: Page, priority: 'pinned' | 'hidden', code: string) =>
  page.evaluate(
    async ({ priority, code }) => {
      const { setPriority } = await import('/src/lib/curation.ts')
      const { allEvents } = await import('/src/lib/events.ts')
      const { conceptKey } = await import('/src/lib/summary.ts')
      for (const { event } of await allEvents()) if (event.code?.code === code) await setPriority(conceptKey(event), priority)
    },
    { priority, code },
  )

test('a live link shows what is logged, hidden and revoked after it was made', async ({ page, browser }) => {
  test.setTimeout(120_000)
  await onboardViaUI(page)
  await connectRelayViaUI(page)
  await logBP(page, '128', '82', 50)
  await pin(page, 'pinned', '8480-6')
  const link = await createLive(page)

  const doctor = await doctorOpens(browser, link)
  const notice = doctor.getByTestId('share-live')
  await expect(notice).toContainText('Last updated')
  await expect(notice).toContainText('not real-time')
  await expect(notice).toContainText('Ends')
  await expect(doctor.getByTestId('share-watched')).toContainText('128/82')
  // The label is for the owner's own list.
  await expect(doctor.locator('body')).not.toContainText('Dr. Rao')

  // Logged later: same link, no new share, and nothing asked of the owner.
  await logBP(page, '141', '93', 40)
  await reloadsUntil(doctor, () => expect(doctor.getByTestId('share-watched')).toContainText('141/93', { timeout: 1000 }))

  // Hidden later: gone at the next update.
  await pin(page, 'hidden', '8480-6')
  await pin(page, 'hidden', '8462-4')
  await reloadsUntil(doctor, async () => {
    await expect(doctor.getByTestId('share-watched')).toHaveCount(0, { timeout: 1000 })
    await expect(doctor.locator('body')).not.toContainText('141')
  })

  // Revoked: ends as a snapshot does, and this device stops sending.
  await go(page, '#/share/doctor')
  await expect(page.getByTestId('live-link')).toContainText('Dr. Rao')
  await page.getByTestId('live-link-revoke').click()
  await page.getByTestId('live-revoke-yes').click()
  await expect(page.getByTestId('live-link-status')).toHaveText('revoked')
  await doctor.reload()
  await expect(doctor.locator('[data-testid="share-error"][data-error="expired"]')).toBeVisible()

  const uploads: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'PUT' && r.url().includes('/v0/share/')) uploads.push(r.url())
  })
  await logBP(page, '119', '77', 30)
  await syncNowAndWait(page)
  await doctor.reload()
  await expect(doctor.locator('[data-testid="share-error"][data-error="expired"]')).toBeVisible()
  expect(uploads).toEqual([])
  const key = link.split('.')[1]
  const held = await page.evaluate(async () => {
    const { getAll } = await import('/src/lib/db.ts')
    return JSON.stringify(await getAll('curation'))
  })
  expect(held).not.toContain(key)
})

test('a second device keeps the link current and can revoke it', async ({ browser }) => {
  test.setTimeout(120_000)
  const a = await (await browser.newContext()).newPage()
  const words = await onboardViaUI(a)
  await connectRelayViaUI(a)
  await logBP(a, '128', '82', 50)
  const link = await createLive(a, 'Dr. Iyer')

  const b = await (await browser.newContext()).newPage()
  await restoreViaUI(b, words, PASSPHRASE, RELAY)
  await syncUntil(b, async () => {
    await go(b, '#/share/doctor')
    await expect(b.getByTestId('live-link')).toContainText('Dr. Iyer', { timeout: 1000 })
  })
  await expect(b.getByTestId('remote-share-list')).toHaveCount(0)

  // The first device is closed; the second one's entry still reaches the doctor.
  await a.context().setOffline(true)
  await logBP(b, '135', '88', 40)
  const doctor = await doctorOpens(browser, link)
  await reloadsUntil(doctor, () => expect(doctor.locator('body')).toContainText('135', { timeout: 1000 }))

  await go(b, '#/share/doctor')
  await b.getByTestId('live-link-revoke').click()
  await b.getByTestId('live-revoke-yes').click()
  await expect(b.getByTestId('live-link-status')).toHaveText('revoked')

  // Back online with an entry of its own, the first device does not reopen it.
  await logBP(a, '150', '95', 30)
  await a.context().setOffline(false)
  await syncUntil(a, async () => {
    await go(a, '#/share/doctor')
    await expect(a.getByTestId('live-link-status')).toHaveText('revoked', { timeout: 1000 })
  })
  await doctor.reload()
  await expect(doctor.locator('[data-testid="share-error"][data-error="expired"]')).toBeVisible()
})

test('a relay that does not end links for good is offered no live link', async ({ page }) => {
  await page.route('**/v0/info', async (route) => {
    const body = await (await route.fetch()).json()
    delete body.features
    await route.fulfill({ json: body })
  })
  await onboardViaUI(page)
  await connectRelayViaUI(page)
  await logBP(page, '128', '82', 50)
  await go(page, '#/share/doctor')
  await page.getByTestId('new-doctor-link').click()
  await expect(page.getByTestId('share-keep-current-note')).toContainText('needs an update')
  await expect(page.getByTestId('share-keep-current')).toBeDisabled()
})
