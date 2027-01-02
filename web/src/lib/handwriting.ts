// Reading a page the reader on this device could not: sending its image to the
// owner's vision model when they ask, and saving the text they approved.
//
// Nothing here runs by itself. The screens call `transcribeWithVision` from a
// button on the page it is about, and the consent check sits below them, in
// `completeWithImage`.
import {
  clean_transcript,
  event_id,
  initSvastha,
  parse_transcript,
  transcribe_system_prompt,
  transcribe_user_prompt,
} from './svastha'
import { loadHiddenIds, setHidden } from './curation'
import { allEvents, approveProposedEvent } from './events'
import { completeWithImage, InferenceError, loadConfig } from './inference'
import { UnreadableAnswerError } from './read-page'
import { session } from './session.svelte'
import { isTranscript, TRANSCRIPT_SOURCE, type TranscriptMethod } from './transcripts'

/** Ask the vision model what one page says. The lines are for the owner to
 * check; nothing is saved here. */
export async function transcribeWithVision(
  bytes: Uint8Array,
  mime: string,
): Promise<{ lines: string[]; model: string }> {
  const config = await loadConfig()
  if (!config?.endpoint || !config.visionModel) {
    throw new InferenceError('No vision model is set up on this device (Settings → AI).')
  }
  await initSvastha()
  const answer = await completeWithImage(
    config,
    config.visionModel,
    transcribe_system_prompt(),
    transcribe_user_prompt(),
    { bytes, mime },
  )
  const parsed = parse_transcript(answer)
  const lines = parsed === undefined ? [] : (JSON.parse(parsed) as string[])
  if (lines.length === 0) {
    throw new UnreadableAnswerError(
      "The model's reply wasn't a transcript of the page, so there is nothing to check. Try again, or type it in yourself.",
    )
  }
  return { lines, model: config.visionModel }
}

export interface ReviewedTranscript {
  /** The page's content hash. */
  sha256: string
  /** The page's own date, which is what files the two together. */
  effectiveAt: string
  lines: string[]
  method: TranscriptMethod
  model?: string
}

/** Save a transcript the owner has checked, in place of any earlier one for the
 * page. Returns the lines as saved. */
export async function saveTranscript(reviewed: ReviewedTranscript): Promise<string[]> {
  if (!session.identity) throw new Error('Unlock the vault before saving a transcript.')
  await initSvastha()
  const lines = JSON.parse(clean_transcript(JSON.stringify(reviewed.lines))) as string[]
  if (lines.length === 0) throw new Error('There is no text to save yet.')

  const content = {
    kind: 'document' as const,
    code: null,
    effective_at: reviewed.effectiveAt,
    value: { text: lines.join('\n') },
    provenance: { source: TRANSCRIPT_SOURCE, source_doc: reviewed.sha256 },
  }
  const [events, hidden] = await Promise.all([allEvents(), loadHiddenIds()])

  // The id covers the text and the date but not where it came from, so the same
  // words as the caption, or as another page of this document, would overwrite
  // that entry instead of adding one.
  const id = event_id(JSON.stringify(content))
  const isOwn = (event: (typeof events)[number]['event']) =>
    isTranscript(event) && event.provenance.source_doc === reviewed.sha256
  if (events.some(({ event }) => event.id === id && !isOwn(event))) {
    throw new Error('This document already has an entry with exactly this text, so it was not saved again.')
  }

  const saved = await approveProposedEvent(content, {
    by: session.identity.ed25519_public_hex,
    source_blob: reviewed.sha256,
    method: reviewed.method,
    ...(reviewed.model ? { model: reviewed.model } : {}),
  })
  // The new one first: a failure in between leaves two transcripts, not none.
  if (hidden.has(saved.event.id)) await setHidden(saved.event.id, false)
  for (const { event } of events) {
    if (isOwn(event) && event.id !== saved.event.id && !hidden.has(event.id)) await setHidden(event.id, true)
  }
  return lines
}
