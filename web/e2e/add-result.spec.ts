import { test, expect } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { onboardViaUI, openLog } from './helpers'

/** Recent enough that the summary lists it without opening the older results. */
const REPORT_DATE = new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10)
const PNG = fileURLToPath(new URL('./fixtures/tiny.png', import.meta.url))

test('a typed result is stored as a coded observation beside its report, and joins the imported series', async ({
  page,
}) => {
  await onboardViaUI(page)
  // What an import wrote for the same test last time.
  await page.evaluate(async (effective_at) => {
    const { logEvent } = await import('/src/lib/events.ts')
    await logEvent([
      {
        kind: 'observation',
        code: { system: 'http://loinc.org', code: '4548-4', display: 'Hemoglobin A1c' },
        effective_at,
        value: { quantity: { value: '7.0', unit: { system: 'http://unitsofmeasure.org', code: '%' } } },
      },
    ])
  }, new Date(Date.now() - 90 * 86_400_000).toISOString())

  await openLog(page, 'result')
  await expect(page.getByTestId('result-no-dictionary')).toBeVisible()
  await page.getByTestId('result-search').fill('a1c')
  await page.getByTestId('result-test-4548-4').click()

  await page.getByTestId('result-value').fill('74')
  await page.getByTestId('result-date').fill(REPORT_DATE)
  await expect(page.getByTestId('result-problem')).toContainText('change the unit to mmol/mol')
  await expect(page.getByTestId('save')).toBeDisabled()
  await page.getByTestId('result-value').fill('7.40')
  await expect(page.getByTestId('result-problem')).toBeEmpty()

  await page.getByTestId('result-file').setInputFiles(PNG)
  await expect(page.getByTestId('result-thumbs').locator('img')).toHaveCount(1)
  await page.getByTestId('save-another').click()
  await expect(page.getByTestId('result-saved')).toHaveText('HbA1c saved')

  // The next one off the same page: date and report are still there.
  await page.getByTestId('result-test-2160-0').click()
  await expect(page.getByTestId('result-date')).toHaveValue(REPORT_DATE)
  await page.getByTestId('result-value').fill('1.1')
  await page.getByTestId('save').click()

  const row = page.getByTestId('spine-entry').filter({ hasText: '2 results' })
  await expect(row).toContainText('7.40 %')
  await expect(row).toContainText('1.1 mg/dL')

  const stored = await page.evaluate(async (date) => {
    const { allEvents } = await import('/src/lib/events.ts')
    return (await allEvents())
      .map(({ event }) => event)
      .filter((e) => e.effective_at === date)
      .map((e) => [e.kind, e.code?.code ?? null, e.value && 'quantity' in e.value ? e.value.quantity.value : null])
      .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
  }, REPORT_DATE)
  expect(stored).toEqual([
    ['observation', '2160-0', '1.1'],
    ['observation', '4548-4', '7.40'],
    ['document', null, null],
  ])

  await page.evaluate(() => {
    window.location.hash = '#/summary'
  })
  const a1c = page.getByTestId('summary-section-recent-results').getByTestId('summary-row').filter({ hasText: '7.40 %' })
  await expect(a1c).toHaveCount(1)
  await a1c.getByTestId('summary-row-trigger').click()
  await expect(a1c).toContainText('2 entries')
})

test('with the dictionary downloaded, the form finds any test offline', async ({ page, context }) => {
  test.slow()
  await onboardViaUI(page)
  await page.evaluate(async () => {
    const { downloadDictionary, fetchManifest } = await import('/src/lib/dictionary.ts')
    const manifest = await fetchManifest()
    await downloadDictionary({ ...manifest, files: manifest.files.filter((f) => f.label === 'LOINC') })
  })
  await openLog(page, 'result')
  await expect(page.getByTestId('result-no-dictionary')).toHaveCount(0)
  await context.setOffline(true)
  await page.getByTestId('result-search').fill('c reactive protein serum')
  await page.getByTestId('result-test-1988-5').click()
  await page.getByTestId('result-unit').selectOption({ label: 'mg/L' })
  await page.getByTestId('result-value').fill('3.1')
  await page.getByTestId('save-another').click()
  await expect(page.getByTestId('result-saved')).toContainText('C reactive protein')
  await context.setOffline(false)
})
