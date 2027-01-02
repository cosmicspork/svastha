import { test, expect, type Page } from '@playwright/test'
import {
  onboardViaUI,
  connectRelayViaUI,
  logBP,
  logFood,
  syncNowAndWait,
  PASSPHRASE,
  RELAY,
} from './helpers'
import { stubAnswers } from './synthetic'

/** Visit "Your people", set a display name, and return this identity's exchange
 * code (`svastha1:{ed}:{x}:{label}`). */
async function openShareAndSetName(page: Page, name: string): Promise<string> {
  await page.evaluate(() => {
    window.location.hash = '#/share/people'
  })
  await page.getByTestId('display-name').fill(name)
  await expect(page.getByTestId('my-code')).toContainText(encodeURIComponent(name))
  return (await page.getByTestId('my-code').innerText()).trim()
}

async function waitForPushed(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.location.hash = '#/settings/sync'
  })
  await expect(page.getByTestId('sync-pending')).toHaveText('0')
}

async function personEntriesVisible(page: Page, ownerEd: string, texts: string[]): Promise<void> {
  await expect(async () => {
    await page.evaluate(() => {
      window.location.hash = '#/'
    })
    await page.evaluate((ed) => {
      window.location.hash = `#/person/${ed}/timeline`
    }, ownerEd)
    for (const text of texts) {
      await expect(page.getByTestId('spine-entry').filter({ hasText: text })).toBeVisible({
        timeout: 2000,
      })
    }
  }).toPass({ timeout: 20_000 })
}

test('devices & grants: enroll a grantee, then revoke-and-rotate cuts off future access', async ({
  browser,
}) => {
  // Owner A and grantee B, each a fresh identity on the same relay.
  const contextA = await browser.newContext()
  const pageA = await contextA.newPage()
  await onboardViaUI(pageA)
  await connectRelayViaUI(pageA)

  const contextB = await browser.newContext()
  const pageB = await contextB.newPage()
  await onboardViaUI(pageB)
  await connectRelayViaUI(pageB)

  await logBP(pageA, '120', '80')
  await waitForPushed(pageA)

  // A sets a name; B's code is grabbed out of band (read off B's screen here).
  await openShareAndSetName(pageA, 'Alex')
  const codeB = await openShareAndSetName(pageB, 'Bailey')
  const edB = codeB.split(':')[1]
  await pageB.evaluate(() => {
    window.location.hash = '#/'
  })

  // A enrolls B as a household grantee from the consolidated Sharing screen: scoped
  // grant + wrapped-keyring handoff.
  await pageA.evaluate(() => {
    window.location.hash = '#/share/people'
  })
  await pageA.getByTestId('enroll-paste').fill(codeB)
  await expect(pageA.getByTestId('enroll-fingerprint')).toBeVisible()
  await pageA.getByTestId('enroll-submit').click()
  await expect(pageA.getByTestId('enroll-done')).toBeVisible()

  // Baseline: access works before revocation.
  const ownerEdA = (await openShareAndSetName(pageA, 'Alex')).split(':')[1]
  await pageB.evaluate(() => {
    window.location.hash = '#/share'
  })
  await expect(pageB.getByTestId('invite-banner')).toBeVisible({ timeout: 20_000 })
  await pageB.getByTestId('invite-accept').click()
  await expect(pageB.getByTestId('invite-banner')).toHaveCount(0)
  await personEntriesVisible(pageB, ownerEdA, ['120/80'])

  // A revokes B and rotates in one action, confirming the honest caveat.
  await pageA.evaluate(() => {
    window.location.hash = '#/share/people'
  })
  await pageA.getByTestId(`grant-revoke-${edB}`).click()
  await expect(pageA.getByTestId('rotate-confirm')).toBeVisible()
  await expect(pageA.getByTestId('revoke-caveat')).toContainText('already been decrypted')
  await pageA.getByTestId('rotate-confirm-yes').click()
  await expect(pageA.getByTestId('rotate-confirm')).toHaveCount(0)
  // B is gone from the outgoing grant list.
  await expect(pageA.getByTestId(`grant-${edB}`)).toHaveCount(0)

  // A logs a NEW entry AFTER the rotation — it seals under the new epoch.
  await logFood(pageA, 'post-rotation-apple')
  await waitForPushed(pageA)

  // The relay's refusal is not the only thing in B's way: hand B the ciphertext
  // directly, as a relay that ignored the revocation would, and the keyring B
  // kept must not open it.
  const sealed = await pageA.evaluate(async () => {
    const { getAll } = await import('/src/lib/db.ts')
    const { session } = await import('/src/lib/session.svelte.ts')
    const { RelayClient } = await import('/src/lib/relay.ts')
    const { get } = await import('/src/lib/db.ts')
    const events = await getAll<{ event: { id: string; kind: string } }>('events')
    const food = events.find((e) => e.event.kind === 'nutrition_intake')!
    const relay = new RelayClient((await get<string>('prefs', 'relayUrl'))!, session.identity!)
    const id = `ev-${food.event.id}`
    return { id, bytes: Array.from((await relay.getBlob(id))!) }
  })
  const opened = await pageB.evaluate(
    async ({ id, bytes, owner }) => {
      const { session } = await import('/src/lib/session.svelte.ts')
      const { getShare } = await import('/src/lib/shared.ts')
      const { WasmKeyring } = await import('/src/lib/svastha.ts')
      const { fromHex } = await import('/src/lib/hex.ts')
      const ring = WasmKeyring.from_bytes(fromHex((await getShare(owner))!.wrappedKeyHex))
      try {
        ring.open_blob(session.identity!, id, new Uint8Array(bytes))
        return true
      } catch {
        return false
      }
    },
    { ...sealed, owner: ownerEdA },
  )
  expect(opened).toBe(false)

  // B's next pull 404s (grant revoked): the share goes stale, keeps what already
  // synced (120/80), and never receives the post-rotation entry. The awaited
  // pull makes the never-receives assertion below sound: the pull has finished.
  await syncNowAndWait(pageB)
  // Bounce off Home first: B is already on the person screen, and assigning
  // the same hash would not remount it — the stale marker comes from the
  // shared pull the mount kicks off.
  await pageB.evaluate(() => {
    window.location.hash = '#/'
  })
  await pageB.evaluate((ed) => {
    window.location.hash = `#/person/${ed}/timeline`
  }, ownerEdA)
  await expect(pageB.getByTestId('person-stale')).toBeVisible({ timeout: 20_000 })
  await expect(pageB.getByTestId('spine-entry').filter({ hasText: '120/80' })).toBeVisible()
  await expect(pageB.getByTestId('spine-entry').filter({ hasText: 'post-rotation-apple' })).toHaveCount(0)

  await contextA.close()
  await contextB.close()
})

test('a vault that had a processing node opens, syncs, and can revoke its grant', async ({
  page,
}) => {
  const words = await onboardViaUI(page)
  await connectRelayViaUI(page)
  await logBP(page, '120', '80')
  await waitForPushed(page)

  // Everything a build with node support left behind: the grant and its local
  // record, the directory row, the preferences, a question the node never
  // answered, and an answer and a command reply waiting in the mailbox.
  const nodeEd = await page.evaluate(
    async ({ relay, words }) => {
      const { initSvastha, WasmIdentity } = await import('/src/lib/svastha.ts')
      const { RelayClient } = await import('/src/lib/relay.ts')
      const { fromHex } = await import('/src/lib/hex.ts')
      const { put } = await import('/src/lib/db.ts')
      await initSvastha()
      const owner = WasmIdentity.from_mnemonic(words.join(' '), '')
      const node = WasmIdentity.generate()
      const ed = node.ed25519_public_hex
      const x25519 = node.x25519_public_hex
      const prefixes = ['ev-', 'att-', 'doc-', 'cur-']

      await new RelayClient(relay, owner).putGrant(ed, { prefixes })
      const issuedAt = new Date().toISOString()
      await put(
        'prefs',
        { [ed]: { ed, x25519, label: 'Home node', kind: 'node', prefixes, issuedAt } },
        'grantMeta',
      )
      await put('proposers', { ed, x25519, label: 'Home node', kind: 'node' })
      await put('prefs', 'node', 'ai-answer-where')
      await put('chat', {
        id: 'a'.repeat(64),
        role: 'user',
        text: 'what did I ask the node?',
        citations: [],
        createdAt: issuedAt,
      })

      const mail = new RelayClient(relay, node)
      const bodies: [string, unknown][] = [
        ['chat_msg', { role: 'answer', text: 'late answer from the node', citations: [] }],
        ['admin_reply', { in_reply_to: 'b'.repeat(64), ok: true, detail: '[queued: 3]' }],
      ]
      for (const [kind, body] of bodies) {
        const envelope = node.seal_message(
          fromHex(owner.x25519_public_hex),
          kind,
          Date.now(),
          new TextEncoder().encode(JSON.stringify(body)),
        )
        await mail.putMailbox(
          owner.ed25519_public_hex,
          `old-${kind}`,
          new TextEncoder().encode(envelope),
        )
      }
      return ed
    },
    { relay: RELAY, words },
  )

  await page.evaluate(() => (window.location.hash = '#/'))
  await page.reload()
  await page.getByTestId('unlock-passphrase').fill(PASSPHRASE)
  await page.getByTestId('unlock-submit').click()
  await expect(page.getByTestId('today')).toBeVisible()

  // The real pull, over the real envelopes: both are tolerated, not dropped.
  await syncNowAndWait(page)
  const pulled = await page.evaluate(async () => {
    const { pullMailbox } = await import('/src/lib/mailbox.ts')
    const { ignored, dropped } = await pullMailbox()
    return { ignored, dropped }
  })
  expect(pulled).toEqual({ ignored: 2, dropped: 0 })

  // Syncing still pushes.
  await logFood(page, 'after-the-node')
  await waitForPushed(page)

  // With an endpoint set, the old "answer on the node" preference no longer
  // routes anything, and the unanswered question does not read as pending.
  await stubAnswers(page, 'You logged after-the-node.')
  await page.evaluate(() => (window.location.hash = '#/search'))
  await page.getByTestId('search-ai-toggle').click()
  await expect(page.getByTestId('search-turn')).toHaveCount(1)
  await expect(page.getByTestId('search-waiting')).toHaveCount(0)
  await page.getByTestId('search-input').fill('when did I log after-the-node?')
  await page.getByTestId('search-send').click()
  await expect(
    page.getByTestId('search-turn').filter({ hasText: 'You logged after-the-node.' }),
  ).toBeVisible()

  // The grant is an ordinary row, and revoking it reaches the relay.
  await page.evaluate(() => (window.location.hash = '#/share/people'))
  const row = page.getByTestId(`grant-${nodeEd}`)
  await expect(row).toContainText('Home node')
  await page.getByTestId(`grant-revoke-${nodeEd}`).click()
  await page.getByTestId('rotate-confirm-yes').click()
  await expect(page.getByTestId('rotate-confirm')).toHaveCount(0)
  await expect(row).toHaveCount(0)
  const grants = await page.evaluate(
    async ({ relay, words }) => {
      const { WasmIdentity } = await import('/src/lib/svastha.ts')
      const { RelayClient } = await import('/src/lib/relay.ts')
      return new RelayClient(relay, WasmIdentity.from_mnemonic(words.join(' '), '')).listGrants()
    },
    { relay: RELAY, words },
  )
  expect(grants).toEqual([])
})
