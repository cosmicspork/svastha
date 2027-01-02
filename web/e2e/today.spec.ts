import { test, expect, type Page } from '@playwright/test'
import {
  RELAY,
  connectRelayViaUI,
  logBP,
  mainNav,
  onboardViaUI,
  openLog,
  restoreViaUI,
  syncNowAndWait,
  waitForPushed,
} from './helpers'

const go = (page: Page, hash: string) => page.evaluate((h) => void (window.location.hash = h), hash)

test('an empty record offers a start, and nothing that has nothing in it', async ({ page }) => {
  await onboardViaUI(page)
  await expect(page.getByTestId('today-empty')).toBeVisible()
  await expect(page.getByTestId('today-watched')).toHaveCount(0)
  await expect(page.getByTestId('today-meds')).toHaveCount(0)
  await page.getByTestId('start-vitals').click()
  await expect(page).toHaveURL(/#\/log\/vitals$/)
})

test('a measure watched on one device is on Today on another, until it is unwatched there', async ({ page, browser }) => {
  // Pulls happen only where the test asks for one.
  await page.route('**/v0/events', (route) => route.abort())
  const words = await onboardViaUI(page)
  await connectRelayViaUI(page)
  await logBP(page, '121', '74')

  await go(page, '#/')
  await expect(page.getByTestId('today-nothing-watched')).toBeVisible()
  await expect(page.getByTestId('today-tile-bp')).toHaveCount(0)
  await page.getByTestId('today-suggest-bp').click()
  await page.getByTestId('measure-watch').click()
  await expect(page.getByTestId('measure-watch')).toHaveAttribute('aria-pressed', 'true')
  await go(page, '#/')
  await expect(page.getByTestId('today-tile-bp')).toContainText('121/74')
  await expect(page.getByTestId('today-nothing-watched')).toHaveCount(0)
  await waitForPushed(page)

  const contextB = await browser.newContext()
  const pageB = await contextB.newPage()
  await pageB.route('**/v0/events', (route) => route.abort())
  await restoreViaUI(pageB, words, undefined, RELAY)
  await go(pageB, '#/measure/bp')
  await expect(pageB.getByTestId('measure-watch')).toHaveAttribute('aria-pressed', 'true')
  await go(pageB, '#/')
  await pageB.getByTestId('today-tile-bp').click()
  await expect(pageB).toHaveURL(/#\/measure\/bp$/)
  await pageB.getByTestId('measure-watch').click()
  await expect(pageB.getByTestId('measure-watch')).toHaveAttribute('aria-pressed', 'false')
  await waitForPushed(pageB)

  await syncNowAndWait(page)
  // Away first: Today reads the record as it opens, and it is open already.
  await go(page, '#/measure/bp')
  await expect(page.getByTestId('measure-watch')).toHaveAttribute('aria-pressed', 'false')
  await go(page, '#/')
  await expect(page.getByTestId('today-nothing-watched')).toBeVisible()
  await expect(page.getByTestId('today-tile-bp')).toHaveCount(0)
  await contextB.close()
})

test("someone else's Today is theirs, with nothing to write with", async ({ page }) => {
  await onboardViaUI(page)
  await logBP(page, '118', '76')
  const ed = 'ed-synthetic-bailey'
  await page.evaluate(async (ownerEd) => {
    const { put } = await import('/src/lib/db.ts')
    const { allEvents } = await import('/src/lib/events.ts')
    const events = structuredClone(await allEvents())
    // The same shape as an own event, reading differently so the two records
    // cannot be confused.
    events[0].event.value = { quantity: { value: '61', unit: { system: 'http://unitsofmeasure.org', code: '/min' } } }
    events[0].event.code = { system: 'http://loinc.org', code: '8867-4', display: 'Heart rate' }
    await put('shares', {
      ownerEd,
      ownerX: '',
      wrappedKeyHex: '',
      acceptedAt: new Date().toISOString(),
      label: 'Bailey',
      hue: 'b',
      stale: false,
    })
    await put('shared_events', { ownerEd, id: events[0].event.id, event: events[0] })
  }, ed)

  await page.getByTestId('person-chip').click()
  await page.getByTestId(`open-person-${ed}`).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bailey')
  await expect(page.getByTestId('today')).toContainText('Read-only')
  await expect(page.getByTestId('today-tile-hr')).toContainText('61')
  await expect(page.getByTestId('today-tile-bp')).toHaveCount(0)
  await expect(mainNav(page).getByRole('link', { name: 'Today', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(mainNav(page).getByRole('button', { name: 'Log' })).toHaveCount(0)

  await page.getByTestId('person-chip').click()
  await page.getByTestId('open-own').click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Today')
  await expect(page.getByTestId('today-suggest-bp')).toBeVisible()
})

// Names, results and flags are free text of any length, and 320px (an iPhone
// SE) is the narrowest screen in use.
test('Today stays inside a narrow screen with long names on it', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 })
  await onboardViaUI(page)
  await page.evaluate(async () => {
    const { logEvent } = await import('/src/lib/events.ts')
    const { put } = await import('/src/lib/db.ts')
    const { setPriority, setTarget } = await import('/src/lib/curation.ts')
    const { conceptKey } = await import('/src/lib/summary.ts')
    const { allEvents } = await import('/src/lib/events.ts')
    const long = 'Synthetic_antibody_measured_by_an_unusually_long_named_method in Serum or Plasma'
    const at = new Date().toISOString()
    await logEvent([
      {
        kind: 'observation',
        code: { system: 'http://loinc.org', code: '99999-9', display: long },
        effective_at: at,
        value: { quantity: { value: '123456.789', unit: { system: 'http://unitsofmeasure.org', code: '10*3/uL' } } },
      },
      { kind: 'observation', code: { system: 'http://loinc.org', code: '99998-1', display: long }, effective_at: at, value: { text: long } },
    ])
    const events = await allEvents()
    const watched = events.find((e) => e.event.code?.code === '99999-9')!
    await setPriority(conceptKey(watched.event), 'pinned')
    await setTarget('http://loinc.org|99999-9', { high: '1', unit: '10*3/uL' })
    await put('prefs', 'displayName', `${long} ${long}`)
  })
  await go(page, '#/settings')
  await go(page, '#/')
  await expect(page.getByTestId('today-watched')).toContainText('123456.789')
  await expect(page.getByTestId('today-results')).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
  await expect(page.getByTestId('nav-settings')).toBeInViewport({ ratio: 1 })
})

test('Today opens offline with what is watched on it', async ({ page }) => {
  await onboardViaUI(page)
  await logBP(page, '121', '74')
  await go(page, '#/measure/bp')
  await page.getByTestId('measure-watch').click()
  await expect(page.getByTestId('measure-watch')).toHaveAttribute('aria-pressed', 'true')
  await page.context().setOffline(true)
  await go(page, '#/')
  await expect(page.getByTestId('today-tile-bp')).toContainText('121/74')
})
