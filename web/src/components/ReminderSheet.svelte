<script lang="ts">
  import { untrack } from 'svelte'
  import { recordHere } from '../lib/record'
  import { MAX_INTERVAL, normalizeReminder, setReminder, type Reminder, type Repeat } from '../lib/curation'
  import { LOINC, VITALS, VITAL_CONTEXTS } from '../lib/codes'
  import { LOG_KINDS } from '../lib/log-kinds'
  import { COMMON_TESTS } from '../lib/results'
  import { firstDay, reminderName, scheduleText, WEEKDAYS } from '../lib/reminders'
  import Sheet from './Sheet.svelte'

  let {
    id,
    reminder,
    about,
    nameIndex = new Map(),
    dictionary,
    onclose,
    onsaved,
  }: {
    /** The one being changed; absent for a new one. */
    id?: string
    reminder?: Reminder
    /** What a new one opens on. */
    about?: Pick<Reminder, 'log' | 'measure'>
    nameIndex?: Map<string, string>
    dictionary?: Map<string, string>
    onclose: () => void
    onsaved: () => Promise<void>
  } = $props()
  const vault = recordHere()

  const REPEAT_LABELS: [Repeat, string][] = [
    ['daily', 'Every day'],
    ['weekdays', 'On chosen weekdays'],
    ['interval', 'Every few days'],
    ['weekly', 'Every week'],
    ['monthly', 'Every month'],
  ]

  // Opens on what it was given and keeps what is typed, whatever a sync brings
  // in behind it.
  const opened = untrack(() => ({ ...(reminder ?? about ?? { log: 'vitals', measure: 'bp' }) }) as Partial<Reminder>)
  const openedFor = { log: opened.log!, measure: opened.measure }

  let log = $state(openedFor.log)
  let measure = $state(openedFor.measure ?? '')
  let repeat = $state<Repeat>(opened.repeat ?? 'daily')
  let days = $state<number[]>(opened.days ?? [1, 2, 3, 4, 5])
  let every = $state<number | null>(opened.every ?? 2)
  let at = $state(opened.at ?? '08:00')
  let paused = $state(opened.paused ?? false)
  let pickedStart = $state(opened.start)
  let error = $state('')
  let saving = $state(false)

  const start = $derived(pickedStart ?? (at ? firstDay(at, new Date()) : ''))
  /** Every day and chosen weekdays have no first day worth asking about. */
  const asksStart = $derived(repeat === 'interval' || repeat === 'weekly' || repeat === 'monthly')

  const measures = $derived.by((): string[] => {
    const offered =
      log === 'vitals'
        ? VITALS.flatMap((v) => [
            v.key,
            ...(v.units.some((u) => u.contexts) ? VITAL_CONTEXTS.map((c) => `${v.key}#${c.key}`) : []),
          ])
        : log === 'result'
          ? COMMON_TESTS.map((t) => `${LOINC}|${t.code.code}`)
          : []
    const own = openedFor.log === log ? openedFor.measure : undefined
    return own && !offered.includes(own) ? [own, ...offered] : offered
  })

  const draft = $derived(
    normalizeReminder({
      log,
      measure: measure || undefined,
      repeat,
      days,
      every,
      start,
      at,
      paused,
      skipped: opened.skipped,
    }),
  )

  function toggleDay(day: number): void {
    days = days.includes(day) ? days.filter((d) => d !== day) : [...days, day]
    error = ''
  }

  async function write(value: Reminder | null): Promise<void> {
    saving = true
    error = ''
    try {
      await setReminder(id ?? crypto.randomUUID(), value, vault)
      await onsaved()
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not save. Try again.'
    } finally {
      saving = false
    }
  }

  async function save(): Promise<void> {
    if (draft) return write(draft)
    error =
      repeat === 'weekdays' && days.length === 0
        ? 'Choose at least one day.'
        : repeat === 'interval' && !(Number.isInteger(every) && every! >= 1 && every! <= MAX_INTERVAL)
          ? `Enter a whole number of days, up to ${MAX_INTERVAL}.`
          : !at
            ? 'Enter a time.'
            : 'Enter the first day.'
  }
</script>

<Sheet {onclose}>
  <form
    data-testid="reminder-sheet"
    novalidate
    onsubmit={(e) => {
      e.preventDefault()
      void save()
    }}
  >
    <h2>{reminder ? `${reminderName(openedFor, nameIndex, dictionary)} reminder` : 'Add a reminder'}</h2>

    <label class="field">
      <span>What to log</span>
      <select bind:value={log} onchange={() => (measure = '')} data-testid="reminder-log">
        {#each LOG_KINDS as k (k.kind)}<option value={k.kind}>{k.label}</option>{/each}
        {#if !LOG_KINDS.some((k) => k.kind === openedFor.log)}
          <option value={openedFor.log}>{reminderName({ log: openedFor.log }, nameIndex)}</option>
        {/if}
      </select>
    </label>

    {#if measures.length > 0}
      <label class="field">
        <span>Which one</span>
        <select bind:value={measure} data-testid="reminder-measure">
          <option value="">Any of them</option>
          {#each measures as m (m)}
            <option value={m}>{reminderName({ log, measure: m }, nameIndex, dictionary)}</option>
          {/each}
        </select>
      </label>
    {/if}

    <label class="field">
      <span>Repeats</span>
      <select bind:value={repeat} onchange={() => (error = '')} data-testid="reminder-repeat">
        {#each REPEAT_LABELS as [value, label] (value)}<option {value}>{label}</option>{/each}
      </select>
    </label>

    {#if repeat === 'weekdays'}
      <div class="days" role="group" aria-label="Weekdays">
        {#each WEEKDAYS as label, i (label)}
          <button type="button" aria-pressed={days.includes(i + 1)} onclick={() => toggleDay(i + 1)} data-testid="reminder-day-{i + 1}">
            {label}
          </button>
        {/each}
      </div>
    {/if}

    <div class="pair">
      {#if repeat === 'interval'}
        <label class="field">
          <span>Days between</span>
          <input type="number" inputmode="numeric" min="1" max={MAX_INTERVAL} bind:value={every} data-testid="reminder-every" />
        </label>
      {/if}
      {#if asksStart}
        <label class="field">
          <span>First day</span>
          <input type="date" bind:value={() => start, (v) => (pickedStart = v)} data-testid="reminder-start" />
        </label>
      {/if}
      <label class="field">
        <span>Time</span>
        <input type="time" bind:value={at} data-testid="reminder-at" />
      </label>
    </div>

    {#if reminder}
      <label class="check">
        <input type="checkbox" bind:checked={paused} data-testid="reminder-paused" />
        <span>Paused<span class="muted small">A paused reminder never shows as due.</span></span>
      </label>
    {/if}

    {#if draft}<p data-testid="reminder-preview">{scheduleText(draft)}</p>{/if}
    <p class="muted small">
      What is due is worked out on this device from the schedule and what you have logged. The relay learns nothing new.
    </p>

    {#if error}<p class="error" role="alert" data-testid="reminder-error">{error}</p>{/if}

    <div class="buttons">
      {#if reminder}
        <button type="button" class="ghost delete" disabled={saving} onclick={() => write(null)} data-testid="reminder-delete">
          Delete
        </button>
      {/if}
      <button type="button" class="ghost" onclick={onclose} data-testid="reminder-cancel">Cancel</button>
      <button type="submit" class="primary" disabled={saving} data-testid="reminder-save">Save reminder</button>
    </div>
  </form>
</Sheet>

<style>
  form {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }

  h2 {
    font-family: var(--font-display);
    font-size: var(--text-lg);
    margin: 0;
    overflow-wrap: anywhere;
  }

  p {
    margin: 0;
  }

  .small {
    font-size: var(--text-sm);
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    min-width: 0;
    margin: 0;
    font-size: var(--text-sm);
  }

  .field input,
  .field select {
    min-width: 0;
    max-width: 100%;
  }

  .field select {
    min-height: 44px;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }

  .pair {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(8rem, 1fr));
    gap: var(--space-3);
  }

  .days {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .days button[aria-pressed='true'] {
    border-color: var(--action);
    background: var(--action-muted);
    font-weight: 700;
  }

  .check {
    display: flex;
    align-items: flex-start;
    gap: var(--space-3);
  }

  .check input {
    flex: none;
    width: 24px;
    height: 24px;
    min-height: 0;
    margin: 0;
  }

  .check > span {
    display: flex;
    flex-direction: column;
  }

  .buttons {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--space-2);
  }

  .delete {
    margin-right: auto;
  }
</style>
