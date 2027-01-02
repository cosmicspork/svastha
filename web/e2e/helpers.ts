import { expect, type Locator, type Page } from '@playwright/test'

export const PASSPHRASE = 'correct horse battery staple'

/** The relay origin from playwright.config.ts. */
// Overridable so a run with its own relay (the screen sweep, or a second
// checkout's suite) never talks to a relay built from other code.
export const RELAY = process.env.SVASTHA_E2E_RELAY ?? 'http://127.0.0.1:8787'

/** Drive the real onboarding UI: generate a mnemonic, confirm the randomly
 * chosen words, set a passphrase, and land on the home screen. Returns the
 * generated mnemonic (for reference; not needed by callers today). */
export async function onboardViaUI(page: Page, passphrase: string = PASSPHRASE): Promise<string[]> {
  await page.goto('/')
  await page.getByTestId('generate-mnemonic').click()

  const words: string[] = []
  for (let i = 1; i <= 24; i++) {
    words.push((await page.getByTestId(`mnemonic-word-${i}`).innerText()).trim())
  }

  await page.getByTestId('wrote-it-down').click()

  const confirmInputs = page.locator('[data-testid^="confirm-word-"]')
  const count = await confirmInputs.count()
  for (let i = 0; i < count; i++) {
    const input = confirmInputs.nth(i)
    const testId = await input.getAttribute('data-testid')
    const position = Number(testId!.replace('confirm-word-', ''))
    await input.fill(words[position - 1])
  }
  await page.getByTestId('confirm-words-submit').click()

  await page.getByTestId('passphrase').fill(passphrase)
  await page.getByTestId('passphrase-confirm').fill(passphrase)
  await page.getByTestId('set-passphrase-submit').click()

  // The stable "unlocked and on Today" marker, empty record or not.
  await expect(page.getByTestId('today')).toBeVisible()
  await dismissInstallSheet(page)
  return words
}

/** First landing on Home shows the one-time install sheet (a test browser is
 * never standalone), and its scrim would swallow the next click. Dismiss it if
 * it appears; tolerate it not appearing (pref already persisted). */
async function dismissInstallSheet(page: Page): Promise<void> {
  const notNow = page.getByTestId('install-sheet-not-now')
  try {
    await notNow.click({ timeout: 3000 })
  } catch {
    return
  }
  await expect(notNow).toBeHidden()
}

/** Connect a relay through the Sync & devices screen and land back on Home.
 * Navigates by hash so it works from any current screen (an unlocked session on
 * Home, the Summary page, wherever). */
export async function connectRelayViaUI(page: Page, relayUrl: string = RELAY): Promise<void> {
  await page.evaluate(() => (window.location.hash = '#/settings/sync'))
  await page.getByTestId('relay-url').fill(relayUrl)
  await page.getByTestId('relay-connect').click()
  await expect(page.getByTestId('sync-pending')).toBeVisible()
  await page.evaluate(() => (window.location.hash = '#/'))
}

/** Wait (on the Sync & devices screen) until the outbox is fully pushed, then
 * return to Home. Hash navigation, so it's independent of the current screen. */
export async function waitForPushed(page: Page): Promise<void> {
  await page.evaluate(() => (window.location.hash = '#/settings/sync'))
  await expect(page.getByTestId('sync-pending')).toHaveText('0')
  await page.evaluate(() => (window.location.hash = '#/'))
}

/** Run one full pull — exactly what the Sync screen's "Sync now" button fires
 * (`void pullAll()`) — and await its completion. Strictly stronger than
 * clicking the button and sleeping: it resolves when the pull, including the
 * mailbox pass, has actually finished. Also the only sound wait before a
 * negative assertion ("nothing new appeared"), where a retry loop can't help. */
export async function syncNowAndWait(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { pullAll } = await import('/src/lib/sync.ts')
    await pullAll()
  })
}

/** Pull until `check` passes — for state that fans out asynchronously after
 * the pull itself (store refreshes, background blob writes). Any navigation
 * the check needs belongs inside `check`, so every retry re-mounts the view. */
export async function syncUntil(
  page: Page,
  check: () => Promise<void>,
  timeout = 20_000,
): Promise<void> {
  await expect(async () => {
    await syncNowAndWait(page)
    await check()
  }).toPass({ timeout })
}

/** Drive the Restore tab: seed phrase, passphrase, and (optionally) a relay
 * URL to restore records from. Lands unlocked on Home. */
export async function restoreViaUI(
  page: Page,
  words: string[],
  passphrase: string = PASSPHRASE,
  relayUrl?: string,
): Promise<void> {
  await page.goto('/')
  await page.getByTestId('tab-restore').click()
  await page.getByTestId('restore-mnemonic').fill(words.join(' '))
  await page.getByTestId('restore-passphrase').fill(passphrase)
  if (relayUrl) await page.getByTestId('restore-relay-url').fill(relayUrl)
  await page.getByTestId('restore-submit').click()
  // Unlocked-and-on-Home marker that works whether or not any records exist.
  await expect(mainNav(page)).toBeVisible()
  await dismissInstallSheet(page)
}

/** The app's navigation: the mark and its petals on a phone, the rail from
 * 720px. Only the one on screen has a role, so this is always a single one; and
 * it shows only in an unlocked vault, so it doubles as that marker. */
export function mainNav(page: Page): Locator {
  return page.getByRole('navigation', { name: 'Main' })
}

/** Go to a destination by its name, from whatever the screen size offers. */
export async function openDestination(page: Page, label: string): Promise<void> {
  const nav = mainNav(page)
  // Named by what they are, then by what is waiting there.
  const named = new RegExp(`^${label}(,|$)`)
  const entry = nav.getByRole('link', { name: named }).or(nav.getByRole('button', { name: named }))
  const mark = nav.getByRole('button', { name: /^Navigate/ })
  if (!(await mark.isVisible())) {
    await entry.click()
    return
  }
  await mark.click()
  await expect(mark).toHaveAttribute('aria-expanded', 'true')
  if ((await entry.count()) > 0) {
    await clickPetal(entry)
    return
  }
  await clickPetal(nav.getByRole('button', { name: /^More/ }))
  await page.getByTestId('nav-more').getByRole('link', { name: new RegExp(`^${label}`) }).click()
}

/** Open the Log sheet and pick a kind. */
export async function openLog(page: Page, kind: string): Promise<void> {
  await openDestination(page, 'Log')
  await page.getByTestId(`log-${kind}`).click()
}

/** Petals fly out on a staggered, overshooting transition, and a click sent
 * while one is still moving can press on the petal and release off it, which
 * clicks nothing. Wait for the element's own transitions to finish first. */
async function clickPetal(petal: Locator): Promise<void> {
  await petal.evaluate((el) =>
    Promise.all(el.getAnimations().map((a) => a.finished.catch(() => undefined))),
  )
  await petal.click()
}

/** Log a blood pressure reading through the quick-log UI (two events). */
export async function logBP(page: Page, systolic: string, diastolic: string): Promise<void> {
  await openLog(page, 'vitals')
  await page.getByTestId('bp-systolic').fill(systolic)
  await page.getByTestId('bp-diastolic').fill(diastolic)
  await page.getByTestId('save').click()
  await expect(page.getByTestId('spine-entry').filter({ hasText: `${systolic}/${diastolic}` })).toBeVisible()
}

/** Log one food item through the quick-log UI (one event). */
export async function logFood(page: Page, item: string): Promise<void> {
  await openLog(page, 'food')
  await page.getByTestId('food-input').fill(item)
  await page.getByTestId('food-input').press('Enter')
  await page.getByTestId('save').click()
  await expect(page.getByTestId('spine-entry').filter({ hasText: item })).toBeVisible()
}

/** Open "Add someone" on Your people, set this identity's display name, and
 * return its exchange code (`svastha1:{ed}:{x}:{label}`). */
export async function exchangeCode(page: Page, name: string): Promise<string> {
  await page.evaluate(() => (window.location.hash = '#/'))
  await page.evaluate(() => (window.location.hash = '#/share/people'))
  await page.getByTestId('add-someone').click()
  await page.getByTestId('display-name').fill(name)
  await page.getByText('Your code as text').click()
  await expect(page.getByTestId('my-code')).toContainText(encodeURIComponent(name))
  const code = (await page.getByTestId('my-code').innerText()).trim()
  await page.keyboard.press('Escape')
  return code
}

/** Share this identity's record with whoever owns `code`, with the role and
 * categories the form starts on unless `choose` changes them. */
export async function shareWith(page: Page, code: string, choose?: () => Promise<void>): Promise<void> {
  await page.evaluate(() => (window.location.hash = '#/'))
  await page.evaluate(() => (window.location.hash = '#/share/people'))
  await page.getByTestId('add-someone').click()
  await page.getByTestId('enroll-paste').fill(code)
  await expect(page.getByTestId('enroll-fingerprint')).toBeVisible()
  await choose?.()
  await page.getByTestId('enroll-submit').click()
  await expect(page.getByTestId('enroll-done')).toBeVisible()
}

/** Accept the invite from `name`, waiting for it to arrive. */
export async function acceptInviteFrom(page: Page, name: string): Promise<void> {
  const invite = page.getByTestId('invite-banner').filter({ hasText: name })
  await syncUntil(page, async () => {
    await page.evaluate(() => (window.location.hash = '#/'))
    await page.evaluate(() => (window.location.hash = '#/share'))
    await expect(invite).toBeVisible({ timeout: 3000 })
  })
  await invite.getByTestId('invite-accept').click()
  await expect(invite).toHaveCount(0, { timeout: 30_000 })
}

/** Open a form to suggest an entry for the record of `ed`, from that record. */
export async function openSuggest(page: Page, ed: string, kind: string): Promise<void> {
  await page.evaluate(() => (window.location.hash = '#/'))
  await page.evaluate((ed) => (window.location.hash = `#/person/${ed}`), ed)
  await page.getByTestId('person-suggest').click()
  await page.getByTestId(`log-${kind}`).click()
  await expect(page.getByTestId('log-target')).toBeVisible()
}

/** Send the open suggestion form and go back to the person's Today. */
export async function sendSuggested(page: Page): Promise<void> {
  await page.getByTestId('save').click()
  await expect(page.getByTestId('suggestion-sent')).toBeVisible()
  await page.getByTestId('suggestion-done').click()
  await expect(page.getByTestId('person-suggestions')).toBeVisible()
}

/** Revoke a person from Your people and wait for the new key. */
export async function revokePerson(page: Page, ed: string): Promise<void> {
  await page.evaluate(() => (window.location.hash = '#/'))
  await page.evaluate(() => (window.location.hash = '#/share/people'))
  await page.getByTestId(`grant-change-${ed}`).click()
  await page.getByTestId(`grant-revoke-${ed}`).click()
  await expect(page.getByTestId('revoke-caveat')).toContainText('already seen')
  await page.getByTestId('rotate-confirm-yes').click()
  await expect(page.getByTestId('rotate-confirm')).toHaveCount(0)
  await expect(page.getByTestId(`grant-${ed}`)).toHaveCount(0)
}

/** Start a new record held for `name`, which then opens. Returns its words. */
export async function holdNewRecord(page: Page, name: string): Promise<string[]> {
  await page.getByTestId('person-chip').click()
  await page.getByTestId('add-record').click()
  await page.getByTestId('add-record-name').fill(name)
  await page.getByTestId('add-record-submit').click()
  const words = await page.locator('[data-testid^="mnemonic-word-"]').allInnerTexts()
  await page.getByTestId('wrote-it-down').click()
  for (const input of await page.locator('[data-testid^="confirm-word-"]').all()) {
    const n = Number((await input.getAttribute('data-testid'))!.split('-').pop())
    await input.fill(words[n - 1].trim())
  }
  await page.getByTestId('confirm-words-submit').click()
  return words.map((w) => w.trim())
}

/** Open another record this device holds. */
export async function switchRecord(page: Page, name: string): Promise<void> {
  await page.getByTestId('person-chip').click()
  await page.getByTestId('open-record').filter({ hasText: name }).click()
}
