<script lang="ts">
  import { onMount } from 'svelte'
  import { navigate } from '../lib/router.svelte'
  import { allEvents, type StoredEvent } from '../lib/events'
  import { loadHiddenIds } from '../lib/curation'
  import { loadDictionaryIndex, dictionaryStatus } from '../lib/dictionary'
  import { categorize } from '../lib/category'
  import { buildCodeNameIndex } from '../lib/code-names'
  import { VITALS } from '../lib/codes'
  import { friendlySource } from '../lib/provenance'
  import { focusedEventId } from '../lib/spine-focus'
  import { formatTime } from '../lib/time'
  import {
    MEASURE_RANGES,
    buildMeasure,
    chartSpan,
    describeReadings,
    measureName,
    openingRange,
    readingsIn,
    type MeasureRange,
    type Reading,
  } from '../lib/measure'
  import EventDetail from '../components/EventDetail.svelte'
  import MeasureChart from '../components/MeasureChart.svelte'

  let { key }: { key: string } = $props()

  let events = $state.raw<StoredEvent[]>([])
  let hiddenIds = $state.raw<Set<string>>(new Set())
  let dictionary = $state.raw<Map<string, string>>(new Map())
  let loaded = $state(false)
  /** What the person picked; until then the page opens on a range with a line
   * in it. */
  let picked = $state<MeasureRange | null>(null)
  let openId = $state<string | null>(null)

  onMount(async () => {
    ;[events, hiddenIds] = await Promise.all([allEvents(), loadHiddenIds()])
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
  const measure = $derived(buildMeasure(key, events, hiddenIds))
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

  function openInTimeline(r: Reading): void {
    focusedEventId.set(r.id)
    navigate('#/timeline')
  }
</script>

{#if loaded}
  <h1 data-testid="measure-name">{name}</h1>

  {#if latest}
    <p class="hero" data-testid="measure-latest">
      <span class="val">{latest.shown}</span>
      <span class="unit">{measure.series[0].unit}</span>
      <span class="muted">{when(latest)}</span>
    </p>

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
          />
        {/if}
        <p class="muted words" id="measure-words-{i}" data-testid="measure-words">
          {describeReadings(inRange, measure.lines, series.unit, range)}
        </p>
      {/if}

      {#if i === 0 && isVital}
        <button type="button" class="tonal" onclick={() => navigate('#/log/vitals')} data-testid="measure-add">
          Add a reading
        </button>
      {/if}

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
              <span class="num">{r.shown} <span class="unit">{series.unit}</span></span>
              <span class="muted sub">
                {when(r)} · {friendlySource(r.event.provenance.source)}{r.converted
                  ? ` · Stored as ${r.stored}`
                  : ''}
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
    </section>
  {:else}
    {#if isVital}
      <button type="button" class="tonal" onclick={() => navigate('#/log/vitals')} data-testid="measure-add">
        Add a reading
      </button>
    {/if}
  {/each}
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
