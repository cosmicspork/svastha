// Which of the owner's entries an AI answer is allowed to read.
//
// Retrieval ranks over the whole vault (see `ask.ts`), so without a gate here a
// question about tiredness can put a period log or a mood note into the prompt
// that goes to a configured endpoint — a disclosure the owner never made, about
// the part of the record they are least likely to have meant to share. So the
// categories `CATEGORY_META` already marks `sensitive` (cycle, mind) are
// **excluded from retrieval by default**, and included only per category, only
// where the owner says so.
//
// This deliberately mirrors `doctorShare.ts`'s structure — the sensitive set is
// derived from the same flag, the filter is a pure function over `StoredEvent[]`,
// and the opt-in is an explicit list rather than an absence. Shares solved this
// problem first; answering should not invent a second shape for it, because the
// owner has to be able to carry one rule in their head, not two.
import { get, put } from './db'
import { CATEGORIES, CATEGORY_META, categorize, type Category } from './category'
import type { StoredEvent } from './events'

/** The opt-in categories, in `CATEGORIES` display order. Derived from the
 * `sensitive` flag rather than listed, so marking a new category sensitive
 * closes it to answers and gives it a switch in one edit. */
export const OPT_IN_CATEGORIES: Category[] = CATEGORIES.filter((c) => CATEGORY_META[c].sensitive)

/** `prefs` key for the stored choice, `{ include }`. Device-local: a setting,
 * not record content. Builds that could drive a processing node kept their
 * command tracking in the same value; those extra fields are ignored. */
const SCOPE_KEY = 'ai-answer-scope'

/** An older shape, the bare list under its own key. Read when nothing is stored
 * under {@link SCOPE_KEY}, and never written. */
const LEGACY_OPT_INS_KEY = 'ai-answer-opt-ins'

/**
 * Drop the events retrieval may not read: an entry in a sensitive category the
 * owner has not opted in. Pure and standalone so `gatherCandidates` applies it
 * in one line, and so a test can pin the exclusion without a vault, a ranker, or
 * an endpoint.
 *
 * Everything not sensitive passes untouched — this narrows the record, it never
 * re-scopes it.
 */
export function filterSensitive(
  events: StoredEvent[],
  optIns: ReadonlySet<Category>,
): StoredEvent[] {
  return events.filter((se) => {
    const category = categorize(se.event)
    return !CATEGORY_META[category].sensitive || optIns.has(category)
  })
}

/** The owner's opt-ins, or an empty set when they have never chosen — which is
 * the default, and the whole point: nothing sensitive is readable until it is
 * turned on. A stored category that is no longer sensitive is dropped, so the
 * stored value can never re-open something the taxonomy has moved. */
export async function loadOptIns(): Promise<Set<Category>> {
  const record = await get<{ include?: Category[] }>('prefs', SCOPE_KEY)
  const include = Array.isArray(record?.include)
    ? record.include
    : await get<Category[]>('prefs', LEGACY_OPT_INS_KEY)
  if (!Array.isArray(include)) return new Set()
  return new Set(include.filter((c) => OPT_IN_CATEGORIES.includes(c)))
}

/** Store the whole set of switch positions. Rejects when the write does, so a
 * caller moves its switch only once `ask.ts` will honour the new position. */
export async function saveOptIns(optIns: ReadonlySet<Category>): Promise<void> {
  await put('prefs', { include: includeList(optIns) }, SCOPE_KEY)
}

/** The opted-in categories in a stable order. */
export function includeList(optIns: ReadonlySet<Category>): Category[] {
  return OPT_IN_CATEGORIES.filter((c) => optIns.has(c))
}
