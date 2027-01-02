import { test, expect, type Page } from '@playwright/test'
import { onboardViaUI, logFood, openLog } from './helpers'
import { stubAnswers } from './synthetic'

// Search by meaning with the real model, in the real worker. The quality of
// what it finds is measured in src/lib/__tests__/meaning-recall.test.ts.

async function logNote(page: Page, text: string): Promise<void> {
  await openLog(page, 'note')
  await page.getByTestId('note-body').fill(text)
  await page.getByTestId('save').click()
  await expect(page).toHaveURL(/#\/timeline$/)
}

async function turnOn(page: Page): Promise<void> {
  await page.evaluate(() => (window.location.hash = '#/settings/ai'))
  await page.getByTestId('meaning-toggle').click()
  await expect(page.getByTestId('meaning-toggle')).toHaveText('Turn off', { timeout: 30_000 })
}

test('finds an entry by what it means, and sends nothing to do it', async ({ page }) => {
  await onboardViaUI(page)
  await logNote(page, 'Tingling in both feet on waking')
  await logFood(page, 'oatmeal')

  // Off: a word nobody logged finds nothing, and the screen says why.
  await page.getByTestId('nav-search').click()
  await page.getByTestId('search-input').fill('numbness')
  await expect(page.getByTestId('search-empty')).toBeVisible()
  await expect(page.getByTestId('search-meaning-off')).toBeVisible()

  await turnOn(page)
  await expect(page.getByTestId('meaning-status')).toContainText('2 entries indexed')

  // Loaded once with the network on, so only the search itself is counted: the
  // dev server hands out the worker's own code on first use.
  await page.evaluate(() => (window.location.hash = '#/search'))
  const hit = page.getByTestId('search-meaning-hit')
  await page.getByTestId('search-input').fill('pins and needles')
  await expect(hit.first()).toContainText('Tingling in both feet')

  const requests: string[] = []
  page.context().on('request', (r) => requests.push(r.url()))
  await page.context().setOffline(true)
  await page.getByTestId('search-input').fill('numbness')
  await expect(page.getByTestId('search-meaning-waiting')).toHaveCount(0)
  await expect(hit.first()).toContainText('Tingling in both feet')
  await page.getByTestId('search-input').fill('zzyzx')
  await expect(page.getByTestId('search-empty')).toBeVisible()
  expect(requests).toEqual([])
  await page.context().setOffline(false)

  // A word that is there still comes first, and is not listed twice.
  await page.getByTestId('search-input').fill('tingling')
  await expect(page.getByTestId('search-hit')).toHaveCount(1)
  await expect(page.getByTestId('search-meaning-waiting')).toHaveCount(0)
  await expect(hit.filter({ hasText: 'Tingling' })).toHaveCount(0)

  // Off again: the model and the index are gone.
  await page.evaluate(() => (window.location.hash = '#/settings/ai'))
  await page.getByTestId('meaning-toggle').click()
  await expect(page.getByTestId('meaning-toggle')).toHaveText('Turn on')
  const left = await page.evaluate(async () => {
    const { count } = await import('/src/lib/db.ts')
    return [await count('meaning_index'), await count('meaning_model')]
  })
  expect(left).toEqual([0, 0])
})

test('Ask finds entries by meaning, and leaves out a closer one the owner has not opted in', async ({ page }) => {
  await onboardViaUI(page)
  await logNote(page, 'Tingling in both feet on waking')
  await openLog(page, 'mind')
  await page.getByTestId('mind-tab-mood').click()
  await page.getByTestId('mood-2').click()
  await page.getByTestId('mood-note').fill('Numbness everywhere today')
  await page.getByTestId('save').click()
  await expect(page).toHaveURL(/#\/timeline$/)
  await stubAnswers(page, 'You logged tingling in both feet.')
  await turnOn(page)
  // The note, and the mood with its own note.
  await expect(page.getByTestId('meaning-status')).toContainText('3 entries indexed')

  const prompts: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/chat/completions')) prompts.push(r.postData() ?? '')
  })
  await page.evaluate(() => (window.location.hash = '#/search'))
  await page.getByTestId('search-ai-toggle').click()
  await page.getByTestId('search-input').fill('Any numbness?')
  await page.getByTestId('search-send').click()
  await expect(page.getByTestId('search-turn').filter({ hasText: 'You logged tingling' })).toBeVisible()
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain('Tingling in both feet')
  expect(prompts[0]).not.toContain('Numbness everywhere')
})
