import { test, expect, type Page } from '@playwright/test'
import {
  RELAY,
  connectRelayViaUI,
  logBP,
  onboardViaUI,
  openLog,
  restoreViaUI,
  syncNowAndWait,
  waitForPushed,
} from './helpers'

const go = (page: Page, hash: string) => page.evaluate((h) => void (window.location.hash = h), hash)

async function openTargetSheet(page: Page, measure: string): Promise<void> {
  await go(page, '#/')
  await go(page, `#/measure/${measure}`)
  await page.getByTestId('measure-target-edit').click()
}

async function logFastingGlucose(page: Page, value: string): Promise<void> {
  await openLog(page, 'vitals')
  await page.getByTestId('vital-glucose').click()
  await page.getByTestId('unit-mmol/L').click()
  await page.getByTestId('vital-context-fasting').click()
  await page.getByTestId('vital-value').fill(value)
  await page.getByTestId('save').click()
  await expect(page).toHaveURL(/#\/timeline$/)
}

test('a target set, changed and cleared on one device reaches another, and a restore', async ({ page, browser }) => {
  // Pulls happen only where the test asks for one.
  await page.route('**/v0/events', (route) => route.abort())
  const words = await onboardViaUI(page)
  await connectRelayViaUI(page)
  await logBP(page, '134', '76')

  await openTargetSheet(page, 'bp')
  await expect(page.getByTestId('target-suggested')).toContainText('Nothing is saved until you press Save target')
  await page.getByTestId('target-cancel').click()
  await expect(page.getByTestId('measure-target')).toContainText('No target set')
  await page.getByTestId('measure-target-edit').click()
  await page.getByTestId('target-save').click()
  await expect(page.getByTestId('measure-target')).toContainText('Systolic: 129')
  await expect(page.getByTestId('measure-flag').first()).toHaveText('Systolic above target')
  await waitForPushed(page)

  const contextB = await browser.newContext()
  const pageB = await contextB.newPage()
  await pageB.route('**/v0/events', (route) => route.abort())
  await restoreViaUI(pageB, words, undefined, RELAY)
  await go(pageB, '#/measure/bp')
  await expect(pageB.getByTestId('measure-target')).toContainText('Systolic: 129')

  // Changed on the second device, seen on the first.
  await pageB.getByTestId('measure-target-edit').click()
  await pageB.getByTestId('target-high-systolic').fill('140')
  await pageB.getByTestId('target-save').click()
  await expect(pageB.getByTestId('measure-flag')).toHaveCount(0)
  await waitForPushed(pageB)
  await syncNowAndWait(page)
  await go(page, '#/measure/bp')
  await expect(page.getByTestId('measure-target')).toContainText('Systolic: 140')

  // Cleared on the first, gone from the second.
  await page.getByTestId('measure-target-edit').click()
  await page.getByTestId('target-clear').click()
  await expect(page.getByTestId('measure-target')).toContainText('No target set')
  await waitForPushed(page)
  await syncNowAndWait(pageB)
  await go(pageB, '#/measure/bp')
  await expect(pageB.getByTestId('measure-target')).toContainText('No target set')
  await contextB.close()
})

test('a fasting target in one unit flags a fasting reading in the other, and nothing without one', async ({ page }) => {
  await onboardViaUI(page)
  await logFastingGlucose(page, '7.9') // 142 mg/dL
  await go(page, '#/measure/glucose')
  await expect(page.getByTestId('measure-series')).toBeVisible()
  await expect(page.getByTestId('measure-flag')).toHaveCount(0)

  await page.getByTestId('measure-target-edit').click()
  await expect(page.getByTestId('target-low-fasting')).toHaveValue('4.4')
  await page.getByTestId('target-unit-fasting').selectOption('mg/dL')
  await expect(page.getByTestId('target-high-fasting')).toHaveValue('130')
  await page.getByTestId('target-high-fasting').fill('60')
  await page.getByTestId('target-save').click()
  await expect(page.getByTestId('target-error')).toContainText('above')
  await page.getByTestId('target-high-fasting').fill('130')
  await page.getByTestId('target-save').click()
  await expect(page.getByTestId('measure-target')).toContainText('Fasting: 80 to 130 mg/dL')
  await expect(page.getByTestId('measure-reading').getByTestId('measure-flag')).toHaveText('Above target')

  await page.getByTestId('measure-watch').click()
  await expect(page.getByTestId('measure-watch')).toHaveAttribute('aria-pressed', 'true')
  await go(page, '#/')
  await expect(page.getByTestId('today-flag-glucose')).toHaveText('Above target')
})

test('a doctor share shows the target beside the reading it covers', async ({ page, browser }) => {
  await onboardViaUI(page)
  await connectRelayViaUI(page)
  await logBP(page, '134', '76')
  await openTargetSheet(page, 'bp')
  await page.getByTestId('target-save').click()
  await expect(page.getByTestId('measure-target')).toContainText('Systolic: 129')

  await go(page, '#/share/doctor')
  await page.getByTestId('new-doctor-link').click()
  await page.getByTestId('share-create').click()
  const link = (await page.getByTestId('share-link').innerText()).trim()

  const recipient = await browser.newContext()
  const doctor = await recipient.newPage()
  await doctor.goto(link)
  await doctor.getByRole('button', { name: /pressure/i }).first().click()
  await expect(doctor.getByTestId('summary-target').first()).toContainText('Systolic: 129')
  await recipient.close()
})
