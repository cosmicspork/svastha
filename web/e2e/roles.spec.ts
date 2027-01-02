import { test, expect, type Page } from '@playwright/test'
import {
  acceptInviteFrom,
  connectRelayViaUI,
  exchangeCode,
  logBP,
  logFood,
  onboardViaUI,
  openLog,
  revokePerson,
  shareWith,
  syncUntil,
  waitForPushed,
} from './helpers'

// Two people onboarding, sharing and syncing in one test.
test.slow()

async function openPerson(page: Page, ed: string): Promise<void> {
  await page.evaluate(() => (window.location.hash = '#/'))
  await page.evaluate((ed) => (window.location.hash = `#/person/${ed}/timeline`), ed)
}

const entry = (page: Page, text: string) => page.getByTestId('spine-entry').filter({ hasText: text })

/** What this device holds from that person, whether or not a screen shows it. */
const storedKinds = (page: Page, ed: string) =>
  page.evaluate(async (ed) => {
    const { sharedEventsFor } = await import('/src/lib/shared.ts')
    const { categorize } = await import('/src/lib/category.ts')
    return [...new Set((await sharedEventsFor(ed)).map((e) => categorize(e.event)))].sort()
  }, ed)

test('a viewer sees the categories the owner chose, follows a change, and stops at a revoke', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage()
  const b = await (await browser.newContext()).newPage()
  for (const page of [a, b]) {
    await onboardViaUI(page)
    await connectRelayViaUI(page)
  }
  await logBP(a, '118', '76')
  await logFood(a, 'oatmeal')
  await openLog(a, 'mind')
  await a.getByTestId('mood-4').click()
  await a.getByTestId('save').click()
  await expect(entry(a, 'Mood')).toBeVisible()
  await waitForPushed(a)

  const edA = (await exchangeCode(a, 'Alex')).split(':')[1]
  const codeB = await exchangeCode(b, 'Bailey')
  const edB = codeB.split(':')[1]

  // Grant: vitals and food, with the effect spelled out before it is confirmed.
  await shareWith(a, codeB, async () => {
    const effect = a.getByTestId('role-effect')
    await expect(effect).toContainText('Bailey will be able to')
    await expect(effect).toContainText('Not: see Cycle and Mind')
    await expect(a.getByTestId('role-limit')).toContainText('encryption alone does not')
    for (const c of ['symptom', 'med', 'exercise', 'note', 'work', 'clinical', 'other']) {
      await a.getByTestId(`role-cat-${c}`).click()
    }
    await expect(effect).toContainText('Read Vitals and Food')
    // Every role, as this relay takes what a co-manager writes.
    await expect(a.getByRole('radio')).toHaveCount(3)
  })
  await expect(a.getByTestId(`grant-${edB}`)).toContainText('Viewer')
  await expect(a.getByTestId(`grant-${edB}`)).toContainText('Vitals and Food')

  await acceptInviteFrom(b, 'Alex')
  await syncUntil(b, async () => {
    await openPerson(b, edA)
    await expect(entry(b, '118/76')).toBeVisible({ timeout: 2000 })
    await expect(entry(b, 'oatmeal')).toBeVisible({ timeout: 2000 })
  })
  await expect(b.getByTestId('share-scope')).toContainText('Alex shares Vitals and Food with you')
  expect(await storedKinds(b, edA)).toEqual(['food', 'vital'])

  // Change: food goes, and what was already on Bailey's device goes with it.
  await a.getByTestId(`grant-change-${edB}`).click()
  await expect(a.getByTestId('role-save')).toBeDisabled()
  await a.getByTestId('role-cat-food').click()
  await a.getByTestId('role-save').click()
  await expect(a.getByTestId(`grant-${edB}`)).not.toContainText('Food')
  await syncUntil(b, async () => expect(await storedKinds(b, edA)).toEqual(['vital']))
  await openPerson(b, edA)
  await expect(entry(b, '118/76')).toBeVisible()
  await expect(entry(b, 'oatmeal')).toHaveCount(0)

  // Revoke: the role closes for good, and the relay serves nothing more.
  await revokePerson(a, edB)
  await logFood(a, 'late supper')
  await waitForPushed(a)
  await syncUntil(b, async () => {
    await openPerson(b, edA)
    await expect(b.getByTestId('person-stale')).toBeVisible({ timeout: 2000 })
  })
  await expect(entry(b, '118/76')).toBeVisible()
  await expect(entry(b, 'late supper')).toHaveCount(0)
})

test('a grant from before roles reads as a viewer of everything until it is changed', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage()
  const b = await (await browser.newContext()).newPage()
  for (const page of [a, b]) {
    await onboardViaUI(page)
    await connectRelayViaUI(page)
  }
  await logBP(a, '118', '76')
  await logFood(a, 'oatmeal')
  await waitForPushed(a)
  const edA = (await exchangeCode(a, 'Alex')).split(':')[1]
  const codeB = await exchangeCode(b, 'Bailey')
  const [, edB, xB] = codeB.split(':')

  // What an older build left: the grant, the handoff, and its local record.
  await a.evaluate(
    async ({ ed, x25519 }) => {
      const { session } = await import('/src/lib/session.svelte.ts')
      const { RelayClient } = await import('/src/lib/relay.ts')
      const { get, put } = await import('/src/lib/db.ts')
      const { sealKeyHandoff, keyHandoffItemId } = await import('/src/lib/keyring.ts')
      const me = session.identity!
      const relay = new RelayClient((await get<string>('prefs', 'relayUrl'))!, me)
      const prefixes = ['ev-', 'att-']
      await relay.putGrant(ed, { prefixes })
      await relay.putMailbox(ed, keyHandoffItemId(me.ed25519_public_hex), sealKeyHandoff(me, session.keyring!, x25519, 'Alex', Date.now()))
      await put('prefs', { [ed]: { ed, x25519, label: 'Bailey', kind: 'household', prefixes, issuedAt: '' } }, 'grantMeta')
    },
    { ed: edB, x25519: xB },
  )
  await acceptInviteFrom(b, 'Alex')
  await syncUntil(b, async () => expect(await storedKinds(b, edA)).toEqual(['food', 'vital']))

  await a.evaluate(() => (window.location.hash = '#/'))
  await a.evaluate(() => (window.location.hash = '#/share/people'))
  await expect(a.getByTestId(`grant-${edB}`)).toContainText('Viewer')
  await expect(a.getByTestId(`grant-${edB}`)).toContainText('All categories')
  await a.getByTestId(`grant-change-${edB}`).click()
  await expect(a.getByTestId('role-before')).toBeVisible()
  await a.getByTestId('role-cat-food').click()
  await a.getByTestId('role-save').click()
  await expect(a.getByTestId(`grant-${edB}`)).toContainText('Viewer')
  await syncUntil(b, async () => expect(await storedKinds(b, edA)).toEqual(['vital']))
})
