// "Add something I take": the pure half of the Medications page's add sheet —
// what the sheet's fields become, and whether they would duplicate a medication
// already on the list. Kept apart from the sheet so the duplicate rule is tested
// without a browser.
import { doseIdentityOf, standingMedDraft, standingMedOf, type DoseIdentity, type Draft } from './drafts'
import type { StoredEvent } from './events'
import { conceptKey, type SummaryRow } from './summary'
import { normalizeRegimen, type Regimen, type RegimenRoute } from './curation'
import { shortenSystem, type Code } from './codes'
import { toLocalIso } from './time'

export interface AddMedicationFields {
  name: string
  /** The code `name` was picked with, or null when it was typed. */
  code?: Code | null
  dose: string
  schedule: string
  route: RegimenRoute | ''
  as_needed: boolean
  /** `YYYY-MM-DD` from a date input, or '' when not given. */
  started: string
}

/** A "Taken recently" row with what its doses call the medication. */
export interface TakenMedication {
  row: SummaryRow
  identity: DoseIdentity
}

/** What adding `row` from "Taken recently" needs, or null when its doses name
 * nothing a standing medication could copy. */
export function takenMedication(row: SummaryRow, events: StoredEvent[]): TakenMedication | null {
  const dose = events.find((se) => se.event.id === row.focusId)?.event
  const identity = dose ? doseIdentityOf(dose) : null
  return identity && { row, identity }
}

export type AddMedicationPlan =
  /** Not saveable yet: no name, or a start date that is not a real day up to today. */
  | { kind: 'invalid' }
  /** A current medication already has this concept key. Writing a second
   * statement would only add a row to the same fold; the owner wants to edit
   * that one's details instead. */
  | { kind: 'existing'; row: SummaryRow }
  | {
      kind: 'add'
      key: string
      draft: Draft
      /** Undefined when every regimen field was left blank. */
      regimen: Regimen | undefined
      /** A past medication of the same name is being taken again: the new
       * statement folds into it, so it has to become current or it would land
       * straight back under "Stopped". */
      reactivate: boolean
    }

/** An import can record RxNorm under its OID, which keys apart from the same
 * code under its URL. */
function sameCode(row: SummaryRow, code: Code | undefined): boolean {
  return !!code && row.coding?.code === code.code && shortenSystem(row.coding.system) === shortenSystem(code.system)
}

function localDay(d: Date): string {
  return toLocalIso(d).slice(0, 10)
}

/**
 * Plan an add from the sheet's fields against the owner's current fold.
 *
 * The statement's value is the trimmed name and nothing else, so the duplicate
 * check is an exact concept-key match — "Magnesium" and "magnesium" are two
 * medications here exactly as they are two rows on the summary (no fuzzy
 * matching anywhere a free-text key is compared). Dated by the start date when
 * one is given (local midnight), else `now`. A picked code is the whole identity
 * instead, and its duplicate is any current row with that code.
 *
 * With `taken`, the statement copies the logged doses' identity and the typed
 * name is ignored. Its doses already read the curation under that key, so a
 * stopped status or saved details can be there before the medication is.
 */
export function planAddMedication(
  fields: AddMedicationFields,
  medications: SummaryRow[],
  now: Date,
  taken?: TakenMedication | null,
): AddMedicationPlan {
  const name = fields.name.trim()
  if (!name && !taken) return { kind: 'invalid' }
  const started = fields.started.trim()
  // normalizeRegimen drops a date that is not a real calendar day; one that it
  // dropped, or one after today, is a typo rather than a start.
  if (started && (normalizeRegimen({ started })?.started !== started || started > localDay(now))) {
    return { kind: 'invalid' }
  }

  const effectiveAt = started ? toLocalIso(new Date(`${started}T00:00:00`)) : toLocalIso(now)
  const identity = taken?.identity ?? (fields.code ? { code: fields.code } : null)
  const draft = identity ? standingMedOf(identity, effectiveAt) : standingMedDraft(name, effectiveAt)
  const key = conceptKey(draft)
  const same = medications.filter((row) => row.key === key || sameCode(row, draft.code))
  const current = same.find((row) => row.status === 'active')
  if (current) return { kind: 'existing', row: current }

  const saved = taken?.row.regimen
  return {
    kind: 'add',
    key,
    draft,
    regimen: normalizeRegimen({
      ...saved,
      stopped: undefined,
      dose: fields.dose,
      schedule: fields.schedule,
      route: fields.route,
      as_needed: fields.as_needed,
      started,
      // Empty rather than absent over saved details, so clearing them sticks.
    }) ?? (saved && {}),
    reactivate: same.some((row) => row.key === key) || taken?.row.status === 'inactive',
  }
}
