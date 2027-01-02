import { test, expect, type Page } from '@playwright/test'
import { onboardViaUI, openLog } from './helpers'

// "Add something I take" on the Medications page: one self-sourced statement
// carrying the name, the regimen beside it, and no duplicate for a name already
// on the list.

const row = (page: Page, name: string) => page.getByTestId('summary-row').filter({ hasText: name })

async function addMedication(
  page: Page,
  fields: { name: string; dose?: string; schedule?: string; route?: string; asNeeded?: boolean },
): Promise<void> {
  await page.getByTestId('medications-add').click()
  await expect(page.getByTestId('add-med-sheet')).toBeVisible()
  await page.getByTestId('add-med-name').fill(fields.name)
  if (fields.dose) await page.getByTestId('add-med-dose').fill(fields.dose)
  if (fields.schedule) await page.getByTestId('add-med-schedule').fill(fields.schedule)
  if (fields.route) await page.getByTestId('add-med-route').selectOption(fields.route)
  if (fields.asNeeded) await page.getByTestId('add-med-as-needed').check()
  await page.getByTestId('add-med-save').click()
  await expect(page.getByTestId('add-med-sheet')).toHaveCount(0)
}

test('add a supplement and an as-needed inhaler, and refuse a duplicate', async ({ page }) => {
  await onboardViaUI(page)
  await page.evaluate(() => (window.location.hash = '#/medications'))
  await expect(page.getByTestId('medications-page')).toBeVisible()

  await addMedication(page, { name: 'Magnesium glycinate', dose: '400 mg', schedule: 'Nightly', route: 'mouth' })
  const magnesium = row(page, 'Magnesium glycinate')
  await expect(magnesium.getByTestId('summary-origin')).toHaveText('added by you')
  await expect(magnesium.getByTestId('summary-frequency')).toHaveText('Nightly')
  await expect(magnesium).toContainText('400 mg')
  // Filed on its route's shelf, among the other medications — not a separate
  // supplements section.
  await expect(page.getByTestId('summary-section-by-mouth').getByTestId('summary-row')).toHaveCount(1)

  await addMedication(page, { name: 'Albuterol inhaler', route: 'inhaled', asNeeded: true })
  await expect(row(page, 'Albuterol inhaler').getByTestId('summary-prn-chip')).toBeVisible()

  // The same name again is not a second medication: the sheet offers the
  // existing one's details instead of writing a duplicate statement.
  await page.getByTestId('medications-add').click()
  await page.getByTestId('add-med-name').fill('Magnesium glycinate')
  await expect(page.getByTestId('add-med-duplicate')).toBeVisible()
  await expect(page.getByTestId('add-med-save')).toBeDisabled()
  await page.getByTestId('add-med-edit-existing').click()
  await expect(page.getByTestId('row-action-sheet')).toBeVisible()
  await expect(page.getByTestId('action-dose-input')).toHaveValue('400 mg')
  await page.getByTestId('action-cancel').click()

  // One statement each, carrying the name and nothing else; the dose and
  // schedule live in curation, so changing them later never moves the concept.
  const statements = await page.evaluate(async () => {
    const { allEvents } = await import('/src/lib/events.ts')
    return (await allEvents()).map((se) => ({ kind: se.event.kind, value: se.event.value, source: se.event.provenance.source }))
  })
  expect(statements).toHaveLength(2)
  expect(statements).toContainEqual({ kind: 'medication_statement', value: { text: 'Magnesium glycinate' }, source: 'self' })
  expect(statements).toContainEqual({ kind: 'medication_statement', value: { text: 'Albuterol inhaler' }, source: 'self' })

  // The summary lists them like any medication.
  await page.evaluate(() => (window.location.hash = '#/summary'))
  await expect(page.getByTestId('summary-section-medications')).toContainText('Magnesium glycinate')
  await expect(page.getByTestId('summary-section-as-needed')).toContainText('Albuterol inhaler')
})

test('add a medication from its logged doses, which link to it', async ({ page }) => {
  await onboardViaUI(page)
  await openLog(page, 'med')
  await page.getByTestId('med-name').fill('Ibuprofen')
  await page.getByTestId('save').click()
  await page.waitForURL(/#\/timeline$/)
  await page.evaluate(async () => {
    const { logEvent } = await import('/src/lib/events.ts')
    const { toLocalIso } = await import('/src/lib/time.ts')
    await logEvent([
      {
        kind: 'medication_dose',
        effective_at: toLocalIso(new Date(Date.now() - 2 * 86_400_000)),
        value: { text: 'Ibuprofen' },
      },
    ])
  })
  await page.evaluate(() => (window.location.hash = '#/medications'))
  const taken = page.getByTestId('summary-section-taken-recently')
  await expect(taken.getByTestId('summary-usage')).toHaveText('2 doses in 30 days · last today')

  await taken.getByRole('button', { name: 'Add to my list: Ibuprofen' }).click()
  await expect(page.getByTestId('add-med-taken')).toContainText('Ibuprofen')
  // The name is the doses' own, so there is no field to retype it in.
  await expect(page.getByTestId('add-med-name')).toHaveCount(0)
  await page.getByTestId('add-med-route').selectOption('mouth')
  await page.getByTestId('add-med-save').click()
  await expect(page.getByTestId('add-med-sheet')).toHaveCount(0)

  await expect(taken).toHaveCount(0)
  await expect(page.getByTestId('summary-row')).toHaveCount(1)
  await expect(page.getByTestId('summary-section-by-mouth').getByTestId('summary-usage')).toHaveText(
    'Used 2× in the last 30 days · last today',
  )
})

test('a picked name is coded offline, and a later dose of it offers an amount', async ({ page, context }) => {
  test.slow()
  await onboardViaUI(page)
  await page.evaluate(() => (window.location.hash = '#/medications'))
  await page.getByTestId('medications-add').click()
  // Without the dictionary the sheet says so, and takes the name as typed.
  await expect(page.getByTestId('add-med-no-dictionary')).toBeVisible()
  await page.getByTestId('add-med-name').fill('Ashwagandha')
  await expect(page.getByTestId('add-med-matches')).toHaveCount(0)
  await page.getByTestId('add-med-save').click()
  await expect(row(page, 'Ashwagandha')).toHaveCount(1)

  await page.evaluate(async () => {
    const { downloadDictionary, fetchManifest } = await import('/src/lib/dictionary.ts')
    const manifest = await fetchManifest()
    await downloadDictionary({ ...manifest, files: manifest.files.filter((f) => f.label === 'RxNorm') })
  })
  await context.setOffline(true)
  await page.getByTestId('medications-add').click()
  await expect(page.getByTestId('add-med-no-dictionary')).toHaveCount(0)
  const name = page.getByTestId('add-med-name')

  // Free text stays one tap away with the dictionary there.
  await name.fill('Triphala churna')
  await page.getByTestId('add-med-as-typed').click()
  await expect(page.getByTestId('add-med-matches')).toHaveCount(0)
  await page.getByTestId('add-med-save').click()
  await expect(row(page, 'Triphala churna')).toHaveCount(1)

  await page.getByTestId('medications-add').click()
  await name.fill('paracetamol 500')
  const match = page.getByTestId('add-med-match').filter({ hasText: /^acetaminophen 500 MG Oral Tablet/ }).first()
  await expect(match).toContainText('Another name for paracetamol')
  await match.click()
  await expect(page.getByTestId('add-med-chosen')).toHaveText('acetaminophen 500 MG Oral Tablet')
  await page.getByTestId('add-med-change').click()
  await expect(name).toHaveValue('paracetamol 500')
  await match.click()
  await page.getByTestId('add-med-save').click()
  await expect(row(page, 'acetaminophen 500 MG Oral Tablet')).toHaveCount(1)

  // The same code again is the medication already on the list.
  await page.getByTestId('medications-add').click()
  await name.fill('acetaminophen 500 tablet')
  await match.click()
  await expect(page.getByTestId('add-med-duplicate')).toBeVisible()
  await page.getByTestId('add-med-cancel').click()

  await openLog(page, 'med')
  await page.getByTestId('dose-med-chip').filter({ hasText: 'acetaminophen' }).click()
  await page.getByTestId('dose-amount').fill('2')
  await page.getByTestId('dose-unit').selectOption({ label: 'tablets' })
  await page.getByTestId('save').click()
  await expect(page.getByTestId('spine-entry').filter({ hasText: 'Took acetaminophen' })).toContainText('2 tablets')
  await context.setOffline(false)
})
