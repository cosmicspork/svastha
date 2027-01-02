// The whole path from a page image to a saved, searchable transcript and its
// drafts, over the real wasm, the real store and the real consent check. Only
// the endpoint and the session are stood in for.
import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ identity: null as unknown, vaultKey: null }))
vi.mock('../session.svelte', () => ({ session }))
vi.mock('../svastha', async () => ({
  ...(await vi.importActual<object>('../../wasm/svastha')),
  initSvastha: async () => {},
}))
const reader = vi.hoisted(() => ({ recognize: vi.fn(async () => [] as unknown[]) }))
vi.mock('../ocr-engine', () => ({ imageOcrEngine: reader }))
vi.mock('../ocr-assets', () => ({ assetsEnabled: async () => true, pageReadingEnabled: async () => true }))

import init, { WasmIdentity, verify_event } from '../../wasm/svastha'
import { readAttachmentPage, unreadAttachmentPages } from '../bulk-read'
import { storeAttachment } from '../attachments'
import { loadHiddenIds } from '../curation'
import { allEvents, logEvent, recentTemplates } from '../events'
import { saveTranscript, transcribeWithVision } from '../handwriting'
import { ImageConsentError, recordImageConsent, revokeImageConsent, saveConfig, saveVisionModel } from '../inference'
import { listProposals, removeProposal } from '../proposals'
import { proposeFromTranscript, readAndPropose, UnreadableAnswerError, UnsurePageError } from '../read-page'
import { searchEvents } from '../search'
import { buildTimeline, hideIds } from '../timeline'
import { transcriptsByPage, withoutReplacedTranscripts } from '../transcripts'
import { del } from '../db'

const ENDPOINT = 'https://ai.example.net/v1'
const AT = '2026-12-21T11:05:00+05:30'
const PAGE = new Uint8Array([1, 2, 3])
const fetchMock = vi.fn()
const reply = (content: string) =>
  fetchMock.mockImplementation(async () => Response.json({ choices: [{ message: { content } }] }))
const sent = () => fetchMock.mock.calls.map(([, init]) => String((init as RequestInit).body))

const finding = (line: number, display: string, quantity: string) => ({
  kind: 'medication_statement',
  source_line: line,
  display,
  system: 'http://www.nlm.nih.gov/research/umls/rxnorm',
  code: '1',
  value_quantity: quantity,
  unit: 'mg',
})
const findings = (...list: object[]) => reply(JSON.stringify({ findings: list }))

beforeAll(async () => {
  const wasm = fileURLToPath(new URL('../../wasm/svastha_bg.wasm', import.meta.url).href)
  await init({ module_or_path: readFileSync(wasm) })
  session.identity = WasmIdentity.generate()
})

let sha = ''
beforeEach(async () => {
  for (const { event } of await allEvents()) await del('events', event.id)
  for (const id of await loadHiddenIds()) await del('curation', `hide:${id}`)
  for (const { id } of await listProposals()) await removeProposal(id)
  sha = (await storeAttachment(PAGE)).sha256
  await logEvent([
    { kind: 'document', effective_at: AT, value: { attachment: { sha256: sha, mime: 'image/jpeg', size: 3 } } },
    { kind: 'document', effective_at: AT, value: { text: 'Prescription' } },
  ])
  await revokeImageConsent()
  await saveConfig(ENDPOINT, 'text-1')
  await saveVisionModel('vision-1')
  fetchMock.mockReset()
  reader.recognize.mockReset()
  reader.recognize.mockResolvedValue([])
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

const save = (lines: string[]) =>
  saveTranscript({ sha256: sha, effectiveAt: AT, lines, method: 'vision', model: 'vision-1' })
const current = async () => transcriptsByPage(await allEvents(), await loadHiddenIds()).get(sha)
const search = async (query: string) =>
  searchEvents(withoutReplacedTranscripts(await allEvents(), await loadHiddenIds()), query).hits

describe('a page the reader on this device cannot read', () => {
  const unsure = [
    { index: 1, text: 'Veo Metformin soo wg', y: 0, words: [{ text: 'Veo Metformin soo wg', x0: 0, x1: 9, y0: 0, y1: 1, conf: 0.52 }] },
  ]

  it("answers that it couldn't be read and sends nothing, even with every consent given", async () => {
    await recordImageConsent(ENDPOINT)
    for (const found of [[], unsure]) {
      reader.recognize.mockResolvedValue(found)
      const err = await readAndPropose(sha, PAGE, 'image/jpeg').catch((e: unknown) => e)
      expect(err).toBeInstanceOf(UnsurePageError)
      expect((err as Error).message).toMatch(/^Couldn't read this page\./)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('hands over what it did find, for the owner to correct', async () => {
    reader.recognize.mockResolvedValue(unsure)
    const err = await readAndPropose(sha, PAGE, 'image/jpeg').catch((e: unknown) => e)
    expect((err as UnsurePageError).found).toEqual(['Veo Metformin soo wg'])
  })

  it('is never sent as an image by reading several pages at once', async () => {
    await recordImageConsent(ENDPOINT)
    const [page] = await unreadAttachmentPages()
    await expect(readAttachmentPage(page)).rejects.toBeInstanceOf(UnsurePageError)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('transcribeWithVision', () => {
  it('sends nothing until page images are allowed', async () => {
    await expect(transcribeWithVision(PAGE, 'image/jpeg')).rejects.toBeInstanceOf(ImageConsentError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends nothing without a vision model', async () => {
    await recordImageConsent(ENDPOINT)
    await saveVisionModel('')
    await expect(transcribeWithVision(PAGE, 'image/jpeg')).rejects.toThrow(/No vision model/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns numbered lines, with a guess at an unread word taken out', async () => {
    await recordImageConsent(ENDPOINT)
    reply('[1] Tab Metformin 500 mg\n[2] Tab [illegible: Amlodipine?] 5 mg')
    expect(await transcribeWithVision(PAGE, 'image/jpeg')).toEqual({
      lines: ['Tab Metformin 500 mg', "Tab [can't read] 5 mg"],
      model: 'vision-1',
    })
  })

  it('refuses a reply that is not a transcript', async () => {
    await recordImageConsent(ENDPOINT)
    reply("I'm sorry, I can't help with medical documents.")
    await expect(transcribeWithVision(PAGE, 'image/jpeg')).rejects.toBeInstanceOf(UnreadableAnswerError)
  })
})

describe('a saved transcript', () => {
  it('is found by search, on the line that matched', async () => {
    await save(['Mrs Meera Kulkarni', 'Tab Telmisartan 40 mg'])
    const hits = await search('telmisartan')
    expect(hits.map((h) => h.label)).toEqual(['Tab Telmisartan 40 mg'])
  })

  it('names the method and the model, under a signature that verifies', async () => {
    await save(['Tab Telmisartan 40 mg'])
    const [hit] = await search('telmisartan')
    expect(hit.event.event.provenance).toEqual({ source: 'transcript', source_doc: sha })
    expect(hit.event.event.proposed).toMatchObject({ method: 'vision', model: 'vision-1', source_blob: sha })
    expect(verify_event(JSON.stringify(hit.event))).toBe(true)
  })

  it('replaces the one before it, and a return to the first wording brings it back', async () => {
    await save(['Tab Telmisartan 40 mg'])
    await save(['Tab Telmisartan 80 mg'])
    expect((await current())?.lines).toEqual(['Tab Telmisartan 80 mg'])
    expect(await search('40')).toEqual([])

    await save(['Tab Telmisartan 40 mg'])
    expect((await current())?.lines).toEqual(['Tab Telmisartan 40 mg'])
    expect(await search('80')).toEqual([])
  })

  it('never overwrites the caption that says the same thing', async () => {
    await expect(save(['Prescription'])).rejects.toThrow(/already has an entry/)
    const texts = (await allEvents()).filter(({ event }) => event.value && 'text' in event.value)
    expect(texts.map(({ event }) => event.provenance.source)).toEqual(['self'])
  })

  it('leaves the document its caption, its tags and its place on the timeline', async () => {
    const before = buildTimeline(await allEvents(), 'all')[0].entries[0]
    // Enough different texts that some of them sort ahead of the page's own id.
    for (let i = 0; i < 12; i++) await save([`Tab Telmisartan ${i} mg`])
    const entries = buildTimeline(await allEvents(), 'all').flatMap((day) => day.entries)
    expect(entries).toHaveLength(1)
    expect(entries[0].label).toBe('Prescription')
    expect(entries[0].eventIds[0]).toBe(before.eventIds[0])
  })

  // A correction hides the transcript it replaces, and a row hides with any of
  // its events.
  it('leaves the document showing when its transcript is corrected', async () => {
    await save(['Tab Telmisartan 40 mg'])
    await save(['Tab Telmisartan 80 mg'])
    const hidden = await loadHiddenIds()
    expect(hidden.size).toBe(1)
    const [entry] = buildTimeline(await allEvents(), 'all', new Map(), { hidden, labels: new Map() })[0].entries
    expect(entry.hidden).toBe(false)
    expect(entry.label).toBe('Prescription')
  })

  // Showing the row again would otherwise bring back every replaced transcript.
  it('is left alone when the document is hidden and shown again', async () => {
    await save(['Tab Telmisartan 40 mg'])
    const [entry] = buildTimeline(await allEvents(), 'all')[0].entries
    const transcript = transcriptsByPage(await allEvents(), new Set()).get(sha)!
    expect(hideIds(entry)).toHaveLength(2)
    expect(hideIds(entry)).not.toContain(transcript.id)

    const hidden = new Set(hideIds(entry))
    const [after] = buildTimeline(await allEvents(), 'all', new Map(), { hidden, labels: new Map() })[0].entries
    expect(after.hidden).toBe(true)
  })

  it('is not offered as a note to write again', async () => {
    await save(['Tab Telmisartan 40 mg'])
    expect(recentTemplates(await allEvents(), 'note', 5).map((t) => t.value)).not.toContainEqual({
      text: 'Tab Telmisartan 40 mg',
    })
  })

  it('takes its page off the unread list', async () => {
    expect(await unreadAttachmentPages()).toHaveLength(1)
    await save(['Tab Telmisartan 40 mg'])
    expect(await unreadAttachmentPages()).toEqual([])
  })
})

describe('proposeFromTranscript', () => {
  const LINES = ['Tab Metformin 500 mg', "Tab [can't read] 5 mg", 'Tab Telmisartan 40 mg']
  const drafts = async () => (await listProposals()).flatMap((r) => r.drafts)

  it('keeps only what quotes its line, and names how the page was read', async () => {
    findings(finding(1, 'Metformin', '500'), finding(3, 'Telmisartan', '500'), finding(9, 'Aspirin', '75'))
    expect(await proposeFromTranscript(sha, LINES, 'vision')).toMatchObject({ proposed: 1, dropped: 2 })
    expect(await drafts()).toMatchObject([{ method: 'vision', source_blob: sha, event: { code: { display: 'Metformin' } } }])
  })

  // The claims quote line 2 word for word; only withholding it stops them.
  it('makes nothing from a line with an unread part, and does not send it', async () => {
    findings(finding(2, 'Tab', '5'))
    expect(await proposeFromTranscript(sha, LINES, 'vision')).toMatchObject({ proposed: 0, dropped: 1 })
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).not.toContain("can't read")
    expect(sent()[0]).toContain('[3] Tab Telmisartan 40 mg')
  })

  it('sends text only, never the image', async () => {
    findings()
    await proposeFromTranscript(sha, LINES, 'vision')
    expect(sent().join()).not.toContain('image_url')
  })

  it('withdraws drafts when a correction leaves nothing readable, without asking the model', async () => {
    findings(finding(1, 'Metformin', '500'))
    await proposeFromTranscript(sha, LINES, 'vision')
    expect(await drafts()).toHaveLength(1)
    fetchMock.mockClear()
    await proposeFromTranscript(sha, ["[can't read]"], 'vision')
    expect(await drafts()).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
