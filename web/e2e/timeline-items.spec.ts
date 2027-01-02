import { test, expect } from '@playwright/test'
import { connectRelayViaUI, onboardViaUI, openLog, PASSPHRASE, RELAY, restoreViaUI, syncUntil, waitForPushed } from './helpers'

test('one item of a meal is hidden, tagged and renamed, and a second device agrees', async ({ page, browser }) => {
  const words = await onboardViaUI(page)
  await connectRelayViaUI(page)
  await openLog(page, 'food')
  for (const item of ['oatmeal', 'coffee', 'banana']) {
    await page.getByTestId('food-input').fill(item)
    await page.getByTestId('food-input').press('Enter')
  }
  await page.getByTestId('save').click()

  const entry = page.getByTestId('spine-entry')
  await expect(entry).toContainText('banana, coffee, oatmeal')
  await entry.getByTestId('spine-entry-menu').click()
  await page.getByRole('menuitem', { name: 'Change one item' }).click()

  const item = (text: string) => page.getByTestId('entry-item').filter({ hasText: text })
  await expect(page.getByTestId('entry-item')).toHaveCount(3)
  await item('banana').getByTestId('entry-item-hide').click()
  await expect(item('banana').getByTestId('entry-item-unhide')).toBeVisible()

  await item('oatmeal').getByTestId('entry-item-tag').click()
  await page.getByTestId('tag-input').fill('breakfast')
  await page.getByTestId('tag-input').press('Enter')

  await item('coffee').getByTestId('entry-item-rename').click()
  await page.getByTestId('entry-item-name').fill('decaf')
  await page.getByTestId('entry-item-name-save').click()
  await expect(item('decaf').getByTestId('entry-item-recorded')).toHaveText('Recorded as coffee')
  await page.getByTestId('entry-items-done').click()

  await expect(entry).toContainText('decaf, oatmeal')
  await expect(entry).not.toContainText('banana')
  await expect(entry.getByTestId('spine-entry-hidden-items')).toHaveText('1 hidden')
  await expect(entry.getByTestId('spine-entry-tag')).toHaveText('#breakfast')
  await waitForPushed(page)

  const other = await (await browser.newContext()).newPage()
  await restoreViaUI(other, words, PASSPHRASE, RELAY)
  const there = other.getByTestId('spine-entry')
  await syncUntil(other, async () => {
    await other.evaluate(() => (window.location.hash = '#/'))
    await other.evaluate(() => (window.location.hash = '#/timeline'))
    await expect(there).toContainText('decaf, oatmeal', { timeout: 1500 })
  })
  await expect(there).not.toContainText('banana')
  await expect(there.getByTestId('spine-entry-tag')).toHaveText('#breakfast')

  // Showing it again brings back the whole meal.
  await page.evaluate(() => (window.location.hash = '#/timeline'))
  await entry.getByTestId('spine-entry-menu').click()
  await page.getByRole('menuitem', { name: 'Change one item' }).click()
  await page.getByTestId('entry-item-unhide').click()
  await page.getByTestId('entry-items-done').click()
  await expect(entry).toContainText('banana, decaf, oatmeal')
})
