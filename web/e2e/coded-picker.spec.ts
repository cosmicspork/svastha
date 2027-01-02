import { test, expect, type Page } from '@playwright/test'
import { onboardViaUI, openLog } from './helpers'

async function openVisit(page: Page): Promise<void> {
  await openLog(page, 'visit')
  await page.getByTestId('visit-provider').fill('Dr. Rivera')
  await page.getByTestId('visit-conditions-toggle').click()
}

test('a diagnosis and a vaccine are picked from the dictionary, offline, and keep their names', async ({ page, context }) => {
  await onboardViaUI(page)
  await page.evaluate(async () => {
    const { downloadDictionary, fetchManifest } = await import('/src/lib/dictionary.ts')
    const manifest = await fetchManifest()
    const wanted = ['ICD-10-CM', 'CVX']
    await downloadDictionary({ ...manifest, files: manifest.files.filter((f) => wanted.includes(f.label)) })
  })
  // Load the form's own modules, then cut the network for the rest.
  await openVisit(page)
  await page.getByTestId('visit-immunizations-toggle').click()
  await context.setOffline(true)

  await page.getByTestId('visit-condition-0-name').fill('mild intermittent asth')
  await page.getByTestId('visit-condition-0-match').first().click()
  await expect(page.getByTestId('visit-condition-0-name')).toHaveValue('Mild intermittent asthma')
  await expect(page.getByTestId('visit-condition-0-code')).toContainText('ICD-10-CM J45.2')
  await expect(page.getByTestId('visit-condition-0-matches')).toHaveCount(0)

  await page.getByTestId('visit-immunization-0-name').fill('flu shot')
  await page.getByTestId('visit-immunization-0-match').first().click()

  // Typing over a pick makes it free text again.
  await page.getByTestId('visit-conditions-add').click()
  await page.getByTestId('visit-condition-1-name').fill('migraine')
  await page.getByTestId('visit-condition-1-match').first().click()
  await page.getByTestId('visit-condition-1-name').fill('migraine, I think')
  await expect(page.getByTestId('visit-condition-1-code')).toHaveCount(0)
  await page.getByTestId('save').click()
  await expect(page).toHaveURL(/#\/timeline$/)

  const stored = await page.evaluate(async () => {
    const { allEvents } = await import('/src/lib/events.ts')
    return (await allEvents())
      .map(({ event }) => ({ kind: event.kind, code: event.code?.code ?? null, name: event.code?.display ?? event.value }))
      .filter((e) => e.kind !== 'encounter')
  })
  expect(stored).toHaveLength(3)
  expect(stored).toContainEqual({ kind: 'condition', code: 'J45.2', name: 'Mild intermittent asthma' })
  expect(stored).toContainEqual({ kind: 'immunization', code: '88', name: 'influenza, unspecified formulation' })
  expect(stored).toContainEqual({ kind: 'condition', code: null, name: { text: 'migraine, I think' } })
})

test('without the dictionary a diagnosis still saves as typed', async ({ page }) => {
  await onboardViaUI(page)
  await openVisit(page)
  await page.getByTestId('visit-condition-0-name').fill('sinus infection')
  await page.getByTestId('save').click()
  await expect(page).toHaveURL(/#\/timeline$/)
  const stored = await page.evaluate(async () => {
    const { allEvents } = await import('/src/lib/events.ts')
    return (await allEvents()).map(({ event }) => event).filter((e) => e.kind === 'condition')
  })
  expect(stored).toHaveLength(1)
  expect(stored[0]).toMatchObject({ code: null, value: { text: 'sinus infection' } })
})
