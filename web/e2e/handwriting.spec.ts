import { test, expect, type Page } from '@playwright/test'
import { onboardViaUI, openLog } from './helpers'

// A handwritten page end to end. Only the endpoint is stubbed: the on-device
// reader really looks at the page and declines it.
const PAGE = '../fixtures/ocr/handwritten-prescription.png'

const TRANSCRIPT = [
  '[1] Dr. Example Writer, Banyan Family Practice',
  '[2] Synthetic Test 21/12/26',
  '[3] Tab Telmisartan 40 mg 1-0-0 x 30 days',
  '[4] Tab Metformin 500 mg 1-0-1 after food',
  '[5] Tab [illegible: Amlodipine?] 5 mg 0-0-1 x 10 days',
].join('\n')

const medication = (source_line: number, display: string, code: string, value: string) => ({
  kind: 'medication_statement',
  source_line,
  system: 'rxnorm',
  code,
  display,
  value_quantity: value,
  unit: 'mg',
})

/** One finding the transcript supports, and two it must not: a drug for the line
 * with the scribble, and one the page never names. */
const CODED = JSON.stringify({
  findings: [
    medication(4, 'Metformin', '6809', '500'),
    medication(5, 'Amlodipine', '17767', '5'),
    medication(3, 'Atenolol', '1202', '40'),
  ],
})

interface Sent {
  images: string[]
  texts: string[]
}

async function stubEndpoint(page: Page): Promise<Sent> {
  const sent: Sent = { images: [], texts: [] }
  await page.route('**/stub/v1/chat/completions', (route) => {
    const body = route.request().postData() ?? ''
    const image = body.includes('image_url')
    ;(image ? sent.images : sent.texts).push(body)
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ choices: [{ message: { content: image ? TRANSCRIPT : CODED } }] }),
    })
  })
  return sent
}

async function configure(page: Page, visionModel?: string): Promise<void> {
  await page.evaluate(() => (window.location.hash = '#/settings/ai'))
  await page.getByTestId('inference-endpoint').fill(new URL('/stub/v1', page.url()).href)
  await page.getByTestId('inference-model').fill('stub-model')
  await page.getByTestId('inference-save').click()
  await page.getByTestId('inference-consent-accept').click()
  await expect(page.getByTestId('inference-status')).toBeVisible()
  if (visionModel) {
    await page.getByTestId('vision-model').fill(visionModel)
    await page.getByTestId('vision-save').click()
    await expect(page.getByTestId('vision-status')).toBeVisible()
  }
}

async function readPage(page: Page): Promise<void> {
  await page.getByTestId('spine-entry').first().getByTestId('spine-entry-trigger').click()
  await expect(page.getByTestId('viewer-image')).toBeVisible()
  await page.getByTestId('viewer-read').click()
  await page.getByRole('button', { name: /^Prepare reading/ }).click()
  await expect(page.getByTestId('read-notice-text')).toContainText("couldn't read this page", {
    ignoreCase: true,
    timeout: 60_000,
  })
}

async function addPage(page: Page): Promise<void> {
  await openLog(page, 'paper')
  await page.getByTestId('paper-file').setInputFiles(PAGE)
  await expect(page.getByTestId('paper-thumbs').locator('img')).toHaveCount(1)
  await page.getByTestId('save').click()
  await page.getByTestId('bulk-read-import-decline').click()
  // The form goes there itself. Going first would have it open the timeline a
  // second time, under a viewer already showing.
  await expect(page).toHaveURL(/#\/timeline$/)
}

test('a handwritten page is sent only after consent, checked, saved, and found by search', async ({ page }) => {
  test.slow()
  const sent = await stubEndpoint(page)
  await onboardViaUI(page)
  await configure(page, 'stub-vision')
  await addPage(page)

  await readPage(page)
  await page.getByRole('button', { name: 'Read with your vision model' }).click()
  await expect(page.getByTestId('image-consent')).toBeVisible()
  await page.getByTestId('image-consent-cancel').click()
  await expect(page.getByTestId('transcript-screen')).toHaveCount(0)
  expect(sent).toEqual({ images: [], texts: [] })

  await page.getByRole('button', { name: 'Read with your vision model' }).click()
  await page.getByTestId('image-consent-accept').click()
  await expect(page.getByTestId('transcript-line')).toHaveCount(5)
  expect(sent.images).toHaveLength(1)
  expect(sent.images[0]).toContain('"stub-vision"')
  // The model's guess inside the mark is not shown as if it were read.
  await expect(page.getByTestId('transcript-line').nth(4)).toHaveValue("Tab [can't read] 5 mg 0-0-1 x 10 days")
  await expect(page.getByTestId('transcript-unread')).toHaveCount(1)
  // Nothing is coded before the owner has checked the lines.
  expect(sent.texts).toHaveLength(0)

  await page.getByTestId('transcript-line').nth(1).fill('Synthetic Test, 21 Dec 2026')
  await page.getByTestId('transcript-save').click()
  await expect(page.getByTestId('transcript-found')).toContainText('1 entry was found')
  expect(sent.texts).toHaveLength(1)
  expect(sent.texts[0]).toContain('21 Dec 2026')
  expect(sent.texts[0]).not.toContain('0-0-1 x 10 days')

  await page.getByTestId('transcript-proposals').click()
  await expect(page.getByTestId('proposal-draft')).toHaveCount(1)
  await expect(page.getByTestId('proposal-draft')).toContainText('Metformin')

  await page.evaluate(() => (window.location.hash = '#/search'))
  await page.getByTestId('search-input').fill('telmisartan')
  await expect(page.getByTestId('search-hit').filter({ hasText: 'Telmisartan' })).toHaveCount(1)
})

test('with no vision model the page is still typed in by hand, and no image is sent', async ({ page }) => {
  test.slow()
  const sent = await stubEndpoint(page)
  await onboardViaUI(page)
  await configure(page)
  await addPage(page)

  await readPage(page)
  await expect(page.getByRole('button', { name: 'Set up a vision model' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Read with your vision model' })).toHaveCount(0)
  expect(sent).toEqual({ images: [], texts: [] })

  await page.getByRole('button', { name: /^(Correct the text it found|Type it in myself)$/ }).click()
  await page.getByTestId('transcript-line').first().fill('Tab Metformin 500 mg twice daily')
  await page.getByTestId('transcript-save').click()
  await expect(page.getByTestId('transcript-found')).toBeVisible()
  await page.getByTestId('transcript-close').click()
  await page.getByTestId('viewer-transcript').click()
  await expect(page.getByTestId('transcript-view')).toContainText('Tab Metformin 500 mg twice daily')
  expect(sent.images).toHaveLength(0)
})

test('turning page images off in Settings asks again before the next page', async ({ page }) => {
  test.slow()
  const sent = await stubEndpoint(page)
  await onboardViaUI(page)
  await configure(page, 'stub-vision')

  const toggle = page.getByTestId('image-consent-toggle')
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await toggle.click()
  await page.getByTestId('image-consent-accept').click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'false')

  await addPage(page)
  await readPage(page)
  await page.getByRole('button', { name: 'Read with your vision model' }).click()
  await expect(page.getByTestId('image-consent')).toBeVisible()
  expect(sent.images).toHaveLength(0)
})
