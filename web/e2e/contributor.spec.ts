import { test, expect, type Page } from '@playwright/test'
import {
  acceptInviteFrom,
  connectRelayViaUI,
  exchangeCode,
  logBP,
  onboardViaUI,
  openSuggest,
  revokePerson,
  sendSuggested,
  shareWith,
  syncNowAndWait,
  syncUntil,
  waitForPushed,
} from './helpers'

// Two people onboarding, sharing and syncing in one test.
test.slow()

const go = async (page: Page, hash: string) => {
  await page.evaluate(() => (window.location.hash = '#/'))
  await page.evaluate((h) => (window.location.hash = h), hash)
}

const suggestion = (page: Page, text: string) => page.getByTestId('suggestion').filter({ hasText: text })
const inbox = (page: Page, text: string) => page.getByTestId('proposal-draft').filter({ hasText: text })

/** Everything in this device's own record. */
const ownEvents = (page: Page) =>
  page.evaluate(async () => {
    const { allEvents } = await import('/src/lib/events.ts')
    return (await allEvents()).map((e) => e)
  })

/** Send past the forms, the way a changed app would. */
const sendRaw = (page: Page, ed: string, text: string, kind: 'nutrition_intake' | 'observation') =>
  page.evaluate(
    async ({ ed, text, kind }) => {
      const { getShare } = await import('/src/lib/shared.ts')
      const { sendSuggestion } = await import('/src/lib/mailbox.ts')
      const share = (await getShare(ed))!
      await sendSuggestion(share, [{ kind, effective_at: '2026-12-26T18:15:00+05:30', value: { text } }])
    },
    { ed, text, kind },
  )

test('a contributor suggests, and only what the owner approves joins the record', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage()
  const b = await (await browser.newContext()).newPage()
  for (const page of [a, b]) {
    await onboardViaUI(page)
    await connectRelayViaUI(page)
  }
  await logBP(a, '118', '76')
  await waitForPushed(a)
  const edA = (await exchangeCode(a, 'Alex')).split(':')[1]
  const codeB = await exchangeCode(b, 'Bailey')
  const edB = codeB.split(':')[1]
  await shareWith(a, codeB, async () => {
    await a.getByTestId('role-contributor').click()
    await expect(a.getByTestId('role-effect')).toContainText('Suggest entries')
    await a.getByTestId('role-cat-food').click()
  })
  await acceptInviteFrom(b, 'Alex')
  await syncUntil(b, async () => {
    await go(b, `#/person/${edA}`)
    await expect(b.getByTestId('person-suggest')).toBeVisible({ timeout: 2000 })
  })

  // Only what the role covers is offered.
  await b.getByTestId('person-suggest').click()
  await expect(b.getByTestId('log-vitals')).toBeVisible()
  await expect(b.getByTestId('log-food')).toHaveCount(0)
  await go(b, `#/person/${edA}/log/food`)
  await expect(b.getByTestId('log-refused')).toBeVisible()

  await openSuggest(b, edA, 'vitals')
  await expect(b.getByTestId('log-target')).toContainText('goes to Alex for approval')
  await b.getByTestId('bp-systolic').fill('150')
  await b.getByTestId('bp-diastolic').fill('88')
  // Two readings in one minute would share a row.
  await b.getByTestId('time-earlier').click()
  await b.getByTestId('effective-at').fill('2026-12-26T18:15')
  await sendSuggested(b)
  await expect(suggestion(b, '150')).toHaveAttribute('data-outcome', 'waiting')
  expect(await ownEvents(b), 'it is not in the sender\'s record either').toEqual([])

  // In Alex's inbox, named, and nowhere in the record.
  await sendRaw(b, edA, 'forbidden soup', 'nutrition_intake')
  await syncUntil(a, async () => {
    await go(a, '#/proposals')
    await expect(inbox(a, '150')).toBeVisible({ timeout: 2000 })
  })
  await expect(a.getByTestId('proposer-group')).toContainText('Suggested by Bailey')
  await expect(inbox(a, 'soup')).toHaveCount(0)
  expect(await ownEvents(a)).toHaveLength(2)

  // Approved: signed by Alex, naming Bailey, under the id it would have had if
  // Alex had logged it.
  await a.getByTestId('proposer-approve-all').click()
  await a.getByTestId('approve-all-confirm').click()
  await expect(a.getByTestId('proposals-empty')).toBeVisible()
  const added = (await ownEvents(a)).filter((e) => e.event.proposed)
  expect(added).toHaveLength(2)
  for (const e of added) {
    expect(e.author).toBe(edA)
    expect(e.event.proposed!.by).toBe(edB)
  }
  const direct = await a.evaluate(
    async (events) => {
      const { session } = await import('/src/lib/session.svelte.ts')
      return events.map(({ kind, code, effective_at, value }) => {
        const content = { kind, code, effective_at, value, provenance: { source: 'self', source_doc: null } }
        return JSON.parse(session.identity!.sign_event(JSON.stringify(content))).event.id as string
      })
    },
    added.map((e) => e.event),
  )
  expect(direct).toEqual(added.map((e) => e.event.id))
  await waitForPushed(a)
  await syncUntil(b, async () => {
    await go(b, `#/person/${edA}/timeline`)
    await expect(b.getByTestId('spine-entry').filter({ hasText: '150/88' })).toBeVisible({ timeout: 2000 })
  })
  await go(b, `#/person/${edA}/suggestions`)
  await expect(suggestion(b, '150')).toHaveAttribute('data-outcome', 'approved')

  // Bailey's own record calls Dr Rao something else, and someone else Dr Rao.
  // Alex is sent the name as typed.
  await b.evaluate(async () => {
    const { renameProvider } = await import('/src/lib/providers.ts')
    await renameProvider(new Map(), ['Dr Rao'], 'Dr Rao', { name: 'Dr Mehta' })
    await renameProvider(new Map(), ['Dr Sharma'], 'Dr Sharma', { name: 'Dr Rao' })
  })
  await openSuggest(b, edA, 'visit')
  await b.getByTestId('visit-provider').fill('Dr Rao')
  await sendSuggested(b)
  await go(b, `#/person/${edA}/suggestions`)
  await expect(suggestion(b, 'Dr Rao')).toBeVisible()
  await b.getByTestId('suggestion-withdraw').click()
  await expect(suggestion(b, 'Dr Rao')).toHaveCount(0)

  // Rejected, and taken back before it was decided.
  for (const symptom of ['headache', 'nausea']) {
    await openSuggest(b, edA, 'symptom')
    await b.getByTestId(`symptom-${symptom}`).click()
    await sendSuggested(b)
  }
  await syncUntil(a, async () => {
    await go(a, '#/proposals')
    await expect(a.getByTestId('proposal-draft')).toHaveCount(2, { timeout: 2000 })
  })
  await inbox(a, 'Headache').getByTestId('draft-reject').click()
  await expect(inbox(a, 'Headache')).toHaveCount(0)
  await syncUntil(b, async () => {
    await go(b, `#/person/${edA}/suggestions`)
    await expect(suggestion(b, 'Headache')).toHaveAttribute('data-outcome', 'rejected', { timeout: 2000 })
  })
  await b.getByTestId('suggestion-withdraw').click()
  await expect(suggestion(b, 'Nausea')).toHaveCount(0)
  await syncUntil(a, async () => {
    await go(a, '#/proposals')
    await expect(a.getByTestId('proposals-empty')).toBeVisible({ timeout: 2000 })
  })

  // Revoked: what was waiting goes, and what an app sends anyway is dropped.
  await openSuggest(b, edA, 'symptom')
  await b.getByTestId('symptom-fatigue').click()
  await sendSuggested(b)
  await syncUntil(a, async () => {
    await go(a, '#/proposals')
    await expect(inbox(a, 'Fatigue')).toBeVisible({ timeout: 2000 })
  })
  await revokePerson(a, edB)
  await go(a, '#/proposals')
  await expect(a.getByTestId('proposals-empty')).toBeVisible()
  await sendRaw(b, edA, 'still here', 'observation')
  await syncNowAndWait(a)
  const { dropped, proposalsAdded } = await a.evaluate(async () => {
    const { pullMailbox } = await import('/src/lib/mailbox.ts')
    return pullMailbox()
  })
  expect({ dropped, proposalsAdded }).toEqual({ dropped: 1, proposalsAdded: 0 })
  await go(a, '#/proposals')
  await expect(a.getByTestId('proposals-empty')).toBeVisible()
  expect(await ownEvents(a)).toHaveLength(4)

  await syncUntil(b, async () => {
    await go(b, `#/person/${edA}`)
    await expect(b.getByTestId('person-stale')).toBeVisible({ timeout: 2000 })
  })
  await expect(b.getByTestId('person-suggest')).toHaveCount(0)
  await expect(suggestion(b, 'Fatigue')).toHaveAttribute('data-outcome', 'dropped')
})
