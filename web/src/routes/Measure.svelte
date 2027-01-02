<script lang="ts">
  import { onMount } from 'svelte'
  import { navigate } from '../lib/router.svelte'
  import { allEvents, type StoredEvent } from '../lib/events'
  import { fingerprint } from '../lib/exchange'
  import { provideRecord } from '../lib/record'
  import { manages } from '../lib/roles'
  import { getShare, sharedEventsFor, standingAccess, type Share } from '../lib/shared'
  import {
    allPriorities,
    allReminders,
    allTargets,
    loadHiddenIds,
    setPriority,
    type ConceptPriority,
    type Reminder,
    type Target,
  } from '../lib/curation'
  import { loadDictionaryIndex, dictionaryStatus } from '../lib/dictionary'
  import { categorize } from '../lib/category'
  import { buildCodeNameIndex } from '../lib/code-names'
  import { VITALS, VITAL_CONTEXTS, vitalContext, type VitalContext } from '../lib/codes'
  import { friendlySource } from '../lib/provenance'
  import { focusedEventId } from '../lib/spine-focus'
  import { formatTime } from '../lib/time'
  import { conceptKey } from '../lib/summary'
  import { pinsOf } from '../lib/today'
  import { logKindOf, scheduleText } from '../lib/reminders'
  import { Icon } from '@svastha/ui/svelte'
  import {
    MEASURE_RANGES,
    buildMeasure,
    chartSpan,
    describeReadings,
    measureKey,
    measureName,
    openingRange,
    readingsIn,
    substanceOf,
    type MeasureRange,
    type Reading,
  } from '../lib/measure'
  import {
    bandIn,
    describeStandings,
    flagText,
    readingStandings,
    sharedTarget,
    targetsText,
  } from '../lib/targets'
  import { desktop, tablet } from '../lib/detail-pane.svelte'
  import EventDetail from '../components/EventDetail.svelte'
  import LoggedBy from '../components/LoggedBy.svelte'
  import { provideNamesOf } from '../lib/logged-by'
  import MeasureChart from '../components/MeasureChart.svelte'
  import ReminderSheet from '../components/ReminderSheet.svelte'
  import TargetSheet from '../components/TargetSheet.svelte'

  // In your own record, or in one you co-manage with `ed`.
  let { key, ed }: { key: string; ed?: string } = $props()
  // svelte-ignore state_referenced_locally
  provideNamesOf(ed)
  // svelte-ignore state_referenced_locally
  provideRecord(ed)
  let share = $state.raw<Share | undefined>()
  const allowed = $derived(!ed || (!!share && manages(standingAccess(share))))
  const personName = $derived(share ? share.label || fingerprint(share.ownerEd) : '')

  let events = $state.raw<StoredEvent[]>([])
  let hiddenIds = $state.raw<Set<string>>(new Set())
  let dictionary = $state.raw<Map<string, string>>(new Map())
  let targets = $state.raw<Map<string, Target>>(new Map())
  let priorities = $state.raw<Map<string, ConceptPriority>>(new Map())
  let reminders = $state.raw<Map<string, Reminder>>(new Map())
  let settingTarget = $state(false)
  let reminding = $state(false)
  /** Which readings the page shows; null for all of them. */
  let context = $state<VitalContext | null>(null)
  let loaded = $state(false)
  /** What the person picked; until then the page opens on a range with a line
   * in it. */
  let picked = $state<MeasureRange | null>(null)
  let openId = $state<string | null>(null)

  onMount(async () => {
    ;[events, hiddenIds, targets, priorities, reminders] = await Promise.all([
      ed ? sharedEventsFor(ed) : allEvents(),
      loadHiddenIds(ed),
      allTargets(ed),
      allPriorities(ed),
      allReminders(ed),
    ])
    if (ed) share = await getShare(ed)
    loaded = true
  })

  $effect(() => {
    void $dictionaryStatus.version
    void $dictionaryStatus.enabled
    void loadDictionaryIndex().then((d) => (dictionary = d))
  })

  const now = new Date()
  const PAGE = 30
  let limit = $state(PAGE)

  const name = $derived(measureName(key, buildCodeNameIndex(events), dictionary))
  const isVital = $derived(VITALS.some((v) => v.key === key))
  /** The contexts this measure has readings in, in the entry form's order. */
  const contexts = $derived.by(() => {
    const found = new Set(
      events.flatMap(({ event: e }) => (!hiddenIds.has(e.id) && measureKey(e) === key ? [vitalContext(e.code)] : [])),
    )
    return VITAL_CONTEXTS.filter((c) => found.has(c.key))
  })
  const measure = $derived(buildMeasure(key, events, hiddenIds, context))
  const targetWords = $derived(targetsText(key, targets))
  const standingsOf = (r: Reading) => readingStandings(r, key, targets)
  const latest = $derived(measure.series[0]?.readings[0])
  const range = $derived(picked ?? openingRange(measure.series[0], now))

  // The heading names the day even when it is today, unlike the timeline: a
  // reading's age is the first thing to know about it.
  function when(r: Reading): string {
    if (!r.at) return 'No date in source'
    const day = new Date(`${r.at.slice(0, 10)}T00:00:00`).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    })
    const time = formatTime(r.at)
    return time ? `${day}, ${time}` : day
  }

  const contextLabel = (r: Reading): string => VITAL_CONTEXTS.find((c) => c.key === r.context)?.label ?? ''

  async function targetSaved(savedFor: VitalContext | null): Promise<void> {
    targets = await allTargets(ed)
    settingTarget = false
    // Show the readings the new target covers, so its band is on the chart.
    if (savedFor && contexts.some((c) => c.key === savedFor)) context = savedFor
  }

  const pins = $derived(pinsOf(key, events, priorities))

  async function toggleWatch(): Promise<void> {
    if (pins.length > 0) for (const concept of pins) await setPriority(concept, '', ed)
    // The latest reading over all contexts, so the filter on screen has no say
    // in which of the measure's codes holds the pin.
    else if (newest) await setPriority(conceptKey(newest), 'pinned', ed)
    priorities = await allPriorities(ed)
  }

  const newest = $derived(buildMeasure(key, events, hiddenIds).series[0]?.readings[0]?.event)

  /** What a reminder set from here asks for: the readings on screen. */
  const about = $derived({ log: (newest && logKindOf(newest)) ?? 'vitals', measure: context ? `${key}#${context}` : key })
  const reminded = $derived(
    [...reminders.values()].filter((r) => !r.paused && (r.measure === key || contexts.some((c) => r.measure === `${key}#${c.key}`))),
  )

  async function reminderSaved(): Promise<void> {
    reminders = await allReminders(ed)
    reminding = false
  }

  function openInTimeline(r: Reading): void {
    focusedEventId.set(r.id)
    navigate(ed ? `#/person/${ed}/timeline` : '#/timeline')
  }
</script>

{#snippet targetRow()}
  <div class="target" data-testid="measure-target">
    <p>
      {#if targetWords}
        <strong>Target</strong> {targetWords}
        <span class="muted sub">{ed ? 'A target set in this record' : 'Your own target'}, not a lab range.</span>
      {:else}
        <strong>No target set</strong>
        <span class="muted sub">Set one to see a band on the chart and a flag on readings outside it.</span>
      {/if}
    </p>
    <button type="button" onclick={() => (settingTarget = true)} data-testid="measure-target-edit">
      {targetWords ? 'Change' : 'Set a target'}
    </button>
  </div>
{/snippet}

{#snippet flag(r: Reading)}
  {@const text = flagText(standingsOf(r), measure.lines)}
  {#if text}<span class="flag" data-testid="measure-flag">{text}</span>{/if}
{/snippet}

{#if loaded && !allowed}
  <h1>Not open to you</h1>
  <p class="muted" data-testid="measure-refused">You do not co-manage this record.</p>
  <button onclick={() => navigate(`#/person/${ed}`)}>Back to their record</button>
{:else if loaded}
  <h1 data-testid="measure-name">{name}{ed ? ` for ${personName}` : ''}</h1>

  {#if latest}
    <p class="hero" data-testid="measure-latest">
      <span class="val">{latest.shown}</span>
      <span class="unit">{measure.series[0].unit}</span>
      {@render flag(latest)}
      <span class="muted">{when(latest)}</span>
      <LoggedBy ids={[latest.id]} />
    </p>
    <div class="acts">
    <button type="button" class="watch" aria-pressed={pins.length > 0} onclick={toggleWatch} data-testid="measure-watch">
      <Icon name="pin" />
      {pins.length > 0 ? 'Watching on Today' : 'Watch on Today'}
    </button>
    <button type="button" class="watch" onclick={() => (reminding = true)} data-testid="measure-remind">
      <Icon name="clock" />
      Remind me
    </button>
    </div>
    {#if reminded.length > 0}
      <p class="muted" data-testid="measure-reminders">
        Reminders: {reminded.map(scheduleText).join('; ')}. <a href={ed ? `#/person/${ed}/reminders` : '#/settings/reminders'}>Change</a>
      </p>
    {/if}

    {#if contexts.length > 0}
      <div class="segments" role="radiogroup" aria-label="Which readings">
        {#each [{ key: null, label: 'All readings' }, ...contexts] as c (c.key)}
          <button
            type="button"
            role="radio"
            aria-checked={context === c.key}
            onclick={() => (context = c.key)}
            data-testid="measure-context-{c.key ?? 'all'}"
          >
            {c.label}
          </button>
        {/each}
      </div>
    {/if}

    {#if measure.series.some((s) => s.readings.length > 1)}
      <div class="segments" role="radiogroup" aria-label="Range">
        {#each MEASURE_RANGES as r (r.key)}
          <button
            type="button"
            role="radio"
            aria-checked={range === r.key}
            onclick={() => (picked = r.key)}
            data-testid="measure-range-{r.key}"
          >
            {r.label}
          </button>
        {/each}
      </div>
    {/if}
  {:else}
    <p data-testid="measure-empty">No readings yet.</p>
  {/if}

  {#each measure.series as series, i (series.unit)}
    {@const inRange = readingsIn(series, range, now)}
    <section aria-label={i === 0 ? 'Readings' : `Readings ${series.unit ? `in ${series.unit}` : 'with no unit'}`} data-testid="measure-series">
      {#if i > 0}
        <h2>{series.unit ? `In ${series.unit}` : 'With no unit'}</h2>
        <p class="muted">These cannot be converted to {measure.series[0].unit || 'the unit above'}, so they are shown apart.</p>
      {/if}

      <div class="split lead">
      <div class="keep">
      {#if series.readings.length === 1}
        <p class="muted" data-testid="measure-single">
          One reading so far. A line appears once there are two.
        </p>
      {:else}
        {#if inRange.length > 0}
          <MeasureChart
            readings={inRange}
            lines={measure.lines}
            unit={series.unit}
            span={chartSpan(inRange, range, now)}
            labelledby="measure-words-{i}"
            height={desktop.current ? 360 : tablet.current ? 280 : 200}
            bands={(measure.lines.length > 0 ? measure.lines : ['']).map((_, line) =>
              bandIn(sharedTarget(inRange, key, line, targets), series, substanceOf(key)),
            )}
            standings={new Map(inRange.map((r) => [r.id, standingsOf(r)]))}
          />
        {/if}
        <p class="muted words" id="measure-words-{i}" data-testid="measure-words">
          {describeReadings(inRange, measure.lines, series.unit, range)}
          {describeStandings(inRange, key, targets)}
        </p>
      {/if}

      {#if i === 0}
        {@render targetRow()}
        {#if isVital}
          <button type="button" class="tonal" onclick={() => navigate(ed ? `#/person/${ed}/log/vitals` : '#/log/vitals')} data-testid="measure-add">
            Add a reading
          </button>
        {/if}
      {/if}

      </div>
      <div>
      <h3>Every reading</h3>
      <ul>
        {#each series.readings.slice(0, limit) as r (r.id)}
          {@const open = openId === r.id}
          <li data-testid="measure-reading">
            <button
              type="button"
              class="reading"
              aria-expanded={open}
              onclick={() => (openId = open ? null : r.id)}
              data-testid="measure-reading-toggle"
            >
              <span class="num">{r.shown} <span class="unit">{series.unit}</span> {@render flag(r)}</span>
              <span class="muted sub">
                {when(r)} · {contextLabel(r) ? `${contextLabel(r)} · ` : ''} {friendlySource(r.event.provenance.source)}{r.converted
                  ? ` · Stored as ${r.stored}`
                  : ''}
                <LoggedBy ids={[r.id]} />
              </span>
            </button>
            {#if open}
              <EventDetail
                effectiveAt={r.at}
                kind={r.event.kind}
                code={r.event.code}
                value={r.stored}
                source={r.event.provenance.source}
                sourceDoc={r.event.provenance.source_doc}
                category={categorize(r.event)}
                ids={[r.id]}
                testid="measure-reading-detail"
              />
              {#if r.at}
                <button type="button" class="ghost" onclick={() => openInTimeline(r)} data-testid="measure-open-timeline">
                  Open in timeline
                </button>
              {/if}
            {/if}
          </li>
        {/each}
      </ul>
      {#if series.readings.length > limit}
        <button type="button" class="ghost" onclick={() => (limit += PAGE)} data-testid="measure-older">
          Show older readings
        </button>
      {/if}
      </div>
      </div>
    </section>
  {:else}
    {@render targetRow()}
    {#if isVital}
      <button type="button" class="tonal" onclick={() => navigate(ed ? `#/person/${ed}/log/vitals` : '#/log/vitals')} data-testid="measure-add">
        Add a reading
      </button>
    {/if}
  {/each}

  {#if settingTarget}
    <TargetSheet
      measure={key}
      {name}
      {targets}
      {context}
      readingUnits={measure.series.map((s) => s.code?.code ?? '')}
      onclose={() => (settingTarget = false)}
      onsaved={targetSaved}
    />
  {:else if reminding}
    <ReminderSheet
      {about}
      nameIndex={buildCodeNameIndex(events)}
      {dictionary}
      onclose={() => (reminding = false)}
      onsaved={reminderSaved}
    />
  {/if}
{/if}

<style>
  h1 {
    overflow-wrap: anywhere;
    margin-bottom: var(--space-2);
  }

  h2 {
    font-size: var(--text-lg);
    margin: 0;
  }

  h3 {
    font-size: var(--text-base);
    margin: var(--space-5) 0 var(--space-1);
  }

  .hero {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--space-1) var(--space-2);
    margin: 0 0 var(--space-4);
  }

  .val {
    font-family: var(--font-data);
    font-size: var(--text-3xl);
    line-height: 1.1;
  }

  .acts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-bottom: var(--space-4);
  }

  .watch {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
  }

  .watch[aria-pressed='true'] {
    border-color: var(--action);
    background: var(--action-muted);
  }

  .segments {
    display: flex;
    gap: var(--space-1);
    margin-bottom: var(--space-4);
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

  section + section {
    margin-top: var(--space-6);
    padding-top: var(--space-5);
    border-top: 1px solid var(--border);
  }

  .words {
    font-size: var(--text-sm);
    margin: var(--space-2) 0 var(--space-4);
  }

  .target {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
    padding: var(--space-3) 0;
    border-block: 1px solid var(--border);
  }

  .target p {
    margin: 0;
    min-width: 0;
  }

  .target .sub {
    display: block;
  }

  .target button {
    flex: none;
  }

  .flag {
    padding: 2px var(--space-2);
    border-radius: var(--radius-sm);
    background: var(--flare-muted);
    color: var(--flare-ink);
    font-family: var(--font-body);
    font-size: var(--text-sm);
  }

  @media screen and (min-width: 720px) {
    h3 {
      margin-top: 0;
    }

    .segments,
    .target {
      max-width: var(--read);
    }
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  li + li {
    border-top: 1px solid var(--border);
  }

  .reading {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    width: 100%;
    min-height: 48px;
    padding: var(--space-2) 0;
    border: none;
    background: none;
    text-align: left;
  }

  .num {
    font-family: var(--font-data);
    font-size: var(--text-lg);
  }

  .unit {
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .sub {
    font-size: var(--text-sm);
    overflow-wrap: anywhere;
  }
</style>
