<script lang="ts">
  import { onMount } from 'svelte'
  import { navigate } from '../lib/router.svelte'
  import { allEvents, type StoredEvent } from '../lib/events'
  import { allCurationByPrefix, allPriorities, hiddenConceptsFrom } from '../lib/curation'
  import { loadDictionaryIndex, dictionaryStatus } from '../lib/dictionary'
  import { formatDay, formatTime } from '../lib/time'
  import { provideNamesOf } from '../lib/logged-by'
  import LoggedBy from '../components/LoggedBy.svelte'
  import {
    SYMPTOM_WINDOWS,
    symptomCounts,
    symptomDays,
    symptomEntries,
    withinWindow,
    type SymptomWindow,
  } from '../lib/symptoms'

  provideNamesOf()

  let events = $state.raw<StoredEvent[]>([])
  let hidden = $state.raw({ events: new Set<string>(), concepts: new Set<string>() })
  let dictionary = $state.raw<Map<string, string>>(new Map())
  let loaded = $state(false)

  let range = $state<SymptomWindow>('14d')
  /** One symptom's key, or null for all of them. */
  let only = $state<string | null>(null)

  onMount(async () => {
    const [all, hides, priorities] = await Promise.all([
      allEvents(),
      allCurationByPrefix('hide:'),
      allPriorities(),
    ])
    hidden = {
      events: new Set(
        hides
          .filter((r) => (r.value as { hidden?: boolean } | undefined)?.hidden === true)
          .map((r) => r.key.slice('hide:'.length)),
      ),
      concepts: hiddenConceptsFrom(priorities),
    }
    events = all
    loaded = true
  })

  $effect(() => {
    void $dictionaryStatus.version
    void $dictionaryStatus.enabled
    void loadDictionaryIndex().then((d) => (dictionary = d))
  })

  const now = new Date()
  const entries = $derived(symptomEntries(events, hidden, dictionary))
  const inWindow = $derived(withinWindow(entries, range, now))
  const counts = $derived(symptomCounts(inWindow))
  const shown = $derived(only === null ? inWindow : inWindow.filter((e) => e.key === only))
  const days = $derived(symptomDays(shown))
  const within = $derived(SYMPTOM_WINDOWS.find((w) => w.key === range)!.within)

  // The chosen symptom's whole history, whatever the window: its name has to
  // survive a window it does not appear in.
  const history = $derived(only === null ? [] : entries.filter((e) => e.key === only))
  const severities = $derived(shown.flatMap((e) => (e.severity === null ? [] : [e.severity])))
  const severityText = $derived.by(() => {
    if (severities.length === 0) return ''
    const [low, high] = [Math.min(...severities), Math.max(...severities)]
    return low === high ? `Severity ${low} out of 10.` : `Severity ${low} to ${high} out of 10.`
  })

  const times = (n: number): string => `${n} ${n === 1 ? 'time' : 'times'}`
  const wider = $derived(SYMPTOM_WINDOWS[SYMPTOM_WINDOWS.findIndex((w) => w.key === range) + 1])
</script>

<div class="title">
  <h1>Symptoms</h1>
  <button type="button" class="tonal" onclick={() => navigate('#/log/symptom')} data-testid="symptoms-log">
    Log a symptom
  </button>
</div>

{#if loaded}
  <div class="segments" role="radiogroup" aria-label="Window">
    {#each SYMPTOM_WINDOWS as w (w.key)}
      <button
        type="button"
        role="radio"
        aria-checked={range === w.key}
        onclick={() => (range = w.key)}
        data-testid="symptoms-window-{w.key}"
      >
        {w.label}
      </button>
    {/each}
  </div>

  <div class:split={days.length > 0}>
  <div class="keep">
  {#if only !== null}
    <section class="one" data-testid="symptoms-one">
      <h2>{history[0]?.name}</h2>
      <p>
        <strong data-testid="symptoms-one-count">{times(shown.length)} {within}</strong>
        {severityText}
      </p>
      {#if range !== 'all' && history.length > shown.length}
        <button type="button" class="ghost" onclick={() => (range = 'all')} data-testid="symptoms-one-all">
          Show all {history.length}
        </button>
      {/if}
      <button type="button" class="ghost" onclick={() => (only = null)} data-testid="symptoms-clear">
        Show every symptom
      </button>
    </section>
  {:else if counts.length > 0}
    <ul class="counts" aria-label="How often" data-testid="symptoms-counts">
      {#each counts as c (c.key)}
        <li>
          <button type="button" onclick={() => (only = c.key)} data-testid="symptoms-count">
            <span>{c.name}</span>
            <span class="muted">{times(c.count)} {within}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
  </div>

  <div>
  {#each days as day (day.day)}
    <section data-testid="symptoms-day">
      <h2 class="day">{day.day ? formatDay(day.day) : 'No date'}</h2>
      <ul class="entries">
        {#each day.entries as e (e.id)}
          <li data-testid="symptoms-entry">
            <div class="line">
              <span class="name">{e.name}</span>
              <LoggedBy ids={[e.id]} />
              {#if e.severity !== null}<span class="data" data-testid="symptoms-severity">{e.severity}/10</span>{/if}
            </div>
            {#if e.at && formatTime(e.at)}<span class="muted time">{formatTime(e.at)}</span>{/if}
            {#if e.note}<p class="note" data-testid="symptoms-note">{e.note}</p>{/if}
          </li>
        {/each}
      </ul>
    </section>
  {:else}
    <div class="empty" data-testid="symptoms-empty">
      <p>{range === 'all' ? 'No symptoms logged yet.' : `No symptoms ${within.replace('in', 'in the last')}.`}</p>
      {#if wider}
        <button type="button" onclick={() => (range = wider.key)} data-testid="symptoms-wider">
          Look at {wider.key === 'all' ? 'all of them' : wider.label}
        </button>
      {/if}
    </div>
  {/each}
  </div>
  </div>
{/if}

<style>
  .title {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-bottom: var(--space-4);
  }

  .title h1 {
    margin: 0;
  }

  .segments {
    display: flex;
    gap: var(--space-1);
  }

  .segments button {
    flex: 1;
    min-width: 0;
    font-size: var(--text-sm);
    padding: var(--space-1) var(--space-2);
  }

  .segments button[aria-checked='true'] {
    border-color: var(--action);
    color: var(--action);
    background: var(--action-muted);
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  li + li {
    border-top: 1px solid var(--border);
  }

  .counts {
    margin-top: var(--space-4);
    padding: 0 var(--space-3);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
  }

  .counts button {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    min-height: 48px;
    padding: var(--space-2) 0;
    border: none;
    background: none;
    text-align: left;
  }

  .counts button span:first-child {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .counts .muted {
    flex: none;
    font-size: var(--text-sm);
  }

  .one {
    margin-top: var(--space-4);
    padding: var(--space-3);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
  }

  .one h2 {
    margin: 0;
    font-size: var(--text-lg);
    overflow-wrap: anywhere;
  }

  .one p {
    margin: var(--space-1) 0 var(--space-2);
  }

  .day {
    margin: var(--space-5) 0 var(--space-1);
    font-size: var(--text-base);
  }

  @media screen and (min-width: 720px) {
    .segments {
      max-width: var(--read);
    }

    .split section:first-child .day {
      margin-top: var(--space-4);
    }
  }

  .entries li {
    padding: var(--space-3) 0;
  }

  .line {
    display: flex;
    justify-content: space-between;
    gap: var(--space-3);
  }

  .name {
    min-width: 0;
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .time {
    font-size: var(--text-sm);
  }

  .note {
    margin: var(--space-1) 0 0;
    white-space: pre-line;
    overflow-wrap: anywhere;
  }

  .empty {
    margin-top: var(--space-5);
  }
</style>
