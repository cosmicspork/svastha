import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test, expect, type Page } from '@playwright/test'
import { holdNewRecord, onboardViaUI, openLog, switchRecord } from './helpers'

// The one suite that needs a production build: the dev server registers no
// service worker, and the service worker is what is under test. The wasm is
// already built by the dev server this run started.
const PORT = 4174
const BASE = `http://localhost:${PORT}`
let outDir: string
let server: ChildProcess

test.use({ baseURL: BASE })

test.beforeAll(async () => {
  test.setTimeout(120_000)
  outDir = await mkdtemp(join(tmpdir(), 'svastha-dist-'))
  await promisify(execFile)('bunx', ['vite', 'build', '--outDir', outDir, '--emptyOutDir'])
  server = spawn('bunx', ['vite', 'preview', '--outDir', outDir, '--port', String(PORT), '--strictPort'], {
    detached: true,
  })
  await expect
    .poll(() => fetch(BASE).then((r) => r.status, () => 0), { timeout: 30_000 })
    .toBe(200)
})

test.afterAll(async () => {
  // The group, because bunx runs vite as a child of its own.
  if (server?.pid) process.kill(-server.pid)
  await rm(outDir, { recursive: true, force: true })
})

/** A photograph of one printed line, drawn here so the text is known. */
async function photograph(page: Page, line: string): Promise<Buffer> {
  const base64 = await page.evaluate((text) => {
    const canvas = document.createElement('canvas')
    canvas.width = 1200
    canvas.height = 300
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, 1200, 300)
    ctx.fillStyle = 'black'
    ctx.font = '64px sans-serif'
    ctx.fillText(text, 60, 170)
    return canvas.toDataURL('image/png').split(',')[1]
  }, line)
  return Buffer.from(base64, 'base64')
}

test('switching between the records on a device does not ask for the unlock again', async ({ page }) => {
  await onboardViaUI(page)
  await page.evaluate(() => navigator.serviceWorker.ready)
  await holdNewRecord(page, 'Ira')
  // The worker had the key, and gave it back once.
  await expect(page.getByTestId('person-chip')).toContainText('Ira')
  await switchRecord(page, 'My record')
  await expect(page.getByTestId('person-chip')).toContainText('My record')
  await expect(page.getByTestId('unlock-passphrase')).toHaveCount(0)
  expect(await page.evaluate(() => sessionStorage.length)).toBe(0)
  // An ordinary reload still locks.
  await page.reload()
  await expect(page.getByTestId('unlock-passphrase')).toBeVisible()
})

test('a device that switched reading on reads a new photograph with the network off', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000)
  const prompts: string[] = []
  // An endpoint on this device, so it answers with the network off.
  await context.route('**/stub/v1/chat/completions', (route) => {
    prompts.push(route.request().postData() ?? '')
    return route.fulfill({
      json: { choices: [{ message: { content: JSON.stringify({ findings: [] }) } }] },
    })
  })

  await onboardViaUI(page)
  // The first load registers the worker; the app never lets it claim an open page.
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.getByTestId('unlock-passphrase').fill('correct horse battery staple')
  await page.getByTestId('unlock-submit').click()
  await expect(page.getByTestId('today')).toBeVisible()
  expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)

  await page.evaluate(() => (window.location.hash = '#/settings/ai'))
  await page.getByTestId('inference-endpoint').fill(`${BASE}/stub/v1`)
  await page.getByTestId('inference-model').fill('stub-model')
  await page.getByTestId('inference-save').click()
  await page.getByTestId('inference-consent-accept').click()
  await expect(page.getByTestId('inference-status')).toBeVisible()
  const toggle = page.getByTestId('ocr-toggle')
  await toggle.click()
  await expect(toggle).toHaveText('Turn on')
  await toggle.click()
  await expect(toggle).toHaveText('Turn off', { timeout: 30_000 })

  await context.setOffline(true)
  expect(await page.evaluate(() => fetch('/changelog.json').then(() => true, () => false))).toBe(false)

  await openLog(page, 'paper')
  await page.getByTestId('paper-file').setInputFiles({
    name: 'page.png',
    mimeType: 'image/png',
    buffer: await photograph(page, 'Potassium 4.1 mmol/L'),
  })
  await page.getByTestId('save').click()
  await page.getByTestId('bulk-read-import-decline').click()
  await page.getByTestId('spine-entry').getByTestId('spine-entry-trigger').click()
  await page.getByTestId('viewer-read').click()

  await expect(page.getByTestId('read-notice-text')).toBeVisible({ timeout: 60_000 })
  expect(prompts.join()).toContain('Potassium')
})
