<script lang="ts">
  import { onMount } from 'svelte'
  import { Icon } from '@svastha/ui/svelte'
  import { allReminders, loadHiddenIds, type Reminder } from '../../lib/curation'
  import { allEvents, type StoredEvent } from '../../lib/events'
  import { fingerprint } from '../../lib/exchange'
  import { provideRecord } from '../../lib/record'
  import { manages } from '../../lib/roles'
  import { getShare, sharedEventsFor, standingAccess, type Share } from '../../lib/shared'
  import { buildCodeNameIndex } from '../../lib/code-names'
  import { loadDictionaryIndex } from '../../lib/dictionary'
  import { dayText, dueList, nextOccurrence, reminderName, scheduleText } from '../../lib/reminders'
  import { dayKey, formatTime, toLocalIso } from '../../lib/time'
  import ReminderSheet from '../../components/ReminderSheet.svelte'

  // Your own, or those of a record you co-manage with `ed`.
  let { ed }: { ed?: string } = $props()
  // svelte-ignore state_referenced_locally
  provideRecord(ed)
  let share = $state.raw<Share | undefined>()
  const allowed = $derived(!ed || (!!share && manages(standingAccess(share))))
  const name = $derived(share ? share.label || fingerprint(share.ownerEd) : '')

  let reminders = $state.raw<Map<string, Reminder>>(new Map())
  let events = $state.raw<StoredEvent[]>([])
  let hiddenIds = $state.raw<Set<string>>(new Set())
  let dictionary = $state.raw<Map<string, string>>(new Map())
  let loaded = $state(false)
  let editing = $state<{ id?: string; reminder?: Reminder } | null>(null)

  async function load(): Promise<void> {
    ;[reminders, events, hiddenIds] = await Promise.all([
      allReminders(ed),
      ed ? sharedEventsFor(ed) : allEvents(),
      loadHiddenIds(ed),
    ])
    if (ed) share = await getShare(ed)
    loaded = true
  }
  onMount(() => {
    void load()
    void loadDictionaryIndex().then((d) => (dictionary = d))
  })

  const now = new Date()
  const today = dayKey(toLocalIso(now))
  const nameIndex = $derived(buildCodeNameIndex(events))
  const due = $derived(new Map(dueList(reminders, events, hiddenIds, now).map((i) => [i.id, i])))
  const list = $derived(
    [...reminders]
      .map(([id, reminder]) => ({ id, reminder, name: reminderName(reminder, nameIndex, dictionary) }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.reminder.at.localeCompare(b.reminder.at) || a.id.localeCompare(b.id)),
  )
  const pausedCount = $derived(list.filter((r) => r.reminder.paused).length)

  function standing(id: string, r: Reminder): string {
    if (r.paused) return 'Paused'
    const item = due.get(id)
    if (item?.state === 'due') return item.day === today ? 'Due today' : `Due since ${dayText(item.day)}`
    if (item?.state === 'logged') return `Logged today${formatTime(item.loggedAt!) ? ` at ${formatTime(item.loggedAt!)}` : ''}`
    if (item?.state === 'skipped') return 'Skipped today'
    const next = nextOccurrence(r, today)
    return next ? `Next: ${dayText(next)}` : ''
  }

  async function saved(): Promise<void> {
    await load()
    editing = null
  }
</script>

<div class="head">
  <div>
    <h1>Reminders{ed && name ? ` for ${name}` : ''}</h1>
    {#if list.length > 0}
      <p class="muted">{list.length - pausedCount} on{pausedCount > 0 ? `, ${pausedCount} paused` : ''}</p>
    {/if}
  </div>
  {#if loaded && allowed}
    <button class="primary" onclick={() => (editing = {})} data-testid="reminder-add">Add a reminder</button>
  {/if}
</div>

{#if loaded && !allowed}
  <p class="muted" data-testid="reminders-refused">You do not co-manage this record.</p>
{:else if loaded && list.length === 0}
  <p data-testid="reminders-empty">No reminders yet.</p>
  <p class="muted">{ed ? `Say what to log for ${name} and when. What is due shows at the top of Today, for both of you.` : 'Say what you want to log and when. What is due shows at the top of Today.'}</p>
{:else if loaded}
  <ul data-testid="reminders-list">
    {#each list as { id, reminder, name } (id)}
      <li>
        <button type="button" class="row" onclick={() => (editing = { id, reminder })} data-testid="reminder-row">
          <Icon name={reminder.paused ? 'pause' : 'clock'} />
          <span class="body">
            <span>{name}</span>
            <span class="muted small">{scheduleText(reminder)}</span>
            <span class="muted small" data-testid="reminder-standing">{standing(id, reminder)}</span>
          </span>
          <Icon name="chev" />
        </button>
      </li>
    {/each}
  </ul>
  <p class="muted small">
    {ed ? `These are in ${name}'s record, and both of you can change them.` : 'Reminders sync to your devices with the rest of your record.'} Logging the thing a reminder asks for clears it;
    logging something else does not.
  </p>
{/if}

{#if editing}
  <ReminderSheet {...editing} {nameIndex} {dictionary} onclose={() => (editing = null)} onsaved={saved} />
{/if}

<style>
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
  }

  h1,
  .head p {
    margin: 0;
  }

  ul {
    list-style: none;
    margin: 0 0 var(--space-4);
    padding: 0;
  }

  li {
    border-top: 1px solid var(--border);
  }

  .row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    padding: var(--space-3) 0;
    border: 0;
    border-radius: 0;
    background: none;
    text-align: left;
  }

  .body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    overflow-wrap: anywhere;
  }

  .small {
    font-size: var(--text-sm);
  }
</style>
