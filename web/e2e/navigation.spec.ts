import { test, expect, type Page } from '@playwright/test'
import { mainNav, onboardViaUI, openDestination, PASSPHRASE } from './helpers'

// The app's navigation: one list drawn as petals around a mark on a phone and
// as a side rail from 720px. The geometry, the plan and the saved list are unit
// tested; this drives the gesture and the keyboard in a real browser.

const PHONE = { width: 390, height: 844 }

const mark = (page: Page) => mainNav(page).getByRole('button', { name: /^Navigate/ })

async function centre(page: Page, name: string): Promise<{ x: number; y: number }> {
  const box = (await mainNav(page).getByRole('link', { name }).boundingBox())!
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

/** Press the mark and wait for the petals to land. */
async function hold(page: Page): Promise<{ x: number; y: number }> {
  const box = (await mark(page).boundingBox())!
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  await page.mouse.move(at.x, at.y)
  await page.mouse.down()
  await expect(mark(page)).toHaveAttribute('aria-expanded', 'true')
  await mainNav(page).evaluate((el) =>
    Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => undefined))),
  )
  return at
}

test.describe('on a phone', () => {
  test.use({ viewport: PHONE })

  test('hold, slide and let go reaches a destination; anywhere else cancels', async ({ page }) => {
    await onboardViaUI(page)

    await hold(page)
    const timeline = await centre(page, 'Timeline')
    await page.mouse.move(timeline.x, timeline.y, { steps: 5 })
    await page.mouse.up()
    await expect(page).toHaveURL(/#\/timeline$/)
    await expect(mark(page)).toHaveAttribute('aria-expanded', 'false')

    // Out to a petal and back to the mark: nothing happens.
    const from = await hold(page)
    const meds = await centre(page, 'Medications')
    await page.mouse.move(meds.x, meds.y, { steps: 5 })
    await page.mouse.move(from.x, from.y, { steps: 5 })
    await page.mouse.up()
    await expect(mark(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(page).toHaveURL(/#\/timeline$/)

    // Let go below the arc, off every petal.
    await hold(page)
    await page.mouse.move(from.x - 150, PHONE.height - 2, { steps: 5 })
    await page.mouse.move(from.x + 15, from.y - 2, { steps: 5 })
    await page.mouse.up()
    await expect(page).toHaveURL(/#\/timeline$/)
  })

  test('tap then tap works too, and Log opens the kinds one step away', async ({ page }) => {
    await onboardViaUI(page)
    await openDestination(page, 'Symptoms')
    await expect(page).toHaveURL(/#\/symptoms$/)

    await openDestination(page, 'Log')
    await page.getByTestId('log-vitals').click()
    await expect(page).toHaveURL(/#\/log\/vitals$/)
    // The form has its own bar where the mark would be.
    await expect(mark(page)).toHaveCount(0)
  })

  test('works by keyboard alone', async ({ page }) => {
    await onboardViaUI(page)
    await mark(page).focus()
    await page.keyboard.press('Enter')
    await expect(mark(page)).toHaveAttribute('aria-expanded', 'true')
    await page.keyboard.press('Escape')
    await expect(mark(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(mark(page)).toBeFocused()

    // Closed petals are skipped; open, they follow the mark in order.
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    await expect(mainNav(page).getByRole('link', { name: 'Today' })).toBeFocused()
    await expect(mainNav(page).getByRole('link', { name: 'Today' })).toHaveAttribute('aria-current', 'page')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/#\/medications$/)
    await expect(mark(page)).toBeFocused()

    // A sheet opened from a petal hands focus back to the mark.
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('log-vitals')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('log-vitals')).toHaveCount(0)
    await expect(mark(page)).toBeFocused()
  })

  test('More holds the rest, with Settings last', async ({ page }) => {
    await onboardViaUI(page)
    await openDestination(page, 'Settings')
    await expect(page).toHaveURL(/#\/settings$/)
    await openDestination(page, 'Patterns')
    await expect(page).toHaveURL(/#\/correlate$/)
  })

  test('petals do not animate when motion is reduced', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await onboardViaUI(page)
    await mark(page).click()
    await expect(mark(page)).toHaveAttribute('aria-expanded', 'true')
    expect(await mainNav(page).evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0)
  })
})

test('order, hidden destinations and the mark’s side are kept on the device', async ({ page }) => {
  await onboardViaUI(page)
  const names = () =>
    mainNav(page)
      .locator('.item')
      .evaluateAll((els) => els.map((el) => el.textContent!.trim()))

  await openDestination(page, 'Settings')
  await page.getByTestId('settings-row-appearance').click()
  // Today can move but has no control to hide it; Settings has neither.
  await expect(page.getByTestId('nav-toggle-today')).toHaveCount(0)
  await expect(page.getByTestId('nav-up-settings')).toHaveCount(0)
  await page.getByTestId('nav-up-meds').click()
  await page.getByTestId('nav-toggle-patterns').click()
  await page.getByTestId('nav-side-left').click()

  const expected = ['Today', 'Medications', 'Log', 'Symptoms', 'Timeline', 'Search', 'Summary', 'Documents', 'Sharing', 'Suggestions', 'Settings']
  // At once, without leaving the screen.
  await expect.poll(names).toEqual(expected)

  await page.reload()
  await page.getByTestId('unlock-passphrase').fill(PASSPHRASE)
  await page.getByTestId('unlock-submit').click()
  await expect.poll(names).toEqual(expected)
  await page.setViewportSize(PHONE)
  await expect.poll(async () => (await mark(page).boundingBox())!.x).toBeLessThan(PHONE.width / 2)

  await page.getByTestId('nav-toggle-patterns').click()
  await page.getByTestId('nav-reset').click()
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect.poll(names).toEqual(['Today', 'Log', 'Medications', 'Symptoms', 'Timeline', 'Search', 'Summary', 'Documents', 'Patterns', 'Sharing', 'Suggestions', 'Settings'])
})

test('the rail replaces the mark from 720px, and no width scrolls sideways', async ({ page }) => {
  await onboardViaUI(page)
  for (const hash of ['#/', '#/settings/appearance', '#/log/vitals', '#/search']) {
    await page.evaluate((h) => (window.location.hash = h), hash)
    for (const width of [320, 390, 719, 720, 1099, 1100, 1440]) {
      await page.setViewportSize({ width, height: 800 })
      const rail = mainNav(page).getByRole('link', { name: 'Svastha, go to Today' })
      await expect(rail).toHaveCount(width >= 720 ? 1 : 0)
      const hasMark = width < 720 && !['#/log/vitals', '#/search'].includes(hash)
      await expect(mark(page)).toHaveCount(hasMark ? 1 : 0)
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      expect(over, `${hash} at ${width}px`).toBeLessThanOrEqual(0)
    }
  }
  // A form's fixed bar starts after the rail rather than running under it.
  await page.evaluate(() => (window.location.hash = '#/log/vitals'))
  const save = (await page.getByTestId('save').boundingBox())!
  const rail = (await mainNav(page).boundingBox())!
  expect(save.x).toBeGreaterThan(rail.x + rail.width)
})
