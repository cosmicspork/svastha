import { test, expect, type Page } from '@playwright/test'
import {
  connectRelayViaUI,
  holdNewRecord,
  logFood,
  onboardViaUI,
  openLog,
  PASSPHRASE,
  RELAY,
  switchRecord,
  syncUntil,
  waitForPushed,
} from './helpers'

test.slow()

// The dev server has no service worker, so each switch asks for the unlock here.
// offline-reading.spec.ts has the one that does not.
async function unlock(page: Page, whose: string): Promise<void> {
  await expect(page.getByTestId('unlock-record')).toContainText(whose)
  await page.getByTestId('unlock-passphrase').fill(PASSPHRASE)
  await page.getByTestId('unlock-submit').click()
  await expect(page.getByTestId('person-chip')).toContainText(whose)
}

const go = (page: Page, hash: string) => page.evaluate((h) => (window.location.hash = h), hash)
const entry = (page: Page, text: string) => page.getByTestId('spine-entry').filter({ hasText: text })

async function found(page: Page, text: string): Promise<number> {
  await go(page, '#/')
  await go(page, `#/search?q=${text}`)
  await expect(page.getByTestId('search-hit').or(page.getByTestId('search-empty')).first()).toBeVisible()
  return page.getByTestId('search-hit').count()
}

test('a record held for someone else stays apart, and restores from its own seed', async ({ page, browser }) => {
  await onboardViaUI(page)
  await logFood(page, 'my own toast')
  const words = await holdNewRecord(page, 'Ira')
  await unlock(page, 'Ira')
  await go(page, '#/timeline')
  await expect(entry(page, 'toast')).toHaveCount(0)
  expect(await found(page, 'toast')).toBe(0)

  // Every form says whose record it writes to.
  await go(page, '#/')
  await openLog(page, 'food')
  await expect(page.getByRole('heading', { level: 1 })).toContainText('for Ira')
  await expect(page.getByTestId('log-target')).toContainText("You are writing in Ira's record")
  await go(page, '#/')
  await logFood(page, 'mango for Ira')
  await connectRelayViaUI(page)
  await waitForPushed(page)

  await switchRecord(page, 'My record')
  await page.getByTestId('unlock-passphrase').fill(PASSPHRASE)
  await page.getByTestId('unlock-submit').click()
  await expect(page.getByTestId('person-chip')).toContainText('My record')
  await go(page, '#/timeline')
  await expect(entry(page, 'my own toast')).toBeVisible()
  await expect(entry(page, 'mango')).toHaveCount(0)
  expect(await found(page, 'toast')).toBe(1)
  expect(await found(page, 'mango')).toBe(0)
  // Ira's relay is Ira's.
  await go(page, '#/settings/sync')
  await expect(page.getByTestId('relay-url')).toHaveValue('')

  // Another device, which already has a record, takes Ira's from the seed phrase.
  const other = await (await browser.newContext()).newPage()
  await onboardViaUI(other)
  await other.getByTestId('person-chip').click()
  await other.getByTestId('add-record').click()
  await other.getByTestId('add-record-restore').click()
  await other.getByTestId('add-record-name').fill('Ira')
  await other.getByTestId('add-record-phrase').fill(words.slice(0, 5).join(' '))
  await other.getByTestId('add-record-relay').fill(RELAY)
  await other.getByTestId('add-record-submit').click()
  await expect(other.getByTestId('add-record-error')).toContainText('valid seed phrase')
  await other.getByTestId('add-record-phrase').fill(words.join(' '))
  await other.getByTestId('add-record-submit').click()
  await unlock(other, 'Ira')
  await syncUntil(other, async () => {
    await go(other, '#/')
    await go(other, '#/timeline')
    await expect(entry(other, 'mango for Ira')).toBeVisible({ timeout: 2000 })
  })
})

test('a record held for someone else can be removed, and leaves the other alone', async ({ page }) => {
  await onboardViaUI(page)
  await logFood(page, 'my own toast')
  await holdNewRecord(page, 'Ira')
  await unlock(page, 'Ira')
  await logFood(page, 'mango for Ira')

  await go(page, '#/')
  await page.getByTestId('today-held').getByText('Remove from this device').click()
  await expect(page.getByTestId('remove-warning')).toContainText('only copy')
  await expect(page.getByTestId('remove-record')).toBeDisabled()
  await page.getByTestId('remove-confirm').fill('REMOVE')
  await page.getByTestId('remove-record').click()
  await expect(page.getByTestId('unlock-passphrase')).toBeVisible()
  await page.getByTestId('unlock-passphrase').fill(PASSPHRASE)
  await page.getByTestId('unlock-submit').click()
  await go(page, '#/timeline')
  await expect(entry(page, 'my own toast')).toBeVisible()
  await expect(entry(page, 'mango')).toHaveCount(0)
  await page.getByTestId('person-chip').click()
  await expect(page.getByTestId('add-record')).toBeVisible()
  await expect(page.getByTestId('open-record')).toHaveCount(0)
  expect((await page.evaluate(() => indexedDB.databases())).filter((d) => d.name?.startsWith('svastha-')).length).toBeLessThan(2)
})
