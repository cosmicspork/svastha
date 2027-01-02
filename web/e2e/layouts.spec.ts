import { test, expect, type Locator, type Page } from '@playwright/test'
import { KNOWN_PATTERNS } from '../src/lib/router-match'
import { logBP, onboardViaUI } from './helpers'
import { SIZES } from './sweep/manifest'

const go = (page: Page, hash: string) => page.evaluate((h) => void (window.location.hash = h), hash)

async function expectNoSidewaysScroll(page: Page, where: string): Promise<void> {
  for (const [size, viewport] of Object.entries(SIZES)) {
    await page.setViewportSize(viewport)
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(over, `${where} at ${size} width`).toBeLessThanOrEqual(0)
  }
}

/** Long names and values, which are what push a column past its edge. */
async function seedMeds(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const from = (path: string) => import(path)
    const { put } = await from('/src/lib/db.ts')
    const names = ['Amoxicillin 400 MG/5 ML Suspension', 'Lisinopril 10 MG Oral Tablet', 'Hydrochlorothiazide'.repeat(3)]
    for (const [i, text] of names.entries()) {
      await put('events', {
        event: {
          id: `layout-med-${i}`,
          kind: 'medication_statement',
          code: null,
          effective_at: `2026-0${i + 1}-05T09:00:00+00:00`,
          value: { text },
          provenance: { source: 'self', source_doc: null },
        },
        author: '',
        signature: '',
      })
    }
  })
}

/** Move what is logged so far to five days ago: two readings in the same minute
 * would share a row. */
async function backdate(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const from = (path: string) => import(path)
    const { put } = await from('/src/lib/db.ts')
    const { allEvents } = await from('/src/lib/events.ts')
    const { toLocalIso } = await from('/src/lib/time.ts')
    const at = toLocalIso(new Date(Date.now() - 5 * 86_400_000))
    for (const stored of await allEvents()) {
      await put('events', { ...stored, event: { ...stored.event, effective_at: at } })
    }
  })
}

const box = async (locator: Locator) => (await locator.boundingBox())!
const openDetails = (page: Page) => page.locator('.md-pane.open')

test('no page scrolls sideways on a phone, a tablet or a desktop', async ({ page }) => {
  await page.goto('/#/s')
  await expect(page.getByRole('heading').first()).toBeVisible()
  await expectNoSidewaysScroll(page, '/s')
  await onboardViaUI(page)
  await logBP(page, '121', '74')
  await seedMeds(page)

  // These two are only reached without a vault, or with a locked one.
  const cold = ['/onboard', '/unlock', '/s', '/s/:frag']
  for (const pattern of KNOWN_PATTERNS.filter((p) => !cold.includes(p))) {
    await go(page, `#${pattern.replace(':kind', 'vitals').replace(':key', 'bp').replace(':ed', 'nobody')}`)
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible()
    await expectNoSidewaysScroll(page, pattern)
  }

  await page.reload()
  await expect(page.getByTestId('unlock-passphrase')).toBeVisible()
  await expectNoSidewaysScroll(page, '/unlock')
})

test('onboarding fits every width', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('generate-mnemonic')).toBeVisible()
  await expectNoSidewaysScroll(page, '/onboard')
})

test('a wide timeline keeps the list beside one open entry, in keyboard order', async ({ page }) => {
  await onboardViaUI(page)
  await logBP(page, '121', '74')
  await backdate(page)
  await logBP(page, '133', '82')
  await seedMeds(page)
  await go(page, '#/')
  for (const size of ['tablet', 'desktop'] as const) {
    await page.setViewportSize(SIZES[size])
    await go(page, '#/timeline')
    const rows = page.getByTestId('spine-entry-trigger')
    await expect(rows.first()).toHaveAttribute('aria-expanded', 'true')

    const second = rows.nth(1)
    await second.focus()
    await page.keyboard.press('Enter')
    await expect(second).toHaveAttribute('aria-expanded', 'true')
    await expect(rows.first()).toHaveAttribute('aria-expanded', 'false')
    await expect(openDetails(page)).toHaveCount(1)
    const [list, pane] = [await box(second), await box(openDetails(page).locator('.md-card'))]
    expect(pane.x).toBeGreaterThan(list.x + list.width)
    expect(pane.y).toBeLessThan(SIZES[size].height / 2)
    await go(page, '#/')
  }

  // From a row into what it opened, and out again to the row after it.
  await go(page, '#/timeline')
  const first = page.getByTestId('spine-entry-trigger').first()
  await first.focus()
  const stops: string[] = []
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab')
    stops.push(
      await page.evaluate(() => {
        const el = document.activeElement!
        if (el.closest('.md-pane')) return 'pane'
        return el.getAttribute('data-testid') ?? el.tagName
      }),
    )
  }
  const next = stops.indexOf('spine-entry-trigger')
  expect(stops.slice(0, next)).toContain('pane')
  expect(stops.slice(next)).not.toContain('pane')

  // The same entry, back under its row.
  await page.setViewportSize(SIZES.phone)
  const second = page.getByTestId('spine-entry-trigger').nth(1)
  await second.click()
  const details = second.locator('xpath=../following-sibling::*[1]')
  await expect.poll(async () => (await box(details)).height).toBeGreaterThan(50)
  expect((await box(details)).y).toBeGreaterThan((await box(second)).y)
  expect((await box(details)).x).toBeLessThan((await box(second)).x + 30)
})

test('the open medication follows the filter, and its timeline link opens that entry', async ({ page }) => {
  await onboardViaUI(page)
  await seedMeds(page)
  await go(page, '#/medications')
  const title = openDetails(page).locator('.md-title')
  await expect(title).toHaveText('Amoxicillin 400 MG/5 ML Suspension')
  await page.getByTestId('medications-filter').fill('lisin')
  await expect(title).toHaveText('Lisinopril 10 MG Oral Tablet')
  await openDetails(page).getByTestId('summary-row-timeline').click()
  await expect(page).toHaveURL(/#\/timeline$/)
  await expect(title).toHaveText('Lisinopril 10 MG Oral Tablet')
})

test('Today has charts and lists where there is room, and the same facts on a phone', async ({ page }) => {
  await onboardViaUI(page)
  await logBP(page, '121', '74')
  await backdate(page)
  await logBP(page, '133', '82')
  await seedMeds(page)
  await go(page, '#/measure/bp')
  await page.getByTestId('measure-watch').click()
  await expect(page.getByTestId('measure-watch')).toHaveAttribute('aria-pressed', 'true')
  await go(page, '#/')
  const tile = page.getByTestId('today-tile-bp')
  await expect(tile.getByTestId('measure-chart')).toBeVisible()
  await expect(page.getByTestId('today-med-list').getByRole('listitem')).toHaveCount(3)

  await page.setViewportSize(SIZES.phone)
  await expect(tile.getByTestId('measure-chart')).toHaveCount(0)
  await expect(tile.locator('svg')).toBeVisible()
  await expect(page.getByTestId('today-meds')).toContainText('3')
})
