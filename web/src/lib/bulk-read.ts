import { attachmentBytes, getAttachment } from './attachments'
import { allEvents, type StoredEvent } from './events'
import { UnreadablePageError } from './ocr'
import { listProposals, type ProposalRecord } from './proposals'
import { loadConfig } from './inference'
import { exhaustedReads } from './read-attempts'
import { proposalIdFor, readAndPropose, UnreadableAnswerError, type ReadResult } from './read-page'
import { buildTimeline } from './timeline'
import { isTranscript } from './transcripts'

/** One attachment the owner can still ask this device to read. */
export interface BulkPage {
  sha256: string
  mime: string
  label: string
}

export interface BulkReadSummary {
  read: number
  /** The model answered, and said the page holds no entries. */
  nothingFound: number
  /** The page itself could not be transcribed. */
  unreadable: number
  /** The page was transcribed, but the model's reply was not findings, or none
   * of its findings passed the checks. Says nothing about the page. */
  unusableReply: number
  completed: number
  total: number
  stopped: boolean
}

export interface BulkReadProgress extends BulkReadSummary {
  current: BulkPage | null
}

type EventWithProposal = StoredEvent['event'] & { proposed?: { source_blob?: string } }

function proposalSources(events: StoredEvent[], records: ProposalRecord[]): Set<string> {
  const sources = new Set<string>()
  for (const record of records) {
    for (const draft of record.drafts) {
      if (draft.source_blob) sources.add(draft.source_blob)
      if (draft.event.provenance.source === 'ocr' && draft.event.provenance.source_doc) {
        sources.add(draft.event.provenance.source_doc)
      }
    }
  }
  for (const { event } of events) {
    // Its entries were drafted when the transcript was saved.
    if (isTranscript(event)) sources.add(event.provenance.source_doc!)
    const proposed = (event as EventWithProposal).proposed
    if (proposed?.source_blob) sources.add(proposed.source_blob)
    if (event.provenance.source === 'ocr' && event.provenance.source_doc) {
      sources.add(event.provenance.source_doc)
    }
  }
  return sources
}

export interface Backlog {
  /** Pages to offer. */
  unread: BulkPage[]
  /** Pages left out because the model's replies for them were never usable. */
  setAside: BulkPage[]
}

/**
 * The captured attachment pages that still have no draft in Proposals.
 *
 * A page has to be both referenced by the record and present in this device's
 * attachment store. This avoids offering a stale synced event whose bytes have
 * not arrived yet, and uses proposal provenance rather than a second read
 * ledger to make a later run naturally resume at the remaining pages.
 */
export async function readingBacklog(): Promise<Backlog> {
  const [events, records, config] = await Promise.all([allEvents(), listProposals(), loadConfig()])
  const exhausted = await exhaustedReads(config)
  const sources = proposalSources(events, records)
  const backlog: Backlog = { unread: [], setAside: [] }
  const seen = new Set<string>()

  for (const entry of buildTimeline(events, 'all').flatMap((day) => day.entries)) {
    for (const page of entry.attachments ?? []) {
      if (seen.has(page.sha256) || sources.has(page.sha256)) continue
      seen.add(page.sha256)
      if (await getAttachment(page.sha256)) {
        // Bulk reading covers a document's first pass, so that is the one to check.
        const list = exhausted.has(proposalIdFor(page.sha256, 1)) ? backlog.setAside : backlog.unread
        list.push({ sha256: page.sha256, mime: page.mime, label: entry.label })
      }
    }
  }

  return backlog
}

/** The pages worth offering to read. */
export async function unreadAttachmentPages(): Promise<BulkPage[]> {
  return (await readingBacklog()).unread
}

/** What a finished run says: one plain sentence for each outcome that happened. */
export function describeSummary(summary: BulkReadSummary): string {
  const pages = (n: number) => `${n} ${n === 1 ? 'page' : 'pages'}`
  const parts: string[] = []
  if (summary.read) parts.push(`Drafted entries from ${pages(summary.read)}.`)
  if (summary.nothingFound) parts.push(`Found no entries on ${pages(summary.nothingFound)}.`)
  if (summary.unreadable) parts.push(`Couldn't read the text on ${pages(summary.unreadable)}.`)
  if (summary.unusableReply) {
    parts.push(`Couldn't use the model's reply for ${pages(summary.unusableReply)}.`)
  }
  return parts.join(' ') || 'No pages were read.'
}

/** Read one stored attachment through the existing per-page pipeline. */
export async function readAttachmentPage(page: BulkPage): Promise<ReadResult> {
  const bytes = await attachmentBytes(page.sha256)
  if (!bytes) throw new Error('This attachment is no longer available on this device.')
  return readAndPropose(page.sha256, bytes, page.mime)
}

/**
 * Run the supplied unread pages one at a time. The stop predicate is examined
 * only after a page settles, so a stop preserves that page's written proposal
 * and leaves every later page for the next discovery pass.
 */
export async function runBulkRead(
  pages: BulkPage[],
  readPage: (page: BulkPage) => Promise<ReadResult>,
  options: {
    shouldStop?: () => boolean
    onProgress?: (progress: BulkReadProgress) => void
  } = {},
): Promise<BulkReadSummary> {
  const summary: BulkReadSummary = {
    read: 0,
    nothingFound: 0,
    unreadable: 0,
    unusableReply: 0,
    completed: 0,
    total: pages.length,
    stopped: false,
  }
  const report = (current: BulkPage | null) => options.onProgress?.({ ...summary, current })

  for (const page of pages) {
    if (options.shouldStop?.()) {
      summary.stopped = true
      break
    }
    report(page)
    try {
      const result = await readPage(page)
      if (result.proposed > 0) summary.read++
      else if (result.dropped > 0) summary.unusableReply++
      else summary.nothingFound++
    } catch (err) {
      if (err instanceof UnreadablePageError) summary.unreadable++
      else if (err instanceof UnreadableAnswerError) summary.unusableReply++
      else throw err
    }
    summary.completed++
    report(null)
    if (options.shouldStop?.()) {
      summary.stopped = true
      break
    }
  }

  return summary
}
