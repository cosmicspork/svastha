import { test, expect, type Browser, type Page } from '@playwright/test'
import {
  PASSPHRASE,
  connectRelayViaUI,
  logBP,
  logFood,
  mainNav,
  onboardViaUI,
  syncUntil,
  waitForPushed,
} from './helpers'

const NEW_PASSPHRASE = 'a different passphrase here'

async function oldDevice(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage()
  await onboardViaUI(page)
  await connectRelayViaUI(page)
  return page
}

async function openSheet(page: Page): Promise<void> {
  await page.evaluate(() => (window.location.hash = '#/settings/sync'))
  await page.getByTestId('add-device').click()
}

/** Show the QR and read both halves off the old device's screen. */
async function showCode(page: Page): Promise<{ qr: string; code: string }> {
  await openSheet(page)
  await page.getByTestId('add-device-passphrase').fill(PASSPHRASE)
  await page.getByTestId('add-device-show').click()
  const qr = page.getByTestId('add-device-qr')
  await expect(qr).toBeVisible()
  return {
    qr: (await qr.screenshot()).toString('base64'),
    code: await page.getByTestId('add-device-code').innerText(),
  }
}

/** Point the new device's camera at a picture of the old one's screen: a real
 * video stream through the real decoder, with only the lens replaced. */
async function pointCameraAt(page: Page, png: string): Promise<void> {
  await page.evaluate(async (src) => {
    const img = new Image()
    img.src = `data:image/png;base64,${src}`
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 480
    const ctx = canvas.getContext('2d')!
    const draw = () => {
      ctx.fillStyle = '#777'
      ctx.fillRect(0, 0, 640, 480)
      ctx.drawImage(img, 100, 20, 440, 440)
    }
    draw()
    setInterval(draw, 50)
    navigator.mediaDevices.getUserMedia = async () => canvas.captureStream(20)
  }, png)
}

async function newDevice(browser: Browser, png: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage()
  await page.goto('/')
  await page.getByTestId('generate-mnemonic').waitFor()
  await pointCameraAt(page, png)
  await page.getByTestId('onboard-scan').click()
  await expect(page.getByTestId('scan-code')).toBeVisible()
  return page
}

/** Every record in every store this origin holds. */
async function stored(page: Page): Promise<unknown[]> {
  return page.evaluate(async () => {
    const out: unknown[] = []
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(name!)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      for (const store of ['keyvault', 'prefs', 'events', 'records']) {
        // The device's own database holds no entries, and a record's no list.
        if (!db.objectStoreNames.contains(store)) continue
        const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
          const req = db.transaction(store).objectStore(store).getAllKeys()
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
        out.push(...keys.map((k) => `${store}/${String(k)}`))
      }
      db.close()
    }
    return out
  })
}

async function identityOf(page: Page): Promise<string> {
  await page.evaluate(() => (window.location.hash = '#/settings/security'))
  return page.getByTestId('ed25519-fingerprint').innerText()
}

const entry = (page: Page, text: string) =>
  page.getByTestId('spine-entry').filter({ hasText: text })

async function openTimeline(page: Page): Promise<void> {
  await page.evaluate(() => (window.location.hash = '#/'))
  await page.evaluate(() => (window.location.hash = '#/timeline'))
}

test('a scanned device holds the same identity and converges both ways', async ({ browser }) => {
  const a = await oldDevice(browser)
  await logBP(a, '118', '76')
  await waitForPushed(a)

  // Nothing about the handoff goes to the relay or anywhere else.
  const handoffRequests: string[] = []
  a.on('request', (r) => {
    if (r.method() !== 'GET') handoffRequests.push(`${r.method()} ${r.url()}`)
  })
  const { qr, code } = await showCode(a)
  expect(handoffRequests).toEqual([])

  const b = await newDevice(browser, qr)
  await b.getByTestId('scan-code').fill(code.toLowerCase())
  await b.getByTestId('scan-open').click()
  await expect(b.getByTestId('scan-fingerprint')).toBeVisible()
  const offered = await b.getByTestId('scan-fingerprint').innerText()
  await b.getByTestId('scan-passphrase').fill(NEW_PASSPHRASE)
  await b.getByTestId('scan-finish').click()
  await expect(mainNav(b)).toBeVisible({ timeout: 20_000 })
  await b.getByTestId('install-sheet-not-now').click()

  await a.getByTestId('add-device-done').click()
  const identity = await identityOf(a)
  expect(offered).toBe(identity)
  expect(await identityOf(b)).toBe(identity)

  await openTimeline(b)
  await expect(entry(b, '118/76')).toBeVisible()

  await logFood(b, 'scanned-device-pear')
  await waitForPushed(b)
  await syncUntil(a, async () => {
    await openTimeline(a)
    await expect(entry(a, 'scanned-device-pear')).toBeVisible({ timeout: 2000 })
  })

  // The passphrase is this device's own.
  await b.reload()
  await b.getByTestId('unlock-passphrase').fill(NEW_PASSPHRASE)
  await b.getByTestId('unlock-submit').click()
  await expect(mainNav(b)).toBeVisible()
})

test('a wrong code stores nothing, and the right one still works after it', async ({ browser }) => {
  const a = await oldDevice(browser)
  const { qr, code } = await showCode(a)
  const b = await newDevice(browser, qr)
  const before = await stored(b)

  await b.getByTestId('scan-code').fill(code.slice(0, -1))
  await expect(b.getByTestId('scan-open')).toBeDisabled()
  const wrong = code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A')
  await b.getByTestId('scan-code').fill(wrong)
  await b.getByTestId('scan-open').click()
  await expect(b.getByTestId('scan-error')).toContainText('does not match')
  expect(await stored(b)).toEqual(before)
  expect(before.filter((k) => String(k).startsWith('keyvault/'))).toEqual([])

  await b.getByTestId('scan-code').fill(code)
  await b.getByTestId('scan-open').click()
  await expect(b.getByTestId('scan-passphrase')).toBeVisible()
  // Opened, but not yet given a passphrase: still nothing on disk.
  expect(await stored(b)).toEqual(before)

  // Nor when the relay cannot be reached.
  await b.route((url) => url.pathname === '/v0/info', (route) => route.abort())
  await b.getByTestId('scan-passphrase').fill(NEW_PASSPHRASE)
  await b.getByTestId('scan-finish').click()
  await expect(b.getByTestId('scan-error')).toBeVisible()
  expect(await stored(b)).toEqual(before)
})

test('the code needs the passphrase, and closes itself', async ({ page }) => {
  await onboardViaUI(page)
  await connectRelayViaUI(page)
  await openSheet(page)
  await page.getByTestId('add-device-passphrase').fill('not the passphrase')
  await page.getByTestId('add-device-show').click()
  await expect(page.getByTestId('add-device-error')).toBeVisible()
  await expect(page.getByTestId('add-device-qr')).toHaveCount(0)
  await page.keyboard.press('Escape')

  await page.clock.install()
  await showCode(page)
  await page.clock.fastForward(110_000)
  await expect(page.getByTestId('add-device-qr')).toBeVisible()
  await page.clock.fastForward(11_000)
  await expect(page.getByTestId('add-device-qr')).toHaveCount(0)

  // Leaving the app closes it too, so it is not in the recent-apps preview.
  await showCode(page)
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(page.getByTestId('add-device-qr')).toHaveCount(0)
})

test('with no camera, the seed phrase is still a way in', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('generate-mnemonic').waitFor()
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error('blocked'))
  })
  await page.getByTestId('onboard-scan').click()
  await expect(page.getByTestId('scanner-error')).toBeVisible()
  await page.getByTestId('scan-type-seed').click()
  await expect(page.getByTestId('restore-mnemonic')).toBeVisible()
})
