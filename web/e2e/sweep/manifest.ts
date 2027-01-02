// The screenshot sweep's states: every screen the router knows, plus the sheets
// and overlays worth seeing, as data. sweep.spec.ts shoots each one at every
// size and scheme; src/lib/__tests__/sweep-coverage.test.ts fails CI when a
// route the router knows is neither shot here nor excluded with a reason.
//
// This module is loaded by vitest as well as Playwright, so it imports nothing
// from Playwright (or helpers.ts) at runtime: acts wait with locator.waitFor
// rather than Playwright's expect.

import type { Locator, Page, Route } from '@playwright/test'
import type { Cleanup } from './stage'

export type Size = 'phone' | 'tablet' | 'desktop'
export type Scheme = 'light' | 'dark'

export const SIZES: Record<Size, { width: number; height: number }> = {
  phone: { width: 390, height: 844 },
  tablet: { width: 820, height: 1180 },
  desktop: { width: 1280, height: 800 },
}
export const SCHEMES: Scheme[] = ['light', 'dark']

export interface SweepContext {
  /** Values only the seeded vault knows, substituted into `{name}` route
   * segments: `ed` (the partner who shared their record), `frag` (a doctor
   * link's fragment), `live` (a live link's). */
  vars: Record<string, string>
}

export interface SweepState {
  /** Unique, kebab-case; also the PNG file name prefix. */
  id: string
  /** Groups states on the contact sheet; `--only` filters on it. */
  area: string
  /** Hash path, `{name}` segments filled from SweepContext.vars. */
  route: string
  title: string
  note?: string
  /** `vault` (default) shoots the one seeded, unlocked vault. `cold` shoots a
   * brand-new browser context with no vault, the way a first visit or a
   * doctor opening a link sees the app. `empty` shoots one onboarded, unlocked
   * vault with no relay and no entries; a state must leave it that way. `held`
   * shoots a device with a second record, held for Ira, which is open. */
  context?: 'vault' | 'cold' | 'empty' | 'held'
  /** Stages what the state needs before its route loads, and returns how to
   * undo it. The undo always runs after the shot, even one that failed. */
  arrange?: (page: Page, ctx: SweepContext) => Promise<Cleanup | void>
  /** Console errors and failed requests this state causes on purpose. Anything
   * that matches none of these still flags the state. */
  expected?: RegExp[]
  /** Runs after the route has loaded, before the shot: open a sheet, fill a
   * field. It runs once per size and scheme, so it must not depend on the
   * previous run. */
  act?: (page: Page, ctx: SweepContext) => Promise<void>
  sizes?: Size[]
  /** False shoots the viewport only — for sheets and overlays, which sit over
   * the viewport rather than the document. */
  full?: boolean
}

/** Router patterns deliberately left out of the sweep, each with its reason.
 * Empty today; an entry here is the only way past the coverage test. */
export const EXCLUDED_ROUTES: Record<string, string> = {}

const byId = (page: Page, id: string): Locator => page.getByTestId(id).first()
const shown = (page: Page, id: string) => byId(page, id).waitFor({ state: 'visible' })

/** Wait out an element's own transitions (bloom petals overshoot as they fly
 * out, so a click or a shot mid-flight catches them moving). */
async function stillAnimations(locator: Locator): Promise<void> {
  await locator.evaluate((el) =>
    Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => undefined))),
  )
}

async function openBloom(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Navigate/ }).click()
  await page.locator('nav button[aria-expanded="true"]').waitFor()
  await stillAnimations(page.locator('body'))
}

/** Expand a summary row and open its curation sheet. */
async function openRowActions(page: Page, label: string): Promise<void> {
  const row = page.getByTestId('summary-row').filter({ hasText: label }).first()
  const trigger = row.getByTestId('summary-row-trigger')
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click()
  await row.locator('[data-testid="summary-row-trigger"][aria-expanded="true"]').waitFor()
  await row.getByTestId('summary-row-curate').click()
  await shown(page, 'row-action-sheet')
}

/** Read the generated seed phrase off the onboarding screen. */
async function seedWords(page: Page): Promise<string[]> {
  const words: string[] = []
  for (let i = 1; i <= 24; i++) {
    words.push((await byId(page, `mnemonic-word-${i}`).innerText()).trim())
  }
  return words
}

/** Without these headers the app sees a CORS failure, not the staged status. */
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }

/** Answer matching requests with `handler` until the cleanup runs. Everything
 * else still reaches the real relay. */
async function intercept(
  page: Page,
  matches: (url: URL) => boolean,
  handler: (route: Route) => Promise<void>,
): Promise<Cleanup> {
  await page.route(matches, handler)
  return () => page.unroute(matches, handler)
}

const abort = (route: Route) => route.abort()
const answer = (status: number) => (route: Route) => route.fulfill({ status, headers: CORS, body: '' })

/** Leave matching requests unanswered, for the screens that wait on them. */
async function hold(page: Page, matches: (url: URL) => boolean): Promise<Cleanup> {
  const held: Route[] = []
  const undo = await intercept(page, matches, async (route) => void held.push(route))
  return async () => {
    await undo()
    // Until the page has seen each one fail, so that the failure is counted
    // against this state and not the next. It may have given up already.
    await Promise.all(
      held.map(async (route) => {
        const request = route.request()
        if (request.failure()) return
        const failed = page
          .waitForEvent('requestfailed', { predicate: (r) => r === request, timeout: 5_000 })
          .catch(() => undefined)
        await route.abort().catch(() => undefined)
        await failed
      }),
    )
  }
}

const isRelayApi = (url: URL) => url.pathname.startsWith('/v0/')
const isShare = (url: URL) => url.pathname.startsWith('/v0/share/')
const isCompletion = (url: URL) => url.pathname.endsWith('/chat/completions')

const TRANSCRIPT = [
  'Dr. Example Writer, Banyan Family Practice',
  'Synthetic Test 21/12/26',
  'Tab Telmisartan 40 mg 1-0-0 x 30 days',
  'Tab Metformin 500 mg 1-0-1 after food',
  'Tab [illegible] 5 mg 0-0-1 x 10 days',
  'Review after 4 weeks with BP chart',
]

/** Name a vision model on the seeded endpoint, which transcribes the seeded
 * prescription and then finds one medication in it. */
async function visionModel(page: Page, { allowed = false }): Promise<Cleanup> {
  const set = (on: boolean, images: boolean) =>
    page.evaluate(
      async ([module, on, images]) => {
        const { loadConfig, recordImageConsent, revokeImageConsent, saveVisionModel } = await import(module)
        await saveVisionModel(on ? 'vision-model' : '')
        if (images) await recordImageConsent((await loadConfig()).endpoint)
        else await revokeImageConsent()
      },
      // A path argument for the same reason as in `home-install-sheet`.
      ['/src/lib/inference.ts', on, images] as const,
    )
  await set(true, allowed)
  const undo = await intercept(page, isCompletion, (route) => {
    const transcribing = (route.request().postData() ?? '').includes('image_url')
    const content = transcribing
      ? TRANSCRIPT.map((line, i) => `[${i + 1}] ${line}`).join('\n')
      : JSON.stringify({
          findings: [
            {
              kind: 'medication_statement',
              source_line: 4,
              system: 'rxnorm',
              code: '6809',
              display: 'Metformin',
              value_quantity: '500',
              unit: 'mg',
            },
          ],
        })
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: CORS,
      body: JSON.stringify({ choices: [{ message: { content } }] }),
    })
  })
  return async () => {
    await undo()
    await set(false, false)
  }
}

/** Open the seeded prescription and ask this device to read it. */
async function readHandwriting(page: Page): Promise<void> {
  await page
    .getByTestId('spine-entry')
    .filter({ hasText: 'Handwritten prescription' })
    .first()
    .getByTestId('spine-entry-trigger')
    .click()
  await byId(page, 'viewer-read').click()
  await shown(page, 'read-notice-detail')
}

async function chooseVision(page: Page): Promise<void> {
  await readHandwriting(page)
  await page.getByRole('button', { name: 'Read with your vision model' }).click()
}

async function saveHandwriting(page: Page): Promise<void> {
  await chooseVision(page)
  await byId(page, 'transcript-save').click()
  await shown(page, 'transcript-found')
}

/** Sync once more after the relay is back: the engine keeps its last error until
 * a pull succeeds, and the next state would show it. */
async function resync(page: Page): Promise<void> {
  // A path argument for the same reason as in `home-install-sheet`.
  await page.evaluate(async (module) => {
    const { pullAll } = await import(module)
    await pullAll()
  }, '/src/lib/sync.ts')
}

async function breakRelay(page: Page, handler: (route: Route) => Promise<void>): Promise<Cleanup> {
  const undo = await intercept(page, isRelayApi, handler)
  return async () => {
    await undo()
    await resync(page)
  }
}

async function syncNow(page: Page): Promise<void> {
  await byId(page, 'sync-now').click()
  await shown(page, 'sync-last-error')
}

const readsStatus = (page: Page, text: string) =>
  page.getByTestId('sync-online').filter({ hasText: text }).waitFor()

async function askAQuestion(page: Page): Promise<void> {
  await byId(page, 'search-ai-toggle').click()
  await byId(page, 'search-input').fill('When was my last check-up?')
  await byId(page, 'search-send').click()
}

const isModelFile = (url: URL) => url.pathname === '/meaning/model.onnx'

/** Search by meaning switched on, with the real model and the whole vault
 * indexed, or with `worker: 'silent'` a model that never answers. */
async function withMeaning(page: Page, worker: 'real' | 'silent' = 'real'): Promise<Cleanup> {
  // Path arguments for the same reason as in `home-install-sheet`.
  const paths = { meaning: '/src/lib/meaning.ts', ask: '/src/lib/ask.ts' }
  await page.evaluate(
    async ({ paths, worker }) => {
      const meaning = await import(paths.meaning)
      await meaning.downloadModel()
      if (worker === 'real') return (await import(paths.ask)).indexOwnRecord()
      const w = window as unknown as { Worker: unknown; realWorker: unknown }
      w.realWorker = w.Worker
      w.Worker = class {
        postMessage() {}
        terminate() {}
      }
    },
    { paths, worker },
  )
  return () =>
    page.evaluate(async (path) => {
      const w = window as unknown as { Worker: unknown; realWorker?: unknown }
      if (w.realWorker) w.Worker = w.realWorker
      delete w.realWorker
      await (await import(path)).removeModel()
    }, paths.meaning)
}

/** A well-formed link to a relay that does not exist, for states whose share
 * request is always intercepted. Its key is 32 zero bytes. */
const FAKE_LINK = `/s/${'0'.repeat(26)}.${'A'.repeat(43)}.${btoa('https://relay.example.com').replace(/=+$/, '')}`

/** A photo to capture. */
const TINY_PAGE = 'e2e/fixtures/tiny.png'

/** A real file that is neither an export nor a share file. */
const NOT_A_RECORD = '../fixtures/README.md'

/** Put synthetic glucose readings straight in the local store, a few weeks
 * apart and in alternating units, and take them out again afterwards. */
/** `fasting` marks every other reading as one. */
async function storeGlucose(page: Page, count: number, fasting = false): Promise<Cleanup> {
  const ids = await page.evaluate(async ({ count, fasting }) => {
    // Through a variable: the path is the dev server's, which the type checker
    // would look for on disk.
    const from = (path: string) => import(path)
    const { put } = await from('/src/lib/db.ts')
    const { toLocalIso } = await from('/src/lib/time.ts')
    const ids: string[] = []
    for (let i = 0; i < count; i++) {
      const mmol = i % 4 === 3
      // The oldest of a full set carries no unit, so it stands apart.
      const unit = count > 1 && i === count - 1 ? null : { system: 'http://unitsofmeasure.org', code: mmol ? 'mmol/L' : 'mg/dL' }
      const mgdl = 118 + ((i * 17) % 40)
      const id = `sweep-glucose-${i}`
      ids.push(id)
      await put('events', {
        event: {
          id,
          kind: 'observation',
          code: { system: 'http://loinc.org', code: fasting && i % 2 === 0 ? (mmol ? '14770-2' : '41604-0') : mmol ? '15074-8' : '2339-0' },
          effective_at: toLocalIso(new Date(Date.now() - (i * 25 + 1) * 86_400_000)),
          value: { quantity: { value: mmol ? (mgdl / 18).toFixed(1) : String(mgdl), unit } },
          provenance: { source: ['self', 'import:Example Clinic.xml', 'ocr'][i % 3], source_doc: null },
        },
        author: '',
        signature: '',
      })
    }
    return ids
  }, { count, fasting })
  return () =>
    page.evaluate(async (ids) => {
      const from = (path: string) => import(path)
      const { del } = await from('/src/lib/db.ts')
      for (const id of ids) await del('events', id)
    }, ids)
}

/** The RxNorm half of the offline dictionary, downloaded as Settings does it. */
async function downloadMedicationNames(page: Page): Promise<Cleanup> {
  await page.evaluate(async () => {
    const from = (path: string) => import(path)
    const { downloadDictionary, fetchManifest } = await from('/src/lib/dictionary.ts')
    const manifest = await fetchManifest()
    await downloadDictionary({ ...manifest, files: manifest.files.filter((f: { label: string }) => f.label === 'RxNorm') })
  })
  return () =>
    page.evaluate(async () => {
      const from = (path: string) => import(path)
      const { removeDictionary } = await from('/src/lib/dictionary.ts')
      await removeDictionary()
    })
}

/** Targets by key, written straight to the store. */
async function storeTargets(page: Page, targets: Record<string, object>): Promise<Cleanup> {
  const keys = await page.evaluate(async (targets) => {
    const from = (path: string) => import(path)
    const { put } = await from('/src/lib/db.ts')
    const keys = Object.keys(targets).map((k) => `target:${k}`)
    for (const key of keys) {
      await put('curation', { key, value: targets[key.slice('target:'.length)], updated_at: Date.now(), author: '', signature: '' })
    }
    return keys
  }, targets)
  return () =>
    page.evaluate(async (keys) => {
      const from = (path: string) => import(path)
      const { del } = await from('/src/lib/db.ts')
      for (const key of keys) await del('curation', key)
    }, keys)
}

/** Put measures on the owner's Watched list. */
async function storeWatched(page: Page, measures: string[]): Promise<Cleanup> {
  const keys = await page.evaluate(async (measures) => {
    const from = (path: string) => import(path)
    const { put } = await from('/src/lib/db.ts')
    const { allEvents } = await from('/src/lib/events.ts')
    const { measureKey } = await from('/src/lib/measure.ts')
    const { conceptKey } = await from('/src/lib/summary.ts')
    const keys: string[] = []
    for (const measure of measures) {
      const found = (await allEvents()).find((e: { event: object }) => measureKey(e.event) === measure)
      if (!found) throw new Error(`no ${measure} reading to watch`)
      keys.push(`priority:${conceptKey(found.event)}`)
      await put('curation', { key: keys.at(-1), value: { priority: 'pinned' }, updated_at: Date.now(), author: '', signature: '' })
    }
    return keys
  }, measures)
  return () =>
    page.evaluate(async (keys) => {
      const from = (path: string) => import(path)
      const { del } = await from('/src/lib/db.ts')
      for (const key of keys) await del('curation', key)
    }, keys)
}

/** A weekly one left waiting, one due today, one already skipped and one paused:
 * every line the due list and the Reminders screen can show. */
async function storeReminders(page: Page): Promise<Cleanup> {
  await page.evaluate(async () => {
    const from = (path: string) => import(path)
    const { put } = await from('/src/lib/db.ts')
    const { toLocalIso, dayKey } = await from('/src/lib/time.ts')
    const { addDays } = await from('/src/lib/reminders.ts')
    const today = dayKey(toLocalIso(new Date()))
    const base = { log: 'vitals', repeat: 'daily', start: addDays(today, -30), at: '08:00' }
    const all = [
      { ...base, measure: 'weight', repeat: 'weekly', start: addDays(today, -9) },
      { ...base, measure: 'glucose#fasting', at: '07:00' },
      { ...base, log: 'med', at: '21:00', skipped: today },
      { ...base, measure: 'glucose#after-meal', at: '21:30', paused: true },
    ]
    for (const [i, value] of all.entries()) {
      await put('curation', { key: `reminder:sweep-${i}`, value, updated_at: Date.now(), author: '', signature: '' })
    }
  })
  return () =>
    page.evaluate(async () => {
      const from = (path: string) => import(path)
      const { del } = await from('/src/lib/db.ts')
      for (let i = 0; i < 4; i++) await del('curation', `reminder:sweep-${i}`)
    })
}

/** Documents with and without a description, written straight to the store: one
 * from a provider of each kind, and two nobody has described. */
async function storeDocuments(page: Page): Promise<Cleanup> {
  await page.evaluate(async () => {
    const from = (path: string) => import(path)
    const { put } = await from('/src/lib/db.ts')
    const { toLocalIso } = await from('/src/lib/time.ts')
    const docs = [
      { type: 'prescription', provider: 'Dr. Rivera', date: '2026-03-14' },
      { type: 'lab_report', provider: 'Clearline Labs', date: '2026-02-02' },
      { type: 'discharge_summary', provider: 'Northgate Hospital', date: '2025-11-20' },
      { type: 'prescription', provider: 'Dr. Rivera', date: '2025-09-12' },
      null,
      null,
    ]
    for (const [i, doc] of docs.entries()) {
      await put('events', {
        event: {
          id: `sweep-doc-${i}`,
          kind: 'document',
          code: null,
          effective_at: toLocalIso(new Date(Date.now() - (i * 20 + 3) * 86_400_000)),
          value: { attachment: { sha256: `sweep-doc-${i}`, mime: i % 2 ? 'application/pdf' : 'image/jpeg', size: 1 } },
          provenance: { source: 'self', source_doc: null },
        },
        author: '',
        signature: '',
      })
      if (doc) await put('curation', { key: `doc:sweep-doc-${i}`, value: doc, updated_at: Date.now(), author: '', signature: '' })
    }
    for (const [i, value] of [
      { name: 'Dr. Rivera', kind: 'doctor' },
      { name: 'Clearline Labs', kind: 'lab' },
    ].entries()) {
      await put('curation', { key: `provider:sweep-${i}`, value, updated_at: Date.now(), author: '', signature: '' })
    }
  })
  return () =>
    page.evaluate(async () => {
      const from = (path: string) => import(path)
      const { del } = await from('/src/lib/db.ts')
      for (let i = 0; i < 6; i++) {
        await del('events', `sweep-doc-${i}`)
        await del('curation', `doc:sweep-doc-${i}`)
      }
      for (let i = 0; i < 2; i++) await del('curation', `provider:sweep-${i}`)
    })
}

/** Set this device's navigation, through the app's own store so it shows at
 * once; anything left out goes back to its default. */
async function navChoices(
  page: Page,
  { side = 'right', hidden = [] }: { side?: 'left' | 'right'; hidden?: string[] },
): Promise<void> {
  await page.evaluate(
    async ({ side, hidden }) => {
      const from = (path: string) => import(path)
      const { saveNavPrefs, saveNavSide } = await from('/src/lib/navPrefs.ts')
      await saveNavSide(side)
      await saveNavPrefs({ order: [], hidden })
    },
    { side, hidden },
  )
}

const both =
  (a: Cleanup, b: Cleanup): Cleanup =>
  async () => {
    await a()
    await b()
  }

/** `helpers.ts`'s, which the app's type check cannot import. */
const PASSPHRASE = 'correct horse battery staple'

/** Seal a throwaway identity's handoff in the page and point its camera at the
 * QR, as the other device would show it. Returns the one-time code. */
async function cameraOnHandoff(page: Page): Promise<string> {
  await shown(page, 'generate-mnemonic')
  return page.evaluate(async () => {
    const from = (path: string) => import(path)
    const { initSvastha, WasmIdentity } = await from('/src/lib/svastha.ts')
    const { sealHandoff } = await from('/src/lib/deviceHandoff.ts')
    const { codeQrSvg } = await from('/src/lib/exchange.ts')
    await initSvastha()
    const { payload, code } = await sealHandoff(WasmIdentity.generate(), 'https://relay.example.com')
    const img = new Image()
    img.src = `data:image/svg+xml,${encodeURIComponent(codeQrSvg(payload))}`
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 480
    const ctx = canvas.getContext('2d')!
    setInterval(() => {
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, 480, 480)
      ctx.drawImage(img, 20, 20, 440, 440)
    }, 50)
    navigator.mediaDevices.getUserMedia = async () => canvas.captureStream(20)
    return code
  })
}

/** A camera that sees a plain wall, or none at all. */
async function camera(page: Page, works: boolean): Promise<void> {
  await shown(page, 'generate-mnemonic')
  await page.evaluate((works) => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 480
    canvas.getContext('2d')!.fillRect(0, 0, 480, 480)
    navigator.mediaDevices.getUserMedia = async () => {
      if (!works) throw new Error('blocked')
      return canvas.captureStream(5)
    }
  }, works)
}

const logState = (kind: string, title: string, note?: string): SweepState => ({
  id: `log-${kind}`,
  area: 'log',
  route: `/log/${kind}`,
  title,
  note,
})

export const STATES: SweepState[] = [
  // --- first run (no vault) ---
  {
    id: 'onboard-welcome',
    area: 'onboarding',
    route: '/onboard',
    title: 'Onboarding: create',
    context: 'cold',
    act: (page) => shown(page, 'generate-mnemonic'),
  },
  {
    id: 'onboard-restore',
    area: 'onboarding',
    route: '/onboard',
    title: 'Onboarding: restore from a seed phrase',
    context: 'cold',
    act: async (page) => {
      await byId(page, 'tab-restore').click()
      await shown(page, 'restore-mnemonic')
    },
  },
  {
    id: 'onboard-restore-invalid',
    area: 'onboarding',
    route: '/onboard',
    title: 'Onboarding: restore, invalid seed phrase',
    context: 'cold',
    act: async (page) => {
      await byId(page, 'tab-restore').click()
      await byId(page, 'restore-mnemonic').fill('these words are not a seed phrase')
      await byId(page, 'restore-passphrase').fill('a synthetic passphrase')
      await byId(page, 'restore-submit').click()
      await shown(page, 'restore-error')
    },
  },
  {
    id: 'onboard-scan',
    area: 'onboarding',
    route: '/onboard',
    title: 'Add this device: scan the code',
    note: 'The camera is a blank stand-in.',
    context: 'cold',
    act: async (page) => {
      await camera(page, true)
      await byId(page, 'onboard-scan').click()
      await shown(page, 'scanner-video')
    },
  },
  {
    id: 'onboard-scan-no-camera',
    area: 'onboarding',
    route: '/onboard',
    title: 'Add this device: the camera is blocked',
    context: 'cold',
    act: async (page) => {
      await camera(page, false)
      await byId(page, 'onboard-scan').click()
      await shown(page, 'scanner-error')
    },
  },
  {
    id: 'onboard-scan-code',
    area: 'onboarding',
    route: '/onboard',
    title: 'Add this device: type the one-time code',
    context: 'cold',
    act: async (page) => {
      await cameraOnHandoff(page)
      await byId(page, 'onboard-scan').click()
      await shown(page, 'scan-code')
    },
  },
  {
    id: 'onboard-scan-wrong',
    area: 'onboarding',
    route: '/onboard',
    title: 'Add this device: wrong one-time code',
    context: 'cold',
    act: async (page) => {
      await cameraOnHandoff(page)
      await byId(page, 'onboard-scan').click()
      await byId(page, 'scan-code').fill('ABCDE FGHJK MNPQR')
      await byId(page, 'scan-open').click()
      await shown(page, 'scan-error')
    },
  },
  {
    id: 'onboard-scan-passphrase',
    area: 'onboarding',
    route: '/onboard',
    title: 'Add this device: the code opened, set a passphrase',
    note: 'The identity is freshly generated each run.',
    context: 'cold',
    act: async (page) => {
      const code = await cameraOnHandoff(page)
      await byId(page, 'onboard-scan').click()
      await byId(page, 'scan-code').fill(code)
      await byId(page, 'scan-open').click()
      await shown(page, 'scan-passphrase')
    },
  },
  {
    id: 'onboard-seed',
    area: 'onboarding',
    route: '/onboard',
    title: 'Onboarding: the generated seed phrase',
    note: 'The words are freshly generated each run.',
    context: 'cold',
    act: async (page) => {
      await byId(page, 'generate-mnemonic').click()
      await shown(page, 'mnemonic-word-24')
    },
  },
  {
    id: 'onboard-confirm',
    area: 'onboarding',
    route: '/onboard',
    title: 'Onboarding: confirm words',
    context: 'cold',
    act: async (page) => {
      await byId(page, 'generate-mnemonic').click()
      await shown(page, 'mnemonic-word-24')
      await byId(page, 'wrote-it-down').click()
      await shown(page, 'confirm-words-submit')
    },
  },
  {
    id: 'onboard-confirm-wrong',
    area: 'onboarding',
    route: '/onboard',
    title: 'Onboarding: confirm words, wrong words',
    context: 'cold',
    act: async (page) => {
      await byId(page, 'generate-mnemonic').click()
      await shown(page, 'mnemonic-word-24')
      await byId(page, 'wrote-it-down').click()
      const inputs = page.locator('[data-testid^="confirm-word-"]')
      await inputs.first().waitFor()
      for (const input of await inputs.all()) await input.fill('wrong')
      await byId(page, 'confirm-words-submit').click()
      await shown(page, 'confirm-error')
    },
  },
  {
    id: 'onboard-passphrase',
    area: 'onboarding',
    route: '/onboard',
    title: 'Onboarding: set a passphrase',
    context: 'cold',
    act: async (page) => {
      await byId(page, 'generate-mnemonic').click()
      await shown(page, 'mnemonic-word-24')
      const words = await seedWords(page)
      await byId(page, 'wrote-it-down').click()
      const inputs = page.locator('[data-testid^="confirm-word-"]')
      await inputs.first().waitFor()
      for (let i = 0; i < (await inputs.count()); i++) {
        const position = Number((await inputs.nth(i).getAttribute('data-testid'))!.replace('confirm-word-', ''))
        await inputs.nth(i).fill(words[position - 1])
      }
      await byId(page, 'confirm-words-submit').click()
      await shown(page, 'passphrase')
    },
  },
  {
    id: 'unlock',
    area: 'onboarding',
    route: '/unlock',
    title: 'Unlock',
    note: 'A reload locks the session; the sweep unlocks again afterwards.',
    act: async (page) => {
      await page.reload()
      await shown(page, 'unlock-passphrase')
    },
  },
  {
    id: 'unlock-wrong',
    area: 'onboarding',
    route: '/unlock',
    title: 'Unlock: wrong passphrase',
    context: 'empty',
    act: async (page) => {
      await page.reload()
      await byId(page, 'unlock-passphrase').fill('not the passphrase')
      await byId(page, 'unlock-submit').click()
      await shown(page, 'unlock-error')
    },
  },

  // --- home ---
  { id: 'home', area: 'home', route: '/', title: 'Today', note: 'With a pending invite banner (Casey), and nothing watched.' },
  {
    id: 'home-watched',
    area: 'home',
    route: '/',
    title: 'Today, with measures watched',
    arrange: (page) => storeWatched(page, ['bp', 'hr']),
    act: (page) => shown(page, 'today-tile-bp'),
  },
  {
    id: 'home-due',
    area: 'home',
    route: '/',
    title: 'Today, with reminders due',
    arrange: storeReminders,
    act: (page) => shown(page, 'today-due'),
  },
  {
    id: 'home-switch-record',
    area: 'home',
    route: '/',
    title: 'Switching to another record',
    full: false,
    act: async (page) => {
      await byId(page, 'person-chip').click()
      await shown(page, 'open-own')
    },
  },
  {
    id: 'home-empty',
    area: 'home',
    route: '/',
    title: 'Today, no entries',
    context: 'empty',
    act: (page) => shown(page, 'today-empty'),
  },
  {
    id: 'home-install-sheet',
    area: 'home',
    route: '/',
    title: 'First-run install sheet',
    full: false,
    act: async (page) => {
      // The module path is an argument, not a literal: this file is also
      // type-checked by the app's tsconfig, which can't resolve a served path.
      await page.evaluate(async (dbModule) => {
        const { del } = await import(dbModule)
        await del('prefs', 'install-nudge-dismissed')
        window.location.hash = '#/settings/about'
      }, '/src/lib/db.ts')
      await shown(page, 'settings-row-about').catch(() => undefined)
      await page.evaluate(() => (window.location.hash = '#/'))
      await shown(page, 'install-sheet-not-now')
    },
  },
  {
    id: 'nav-petals',
    area: 'nav',
    route: '/',
    title: 'Navigation: the petals',
    sizes: ['phone'],
    full: false,
    act: openBloom,
  },
  {
    id: 'nav-left',
    area: 'nav',
    route: '/',
    title: 'Navigation: the petals, mark on the left',
    sizes: ['phone'],
    full: false,
    arrange: async (page) => {
      await navChoices(page, { side: 'left' })
      return () => navChoices(page, {})
    },
    act: openBloom,
  },
  {
    id: 'nav-more',
    area: 'nav',
    route: '/',
    title: 'Navigation: the More sheet',
    sizes: ['phone'],
    full: false,
    act: async (page) => {
      await openBloom(page)
      await page.getByRole('button', { name: /^More/ }).click()
      await shown(page, 'nav-more')
    },
  },
  {
    id: 'nav-log',
    area: 'nav',
    route: '/',
    title: 'Navigation: the Log sheet',
    full: false,
    act: async (page) => {
      const mark = page.getByRole('button', { name: /^Navigate/ })
      if (await mark.isVisible()) await openBloom(page)
      await page.getByRole('button', { name: 'Log', exact: true }).click()
      await shown(page, 'log-vitals')
    },
  },
  {
    id: 'nav-person',
    area: 'nav',
    route: '/person/{ed}/timeline',
    title: "Navigation on someone else's record",
    sizes: ['phone'],
    full: false,
    act: openBloom,
  },
  {
    id: 'notifications',
    area: 'home',
    route: '/',
    title: 'Notifications sheet',
    note: 'Carries the pending invite.',
    full: false,
    act: async (page) => {
      await byId(page, 'nav-notifications').click()
      await page.getByTestId('notifications-list').or(page.getByTestId('notifications-empty')).waitFor()
    },
  },
  {
    id: 'notifications-empty',
    area: 'home',
    route: '/',
    title: 'Notifications sheet, nothing waiting',
    context: 'empty',
    full: false,
    act: async (page) => {
      await byId(page, 'nav-notifications').click()
      await shown(page, 'notifications-empty')
    },
  },

  // --- the record ---
  { id: 'timeline', area: 'record', route: '/timeline', title: 'Timeline' },
  {
    id: 'timeline-items',
    area: 'record',
    route: '/timeline',
    title: 'Timeline, changing one item of a meal',
    act: async (page) => {
      await page.getByTestId('spine-entry').filter({ hasText: 'coffee, oatmeal' }).getByTestId('spine-entry-menu').click()
      await page.getByRole('menuitem', { name: 'Change one item' }).click()
      await byId(page, 'entry-item-rename').first().click()
      await shown(page, 'entry-item-name')
    },
  },
  {
    id: 'timeline-empty',
    area: 'record',
    route: '/timeline',
    title: 'Timeline, no entries',
    context: 'empty',
    act: (page) => shown(page, 'empty-state'),
  },
  { id: 'summary', area: 'record', route: '/summary', title: 'Summary' },
  {
    id: 'summary-empty',
    area: 'record',
    route: '/summary',
    title: 'Summary, no entries',
    context: 'empty',
    act: (page) => shown(page, 'summary-empty'),
  },
  {
    id: 'summary-stopped',
    area: 'record',
    route: '/summary',
    title: 'Summary with stopped medications open',
    act: async (page) => {
      await byId(page, 'meds-stopped-toggle').click()
      await shown(page, 'summary-section-stopped')
    },
  },
  {
    id: 'summary-target',
    area: 'record',
    route: '/summary',
    title: 'Summary: a target beside its reading',
    arrange: (page) => storeTargets(page, { 'bp#systolic': { high: '129', unit: 'mm[Hg]' } }),
    act: async (page) => {
      await byId(page, 'summary-section-latest-vitals').getByRole('button', { name: /pressure/i }).first().click()
      await shown(page, 'summary-target')
    },
  },
  {
    id: 'summary-row-actions',
    area: 'record',
    route: '/summary',
    title: 'Summary row action sheet (regimen, status, name)',
    full: false,
    act: (page) => openRowActions(page, 'Lisinopril'),
  },

  // --- medications ---
  { id: 'medications', area: 'medications', route: '/medications', title: 'Medications by route' },
  {
    id: 'medications-empty',
    area: 'medications',
    route: '/medications',
    title: 'Medications, none on record',
    context: 'empty',
    act: (page) => shown(page, 'medications-empty'),
  },
  {
    id: 'medications-stopped',
    area: 'medications',
    route: '/medications',
    title: 'Medications with stopped medications open',
    act: async (page) => {
      await byId(page, 'page-stopped-toggle').click()
      await shown(page, 'summary-section-stopped')
    },
  },
  {
    id: 'medications-search',
    area: 'medications',
    route: '/medications',
    title: 'Medications, search finds a stopped one',
    act: async (page) => {
      await byId(page, 'medications-filter').fill('amox')
      await shown(page, 'summary-section-stopped')
    },
  },
  {
    id: 'medications-add',
    area: 'medications',
    route: '/medications',
    title: 'Medications, adding one with no dictionary',
    full: false,
    act: async (page) => {
      await byId(page, 'medications-add').click()
      await byId(page, 'add-med-name').fill('Vitamin B12')
      await shown(page, 'add-med-no-dictionary')
    },
  },
  {
    id: 'medications-add-search',
    area: 'medications',
    route: '/medications',
    title: 'Medications, adding one by searching the dictionary',
    full: false,
    arrange: downloadMedicationNames,
    act: async (page) => {
      await byId(page, 'medications-add').click()
      await byId(page, 'add-med-name').fill('paracetamol 500')
      await shown(page, 'add-med-matches')
    },
  },
  {
    id: 'medications-add-taken',
    area: 'medications',
    route: '/medications',
    title: 'Medications, adding one from its logged doses',
    full: false,
    act: async (page) => {
      await byId(page, 'taken-add').first().click()
      await shown(page, 'add-med-taken')
    },
  },
  {
    id: 'medications-pharmacy',
    area: 'medications',
    route: '/medications/pharmacy',
    title: 'Pharmacy list',
  },
  {
    id: 'medications-pharmacy-empty',
    area: 'medications',
    route: '/medications/pharmacy',
    title: 'Pharmacy list, none on record',
    context: 'empty',
    act: (page) => shown(page, 'pharmacy-empty'),
  },

  // --- symptom log ---
  {
    id: 'symptoms',
    area: 'symptoms',
    route: '/symptoms',
    title: 'Symptom log, 14 days',
    act: (page) => shown(page, 'symptoms-counts'),
  },
  {
    id: 'symptoms-one',
    area: 'symptoms',
    route: '/symptoms',
    title: 'Symptom log, one symptom',
    act: async (page) => {
      await page.getByTestId('symptoms-count').first().click()
      await shown(page, 'symptoms-one')
    },
  },
  {
    id: 'symptoms-empty',
    area: 'symptoms',
    route: '/symptoms',
    title: 'Symptom log, nothing logged',
    context: 'empty',
    act: (page) => shown(page, 'symptoms-empty'),
  },
  {
    id: 'documents',
    area: 'documents',
    route: '/documents',
    title: 'Documents',
    arrange: storeDocuments,
    act: (page) => shown(page, 'provider-group'),
  },
  {
    id: 'documents-find-none',
    area: 'documents',
    route: '/documents',
    title: 'Documents: no provider by that name',
    arrange: storeDocuments,
    act: async (page) => {
      await byId(page, 'providers-find').fill('nobody')
      await shown(page, 'providers-none')
    },
  },
  {
    id: 'documents-all',
    area: 'documents',
    route: '/documents/all',
    title: 'Every document',
    arrange: storeDocuments,
    act: (page) => shown(page, 'documents-list'),
  },
  {
    id: 'documents-provider',
    area: 'documents',
    route: '/documents/from/Dr.%20Rivera',
    title: 'Documents from one doctor',
    arrange: storeDocuments,
    act: (page) => shown(page, 'provider-visits'),
  },
  {
    id: 'documents-provider-filtered',
    area: 'documents',
    route: '/documents/from/Dr.%20Rivera',
    title: 'Documents from one doctor, none match',
    arrange: storeDocuments,
    act: async (page) => {
      await byId(page, 'filter-type-prescription').click()
      await byId(page, 'filter-date').selectOption({ label: 'Last 3 months' })
      await shown(page, 'documents-no-match')
    },
  },
  {
    id: 'documents-provider-missing',
    area: 'documents',
    route: '/documents/from/Nobody',
    title: 'Documents from a provider nothing names',
    act: (page) => shown(page, 'provider-missing'),
  },
  {
    id: 'documents-rename',
    area: 'documents',
    route: '/documents/from/Dr.%20Rivera',
    title: 'Documents: rename a provider',
    note: 'To a name already used, so the sheet warns that the two become one.',
    full: false,
    arrange: storeDocuments,
    act: async (page) => {
      await byId(page, 'provider-rename').click()
      await byId(page, 'provider-name').fill('Clearline Labs')
      await shown(page, 'provider-merge')
    },
  },
  {
    id: 'documents-empty',
    area: 'documents',
    route: '/documents',
    title: 'Documents, none yet',
    context: 'empty',
    act: (page) => shown(page, 'documents-empty'),
  },
  {
    id: 'documents-describe',
    area: 'documents',
    route: '/documents/describe',
    title: 'Describe several documents',
    arrange: storeDocuments,
    act: async (page) => {
      await byId(page, 'describe-choice').click()
      await byId(page, 'describe-type-lab_report').click()
      await byId(page, 'describe-provider').fill('cle')
      await shown(page, 'describe-provider-options')
      await byId(page, 'describe-same-date').check()
      await shown(page, 'describe-date')
    },
  },
  {
    id: 'documents-describe-none',
    area: 'documents',
    route: '/documents/describe',
    title: 'Describe several documents, none left',
    context: 'empty',
    act: (page) => shown(page, 'describe-none'),
  },
  {
    id: 'document',
    area: 'documents',
    route: '/documents/sweep-doc-0',
    title: 'One document',
    note: 'The page is not on this device, so its picture is an icon.',
    arrange: storeDocuments,
    act: (page) => shown(page, 'document-facts'),
  },
  {
    id: 'document-describe',
    area: 'documents',
    route: '/documents/sweep-doc-4',
    title: 'One document: describe it',
    full: false,
    arrange: storeDocuments,
    act: async (page) => {
      await byId(page, 'document-describe').click()
      await byId(page, 'describe-type-bill').click()
      await byId(page, 'describe-provider').fill('Greenleaf Pharmacy')
      await shown(page, 'describe-kind-pharmacy')
    },
  },
  {
    id: 'document-missing',
    area: 'documents',
    route: '/documents/not-here',
    title: 'One document, hidden or not synced yet',
    act: (page) => shown(page, 'document-missing'),
  },

  // --- logging: one per bloom kind (the coverage test checks LOG_KINDS) ---
  logState('vitals', 'Log vitals'),
  {
    ...logState('vitals', 'Log vitals: glucose, with when it was taken'),
    id: 'log-vitals-glucose',
    act: async (page) => {
      await byId(page, 'vital-glucose').click()
      await byId(page, 'vital-context-fasting').click()
    },
  },
  logState('med', 'Log a medication'),
  logState('food', 'Log food'),
  logState('mind', 'Log mood'),
  logState('symptom', 'Log a symptom'),
  logState('exercise', 'Log movement'),
  logState('note', 'Log a note'),
  logState('paper', 'Log a paper record'),
  {
    id: 'log-paper-described',
    area: 'log',
    route: '/log/paper',
    title: 'Log a paper record, captured and described',
    act: async (page) => {
      await byId(page, 'paper-file').setInputFiles(TINY_PAGE)
      await byId(page, 'describe-type-prescription').click()
      await byId(page, 'describe-provider').fill('Dr. Rivera')
      await byId(page, 'describe-date').fill('2026-03-14')
    },
  },
  logState('cycle', 'Log cycle'),
  logState('visit', 'Log a visit'),
  {
    ...logState('visit', 'Log a visit: searching for a diagnosis'),
    id: 'log-visit-diagnosis',
    act: async (page) => {
      // The sweep's vault has no dictionary, so give it just these entries. The
      // module caches its index until the page reloads.
      await page.evaluate(async () => {
        const from = (path: string) => import(path)
        const { loadDictionaryIndex } = await from('/src/lib/dictionary.ts')
        const index = await loadDictionaryIndex()
        for (const [code, name] of [
          ['G62.9', 'Polyneuropathy, unspecified'],
          ['G90.09', 'Other idiopathic peripheral autonomic neuropathy'],
          ['G57', 'Neuropathy of lower limb'],
        ]) {
          index.set(`http://hl7.org/fhir/sid/icd-10-cm|${code}`, name)
        }
      })
      await byId(page, 'visit-conditions-toggle').click()
      await byId(page, 'visit-condition-0-name').fill('neurop')
      await shown(page, 'visit-condition-0-matches')
    },
  },
  logState('work', 'Log work'),
  logState('result', 'Add a result: choose a test'),
  {
    ...logState('result', 'Add a result: searching'),
    id: 'log-result-search',
    act: async (page) => {
      await byId(page, 'result-search').fill('vit')
      await shown(page, 'result-matches')
    },
  },
  {
    ...logState('result', 'Add a result: a value that cannot be right'),
    id: 'log-result-refused',
    act: async (page) => {
      await byId(page, 'result-test-4548-4').click()
      await byId(page, 'result-value').fill('74')
      await byId(page, 'result-date').focus()
      await page.getByTestId('result-problem').filter({ hasText: 'between' }).waitFor()
    },
  },

  // --- search ---
  { id: 'search', area: 'search', route: '/search', title: 'Search, empty' },
  {
    id: 'search-results',
    area: 'search',
    route: '/search',
    title: 'Search results',
    act: async (page) => {
      await byId(page, 'search-input').fill('blood')
      await shown(page, 'search-results')
    },
  },
  {
    id: 'search-meaning',
    area: 'search',
    route: '/search',
    title: 'Search by meaning: results',
    arrange: (page) => withMeaning(page),
    act: async (page) => {
      await byId(page, 'search-input').fill('headaches')
      await byId(page, 'search-meaning-hit').first().waitFor()
      await byId(page, 'search-meaning-waiting').waitFor({ state: 'detached' })
    },
  },
  {
    id: 'search-meaning-waiting',
    area: 'search',
    route: '/search',
    title: 'Search by meaning: still looking',
    arrange: (page) => withMeaning(page, 'silent'),
    act: async (page) => {
      await byId(page, 'search-input').fill('headache')
      await shown(page, 'search-meaning-waiting')
    },
  },
  {
    id: 'search-ask',
    area: 'search',
    route: '/search',
    title: 'Ask: a cited answer',
    act: async (page) => {
      await byId(page, 'search-ai-toggle').click()
      await shown(page, 'search-turn')
    },
  },
  {
    id: 'search-no-ai',
    area: 'search',
    route: '/search',
    title: 'Search with no AI endpoint',
    context: 'empty',
    act: (page) => shown(page, 'search-ai-hint'),
  },
  {
    id: 'search-no-matches',
    area: 'search',
    route: '/search',
    title: 'Search: no matches',
    act: async (page) => {
      await byId(page, 'search-input').fill('zzyzx')
      await shown(page, 'search-empty')
    },
  },
  {
    id: 'search-ask-failed',
    area: 'search',
    route: '/search',
    title: 'Ask: the endpoint fails',
    arrange: (page) => intercept(page, isCompletion, answer(503)),
    expected: [/^503 POST \S+\/chat\/completions$/],
    act: async (page) => {
      await askAQuestion(page)
      await shown(page, 'search-ask-error')
    },
  },
  {
    id: 'search-ask-waiting',
    area: 'search',
    route: '/search',
    title: 'Ask: waiting for the endpoint',
    arrange: (page) => hold(page, isCompletion),
    expected: [/^POST \S+\/chat\/completions \(/],
    act: async (page) => {
      await askAQuestion(page)
      await shown(page, 'search-waiting')
    },
  },

  // --- patterns ---
  { id: 'correlate', area: 'patterns', route: '/correlate', title: 'Patterns' },
  {
    id: 'correlate-empty',
    area: 'patterns',
    route: '/correlate',
    title: 'Patterns, not enough data',
    context: 'empty',
    act: (page) => shown(page, 'correlate-empty'),
  },
  {
    id: 'correlate-flare',
    area: 'patterns',
    route: '/correlate',
    title: 'Patterns: a flare and what came before it',
    act: async (page) => {
      // The severity-7 headache, the flare the seed backdated food before.
      await page.getByTestId('symptom-dot').and(page.getByLabel(/severity 7\//)).first().click()
      await shown(page, 'flare-panel')
    },
  },

  // --- one measure over time ---
  {
    id: 'measure',
    area: 'measure',
    route: '/measure/bp',
    title: 'Measure: blood pressure',
    act: (page) => shown(page, 'measure-chart'),
  },
  {
    id: 'measure-reading',
    area: 'measure',
    route: '/measure/bp',
    title: 'Measure: one reading, as stored',
    act: async (page) => {
      await byId(page, 'measure-reading-toggle').click()
      await shown(page, 'measure-reading-detail')
    },
  },
  {
    id: 'measure-mixed-units',
    area: 'measure',
    route: '/measure/glucose',
    title: 'Measure: mixed units, and one nothing converts',
    context: 'empty',
    arrange: (page) => storeGlucose(page, 14),
    act: (page) => shown(page, 'measure-chart'),
  },
  {
    id: 'measure-target',
    area: 'measure',
    route: '/measure/glucose',
    title: 'Measure: a target, and readings outside it',
    context: 'empty',
    arrange: async (page) => both(await storeGlucose(page, 13), await storeTargets(page, { glucose: { low: '80', high: '130', unit: 'mg/dL' } })),
    act: (page) => shown(page, 'measure-band'),
  },
  {
    id: 'measure-target-fasting',
    area: 'measure',
    route: '/measure/glucose',
    title: 'Measure: fasting readings only, with their target',
    context: 'empty',
    arrange: async (page) =>
      both(await storeGlucose(page, 13, true), await storeTargets(page, { 'glucose#fasting': { low: '80', high: '130', unit: 'mg/dL' } })),
    act: async (page) => {
      await byId(page, 'measure-context-fasting').click()
      await shown(page, 'measure-band')
    },
  },
  {
    id: 'measure-target-bp',
    area: 'measure',
    route: '/measure/bp',
    title: 'Measure: a target for each half of a blood pressure',
    arrange: (page) =>
      storeTargets(page, {
        'bp#systolic': { high: '129', unit: 'mm[Hg]' },
        'bp#diastolic': { high: '79', unit: 'mm[Hg]' },
      }),
    // A lone limit is a flat line, which Playwright calls invisible.
    act: (page) => byId(page, 'measure-band').waitFor({ state: 'attached' }),
  },
  {
    id: 'target-sheet',
    area: 'measure',
    route: '/measure/glucose',
    title: 'Set a target, filled in from a starting point',
    context: 'empty',
    arrange: (page) => storeGlucose(page, 13),
    act: async (page) => {
      await byId(page, 'measure-target-edit').click()
      await shown(page, 'target-suggested')
    },
  },
  {
    id: 'target-sheet-error',
    area: 'measure',
    route: '/measure/bp',
    title: 'Change a target: limits the wrong way round',
    arrange: (page) => storeTargets(page, { 'bp#systolic': { high: '129', unit: 'mm[Hg]' } }),
    act: async (page) => {
      await byId(page, 'measure-target-edit').click()
      await byId(page, 'target-low-systolic').fill('140')
      await byId(page, 'target-save').click()
      await shown(page, 'target-error')
    },
  },
  {
    id: 'home-target',
    area: 'home',
    route: '/',
    title: 'Today: a watched reading is outside its target',
    context: 'empty',
    arrange: async (page) => {
      const glucose = await storeGlucose(page, 13)
      const target = await storeTargets(page, { glucose: { high: '100', unit: 'mg/dL' } })
      return both(await storeWatched(page, ['glucose']), both(target, glucose))
    },
    act: (page) => shown(page, 'today-flag-glucose'),
  },
  {
    id: 'measure-single',
    area: 'measure',
    route: '/measure/glucose',
    title: 'Measure: one reading only',
    context: 'empty',
    arrange: (page) => storeGlucose(page, 1),
    act: (page) => shown(page, 'measure-single'),
  },
  {
    id: 'measure-empty',
    area: 'measure',
    route: '/measure/weight',
    title: 'Measure: no readings',
    context: 'empty',
    act: (page) => shown(page, 'measure-empty'),
  },

  // --- inbox and import ---
  { id: 'proposals', area: 'proposals', route: '/proposals', title: 'Proposal inbox' },
  {
    id: 'proposals-empty',
    area: 'proposals',
    route: '/proposals',
    title: 'Proposal inbox, nothing waiting',
    context: 'empty',
    act: (page) => shown(page, 'proposals-empty'),
  },
  { id: 'import', area: 'import', route: '/import', title: 'Import' },
  {
    id: 'import-review',
    area: 'import',
    route: '/import',
    title: 'Import: review before commit',
    note: 'The fixtures are already imported, so this shows them as duplicates.',
    act: async (page) => {
      await byId(page, 'import-file-input').setInputFiles([
        '../fixtures/xdm/minimal-xdm.zip',
        '../fixtures/fhir/bundle-minimal.json',
      ])
      await shown(page, 'import-totals')
    },
  },
  {
    id: 'import-unreadable',
    area: 'import',
    route: '/import',
    title: 'Import: a file that cannot be read',
    act: async (page) => {
      await byId(page, 'import-file-input').setInputFiles(NOT_A_RECORD)
      await shown(page, 'import-error')
    },
  },

  // --- settings ---
  { id: 'settings', area: 'settings', route: '/settings', title: 'Settings' },
  { id: 'settings-appearance', area: 'settings', route: '/settings/appearance', title: 'Appearance' },
  {
    id: 'settings-appearance-hidden',
    area: 'settings',
    route: '/settings/appearance',
    title: 'Appearance, a destination hidden',
    arrange: async (page) => {
      await navChoices(page, { hidden: ['patterns'] })
      return () => navChoices(page, {})
    },
    act: (page) => shown(page, 'nav-hidden-patterns'),
  },
  {
    id: 'settings-reminders',
    area: 'settings',
    route: '/settings/reminders',
    title: 'Reminders',
    arrange: storeReminders,
    act: (page) => shown(page, 'reminders-list'),
  },
  {
    id: 'settings-reminders-empty',
    area: 'settings',
    route: '/settings/reminders',
    title: 'Reminders: none yet',
    context: 'empty',
    act: (page) => shown(page, 'reminders-empty'),
  },
  {
    id: 'settings-reminders-edit',
    area: 'settings',
    route: '/settings/reminders',
    title: 'Reminders: changing one',
    arrange: storeReminders,
    act: async (page) => {
      await page.getByTestId('reminder-row').first().click()
      await byId(page, 'reminder-repeat').selectOption('weekdays')
    },
  },
  {
    id: 'settings-reminders-error',
    area: 'settings',
    route: '/settings/reminders',
    title: 'Reminders: no day chosen',
    full: false,
    act: async (page) => {
      await byId(page, 'reminder-add').click()
      await byId(page, 'reminder-repeat').selectOption('weekdays')
      for (const day of [1, 2, 3, 4, 5]) await byId(page, `reminder-day-${day}`).click()
      await byId(page, 'reminder-save').click()
      await shown(page, 'reminder-error')
    },
  },
  { id: 'settings-security', area: 'settings', route: '/settings/security', title: 'Security' },
  { id: 'settings-sync', area: 'settings', route: '/settings/sync', title: 'Sync & devices' },
  {
    id: 'settings-add-device',
    area: 'settings',
    route: '/settings/sync',
    title: 'Add a device: unlock again',
    act: async (page) => {
      await byId(page, 'add-device').click()
      await shown(page, 'add-device-passphrase')
    },
  },
  {
    id: 'settings-add-device-wrong',
    area: 'settings',
    route: '/settings/sync',
    title: 'Add a device: wrong passphrase',
    act: async (page) => {
      await byId(page, 'add-device').click()
      await byId(page, 'add-device-passphrase').fill('not the passphrase')
      await byId(page, 'add-device-show').click()
      await shown(page, 'add-device-error')
    },
  },
  {
    id: 'settings-add-device-code',
    area: 'settings',
    route: '/settings/sync',
    title: 'Add a device: the QR and its one-time code',
    note: 'A fresh code each run, for a synthetic identity.',
    act: async (page) => {
      await byId(page, 'add-device').click()
      await byId(page, 'add-device-passphrase').fill(PASSPHRASE)
      await byId(page, 'add-device-show').click()
      await shown(page, 'add-device-qr')
    },
  },
  {
    id: 'settings-sync-connect',
    area: 'settings',
    route: '/settings/sync',
    title: 'Sync & devices, no relay',
    context: 'empty',
    act: (page) => shown(page, 'relay-connect'),
  },
  {
    id: 'settings-sync-connect-failed',
    area: 'settings',
    route: '/settings/sync',
    title: 'Sync & devices: the relay cannot be reached to connect',
    context: 'empty',
    arrange: (page) => intercept(page, (url) => url.pathname === '/v0/info', abort),
    expected: [/^GET \S+\/v0\/info \(/],
    act: async (page) => {
      await byId(page, 'relay-url').fill('https://relay.example.com')
      await byId(page, 'relay-connect').click()
      await shown(page, 'relay-error')
    },
  },
  {
    id: 'settings-sync-unreachable',
    area: 'settings',
    route: '/settings/sync',
    title: 'Sync & devices: relay unreachable',
    arrange: (page) => breakRelay(page, abort),
    expected: [/^[A-Z]+ \S+\/v0\/\S+ \(/],
    act: async (page) => {
      await syncNow(page)
      await readsStatus(page, 'Unreachable')
    },
  },
  {
    id: 'settings-sync-error',
    area: 'settings',
    route: '/settings/sync',
    title: 'Sync & devices: relay answers with an error',
    arrange: (page) => breakRelay(page, answer(500)),
    expected: [/^500 [A-Z]+ \S+\/v0\//],
    act: async (page) => {
      await syncNow(page)
      await readsStatus(page, 'Sync is failing')
    },
  },
  {
    id: 'settings-sync-offline',
    area: 'settings',
    route: '/settings/sync',
    title: 'Sync & devices: this device is offline',
    arrange: async (page) => async () => {
      await page.context().setOffline(false)
      await resync(page)
    },
    expected: [/^[A-Z]+ \S+\/v0\/\S+ \(net::ERR_(INTERNET_DISCONNECTED|NETWORK_CHANGED)\)$/],
    act: async (page) => {
      // Here rather than in arrange: the dev server is unreachable too.
      await page.context().setOffline(true)
      await readsStatus(page, 'Offline')
    },
  },
  { id: 'settings-notifications', area: 'settings', route: '/settings/notifications', title: 'Notifications' },
  { id: 'settings-ai', area: 'settings', route: '/settings/ai', title: 'AI' },
  {
    id: 'settings-ai-images',
    area: 'settings',
    route: '/settings/ai',
    title: 'AI: a vision model, page images allowed',
    arrange: (page) => visionModel(page, { allowed: true }),
    act: (page) => page.locator('[data-testid="image-consent-toggle"][aria-checked="true"]').waitFor(),
  },
  {
    id: 'settings-ai-none',
    area: 'settings',
    route: '/settings/ai',
    title: 'AI, no endpoint',
    context: 'empty',
    act: (page) => shown(page, 'vision-needs-endpoint'),
  },
  {
    id: 'settings-ai-meaning-on',
    area: 'settings',
    route: '/settings/ai',
    title: 'AI: search by meaning is on',
    arrange: (page) => withMeaning(page),
    act: (page) => page.getByTestId('meaning-toggle').filter({ hasText: 'Turn off' }).waitFor(),
  },
  {
    id: 'settings-ai-meaning-downloading',
    area: 'settings',
    route: '/settings/ai',
    title: 'AI: downloading the meaning model',
    arrange: (page) => hold(page, isModelFile),
    expected: [/^GET \S+\/meaning\/model\.onnx \(/],
    act: async (page) => {
      await byId(page, 'meaning-toggle').click()
      await shown(page, 'meaning-progress')
    },
  },
  {
    id: 'settings-ai-meaning-failed',
    area: 'settings',
    route: '/settings/ai',
    title: 'AI: the meaning model could not be downloaded',
    arrange: (page) => intercept(page, isModelFile, answer(503)),
    expected: [/^503 GET \S+\/meaning\/model\.onnx$/],
    act: async (page) => {
      await byId(page, 'meaning-toggle').click()
      await shown(page, 'meaning-error')
    },
  },
  {
    id: 'settings-ai-meaning-stale',
    area: 'settings',
    route: '/settings/ai',
    title: 'AI: the meaning model needs an update',
    arrange: async (page) => {
      const set = (value: string | null) =>
        page.evaluate(
          async ({ path, value }) => {
            const { put, del } = await import(path)
            await (value ? put('prefs', value, 'meaning-model') : del('prefs', 'meaning-model'))
          },
          { path: '/src/lib/db.ts', value },
        )
      await set('an-earlier-revision')
      return () => set(null)
    },
    act: (page) => page.getByTestId('meaning-toggle').filter({ hasText: 'Update' }).waitFor(),
  },
  { id: 'settings-data', area: 'settings', route: '/settings/data', title: 'Data' },
  { id: 'settings-about', area: 'settings', route: '/settings/about', title: 'About' },

  // --- sharing ---
  { id: 'share', area: 'share', route: '/share', title: 'Sharing hub', note: 'With a pending invite (Casey).' },
  { id: 'share-people', area: 'share', route: '/share/people', title: 'Your people' },
  {
    id: 'share-people-no-relay',
    area: 'share',
    route: '/share/people',
    title: 'Your people, no relay',
    context: 'empty',
    act: (page) => shown(page, 'share-needs-relay'),
  },
  {
    id: 'share-people-bad-code',
    area: 'share',
    route: '/share/people',
    title: 'Your people: a malformed code',
    full: false,
    act: async (page) => {
      await byId(page, 'add-someone').click()
      await byId(page, 'enroll-paste').fill('svastha1:not-a-real-code')
      await shown(page, 'enroll-parse-error')
    },
  },
  {
    id: 'share-people-empty',
    area: 'share',
    route: '/share/people',
    title: 'Your people: nobody yet',
    context: 'empty',
    arrange: async (page) => {
      const setRelay = (url: string | null) =>
        page.evaluate(async ([module, url]) => {
          const { put, del } = await import(module!)
          await (url ? put('prefs', url, 'relayUrl') : del('prefs', 'relayUrl'))
        }, ['/src/lib/db.ts', url])
      const undo = await intercept(
        page,
        (url) => url.pathname === '/v0/grants',
        (route) => route.fulfill({ status: 200, headers: CORS, json: { grantees: [] } }),
      )
      await setRelay('http://relay.invalid')
      return async () => {
        await setRelay(null)
        await undo()
      }
    },
    act: (page) => shown(page, 'no-people'),
  },
  {
    id: 'share-people-add',
    area: 'share',
    route: '/share/people',
    title: 'Your people: add someone',
    full: false,
    act: async (page) => {
      await byId(page, 'add-someone').click()
      await shown(page, 'my-qr')
    },
  },
  {
    id: 'share-role-choose',
    area: 'share',
    route: '/share/people',
    title: 'Share with someone new: role and categories',
    act: async (page) => {
      await byId(page, 'add-someone').click()
      await byId(page, 'enroll-paste').fill(`svastha1:${'ab12'.repeat(16)}:${'cd34'.repeat(16)}:Devi`)
      await shown(page, 'role-effect')
    },
  },
  {
    id: 'share-role-contributor',
    area: 'share',
    route: '/share/people',
    title: 'Share with someone new as a contributor',
    act: async (page) => {
      await byId(page, 'add-someone').click()
      await byId(page, 'enroll-paste').fill(`svastha1:${'ab12'.repeat(16)}:${'cd34'.repeat(16)}:Devi`)
      await byId(page, 'role-contributor').click()
      await shown(page, 'role-effect')
    },
  },
  {
    id: 'share-role-co-manager',
    area: 'share',
    route: '/share/people',
    title: 'Share with someone new as a co-manager',
    act: async (page) => {
      await byId(page, 'add-someone').click()
      await byId(page, 'enroll-paste').fill(`svastha1:${'ab12'.repeat(16)}:${'cd34'.repeat(16)}:Devi`)
      await byId(page, 'role-co_manager').click()
      await shown(page, 'role-co-note')
    },
  },
  {
    id: 'share-role-unsupported',
    area: 'share',
    route: '/share/people',
    title: 'Share with someone new: the relay cannot hold a co-manager',
    arrange: (page) =>
      intercept(page, (url) => url.pathname === '/v0/info', (route) =>
        route.fulfill({ contentType: 'application/json', headers: CORS, body: '{"features":[]}' }),
      ),
    act: async (page) => {
      await byId(page, 'add-someone').click()
      await byId(page, 'enroll-paste').fill(`svastha1:${'ab12'.repeat(16)}:${'cd34'.repeat(16)}:Devi`)
      await shown(page, 'role-unsupported')
    },
  },
  {
    id: 'share-role-change',
    area: 'share',
    route: '/share/people',
    title: 'Change what someone can see',
    act: async (page) => {
      await page.locator('[data-testid^="grant-change-"]').first().click()
      await shown(page, 'role-save')
    },
  },
  {
    id: 'share-role-revoke',
    area: 'share',
    route: '/share/people',
    title: 'Revoke: confirm',
    full: false,
    act: async (page) => {
      await page.locator('[data-testid^="grant-change-"]').first().click()
      await page.locator('[data-testid^="grant-revoke-"]').first().click()
      await shown(page, 'rotate-confirm')
    },
  },
  { id: 'share-doctor', area: 'share', route: '/share/doctor', title: 'Doctor links', note: 'With a live link and a revoked one.' },
  {
    id: 'share-doctor-empty',
    area: 'share',
    route: '/share/doctor',
    title: 'Doctor links, none and no relay',
    context: 'empty',
    act: async (page) => {
      await shown(page, 'doctor-empty')
      await shown(page, 'share-needs-relay')
    },
  },
  {
    id: 'share-doctor-unchecked',
    area: 'share',
    route: '/share/doctor',
    title: 'Doctor links: other devices could not be checked',
    arrange: (page) => intercept(page, (url) => url.pathname === '/v0/shares', abort),
    expected: [/^GET \S+\/v0\/shares \(/],
    act: (page) => shown(page, 'cross-device-unavailable'),
  },
  {
    id: 'doctor-share-preview',
    area: 'share',
    route: '/share/doctor',
    title: 'New doctor link: preview what they see',
    full: false,
    act: async (page) => {
      await byId(page, 'new-doctor-link').click()
      await byId(page, 'share-preview-toggle').click()
      await shown(page, 'share-preview')
      await byId(page, 'share-preview').scrollIntoViewIfNeeded()
    },
  },
  {
    id: 'doctor-share-created',
    area: 'share',
    route: '/share/doctor',
    title: 'New doctor link: created',
    note: 'Each shot mints a real link, so Doctor links grows on every run.',
    full: false,
    act: async (page) => {
      await byId(page, 'new-doctor-link').click()
      await byId(page, 'share-create').click()
      await shown(page, 'share-link')
    },
  },

  {
    id: 'share-doctor-live-trouble',
    area: 'share',
    route: '/share/doctor',
    title: 'Doctor links: a live link too large to update',
    // Fails the update itself, which the next sync would retry, so the record
    // the app keeps of it is set instead.
    arrange: async (page) => {
      const set = (problem: string | undefined) =>
        page.evaluate(
          async ({ problem, modules }) => {
            const { liveLinksChanged } = await import(modules.live)
            const { mutate } = await import(modules.db)
            await mutate('prefs', 'liveLinkStates', (all: Record<string, object>) =>
              Object.fromEntries(Object.entries(all).map(([id, s]) => [id, { ...s, problem }])),
            )
            liveLinksChanged.update((n: number) => n + 1)
          },
          { problem, modules: { live: '/src/lib/liveShare.ts', db: '/src/lib/db.ts' } },
        )
      await set('too-large')
      return () => set(undefined)
    },
    act: (page) => shown(page, 'live-link-trouble'),
  },
  {
    id: 'share-doctor-live-revoke',
    area: 'share',
    route: '/share/doctor',
    title: 'Doctor links: revoke a live link?',
    full: false,
    act: async (page) => {
      await byId(page, 'live-link-revoke').click()
      await shown(page, 'live-revoke-confirm')
    },
  },
  {
    id: 'doctor-share-live',
    area: 'share',
    route: '/share/doctor',
    title: 'New doctor link: kept current',
    full: false,
    act: async (page) => {
      await byId(page, 'new-doctor-link').click()
      await byId(page, 'share-keep-current').click()
      await shown(page, 'share-live-ends')
    },
  },
  {
    id: 'doctor-share-live-preview',
    area: 'share',
    route: '/share/doctor',
    title: 'New live link: preview what they see',
    full: false,
    act: async (page) => {
      await byId(page, 'new-doctor-link').click()
      await byId(page, 'share-keep-current').click()
      await byId(page, 'share-preview-toggle').click()
      await shown(page, 'share-preview')
      await byId(page, 'share-preview').scrollIntoViewIfNeeded()
    },
  },
  {
    id: 'doctor-share-live-created',
    area: 'share',
    route: '/share/doctor',
    title: 'New live link: created',
    note: 'Each shot mints a real link, so Doctor links grows on every run.',
    full: false,
    act: async (page) => {
      await byId(page, 'new-doctor-link').click()
      await byId(page, 'share-keep-current').click()
      await byId(page, 'share-create').click()
      await shown(page, 'share-live-ready')
    },
  },
  {
    id: 'doctor-share-live-unavailable',
    area: 'share',
    route: '/share/doctor',
    title: 'New doctor link: the relay cannot keep one current',
    full: false,
    arrange: (page) =>
      intercept(
        page,
        (url) => url.pathname === '/v0/info',
        async (route) => {
          const body = await (await route.fetch()).json()
          await route.fulfill({ json: { ...body, features: [] } })
        },
      ),
    act: async (page) => {
      await byId(page, 'new-doctor-link').click()
      await byId(page, 'share-keep-current-note').filter({ hasText: 'needs an update' }).waitFor()
    },
  },

  // --- a shared record, read-only ---
  { id: 'person', area: 'person', route: '/person/{ed}', title: "Bailey's Today" },
  { id: 'person-contributor', area: 'person', route: '/person/{takes}', title: "Devi's Today, who takes suggestions" },
  {
    id: 'person-suggestions',
    area: 'person',
    route: '/person/{takes}/suggestions',
    title: 'What you suggested to Devi',
    act: (page) => shown(page, 'suggestions-decided'),
  },
  {
    id: 'person-suggest-sheet',
    area: 'person',
    route: '/person/{takes}',
    title: 'What you can suggest to Devi',
    act: async (page) => {
      await byId(page, 'person-suggest').click()
      await shown(page, 'log-vitals')
    },
  },
  { id: 'person-suggest', area: 'person', route: '/person/{takes}/log/vitals', title: 'Suggest a reading to Devi' },
  { id: 'person-suggest-med', area: 'person', route: '/person/{takes}/log/med', title: 'Suggest a dose to Devi' },
  { id: 'person-suggest-result', area: 'person', route: '/person/{takes}/log/result', title: 'Suggest a result to Devi' },
  {
    id: 'person-suggest-sent',
    area: 'person',
    route: '/person/{takes}/log/symptom',
    title: 'Suggestion sent',
    note: 'Each shot sends a real one, so Your suggestions grows on every run.',
    act: async (page) => {
      await byId(page, 'symptom-nausea').click()
      await byId(page, 'save').click()
      await shown(page, 'suggestion-sent')
    },
  },
  {
    id: 'person-suggest-refused',
    area: 'person',
    route: '/person/{takes}/log/cycle',
    title: 'A kind Devi does not take suggestions in',
    act: (page) => shown(page, 'log-refused'),
  },
  { id: 'person-managed', area: 'person', route: '/person/{manages}', title: "Esme's Today, co-managed" },
  {
    id: 'person-log-sheet',
    area: 'person',
    route: '/person/{manages}',
    title: 'What you can log for Esme',
    act: async (page) => {
      await byId(page, 'person-log').click()
      await shown(page, 'log-vitals')
    },
  },
  { id: 'person-log', area: 'person', route: '/person/{manages}/log/vitals', title: 'Log a reading for Esme' },
  { id: 'person-log-result', area: 'person', route: '/person/{manages}/log/result', title: 'Log a result for Esme' },
  { id: 'person-log-paper', area: 'person', route: '/person/{manages}/log/paper', title: 'Add a document for Esme' },
  {
    id: 'person-log-waiting',
    area: 'person',
    route: '/person/{manages}/log/symptom',
    title: 'Logged for Esme with the relay out of reach',
    note: 'The entry is sent once the route is lifted, so each shot adds one.',
    arrange: (page) => intercept(page, (url) => url.pathname.includes('/co-'), abort),
    expected: [/^PUT \S+\/co-/],
    act: async (page, { vars }) => {
      await byId(page, 'symptom-nausea').click()
      await byId(page, 'save').click()
      await shown(page, 'spine-entry')
      await page.evaluate((ed) => (window.location.hash = `#/person/${ed}`), vars.manages)
      await shown(page, 'person-waiting')
    },
  },
  {
    id: 'person-log-refused',
    area: 'person',
    route: '/person/{manages}/log/cycle',
    title: 'A kind Esme does not let you log',
    act: (page) => shown(page, 'log-refused'),
  },
  { id: 'person-measure', area: 'person', route: '/person/{manages}/measure/bp', title: "Esme's blood pressure over time" },
  {
    id: 'person-measure-refused',
    area: 'person',
    route: '/person/{ed}/measure/bp',
    title: 'A measure page in a record you only read',
    act: (page) => shown(page, 'measure-refused'),
  },
  { id: 'person-reminders', area: 'person', route: '/person/{manages}/reminders', title: "Esme's reminders" },
  {
    id: 'person-reminders-refused',
    area: 'person',
    route: '/person/{ed}/reminders',
    title: 'Reminders in a record you only read',
    act: (page) => shown(page, 'reminders-refused'),
  },
  { id: 'person-managed-timeline', area: 'person', route: '/person/{manages}/timeline', title: "Esme's timeline, co-managed" },
  { id: 'person-managed-summary', area: 'person', route: '/person/{manages}/summary', title: "Esme's summary, co-managed" },
  { id: 'person-timeline', area: 'person', route: '/person/{ed}/timeline', title: "Bailey's timeline" },
  { id: 'person-summary', area: 'person', route: '/person/{ed}/summary', title: "Bailey's summary" },

  // --- records held for someone else ---
  { id: 'records-add', area: 'records', route: '/records/add', title: 'Add a record you hold', context: 'empty' },
  {
    id: 'records-add-restore',
    area: 'records',
    route: '/records/add',
    title: 'Add a record you hold: from a seed phrase, refused',
    context: 'empty',
    act: async (page) => {
      await byId(page, 'add-record-restore').click()
      await byId(page, 'add-record-name').fill('Ira')
      await byId(page, 'add-record-phrase').fill('not a seed phrase')
      await byId(page, 'add-record-submit').click()
      await shown(page, 'add-record-error')
    },
  },
  {
    id: 'records-add-words',
    area: 'records',
    route: '/records/add',
    title: 'Add a record you hold: their new seed phrase',
    context: 'empty',
    act: async (page) => {
      await byId(page, 'add-record-name').fill('Ira')
      await byId(page, 'add-record-submit').click()
      await shown(page, 'mnemonic-word-1')
    },
  },
  { id: 'records-held', area: 'records', route: '/', title: "Ira's Today, a record you hold", context: 'held' },
  {
    id: 'records-handover',
    area: 'records',
    route: '/records/handover',
    title: "Hand over Ira's record",
    context: 'held',
  },
  {
    id: 'records-handover-code',
    area: 'records',
    route: '/records/handover',
    title: "Hand over Ira's record: their code",
    context: 'held',
    act: async (page) => {
      await byId(page, 'handover-start').click()
      await byId(page, 'handover-code').fill(`svastha1:${'ab12'.repeat(16)}:${'cd34'.repeat(16)}:Ira`)
      await shown(page, 'handover-to')
    },
  },
  {
    id: 'records-handover-made',
    area: 'records',
    route: '/records/handover',
    title: "Hand over Ira's record: the file is made",
    context: 'held',
    act: async (page) => {
      await byId(page, 'handover-start').click()
      // A real key: sealing to one that is not on the curve fails.
      const code = await page.evaluate(async (module) => {
        const who = (await import(module)).WasmIdentity.generate()
        return `svastha1:${who.ed25519_public_hex}:${who.x25519_public_hex}:Ira`
      }, '/src/lib/svastha.ts')
      await byId(page, 'handover-code').fill(code)
      await byId(page, 'handover-make').click()
      await shown(page, 'handover-made')
    },
  },
  {
    id: 'records-remove',
    area: 'records',
    route: '/records/remove',
    title: "Remove Ira's record from this device",
    context: 'held',
    act: (page) => byId(page, 'remove-confirm').fill('REMOVE'),
  },
  { id: 'records-remove-only', area: 'records', route: '/records/remove', title: 'Remove: the only record', context: 'empty' },
  {
    id: 'records-takeover',
    area: 'records',
    route: '/settings/data',
    title: 'Take over a record: your code',
    context: 'held',
    act: async (page) => {
      await byId(page, 'takeover-show-code').click()
      await byId(page, 'takeover-code').scrollIntoViewIfNeeded()
    },
  },
  {
    id: 'records-takeover-offer',
    area: 'records',
    route: '/settings/data',
    title: 'Take over a record: confirm who it is from',
    context: 'held',
    full: false,
    act: async (page) => {
      // Made for the record that is open, so that it opens.
      await page.evaluate(async ([sessions, handovers]) => {
        const { identity } = (await import(sessions!)).session
        const { file } = await (await import(handovers!)).buildHandover(identity, identity.x25519_public_hex)
        const picked = new DataTransfer()
        picked.items.add(new File([file], 'handover.json', { type: 'application/json' }))
        const input = document.querySelector<HTMLInputElement>('[data-testid="takeover-input"]')!
        input.files = picked.files
        input.dispatchEvent(new Event('change', { bubbles: true }))
      }, ['/src/lib/session.svelte.ts', '/src/lib/handover.ts'])
      await shown(page, 'takeover-from')
    },
  },
  {
    id: 'records-held-switch',
    area: 'records',
    route: '/',
    title: 'Switch between your record and one you hold',
    context: 'held',
    full: false,
    act: async (page) => {
      await byId(page, 'person-chip').click()
      await shown(page, 'open-record')
    },
  },
  { id: 'records-held-log', area: 'records', route: '/log/vitals', title: "Log in Ira's record", context: 'held' },
  {
    id: 'records-held-unlock',
    area: 'records',
    route: '/',
    title: 'Locked, with several records: start over',
    context: 'held',
    full: false,
    act: async (page) => {
      await page.reload()
      await byId(page, 'forgot-passphrase').click()
      await shown(page, 'wipe-all')
    },
  },

  // --- what a recipient sees, opened cold ---
  {
    id: 'share-recipient',
    area: 'recipient',
    route: '/s/{frag}',
    title: 'Doctor link, opened cold',
    context: 'cold',
    act: (page) => shown(page, 'clinician-summary'),
  },
  {
    id: 'share-recipient-live',
    area: 'recipient',
    route: '/s/{live}',
    title: 'Live doctor link, opened cold',
    context: 'cold',
    act: (page) => shown(page, 'share-watched'),
  },
  {
    id: 'share-recipient-expired',
    area: 'recipient',
    route: FAKE_LINK,
    title: 'Doctor link: expired',
    context: 'cold',
    arrange: (page) => intercept(page, isShare, answer(410)),
    expected: [/^410 GET \S+\/v0\/share\//],
    act: async (page) => {
      await page.locator('[data-testid="share-error"][data-error="expired"]').waitFor()
    },
  },
  {
    id: 'share-recipient-invalid',
    area: 'recipient',
    route: FAKE_LINK,
    title: 'Doctor link: unknown to the relay',
    context: 'cold',
    arrange: (page) => intercept(page, isShare, answer(404)),
    expected: [/^404 GET \S+\/v0\/share\//],
    act: async (page) => {
      await page.locator('[data-testid="share-error"][data-error="invalid"]').waitFor()
    },
  },
  {
    id: 'share-recipient-unreachable',
    area: 'recipient',
    route: FAKE_LINK,
    title: 'Doctor link: relay unreachable',
    context: 'cold',
    arrange: (page) => intercept(page, isShare, abort),
    expected: [/^GET \S+\/v0\/share\/\S+ \(/],
    act: async (page) => {
      await page.locator('[data-testid="share-error"][data-error="network"]').waitFor()
      await shown(page, 'share-retry')
    },
  },
  {
    id: 'share-recipient-loading',
    area: 'recipient',
    route: FAKE_LINK,
    title: 'Doctor link: opening',
    context: 'cold',
    arrange: (page) => hold(page, isShare),
    expected: [/^GET \S+\/v0\/share\/\S+ \(/],
    act: (page) => shown(page, 'share-loading'),
  },
  {
    id: 'share-file-open',
    area: 'recipient',
    route: '/s',
    title: 'Open a share file',
    context: 'cold',
    act: (page) => shown(page, 'file-share-dropzone'),
  },
  {
    id: 'share-file-damaged',
    area: 'recipient',
    route: '/s',
    title: 'Open a share file: damaged',
    context: 'cold',
    act: async (page) => {
      await byId(page, 'file-share-input').setInputFiles(NOT_A_RECORD)
      await shown(page, 'file-share-damaged')
    },
  },

  // --- handwriting ---
  // Last, because saving a transcript leaves it and its proposals in the vault.
  {
    id: 'handwriting-no-model',
    area: 'handwriting',
    route: '/timeline',
    title: 'A page this device could not read, no vision model',
    full: false,
    act: readHandwriting,
  },
  {
    id: 'handwriting-offer',
    area: 'handwriting',
    route: '/timeline',
    title: 'A page this device could not read: the offer',
    full: false,
    arrange: (page) => visionModel(page, {}),
    act: readHandwriting,
  },
  {
    id: 'handwriting-consent',
    area: 'handwriting',
    route: '/timeline',
    title: 'Allowing page images',
    full: false,
    arrange: (page) => visionModel(page, {}),
    act: async (page) => {
      await chooseVision(page)
      await shown(page, 'image-consent')
    },
  },
  {
    id: 'handwriting-waiting',
    area: 'handwriting',
    route: '/timeline',
    title: 'Waiting for the vision model',
    full: false,
    arrange: async (page) => {
      const undo = [await visionModel(page, { allowed: true }), await hold(page, isCompletion)]
      return async () => {
        for (const step of undo.reverse()) await step()
      }
    },
    expected: [/^POST \S+\/chat\/completions \(/],
    act: async (page) => {
      await chooseVision(page)
      await shown(page, 'transcript-reading')
    },
  },
  {
    id: 'handwriting-failed',
    area: 'handwriting',
    route: '/timeline',
    title: 'The vision model failed',
    full: false,
    arrange: async (page) => {
      const undo = [await visionModel(page, { allowed: true }), await intercept(page, isCompletion, answer(503))]
      return async () => {
        for (const step of undo.reverse()) await step()
      }
    },
    expected: [/^503 POST \S+\/chat\/completions$/],
    act: async (page) => {
      await chooseVision(page)
      await shown(page, 'transcript-error')
    },
  },
  {
    id: 'handwriting-review',
    area: 'handwriting',
    route: '/timeline',
    title: 'Checking the transcript beside the page',
    full: false,
    arrange: (page) => visionModel(page, { allowed: true }),
    act: async (page) => {
      await chooseVision(page)
      await shown(page, 'transcript-save')
    },
  },
  {
    id: 'handwriting-saved',
    area: 'handwriting',
    route: '/timeline',
    title: 'Transcript saved',
    full: false,
    arrange: (page) => visionModel(page, { allowed: true }),
    act: saveHandwriting,
  },
  {
    id: 'handwriting-transcript',
    area: 'handwriting',
    route: '/timeline',
    title: 'Reading a saved transcript',
    full: false,
    arrange: (page) => visionModel(page, { allowed: true }),
    act: async (page) => {
      await saveHandwriting(page)
      await byId(page, 'transcript-close').click()
      await byId(page, 'viewer-transcript').click()
      await shown(page, 'transcript-view')
    },
  },
]

/** The concrete hash path for a state, or an error naming the missing var. */
export function resolveRoute(route: string, vars: Record<string, string>): string {
  return route.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = vars[name]
    if (value === undefined) throw new Error(`route ${route} needs {${name}}, which the vault did not provide`)
    return value
  })
}

/** The states a run covers: `only` filters by area, `state` by id substring. */
export function selectStates(filter: { only?: string[]; state?: string }): SweepState[] {
  return STATES.filter(
    (s) =>
      (!filter.only?.length || filter.only.includes(s.area)) &&
      (!filter.state || s.id.includes(filter.state)),
  )
}
