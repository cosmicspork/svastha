// Reading a captured page on this device and proposing what it says.
//
// The whole path is local except one call: transcribe here, send only the text
// for coding, validate the reply here. Nothing in this module can send a page
// image. That is `handwriting.ts`, and only when the owner asks for it on a page.
//
// **Local drafts skip the mailbox entirely.** The proposal mechanism exists
// because another identity cannot sign as the owner, so its suggestions travel as
// sealed envelopes and be approved. This device *is* the owner: it holds the
// seed. So a page read here writes straight into the same review queue, and the
// existing approve/reject path signs it exactly as it signs a mailed proposal.
import {
  initSvastha,
  extract_system_prompt,
  extract_user_prompt,
  code_from_lines,
  codable_lines,
  event_id,
} from './svastha'
import { pdfTextEngine } from './pdf'
import { imageOcrEngine } from './ocr-engine'
import { assetsEnabled, pageReadingEnabled } from './ocr-assets'
import { renderPages } from './ocr-layout'
import { UnreadablePageError, type OcrLine } from './ocr'
import { loadConfig, chatComplete, InferenceError, type InferenceConfig } from './inference'
import type { TranscriptMethod } from './transcripts'
import { buildProposalRecord, getProposal, upsertProposal, type DraftEvent } from './proposals'
import { clearUnusableReplies, MAX_UNUSABLE_REPLIES, recordUnusableReply } from './read-attempts'
import { session } from './session.svelte'
import type { EventKind, EventValue } from './drafts'
import type { Code } from './codes'

/** How the extraction is recorded on every approved event's provenance. Kept as
 * `"ocr"` — the value earlier reads were recorded with — so a provenance query
 * does not have to know which reader produced a fact. `model` carries the difference. */
const METHOD = 'ocr'

/**
 * How many pages one pass reads.
 *
 * A long report sent as a single prompt is slow, expensive, and — past the
 * endpoint's context window — silently truncated, which is the failure that
 * matters here: the source-line guard can only check a citation against the
 * lines it was given, so a prompt that lost its tail takes the model's word for
 * the pages nobody sent. The owner continues chunk by chunk instead.
 */
export const PAGES_PER_PASS = 10

/** What the model returns, after validation in wasm. */
interface CodedDraft {
  kind: EventKind
  code: Code | null
  effective_at: string | null
  value: EventValue | null
}

interface Coded {
  drafts: CodedDraft[]
  dropped: number
  /** The answer was not a findings object at all — see `crates/import`'s
   * `Extraction::unparseable`. A formatting failure, not a verdict on the page. */
  unparseable: boolean
}

export { UnreadablePageError }

/** Nothing exact could be read and the on-device recognizer is switched off.
 * Its own type because it is the one reading failure the owner can fix from
 * where they hit it, so the UI can offer that instead of only naming it. */
export class ReadingOffError extends UnreadablePageError {}

/** The reader on this device found nothing on the image, or is not confident in
 * what it found. Carries what it found, for the owner to correct. */
export class UnsurePageError extends UnreadablePageError {
  constructor(readonly found: string[]) {
    super(
      "Couldn't read this page. It may be handwritten, or the photo may not be clear enough for the reader on this device.",
    )
  }
}

/**
 * The least confidence, averaged over a page's characters, at which the reader's
 * text goes on to be coded.
 *
 * Measured with the shipped reader: the printed pages in `fixtures/ocr` score
 * 0.91 to 0.92, and prescriptions set in six handwriting faces 0.31 to 0.70,
 * with doses among the misreadings ("500 mg" as "soo wg").
 */
export const MIN_PAGE_CONFIDENCE = 0.75

function pageConfidence(lines: OcrLine[]): number {
  let characters = 0
  let total = 0
  for (const word of lines.flatMap((line) => line.words)) {
    characters += word.text.length
    total += word.conf * word.text.length
  }
  return characters > 0 ? total / characters : 0
}

/** The endpoint answered with something that was not a findings object. Kept
 * apart from "nothing on this page": one is worth retrying, and the other is a
 * conclusion about the page. */
export class UnreadableAnswerError extends Error {}

/**
 * Transcribe a document into its pages of lines. Tries the exact path first (a
 * PDF's embedded text layer), then the recognizer for images — which reads one
 * image, so it is a single page.
 *
 * Throws rather than returning empty when nothing could be read: "no text" and
 * "not read" are the same from here, and only one of them is safe to assume
 * about a medical document.
 */
export async function transcribe(bytes: Uint8Array, mime: string): Promise<OcrLine[][]> {
  const pages = await pdfTextEngine.recognizePages(bytes, mime)
  if (pages.some((page) => page.length > 0)) return pages

  // Past here nothing exact was available: a scanned PDF, or a photograph.
  // Both need the on-device recognizer, so whether it is switched on is
  // answered before anything else — it is the only part of this the owner can
  // act on, and saying so once it is already on would be advice to nowhere.
  const needsRecognizer = mime === 'application/pdf' || mime.startsWith('image/')
  if (needsRecognizer && !(await assetsEnabled())) {
    const enabled = await pageReadingEnabled()
    throw new ReadingOffError(
      enabled
        ? 'Reading pages needs its one-time download before it can read this page.'
        : mime === 'application/pdf'
          ? "This PDF is a scan, and reading scans on this device isn't switched on."
          : "Reading pages on this device isn't switched on.",
    )
  }

  // The recognizer reads images, not PDFs: rasterizing a scanned PDF's pages
  // through it is not built yet, and claiming otherwise would send the owner
  // back to a switch that changes nothing.
  if (mime === 'application/pdf') {
    throw new UnreadablePageError(
      "This PDF is a scan, and this device can't read scanned PDFs yet. A photo of the page can be read.",
    )
  }

  const recognized = await imageOcrEngine.recognize(bytes, mime)
  if (pageConfidence(recognized) >= MIN_PAGE_CONFIDENCE) return [recognized]
  throw new UnsurePageError(recognized.map((line) => line.text))
}

/** The prompt body: the schema, then the page as {@link renderPages} shows it. */
export function buildExtractionPrompt(pages: OcrLine[][]): string {
  return [extract_user_prompt(), '', renderPages(pages)].join('\n')
}

/** Stamp provenance and the content-addressed id onto a validated draft. */
function toDraftEvent(draft: CodedDraft, sourceSha: string): DraftEvent {
  const provenance = { source: METHOD, source_doc: sourceSha }
  const content = {
    kind: draft.kind,
    code: draft.code,
    effective_at: draft.effective_at,
    value: draft.value,
    provenance,
  }
  return { ...content, id: event_id(JSON.stringify(content)) }
}

/** Said once the app stops offering a page. */
export const GAVE_UP_TEXT = `That is ${MAX_UNUSABLE_REPLIES} times in a row, so this page is no longer included when you read several pages. A different model may do better.`

export interface ReadResult {
  /** How many drafts reached the review queue. */
  proposed: number
  /** Findings the model produced that failed validation or the source-line
   * check. Surfaced rather than hidden — a page where most findings were
   * dropped is worth looking at yourself. */
  dropped: number
  /** The proposal record id, when anything was proposed. */
  proposalId?: string
  /** This chunk had already been read, and the pass replaced its pending
   * drafts rather than filing a new group. */
  updated: boolean
  /** Set when the model has now given unusable replies for this page often
   * enough that the app stops offering it. */
  gaveUp?: boolean
  /** The pages this pass covered, 1-based and inclusive, and how many the
   * document has — what tells a caller whether there is more to read. */
  fromPage: number
  toPage: number
  totalPages: number
}

/**
 * The pending group a pass files into.
 *
 * `local-` keeps it clear of the envelope message ids mailed proposals use, and
 * hashing the source is what makes re-reading a page update its group instead
 * of stacking a second one. Chunks past the first get their own group, so
 * continuing a long document adds to the queue rather than replacing the chunk
 * before it — and the first keeps the bare form that records written before
 * chunking existed are already stored under.
 */
export function proposalIdFor(sourceSha: string, fromPage: number): string {
  return fromPage === 1 ? `local-${sourceSha}` : `local-${sourceSha}-p${fromPage}`
}

/**
 * Read one captured page — or one {@link PAGES_PER_PASS}-page chunk of a longer
 * document, starting at `fromPage` — and file what it says into the review
 * queue.
 *
 * `sourceSha` is the attachment's content hash, which rides onto every draft's
 * provenance so an approved event points back at the page it was read from.
 */
export async function readAndPropose(
  sourceSha: string,
  bytes: Uint8Array,
  mime: string,
  fromPage = 1,
): Promise<ReadResult> {
  const config = await codingConfig()
  await initSvastha()
  const document = await transcribe(bytes, mime)
  const totalPages = document.length
  const start = Math.min(Math.max(fromPage, 1), totalPages)
  const toPage = Math.min(start + PAGES_PER_PASS - 1, totalPages)
  // Numbering restarts at 1 for the chunk. The guard resolves a cited number
  // against the list of lines it is handed, which is this chunk's — numbers
  // carried over from the whole document would point past the end of it.
  let numbered = 0
  const chunk = document
    .slice(start - 1, toPage)
    .map((page) => page.map((line) => ({ ...line, index: ++numbered })))
  return propose(config, sourceSha, chunk, METHOD, { fromPage: start, toPage, totalPages })
}

/**
 * Propose entries from a transcript the owner has checked.
 *
 * The lines sent are also the lines each finding must quote, and a line with a
 * part nobody could read is withheld from both.
 */
export async function proposeFromTranscript(
  sourceSha: string,
  transcript: string[],
  method: TranscriptMethod,
): Promise<ReadResult> {
  const config = await codingConfig()
  await initSvastha()
  const codable = JSON.parse(codable_lines(JSON.stringify(transcript))) as string[]
  const page = codable.map((text, i): OcrLine => {
    const words = text ? [{ text, x0: 0, x1: text.length, y0: i, y1: i + 1, conf: 1 }] : []
    return { index: i + 1, words, text, y: i }
  })
  return propose(config, sourceSha, [page], method, { fromPage: 1, toPage: 1, totalPages: 1 })
}

async function codingConfig(): Promise<InferenceConfig> {
  const config = await loadConfig()
  if (!config?.endpoint || !config.model) {
    throw new InferenceError(
      'No inference endpoint is configured on this device (Settings → AI).',
    )
  }
  if (!session.identity) throw new Error('Unlock the vault before reading a page.')
  return config
}

/** Code some pages' lines and file what holds up into the review queue. */
async function propose(
  config: InferenceConfig,
  sourceSha: string,
  chunk: OcrLine[][],
  method: string,
  span: Pick<ReadResult, 'fromPage' | 'toPage' | 'totalPages'>,
): Promise<ReadResult> {
  const lines = chunk.flat()
  // With every line withheld there is nothing to ask about, but drafts from an
  // earlier version of the transcript still have to go.
  const answer = lines.some((line) => line.text !== '')
    ? await chatComplete(config, extract_system_prompt(), buildExtractionPrompt(chunk))
    : '{"findings":[]}'
  const coded = JSON.parse(
    code_from_lines(answer, JSON.stringify(lines.map((l) => l.text))),
  ) as Coded

  const readId = proposalIdFor(sourceSha, span.fromPage)
  // No findings object, or findings of which none held up. Either way a verdict
  // on the reply; an empty findings list is a usable answer about the page.
  const unusable = coded.unparseable || (coded.drafts.length === 0 && coded.dropped > 0)
  let gaveUp = false
  if (unusable) gaveUp = (await recordUnusableReply(readId, config)) >= MAX_UNUSABLE_REPLIES
  else await clearUnusableReplies(readId)

  if (coded.unparseable) {
    throw new UnreadableAnswerError(
      `The model's reply couldn't be used, so this page wasn't checked for entries. ${gaveUp ? GAVE_UP_TEXT : 'Try again.'}`,
    )
  }

  const record = buildProposalRecord({
    id: readId,
    fromEd: session.identity!.ed25519_public_hex,
    mailboxItemId: '',
    sentAt: Date.now(),
    local: true,
    drafts: coded.drafts.map((draft) => ({
      event: toDraftEvent(draft, sourceSha),
      source_blob: sourceSha,
      method,
      model: config.model,
    })),
  })

  if (record.drafts.length === 0) {
    // A fresh empty read needs no persistent group. On a re-read, however, an
    // empty incoming set is what replaces the old pending drafts; decisions
    // remain because upsertProposal merges them back.
    if (await getProposal(record.id)) {
      await upsertProposal(record)
      return { proposed: 0, dropped: coded.dropped, updated: true, ...(gaveUp && { gaveUp }), ...span }
    }
    return { proposed: 0, dropped: coded.dropped, updated: false, ...(gaveUp && { gaveUp }), ...span }
  }

  const created = await upsertProposal(record)

  return {
    proposed: record.drafts.length,
    dropped: coded.dropped,
    proposalId: record.id,
    updated: !created,
    ...span,
  }
}

/** What the viewer draws over the page after a read: the outcome, and what the
 * owner can do about it. Carries the page's content hash so paging away in the
 * viewer hides it without a dismissal handshake. */
export interface ReadNotice {
  sha256: string
  tone: 'ok' | 'error'
  text: string
  /** A second line — which pages the pass covered, when more remain. */
  detail?: string
  actions: ReadNoticeAction[]
}

export interface ReadNoticeAction {
  label: string
  /** Styled with the app's own button classes (see `packages/ui/base.css`). */
  kind: 'primary' | 'tonal' | 'ghost'
  onclick: () => void | Promise<void>
}
