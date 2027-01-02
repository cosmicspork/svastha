import { test, type Browser, type BrowserContext, type Page, type Request } from '@playwright/test'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { PASSPHRASE } from './helpers'
import {
  SCHEMES,
  SIZES,
  resolveRoute,
  selectStates,
  type Scheme,
  type Size,
  type SweepState,
} from './sweep/manifest'
import { waitUntilSettled } from './sweep/settle'
import { mergeManifest, variantKey, writeReport, type StateRecord } from './sweep/report'
import { seedEmpty, seedHeld, seedVault } from './sweep/seed'
import { needsVault, staged, unexpected } from './sweep/stage'

// On-demand sweep of every screen, not a CI test: `just sweep` (see
// e2e/sweep/run.ts for the flags). Builds one synthetic vault, then shoots each
// state in e2e/sweep/manifest.ts at every size and scheme into sweep-out/ (git-
// ignored), with manifest.json and an index.html contact sheet beside them.
test.skip(!process.env.SWEEP, 'the screen sweep runs on demand, not in CI')

const OUT = process.env.SWEEP_OUT ?? 'sweep-out'
const list = (v: string | undefined) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined)
const only = list(process.env.SWEEP_ONLY)
const stateFilter = process.env.SWEEP_STATE || undefined
const sizes = (list(process.env.SWEEP_SIZES) ?? Object.keys(SIZES)) as Size[]
const schemes = (list(process.env.SWEEP_SCHEMES) ?? SCHEMES) as Scheme[]
// Long pages are cut here; the rest is rarely different and makes huge files.
const MAX_HEIGHT = 6000

interface Bucket {
  consoleErrors: Set<string>
  pageErrors: Set<string>
  failedRequests: Set<string>
}

/** The state being shot right now, and the page it is shot on. The vault page
 * keeps syncing while an empty or cold page is shot, and what it does then says
 * nothing about their screen. */
interface Shooting {
  bucket: Bucket | null
  page: Page | null
}

/** Route a page's errors into the state being shot, while it is shot on that page. */
function listen(page: Page, shooting: Shooting): void {
  const current = () => (shooting.page === page ? shooting.bucket : null)
  const answered = new WeakSet<Request>()
  page.on('console', (m) => {
    // The 4xx/5xx behind "Failed to load resource" is in failedRequests already.
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) {
      current()?.consoleErrors.add(m.text().slice(0, 400))
    }
  })
  page.on('pageerror', (e) => current()?.pageErrors.add(String(e.message ?? e).slice(0, 400)))
  page.on('requestfailed', (r) => {
    // The poke stream is long-lived by design, so its abort on a reload or
    // navigation is not a failure of the screen.
    if (new URL(r.url()).pathname === '/v0/events') return
    // Chromium reports an answer whose body the app never read as aborted. The
    // status has been judged below; only a request with no answer failed.
    if (answered.has(r) && r.failure()?.errorText === 'net::ERR_ABORTED') return
    current()?.failedRequests.add(`${r.method()} ${r.url()} (${r.failure()?.errorText ?? 'failed'})`)
  })
  page.on('response', (r) => {
    answered.add(r.request())
    if (r.status() >= 400) current()?.failedRequests.add(`${r.status()} ${r.request().method()} ${r.url()}`)
  })
}

/** Back to a known state between shots: unlocked, no sheet or fan open. */
async function resetVault(page: Page): Promise<void> {
  const unlock = page.getByTestId('unlock-passphrase')
  if (await unlock.isVisible()) {
    await unlock.fill(PASSPHRASE)
    await page.getByTestId('unlock-submit').click()
    await page.getByTestId('nav-notifications').waitFor()
  }
  for (let i = 0; i < 3 && (await page.locator('[role="dialog"], nav button[aria-expanded="true"]').count()); i++) {
    await page.keyboard.press('Escape')
  }
  // Closing a sheet hands focus back to the button that opened it, and its
  // focus ring would show in every later shot.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
}

/** Hash-navigate so the screen mounts fresh: assigning the hash it is already
 * on fires no hashchange, and would leave the last shot's act (an open past
 * group, a filled search) in place. Search keeps its text in the hash's query,
 * which is the same screen to the router. */
async function goHash(page: Page, hash: string): Promise<void> {
  if ((await page.evaluate(() => window.location.hash.split('?')[0])) === hash) {
    await page.evaluate(() => (window.location.hash = '#/settings/about'))
    await page.getByTestId('about-app-version').waitFor()
  }
  await page.evaluate((h) => (window.location.hash = h), hash)
}

async function shootOnce(
  browser: Browser,
  open: Page | null,
  state: SweepState,
  vars: Record<string, string>,
  size: Size,
  scheme: Scheme,
  file: string,
  shooting: Shooting,
): Promise<number> {
  const viewport = SIZES[size]
  const label = `${state.id} (${size}, ${scheme})`
  const hash = `#${resolveRoute(state.route, vars)}`
  let page: Page
  let cold: BrowserContext | null = null
  if (state.context === 'cold') {
    cold = await browser.newContext({ viewport, colorScheme: scheme, deviceScaleFactor: 2 })
    page = await cold.newPage()
    shooting.page = page
    listen(page, shooting)
  } else {
    page = open!
    shooting.page = page
    await page.setViewportSize(viewport)
    await page.emulateMedia({ colorScheme: scheme })
    await resetVault(page)
  }
  const shoot = async (): Promise<number> => {
    if (cold) await page.goto(`/${hash}`)
    else await goHash(page, hash)
    const started = Date.now()
    await waitUntilSettled(page, label)
    if (state.act) {
      await state.act(page, { vars })
      await waitUntilSettled(page, label)
    }
    // A whole page is taken by growing the viewport to fit it, not with
    // fullPage, which stitches past the viewport and leaves the sticky header
    // and the fixed navigation mark where the first screenful put them.
    if (state.full !== false) {
      const height = Math.min(MAX_HEIGHT, await page.evaluate(() => document.documentElement.scrollHeight))
      if (height > viewport.height) {
        await page.setViewportSize({ width: viewport.width, height })
        await waitUntilSettled(page, label)
      }
    }
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    if (over > 0) shooting.bucket?.pageErrors.add(`scrolls sideways by ${over}px at ${size} width`)
    await page.screenshot({ path: join(OUT, file), animations: 'disabled' })
    return Date.now() - started
  }
  try {
    return await staged(async () => state.arrange?.(page, { vars }), shoot)
  } finally {
    await cold?.close()
  }
}

test('sweep every screen', async ({ browser, baseURL }) => {
  test.setTimeout(60 * 60_000)
  const states = selectStates({ only, state: stateFilter })
  if (!states.length) throw new Error('no sweep states match the filter')
  const narrowed = Boolean(only?.length || stateFilter)
  if (!narrowed) rmSync(OUT, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })

  const shooting: Shooting = { bucket: null, page: null }
  let vault: Page | null = null
  let vars: Record<string, string> = {}
  // Empty states, and cold ones without vault vars (onboarding, the file-open
  // entry), need no vault, so a run narrowed to them skips the slow seeding.
  if (needsVault(states)) {
    const ctx = await browser.newContext({ baseURL, viewport: SIZES.desktop, deviceScaleFactor: 2 })
    vault = await ctx.newPage()
    const t0 = Date.now()
    vars = await seedVault(vault, browser)
    console.log(`seeded the vault in ${Math.round((Date.now() - t0) / 1000)}s`)
    listen(vault, shooting)
  }

  // Onboarded once, when the first state that wants it comes up.
  const opened: Partial<Record<'empty' | 'held', Page>> = {}
  const openOther = async (which: 'empty' | 'held'): Promise<Page> => {
    const already = opened[which]
    if (already) return already
    const ctx = await browser.newContext({ baseURL, viewport: SIZES.desktop, deviceScaleFactor: 2 })
    const page = await ctx.newPage()
    await (which === 'held' ? seedHeld : seedEmpty)(page)
    listen(page, shooting)
    return (opened[which] = page)
  }

  const records: StateRecord[] = []
  for (const state of states) {
    const b: Bucket = { consoleErrors: new Set(), pageErrors: new Set(), failedRequests: new Set() }
    const record: StateRecord = {
      id: state.id,
      area: state.area,
      route: state.route,
      title: state.title,
      note: state.note ?? '',
      shots: {},
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      failures: [],
      sweptAt: new Date().toISOString(),
    }
    const open = state.context === 'empty' || state.context === 'held' ? await openOther(state.context) : vault
    shooting.bucket = b
    for (const size of sizes.filter((s) => !state.sizes || state.sizes.includes(s))) {
      for (const scheme of schemes) {
        const file = `${state.id}-${size}-${scheme}.png`
        // One retry: under load a page can miss its settle window once.
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            const ms = await shootOnce(browser, open, state, vars, size, scheme, file, shooting)
            record.shots[variantKey(size, scheme)] = { file, ms }
            break
          } catch (e) {
            const message = String((e as Error).message ?? e).split('\n')[0]
            if (attempt === 2) record.failures.push(`${size}-${scheme}: ${message}`)
          }
        }
        const flag = record.shots[variantKey(size, scheme)] ? '' : '  FAILED'
        console.log(`${file}${flag}`)
      }
    }
    shooting.bucket = null
    record.consoleErrors = unexpected(b.consoleErrors, state.expected)
    record.pageErrors = [...b.pageErrors]
    record.failedRequests = unexpected(b.failedRequests, state.expected)
    records.push(record)
  }

  // Every column, not just this run's: a narrowed run merges into the rest.
  const variants = (Object.keys(SIZES) as Size[]).flatMap((size) => SCHEMES.map((scheme) => variantKey(size, scheme)))
  writeReport(OUT, narrowed ? mergeManifest(OUT, records) : records, variants)
  console.log(`contact sheet: ${join(process.cwd(), OUT, 'index.html')}`)

  const failed = records.filter((r) => r.failures.length)
  if (failed.length) {
    throw new Error(
      `${failed.length} state(s) could not be shot:\n` +
        failed.map((r) => `  ${r.id}: ${r.failures.join('; ')}`).join('\n'),
    )
  }
})
