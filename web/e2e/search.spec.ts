import { test, expect, type Page } from '@playwright/test'
import { onboardViaUI, logFood } from './helpers'
import { stubAnswers, ANSWER_HOST } from './synthetic'

// Search's local half is always available; its AI half needs an endpoint set in
// Settings → AI, which these specs stub.

test('local search finds a record entry; AI search returns a cited answer', async ({ page }) => {
  await onboardViaUI(page)
  await logFood(page, 'oatmeal')
  await stubAnswers(page, 'You logged oatmeal on the 24th.')

  await page.getByTestId('nav-search').click()
  await page.getByTestId('search-input').fill('oatmeal')
  await expect(page.getByTestId('search-hit').filter({ hasText: 'oatmeal' })).toBeVisible()
  await expect(page.getByTestId('search-mode')).toHaveText('On-device')

  await page.getByTestId('search-ai-toggle').click()
  await expect(page.getByTestId('search-mode')).toHaveText(ANSWER_HOST)

  await page.getByTestId('search-input').fill('When did I eat oatmeal?')
  await page.getByTestId('search-send').click()
  await expect(
    page.getByTestId('search-turn').filter({ hasText: 'When did I eat oatmeal?' }),
  ).toBeVisible()
  await expect(
    page.getByTestId('search-turn').filter({ hasText: 'You logged oatmeal' }),
  ).toBeVisible()
  await expect(page.getByTestId('search-waiting')).toHaveCount(0)

  const citation = page.getByTestId('citation').first()
  await expect(citation).toContainText('oatmeal')
  await citation.click()
  await expect(page).toHaveURL(/#\/timeline$/)
  await expect(page.locator('[data-testid="spine-entry"][data-highlighted="true"]')).toContainText(
    'oatmeal',
  )
})

test('with no endpoint set, search stays local and offers no AI toggle', async ({ page }) => {
  await onboardViaUI(page)

  await page.getByTestId('nav-search').click()
  await expect(page.getByTestId('search-mode')).toHaveText('On-device')
  await expect(page.getByTestId('search-ai-toggle')).toHaveCount(0)

  // Which is exactly why the hint card is here: with no toggle to notice, it is
  // the only evidence on this screen that answering exists at all.
  const hint = page.getByTestId('search-ai-hint')
  await expect(hint).toContainText('Ask AI')
  await expect(hint).toContainText('cites your own entries')
  await page.getByTestId('search-ai-setup').click()
  await expect(page).toHaveURL(/#\/settings\/ai$/)
})

/** Point this device at an endpoint that will not answer. Written straight to
 * `prefs`, the way Settings → AI stores it. */
async function configureEndpoint(page: Page, endpoint: string): Promise<void> {
  await page.evaluate(async (url) => {
    const { put } = await import('/src/lib/db.ts')
    await put('prefs', url, 'inferenceUrl')
    await put('prefs', 'test-model', 'inferenceModel')
  }, endpoint)
}

test('a failed local answer keeps the question and leaves nothing pending behind', async ({
  page,
}) => {
  await onboardViaUI(page)
  await logFood(page, 'oatmeal')
  await configureEndpoint(page, 'https://llama.home.arpa/v1')
  // Refusing the request makes the failure immediate and independent of DNS.
  await page.route('https://llama.home.arpa/**', (route) => route.abort())

  await page.getByTestId('nav-search').click()
  // Configured, so the front-door card has nothing left to say.
  await expect(page.getByTestId('search-ai-hint')).toHaveCount(0)

  await page.getByTestId('search-ai-toggle').click()
  // The pill names where the question is going. "This device" was a lie the
  // moment the endpoint lived anywhere else.
  await expect(page.getByTestId('search-mode')).toHaveText('llama.home.arpa')
  await expect(page.getByTestId('search-ai-expectations')).toContainText('lipid panel')

  const question = 'when did I eat oatmeal?'
  await page.getByTestId('search-input').fill(question)
  await page.getByTestId('search-send').click()

  await expect(page.getByTestId('search-ask-error')).toBeVisible()
  await expect(page.getByTestId('search-ask-retry')).toBeVisible()
  // The question is back where it can be re-sent, and nothing claims to be
  // working on it.
  await expect(page.getByTestId('search-input')).toHaveValue(question)
  await expect(page.getByTestId('search-waiting')).toHaveCount(0)

  // The defect this fixes: the question used to persist as a `user` turn, so
  // every later mount read as waiting for an answer that was never coming.
  await page.evaluate(() => (window.location.hash = '#/'))
  await page.evaluate(() => (window.location.hash = '#/search'))
  await page.getByTestId('search-ai-toggle').click()
  await expect(page.getByTestId('search-ai-empty')).toBeVisible()
  await expect(page.getByTestId('search-turn')).toHaveCount(0)
  await expect(page.getByTestId('search-waiting')).toHaveCount(0)
})
