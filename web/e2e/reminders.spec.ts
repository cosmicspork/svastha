import { test, expect, type Page } from '@playwright/test'
import {
  RELAY,
  connectRelayViaUI,
  logBP,
  logFood,
  onboardViaUI,
  restoreViaUI,
  syncNowAndWait,
  waitForPushed,
} from './helpers'

const go = (page: Page, hash: string) => page.evaluate((h) => void (window.location.hash = h), hash)
const due = (page: Page, name: string) => page.getByTestId('today-due-item').filter({ hasText: name })

/** One that is due now: a time still to come starts it today, and the last
 * minute of the day always is, short of midnight itself. */
async function addDaily(page: Page, log: string, measure?: string): Promise<void> {
  await go(page, '#/settings/reminders')
  await page.getByTestId('reminder-add').click()
  await page.getByTestId('reminder-log').selectOption(log)
  if (measure) await page.getByTestId('reminder-measure').selectOption(measure)
  await page.getByTestId('reminder-at').fill('23:59')
  await expect(page.getByTestId('reminder-preview')).toHaveText('Every day at 11:59 PM')
  await page.getByTestId('reminder-save').click()
  await expect(page.getByTestId('reminder-sheet')).toHaveCount(0)
}

test('a reminder opens the form on what it asks for, and only that clears it', async ({ page }) => {
  await onboardViaUI(page)
  await go(page, '#/settings/reminders')
  await expect(page.getByTestId('reminders-empty')).toBeVisible()
  await addDaily(page, 'vitals', 'glucose#fasting')

  // Due on a record with nothing in it yet, and still due after other entries.
  await go(page, '#/')
  await expect(page.getByTestId('today-empty')).toBeVisible()
  await expect(due(page, 'Fasting glucose')).toContainText('Due at 11:59 PM')
  await logFood(page, 'oatmeal')
  await logBP(page, '120', '80')
  await go(page, '#/')
  await expect(page.getByTestId('today-due-count')).toHaveText('1 of 1 left')

  await due(page, 'Fasting glucose').getByTestId('today-due-log').click()
  await expect(page.getByTestId('vital-context-fasting')).toHaveAttribute('aria-checked', 'true')
  await page.getByTestId('vital-value').fill('5.4')
  await page.getByTestId('save').click()
  await expect(page).toHaveURL(/#\/timeline$/)
  await go(page, '#/')
  await expect(due(page, 'Fasting glucose')).toHaveAttribute('data-state', 'logged')
  await expect(page.getByTestId('today-due-count')).toHaveText('0 of 1 left')
})

test('a result reminder opens the form on its test', async ({ page }) => {
  await onboardViaUI(page)
  await addDaily(page, 'result', 'http://loinc.org|4548-4')
  await go(page, '#/')
  await due(page, 'HbA1c').getByTestId('today-due-log').click()
  await expect(page.getByTestId('result-chosen')).toHaveText('HbA1c')
})

test('a reminder made on one device is on another, where a skip, a pause and a delete come back', async ({ page, browser }) => {
  // Pulls happen only where the test asks for one.
  await page.route('**/v0/events', (route) => route.abort())
  const words = await onboardViaUI(page)
  await connectRelayViaUI(page)
  await logBP(page, '120', '80')
  await go(page, '#/measure/bp')
  await page.getByTestId('measure-remind').click()
  await expect(page.getByTestId('reminder-measure')).toHaveValue('bp')
  await page.getByTestId('reminder-cancel').click()
  await addDaily(page, 'med')
  await waitForPushed(page)

  const contextB = await browser.newContext()
  const pageB = await contextB.newPage()
  await pageB.route('**/v0/events', (route) => route.abort())
  await restoreViaUI(pageB, words, undefined, RELAY)
  // Today reads the record as it opens, and a restore lands on it.
  await go(pageB, '#/settings/reminders')
  await expect(pageB.getByTestId('reminder-standing')).toHaveText('Due today')
  await go(pageB, '#/')
  await due(pageB, 'Meds').getByTestId('today-due-skip').click()
  await expect(due(pageB, 'Meds')).toHaveAttribute('data-state', 'skipped')
  await waitForPushed(pageB)

  await syncNowAndWait(page)
  await go(page, '#/settings/reminders')
  await expect(page.getByTestId('reminder-standing')).toHaveText('Skipped today')
  await go(page, '#/')
  await due(page, 'Meds').getByTestId('today-due-undo').click()
  await expect(due(page, 'Meds')).toHaveAttribute('data-state', 'due')

  await go(page, '#/settings/reminders')
  await page.getByTestId('reminder-row').click()
  await page.getByTestId('reminder-paused').check()
  await page.getByTestId('reminder-save').click()
  await expect(page.getByTestId('reminder-standing')).toHaveText('Paused')
  await go(page, '#/')
  await expect(page.getByTestId('today')).toBeVisible()
  await expect(page.getByTestId('today-due')).toHaveCount(0)

  await go(page, '#/settings/reminders')
  await page.getByTestId('reminder-row').click()
  await page.getByTestId('reminder-delete').click()
  await expect(page.getByTestId('reminders-empty')).toBeVisible()
  await waitForPushed(page)
  await syncNowAndWait(pageB)
  await go(pageB, '#/settings/reminders')
  await expect(pageB.getByTestId('reminders-empty')).toBeVisible()
  await contextB.close()
})

test('Today left open overnight shows the new day when it is looked at again', async ({ page }) => {
  // Early evening, so that the time it is due is still to come.
  await page.clock.install({ time: new Date(2027, 0, 5, 18, 0) })
  await onboardViaUI(page)
  await addDaily(page, 'med')
  await go(page, '#/')
  await due(page, 'Meds').getByTestId('today-due-skip').click()
  await expect(due(page, 'Meds')).toHaveAttribute('data-state', 'skipped')

  await page.clock.setSystemTime(new Date(2027, 0, 6, 7, 0))
  await expect(due(page, 'Meds')).toHaveAttribute('data-state', 'skipped')
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(due(page, 'Meds')).toHaveAttribute('data-state', 'due')
  await expect(page.getByTestId('today')).toContainText('Jan 6')
})
