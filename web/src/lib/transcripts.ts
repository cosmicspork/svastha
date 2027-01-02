// The saved text of a captured page.
//
// A transcript is a `document` text event beside the page's own, sharing its
// date, and `provenance.source_doc` names the page. `proposed` records how it
// was read and by which model. The log is append-only, so a corrected
// transcript is a new event and the one it replaces is hidden.
//
// Pure, and free of wasm: the timeline and search both need it.
import type { StoredEvent } from './events'

/** What sets a transcript apart from a caption or a note, which are text events
 * too. Entries coded from the page keep `ocr`. */
export const TRANSCRIPT_SOURCE = 'transcript'

/** Who read the page: the owner's vision model, the reader on this device, or
 * the owner. All three were checked by the owner before they were saved. */
export type TranscriptMethod = 'vision' | 'ocr' | 'typed'

export interface Transcript {
  id: string
  lines: string[]
  method: TranscriptMethod
  model?: string
}

type Ev = StoredEvent['event']

export function isTranscript(event: Ev): boolean {
  return (
    event.kind === 'document' &&
    event.provenance.source === TRANSCRIPT_SOURCE &&
    !!event.provenance.source_doc &&
    !!event.value &&
    'text' in event.value
  )
}

/** Leave out transcripts a later one replaced. Anything else hidden stays: the
 * owner can still search for an entry they took off their screens. */
export function withoutReplacedTranscripts(events: StoredEvent[], hidden: Set<string>): StoredEvent[] {
  return events.filter(({ event }) => !isTranscript(event) || !hidden.has(event.id))
}

/** The current transcript of each page that has one, by the page's hash. */
export function transcriptsByPage(events: StoredEvent[], hidden: Set<string>): Map<string, Transcript> {
  const pages = new Map<string, Transcript>()
  for (const { event } of withoutReplacedTranscripts(events, hidden)) {
    if (!isTranscript(event) || !event.value || !('text' in event.value)) continue
    pages.set(event.provenance.source_doc!, {
      id: event.id,
      lines: event.value.text.split('\n'),
      method: (event.proposed?.method ?? 'typed') as TranscriptMethod,
      ...(event.proposed?.model ? { model: event.proposed.model } : {}),
    })
  }
  return pages
}
