import { test, expect, type Page } from '@playwright/test'
import { onboardViaUI, openLog, PASSPHRASE } from './helpers'

/** A spine entry containing `text`, scoped so assertions read naturally. */
function entryWith(page: Page, text: string) {
  return page.getByTestId('spine-entry').filter({ hasText: text })
}

test('quick-log flows land on the spine, grouped, flared, and persistent', async ({ page }) => {
  await onboardViaUI(page)

  // --- blood pressure: two signed events, one grouped spine entry ---
  await openLog(page, 'vitals')
  await page.getByTestId('bp-systolic').fill('118')
  await page.getByTestId('bp-diastolic').fill('76')
  await page.getByTestId('save').click()

  await expect(page.getByTestId('day-label').first()).toHaveText('Today')
  await expect(entryWith(page, '118/76')).toHaveCount(1)
  await expect(entryWith(page, '118/76')).toContainText('Blood pressure')

  // --- symptom with severity 8: flare-marked ---
  await openLog(page, 'symptom')
  await page.getByTestId('symptom-headache').click()
  await page.getByTestId('severity').fill('8')
  await page.getByTestId('save').click()

  const headache = entryWith(page, 'Headache')
  await expect(headache).toHaveCount(1)
  await expect(headache).toContainText('8/10')
  await expect(headache).toHaveAttribute('data-flare', 'true')

  // --- food: two chips, one grouped entry ---
  await openLog(page, 'food')
  await page.getByTestId('food-input').fill('oatmeal')
  await page.getByTestId('food-input').press('Enter')
  await page.getByTestId('food-input').fill('coffee')
  await page.getByTestId('food-input').press('Enter')
  await expect(page.getByTestId('food-item')).toHaveCount(2)
  await page.getByTestId('save').click()

  await expect(entryWith(page, 'coffee, oatmeal')).toHaveCount(1)

  // --- reload: everything persisted, spine rebuilt from IndexedDB ---
  await page.reload()
  await page.getByTestId('unlock-passphrase').fill(PASSPHRASE)
  await page.getByTestId('unlock-submit').click()

  await expect(entryWith(page, '118/76')).toHaveCount(1)
  await expect(entryWith(page, 'Headache')).toHaveAttribute('data-flare', 'true')
  await expect(entryWith(page, 'coffee, oatmeal')).toHaveCount(1)
})

test('glucose is stored under the code its unit calls for, old favorites included', async ({ page }) => {
  await onboardViaUI(page)
  // A favorite saved when both units shared the moles code.
  await page.evaluate(async () => {
    const { addFavorite } = await import('/src/lib/favorites.ts')
    await addFavorite({
      label: 'Glucose 98 mg/dL',
      category: 'vital',
      drafts: [
        {
          kind: 'observation',
          code: { system: 'http://loinc.org', code: '15074-8', display: 'Glucose [Moles/volume] in Blood' },
          value: { quantity: { value: '98', unit: { system: 'http://unitsofmeasure.org', code: 'mg/dL' } } },
        },
      ],
    })
  })

  for (const [unit, value] of [
    ['mmol/L', '5.8'],
    ['mg/dL', '105'],
  ]) {
    await openLog(page, 'vitals')
    await page.getByTestId('vital-glucose').click()
    await page.getByTestId(`unit-${unit}`).click()
    await page.getByTestId('vital-value').fill(value)
    await page.getByTestId('save').click()
    await expect(entryWith(page, `${value} ${unit}`)).toContainText('Glucose')
  }
  await openLog(page, 'vitals')
  await page.getByTestId('favorite-instant').click()
  await expect(entryWith(page, '98 mg/dL')).toContainText('Glucose')

  const stored = await page.evaluate(async () => {
    const { allEvents } = await import('/src/lib/events.ts')
    return (await allEvents()).map(({ event }) => [
      event.value && 'quantity' in event.value ? event.value.quantity.value : '',
      event.code?.code,
    ])
  })
  expect(Object.fromEntries(stored)).toEqual({ '5.8': '15074-8', '105': '2339-0', '98': '2339-0' })
})

test('a glucose reading keeps the context it was taken in', async ({ page }) => {
  await onboardViaUI(page)
  await openLog(page, 'vitals')
  await expect(page.getByTestId('vital-context-none')).toHaveCount(0)
  await page.getByTestId('vital-glucose').click()
  await expect(page.getByTestId('vital-context-none')).toHaveAttribute('aria-checked', 'true')
  await page.getByTestId('unit-mg/dL').click()
  await page.getByTestId('vital-context-fasting').click()
  await page.getByTestId('vital-value').fill('92')
  await page.getByTestId('save').click()

  const entry = entryWith(page, '92 mg/dL')
  await expect(entry).toContainText('Fasting glucose')
  await entry.getByTestId('spine-entry-trigger').click()
  await expect(page.getByTestId('spine-entry-stub')).toContainText('41604-0')
  await expect(page.getByTestId('spine-entry-stub')).toContainText('Context')
})
