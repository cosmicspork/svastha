import { test, expect, type Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import {
  connectRelayViaUI,
  onboardViaUI,
  openDestination,
  openLog,
  RELAY,
  restoreViaUI,
  syncUntil,
  waitForPushed,
} from './helpers'

const PNG = fileURLToPath(new URL('./fixtures/tiny.png', import.meta.url))
const PDF = fileURLToPath(new URL('./fixtures/tiny.pdf', import.meta.url))

async function capture(page: Page, file: string, describe?: () => Promise<void>): Promise<void> {
  await openLog(page, 'paper')
  await page.getByTestId(file.endsWith('.pdf') ? 'paper-file-pdf' : 'paper-file').setInputFiles(file)
  await expect(page.getByTestId('describe-fields')).toBeVisible()
  await describe?.()
  await page.getByTestId('save').click()
  await page.getByTestId('bulk-read-import-decline').click()
  await expect(page).toHaveURL(/#\/timeline$/)
}

async function logVisit(page: Page, provider: string, reason: string): Promise<void> {
  await openLog(page, 'visit')
  await page.getByTestId('visit-provider').fill(provider)
  await page.getByTestId('visit-reason').fill(reason)
  await page.getByTestId('save').click()
  await expect(page).toHaveURL(/#\/timeline$/)
}

const entry = (page: Page, text: string) => page.getByTestId('spine-entry').filter({ hasText: text })

test('describe at capture, share one provider list with visits, rename it everywhere, and sync', async ({
  page,
  browser,
}) => {
  const words = await onboardViaUI(page)
  await connectRelayViaUI(page)
  await logVisit(page, 'Dr Rao', 'follow-up')

  // The visit's provider is offered on the document.
  await capture(page, PNG, async () => {
    await page.getByTestId('describe-type-prescription').click()
    await page.getByTestId('describe-provider').fill('ra')
    await page.getByTestId('describe-provider-option').filter({ hasText: 'Dr Rao' }).click()
    await expect(page.getByTestId('describe-provider')).toHaveValue('Dr Rao')
    await page.getByTestId('describe-kind-doctor').click()
    await page.getByTestId('describe-date').fill('2024-03-14')
  })
  // It sits where it was captured, and says the date on it.
  await expect(page.getByTestId('day-label').first()).toHaveText('Today')
  await expect(entry(page, 'Prescription')).toContainText('Dr Rao')
  await expect(entry(page, 'Prescription')).toContainText('2024')

  await openDestination(page, 'Documents')
  const provider = page.getByTestId('provider-row')
  await expect(provider).toHaveCount(1)
  await expect(page.getByTestId('provider-group')).toContainText('Doctors')
  await expect(provider).toContainText('1 document · 1 visit')
  await provider.click()
  await expect(page.getByTestId('provider-visit')).toContainText('follow-up')
  await page.getByTestId('provider-rename').click()
  await page.getByTestId('provider-name').fill('Dr. Anita Rao')
  await page.getByTestId('provider-save').click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Dr. Anita Rao')
  await expect(page.getByTestId('document-said')).toContainText('Dr. Anita Rao')
  // Back does not lead to the name that is gone.
  await page.goBack()
  await expect(provider).toContainText('Dr. Anita Rao')

  await openDestination(page, 'Timeline')
  await expect(entry(page, 'Dr. Anita Rao — follow-up')).toHaveCount(1)
  await expect(entry(page, 'Prescription')).toContainText('Dr. Anita Rao')

  // The new name is the one offered, and logging under it adds to the same one.
  await openLog(page, 'visit')
  await page.getByTestId('visit-provider').fill('anita')
  await page.getByTestId('visit-provider-option').click()
  await page.getByTestId('save').click()
  await expect(page).toHaveURL(/#\/timeline$/)
  await openDestination(page, 'Documents')
  await expect(provider).toHaveCount(1)
  await expect(provider).toContainText('2 visits')

  await waitForPushed(page)
  const other = await browser.newContext()
  const second = await other.newPage()
  await restoreViaUI(second, words, undefined, RELAY)
  await syncUntil(second, async () => {
    await second.evaluate(() => (window.location.hash = '#/documents'))
    await expect(second.getByTestId('provider-row')).toContainText('1 document · 2 visits', { timeout: 2000 })
    await expect(second.getByTestId('provider-row')).toContainText('Dr. Anita Rao', { timeout: 2000 })
  })
  await other.close()
})

test('describe several at once, then edit and clear one', async ({ page }) => {
  await onboardViaUI(page)
  await capture(page, PNG)
  await capture(page, PDF)

  await openDestination(page, 'Documents')
  await expect(page.getByTestId('documents-undescribed')).toContainText('2 not described yet')
  await page.getByTestId('documents-undescribed').click()
  const save = page.getByTestId('describe-save')
  await expect(page.getByTestId('describe-choice')).toHaveCount(2)
  for (const choice of await page.getByTestId('describe-choice').all()) await choice.click()
  await expect(save).toBeDisabled()
  await page.getByTestId('describe-provider').fill('Clearline Labs')
  await page.getByTestId('describe-type-lab_report').click()
  await expect(save).toHaveText('Describe 2 documents')
  await save.click()

  await expect(page.getByTestId('documents-undescribed')).toHaveCount(0)
  await page.getByTestId('provider-row').filter({ hasText: 'Clearline Labs' }).click()
  await expect(page.getByTestId('document-row')).toHaveCount(2)

  await page.getByTestId('document-row').first().click()
  await page.getByTestId('document-describe').click()
  await expect(page.getByTestId('describe-provider')).toHaveValue('Clearline Labs')
  await page.getByTestId('describe-type-lab_report').click()
  await page.getByTestId('describe-provider').fill('')
  await page.getByTestId('describe-save').click()
  await expect(page.getByTestId('document-facts')).not.toContainText('Clearline')

  await openDestination(page, 'Documents')
  await expect(page.getByTestId('documents-undescribed')).toContainText('1 not described yet')

  await openDestination(page, 'Search')
  await page.getByTestId('search-input').fill('clearline')
  await expect(page.getByText('Lab report · Clearline Labs')).toBeVisible()
})

test('a doctor link carries a description with its page, under the name it was given', async ({ page, browser }) => {
  await onboardViaUI(page)
  await connectRelayViaUI(page)
  await capture(page, PNG, async () => {
    await page.getByTestId('describe-type-prescription').click()
    await page.getByTestId('describe-provider').fill('Dr Rao')
  })
  await openDestination(page, 'Documents')
  await page.getByTestId('provider-row').click()
  await page.getByTestId('provider-rename').click()
  await page.getByTestId('provider-name').fill('Dr. Anita Rao')
  await page.getByTestId('provider-save').click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Dr. Anita Rao')

  await page.evaluate(() => (window.location.hash = '#/share/doctor'))
  await page.getByTestId('new-doctor-link').click()
  await page.getByTestId('share-create').click()
  const link = await page.getByTestId('share-link').innerText()

  const doctor = await browser.newContext()
  const view = await doctor.newPage()
  await view.goto(link.trim())
  await expect(view.getByTestId('share-doc-row')).toContainText('Prescription')
  await expect(view.getByTestId('share-doc-said')).toHaveText('Dr. Anita Rao')
  await doctor.close()
})

test('find a doctor, then one document by type and date, and go back to it', async ({ page }) => {
  await onboardViaUI(page)
  const from = (provider: string, type: string, date: string) => async () => {
    await page.getByTestId(`describe-type-${type}`).click()
    await page.getByTestId('describe-provider').fill(provider)
    await page.getByTestId('describe-date').fill(date)
  }
  await logVisit(page, 'Dr. 50% / Rao?', 'knee')
  await capture(page, PNG, from('Dr. 50% / Rao?', 'prescription', '2024-03-14'))
  await capture(page, PDF, from('Dr. 50% / Rao?', 'lab_report', '2025-06-01'))
  await capture(page, PNG, from('Clearline', 'bill', '2024-05-05'))

  await openDestination(page, 'Documents')
  await expect(page.getByTestId('provider-row')).toHaveCount(2)
  await page.getByTestId('providers-find').fill('rao')
  await expect(page.getByTestId('provider-row')).toHaveCount(1)
  await page.getByTestId('provider-row').click()
  // A name with characters a link gives a meaning to still opens its own page.
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Dr. 50% / Rao?')

  const rows = page.getByTestId('document-row')
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toContainText('Lab report')
  await page.getByTestId('filter-type-prescription').click()
  await expect(rows).toHaveCount(1)
  await expect(page.getByTestId('provider-visits')).toHaveCount(0)
  await page.getByTestId('filter-date').selectOption('2025')
  await expect(page.getByTestId('documents-no-match')).toBeVisible()
  await page.getByTestId('filter-clear').click()
  await expect(rows).toHaveCount(2)
  await page.getByTestId('filter-date').selectOption('2024')
  await expect(rows).toHaveCount(1)

  await rows.click()
  await page.getByTestId('document-facts').getByRole('link').click()
  await expect(page.getByTestId('provider-visit')).toContainText('knee')
  await page.getByTestId('provider-visit').click()
  await expect(page.locator('[data-testid="spine-entry"][data-highlighted="true"]')).toContainText('Rao')

  await page.evaluate(() => (window.location.hash = '#/documents/all'))
  await expect(rows).toHaveCount(3)
})
