import { test, expect, type Page } from '@playwright/test'
import { onboardViaUI, openLog } from './helpers'

async function logGlucose(page: Page, unit: string, value: string, daysAgo: number): Promise<void> {
  await openLog(page, 'vitals')
  await page.getByTestId('vital-glucose').click()
  await page.getByTestId(`unit-${unit}`).click()
  await page.getByTestId('vital-value').fill(value)
  await page.getByTestId('time-earlier').click()
  const at = new Date(Date.now() - daysAgo * 86_400_000)
  await page.getByTestId('effective-at').fill(new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16))
  await page.getByTestId('save').click()
  await expect(page).toHaveURL(/#\/timeline$/)
}

test('a measure page draws mixed units on one axis and shows each reading as stored', async ({ page }) => {
  await onboardViaUI(page)
  await logGlucose(page, 'mmol/L', '7.4', 9)
  await logGlucose(page, 'mg/dL', '121', 2)

  // From Today, which offers what has readings while nothing is watched.
  await page.evaluate(() => {
    window.location.hash = '#/'
  })
  await page.getByTestId('today-suggest-glucose').click()
  await expect(page).toHaveURL(/#\/measure\/glucose$/)
  await expect(page.getByTestId('measure-name')).toHaveText('Glucose')
  await expect(page.getByTestId('measure-series')).toHaveCount(1)
  await expect(page.getByRole('img', { name: /2 readings, from 121 to 133\.3 mg\/dL/ })).toBeVisible()

  const converted = page.getByTestId('measure-reading').filter({ hasText: 'Stored as 7.4 mmol/L' })
  await expect(converted).toContainText('133.3 mg/dL')
  await converted.getByTestId('measure-reading-toggle').click()
  const detail = converted.getByTestId('measure-reading-detail')
  await expect(detail).toContainText('7.4 mmol/L')
  await expect(detail).not.toContainText('133.3')

  // From the reading on the timeline, then from the summary.
  await converted.getByTestId('measure-open-timeline').click()
  await page.getByTestId('spine-entry-trigger').first().click()
  await page.getByTestId('spine-entry-measure').first().click()
  await expect(page).toHaveURL(/#\/measure\/glucose$/)
  await page.evaluate(() => {
    window.location.hash = '#/summary'
  })
  await page.getByTestId('summary-section-latest-vitals').getByRole('button', { name: /Glucose/ }).first().click()
  await page.getByTestId('summary-row-measure').first().click()
  await expect(page).toHaveURL(/#\/measure\/glucose$/)
})
