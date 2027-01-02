// When a reminder is due, and what clears it. Pure: the schedule and the record
// go in, and nothing worked out here is stored. Days are calendar days by the
// clock of the device asking, so neither a flight nor a clock change moves one.
import { categorize } from './category'
import { LOINC, VITALS, VITAL_CONTEXTS, vitalContext, vitalLabel, type VitalContext } from './codes'
import { MAX_INTERVAL, type Reminder } from './curation'
import type { StoredEvent } from './events'
import { LOG_KINDS } from './log-kinds'
import { measureKey, measureName } from './measure'
import { COMMON_TESTS } from './results'
import { dayKey, formatTime, toLocalIso } from './time'

type Ev = StoredEvent['event']

// --- the schedule ---

// In UTC, where every day is 24 hours long.
const utc = (day: string): Date => new Date(`${day}T00:00:00Z`)
const DAY_MS = 86_400_000

export function addDays(day: string, n: number): string {
  return new Date(utc(day).getTime() + n * DAY_MS).toISOString().slice(0, 10)
}

const weekday = (day: string): number => utc(day).getUTCDay() || 7
const dayOfMonth = (day: string): number => Number(day.slice(8))

function lastDayOfMonth(day: string): number {
  const d = utc(day)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
}

export function occursOn(r: Reminder, day: string): boolean {
  if (day < r.start) return false
  switch (r.repeat) {
    case 'daily':
      return true
    case 'weekdays':
      return r.days!.includes(weekday(day))
    case 'interval':
      return ((utc(day).getTime() - utc(r.start).getTime()) / DAY_MS) % r.every! === 0
    case 'weekly':
      return weekday(day) === weekday(r.start)
    case 'monthly':
      // The 31st falls on the last day of a shorter month.
      return dayOfMonth(day) === Math.min(dayOfMonth(r.start), lastDayOfMonth(day))
  }
}

function seek(r: Reminder, from: string, step: 1 | -1): string | null {
  for (let i = 0; i <= MAX_INTERVAL; i++) {
    const day = addDays(from, i * step)
    if (occursOn(r, day)) return day
  }
  return null
}

/** The newest occurrence up to and including today, or null before the first. */
export const lastOccurrence = (r: Reminder, today: string): string | null => seek(r, today, -1)

/** The first occurrence after today. */
export function nextOccurrence(r: Reminder, today: string): string | null {
  const tomorrow = addDays(today, 1)
  return seek(r, tomorrow > r.start ? tomorrow : r.start, 1)
}

// --- what was logged ---

/** The log kind an entry would have been made with, or null for something the
 * Log sheet has no form for. */
export function logKindOf(e: Ev): string | null {
  switch (categorize(e)) {
    case 'vital':
      return 'vitals'
    case 'med':
      // Writing down what you take is not taking it.
      return e.kind === 'medication_dose' ? 'med' : null
    case 'food':
      return 'food'
    case 'mind':
      return 'mind'
    case 'symptom':
      return 'symptom'
    case 'exercise':
      return 'exercise'
    case 'cycle':
      return 'cycle'
    case 'work':
      return 'work'
    case 'note':
      return e.value && 'attachment' in e.value ? 'paper' : 'note'
    case 'clinical':
      return e.kind === 'encounter' ? 'visit' : e.kind === 'observation' ? 'result' : null
    default:
      return null
  }
}

/** Every `measure` value a reading answers to: its own, and the one for the
 * context it was taken in. */
export function measuresAnswered(e: Ev): string[] {
  const key = measureKey(e)
  if (!key) return []
  const context = vitalContext(e.code)
  // A test some labs print in another unit under another code is one test.
  const test = COMMON_TESTS.find((t) => t.units.some((u) => u.code && `${LOINC}|${u.code.code}` === key))
  return [key, ...(context ? [`${key}#${context}`] : []), ...(test ? [`${LOINC}|${test.code.code}`] : [])]
}

export function answers(r: Reminder, e: Ev): boolean {
  return r.measure === undefined ? logKindOf(e) === r.log : measuresAnswered(e).includes(r.measure)
}

// --- due ---

export interface DueItem {
  id: string
  reminder: Reminder
  /** The day it fell due. */
  day: string
  state: 'due' | 'logged' | 'skipped'
  /** When the entry that cleared it was made. */
  loggedAt?: string
}

/**
 * Today's list: each reminder's newest occurrence, while it is still waiting,
 * and for the rest of today once it is not. An occurrence nobody answered waits
 * until the next one takes its place.
 */
export function dueList(
  reminders: ReadonlyMap<string, Reminder>,
  events: StoredEvent[],
  hiddenIds: ReadonlySet<string>,
  now: Date,
): DueItem[] {
  const today = dayKey(toLocalIso(now))
  const items: DueItem[] = []
  for (const [id, reminder] of reminders) {
    if (reminder.paused) continue
    const day = lastOccurrence(reminder, today)
    if (!day) continue
    const logged = events
      .filter(({ event: e }) => {
        const on = e.effective_at ? dayKey(e.effective_at) : ''
        return on >= day && on <= today && !hiddenIds.has(e.id) && answers(reminder, e)
      })
      .map(({ event: e }) => e.effective_at!)
      .sort()
    if (logged.length > 0) {
      if (day === today || dayKey(logged[0]) === today) items.push({ id, reminder, day, state: 'logged', loggedAt: logged[0] })
    } else if (reminder.skipped !== undefined && reminder.skipped >= day) {
      if (day === today) items.push({ id, reminder, day, state: 'skipped' })
    } else items.push({ id, reminder, day, state: 'due' })
  }
  const done = (i: DueItem) => (i.state === 'due' ? 0 : 1)
  return items.sort(
    (a, b) => done(a) - done(b) || a.day.localeCompare(b.day) || a.reminder.at.localeCompare(b.reminder.at) || a.id.localeCompare(b.id),
  )
}

/** The first day for a new reminder: today, or tomorrow once its time has gone
 * by, so that saving one never makes it due at once. */
export function firstDay(at: string, now: Date): string {
  const iso = toLocalIso(now)
  return iso.slice(11, 16) < at ? dayKey(iso) : addDays(dayKey(iso), 1)
}

// --- in words ---

export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
export const clock = (at: string): string => formatTime(`T${at}`)

export function dayText(day: string, options: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' }): string {
  return utc(day).toLocaleDateString(undefined, { ...options, timeZone: 'UTC' })
}

/** "Weekdays at 7:00 AM", "Every 3 days at 9:00 PM". */
export function scheduleText(r: Reminder): string {
  return `${repeatText(r)} at ${clock(r.at)}`
}

function repeatText(r: Reminder): string {
  switch (r.repeat) {
    case 'daily':
      return 'Every day'
    case 'weekdays': {
      const days = r.days!.join('')
      if (days === '1234567') return 'Every day'
      if (days === '12345') return 'Weekdays'
      if (days === '67') return 'Weekends'
      return r.days!.map((d) => WEEKDAYS[d - 1]).join(', ')
    }
    case 'interval':
      return r.every === 1 ? 'Every day' : `Every ${r.every} days`
    case 'weekly':
      return `Every ${dayText(r.start, { weekday: 'long' })}`
    case 'monthly':
      return dayOfMonth(r.start) > 28
        ? `Day ${dayOfMonth(r.start)} of each month, or its last day,`
        : `Day ${dayOfMonth(r.start)} of each month`
  }
}

/** The vital, and the context, a reminder's measure names; null for a lab test. */
export function vitalOf(measure: string): { key: string; context: VitalContext | null } | null {
  for (const { key } of VITALS) {
    if (measure === key) return { key, context: null }
    for (const c of VITAL_CONTEXTS) if (measure === `${key}#${c.key}`) return { key, context: c.key }
  }
  return null
}

/** What to log: "Fasting glucose", "HbA1c", "Meds". */
export function reminderName(
  r: Pick<Reminder, 'log' | 'measure'>,
  nameIndex: Map<string, string>,
  dictionary?: Map<string, string>,
): string {
  if (r.measure === undefined) return LOG_KINDS.find((k) => k.kind === r.log)?.label ?? 'Something this version cannot log'
  const vital = vitalOf(r.measure)
  if (vital) return vitalLabel(VITALS.find((v) => v.key === vital.key)!, vital.context)
  const test = COMMON_TESTS.find((t) => `${LOINC}|${t.code.code}` === r.measure)
  return test?.label ?? measureName(r.measure, nameIndex, dictionary)
}

/** The form for it, opened on the measure asked for. */
export function logHref(r: Pick<Reminder, 'log' | 'measure'>, ed?: string): string {
  return `#/${ed ? `person/${ed}/` : ''}log/${encodeURIComponent(r.log)}${r.measure === undefined ? '' : `?measure=${encodeURIComponent(r.measure)}`}`
}

/** The measure a log form was opened for. The router keeps no query. */
export function askedMeasure(hash: string = window.location.hash): string | null {
  return new URLSearchParams(hash.split('?')[1]).get('measure')
}
