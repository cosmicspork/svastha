import { test, expect } from '@playwright/test'
import { onboardViaUI, openLog, PASSPHRASE } from './helpers'

test('a visit shows its reading and medication as one card, and each item stands on its own', async ({ page }) => {
  await onboardViaUI(page)
  await openLog(page, 'visit')
  await page.getByTestId('visit-provider').fill('Dr. Rivera')
  await page.getByTestId('visit-reason').fill('Annual check-up')
  await page.getByTestId('visit-vitals-toggle').click()
  await page.getByTestId('visit-vital-0-systolic').fill('124')
  await page.getByTestId('visit-vital-0-diastolic').fill('78')
  await page.getByTestId('visit-meds-toggle').click()
  await page.getByTestId('visit-med-0-name').fill('Vitamin D')
  await page.getByTestId('save').click()

  const card = page.getByTestId('visit-card')
  await expect(card).toHaveCount(1)
  // Nothing of the visit is left outside the card.
  await expect(page.getByTestId('spine-entry')).toHaveCount(3)
  await expect(card.getByTestId('spine-entry')).toHaveText([/Visit.*Dr\. Rivera — Annual check-up/, /Blood pressure.*124\/78/, /Vitamin D/])

  // Each row opens its own detail, not the visit's.
  const stubs = card.getByTestId('spine-entry-stub')
  for (const [i, kind] of ['encounter', 'observation', 'medication statement'].entries()) {
    const trigger = card.getByTestId('spine-entry-trigger').nth(i)
    await trigger.click()
    await expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await expect(stubs.nth(i)).toContainText(kind)
  }

  // Hiding the visit's own row leaves what was recorded at it, here and after a reload.
  await card.getByTestId('spine-entry-menu').first().click()
  await page.getByRole('menuitem', { name: 'Hide entry' }).click()
  await expect(card.getByTestId('spine-entry-hidden')).toHaveCount(1)
  await expect(card.getByTestId('spine-entry')).toHaveText([/124\/78/, /Vitamin D/])

  await page.reload()
  await page.getByTestId('unlock-passphrase').fill(PASSPHRASE)
  await page.getByTestId('unlock-submit').click()
  await expect(card.getByTestId('spine-entry-hidden')).toHaveCount(1)
  await expect(card.getByTestId('spine-entry')).toHaveCount(2)
})
