// Reads for imported source documents: the verbatim bytes kept in the
// `provenance` store (see sync.ts's `doc-` codec) so an entry that came from
// an import can show the original C-CDA/FHIR file it was derived from.
// `ProvenanceRecord` carries no mime — the wire envelope (and the `doc-`
// codec) is frozen, so mime is derived here at render time from the stored
// file name instead of widening that shape.
import { get } from './db'
import type { ProvenanceRecord } from './sync'

export type { ProvenanceRecord }

/** application/xml for C-CDA, application/json for a FHIR bundle, else plain
 * text — matched on the stored file's extension, case-insensitively. */
export function mimeForDocName(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith('.xml')) return 'application/xml'
  if (lower.endsWith('.json')) return 'application/json'
  return 'text/plain'
}

export function getProvenance(sha256: string): Promise<ProvenanceRecord | undefined> {
  return get<ProvenanceRecord>('provenance', sha256)
}

/** Bytes for one imported source document, or null if this device doesn't
 * hold them (e.g. an over-16MiB import whose provenance blob never synced —
 * see import.ts's `tooLargeToSync`). */
export async function provenanceBytes(sha256: string): Promise<Uint8Array | null> {
  const record = await getProvenance(sha256)
  return record?.bytes ?? null
}

/** Soft cap on rendered text: a 16 MiB C-CDA decoded and pasted whole into a
 * `<pre>` would hang an iPhone's main thread, and nobody reads past the first
 * couple hundred KB of an XML/JSON dump anyway. */
export const MAX_RENDERED_TEXT_BYTES = 2 * 1024 * 1024

export interface PrettyText {
  text: string
  truncated: boolean
}

/** UTF-8 decode with a size cap, JSON pretty-printed when the mime says JSON
 * (falling back to the raw decoded text if it doesn't actually parse); XML
 * and anything else render as-is. Truncation happens on the decoded text
 * (not the raw bytes) so it never splits a multi-byte character, and lands on
 * a line boundary when one is available nearby so the cut doesn't fall
 * mid-token. */
export function prettyTextForDoc(bytes: Uint8Array, mime: string): PrettyText {
  const decoded = new TextDecoder().decode(bytes)
  let text = decoded
  if (mime === 'application/json') {
    try {
      text = JSON.stringify(JSON.parse(decoded), null, 2)
    } catch {
      text = decoded
    }
  }

  if (text.length <= MAX_RENDERED_TEXT_BYTES) return { text, truncated: false }

  const cut = text.lastIndexOf('\n', MAX_RENDERED_TEXT_BYTES)
  const boundary = cut > MAX_RENDERED_TEXT_BYTES * 0.9 ? cut : MAX_RENDERED_TEXT_BYTES
  return { text: text.slice(0, boundary), truncated: true }
}

/** A name a health system's export generated rather than one a person chose:
 * an IHE_XDM member (`DOC0001.XML`), a UUID, a long hash, or a bare number. */
const GENERATED_NAME = /^(doc\d+|\d{6,}|[0-9a-f]{16,}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i

/** A zip member is stored under its full path; only the last part is a name. */
function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).trim()
}

function withoutExtension(name: string): string {
  return name.replace(/\.[a-z0-9]+$/i, '').trim()
}

/** What to call an imported document where its own name is shown. */
export function friendlyDocName(path: string): string {
  const name = fileName(path)
  const base = withoutExtension(name)
  if (!GENERATED_NAME.test(base)) return name || 'Imported document'
  const number = /^doc(\d+)$/i.exec(base)
  return number ? `Hospital export, document ${Number(number[1])}` : 'Hospital export'
}

/**
 * Turn a raw provenance `source` token into something a person reads. Stored
 * events carry `source` as 'self' (you logged it), '' (unknown), 'ocr' (read
 * from a captured page) or `import:<document name>`. Every view renders this
 * instead of the raw token, and a token this build does not know gets a plain
 * phrase rather than being shown as-is.
 */
export function friendlySource(source: string | null | undefined): string {
  if (!source) return 'Unknown source'
  if (source === 'self') return 'Entered by hand'
  if (source === 'ocr') return 'Read from a page'
  if (source === 'transcript') return 'Transcript of a page'
  if (source.startsWith('import:')) {
    const name = withoutExtension(fileName(source.slice('import:'.length)))
    if (!name) return 'Imported'
    return GENERATED_NAME.test(name) ? 'Imported from a hospital export' : `Imported from ${name}`
  }
  return 'From another source'
}
