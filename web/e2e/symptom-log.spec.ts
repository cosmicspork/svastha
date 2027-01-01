import { test, expect } from '@playwright/test'
import { onboardViaUI, openLog } from './helpers'

test('the symptom log reads back what was logged, counts it, and opens one symptom', async ({ page, context }) => {
  await onboardViaUI(page)
  for (const severity of ['8', '3']) {
    await openLog(page, 'symptom')
    await page.getByTestId('symptom-headache').click()
    await page.getByTestId('severity').fill(severity)
    await page.getByTestId('save').click()
    await expect(page.getByTestId('save-toast')).toBeVisible()
  }
  await openLog(page, 'symptom')
  await page.getByTestId('symptom-text').fill('Tingling in feet')
  await page.getByTestId('save').click()
  await expect(page.getByTestId('spine-entry').first()).toBeVisible()

  await context.setOffline(true)
  await page.evaluate(() => {
    window.location.hash = '#/symptoms'
  })
  await expect(page.getByTestId('symptoms-entry')).toHaveCount(3)
  const headaches = page.getByTestId('symptoms-count').filter({ hasText: 'Headache' })
  await expect(headaches).toContainText('2 times in 14 days')

  await headaches.click()
  await expect(page.getByTestId('symptoms-one-count')).toHaveText('2 times in 14 days')
  await expect(page.getByTestId('symptoms-one')).toContainText('Severity 3 to 8 out of 10.')
  await expect(page.getByTestId('symptoms-entry')).toHaveCount(2)
  await page.getByTestId('symptoms-clear').click()
  await expect(page.getByTestId('symptoms-entry')).toHaveCount(3)
  await context.setOffline(false)
})
