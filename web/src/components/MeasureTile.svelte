<script lang="ts">
  import { ago, type Tile } from '../lib/today'
  import LoggedBy from './LoggedBy.svelte'
  import { tablet } from '../lib/detail-pane.svelte'
  import MeasureChart from './MeasureChart.svelte'
  import Sparkline from './Sparkline.svelte'

  /** Opens the measure; left out where there is no page to open. */
  let { tile: t, onclick }: { tile: Tile; onclick?: () => void } = $props()
</script>

<svelte:element
  this={onclick ? 'button' : 'div'}
  role={onclick ? 'button' : undefined}
  type={onclick ? 'button' : undefined}
  class="tile"
  class:out={t.flag}
  {onclick}
  data-testid="today-tile-{t.key}"
>
  <span class="name">{t.name}{#if t.flag}<span class="flag" data-testid="today-flag-{t.key}">{t.flag}</span>{/if}</span>
  <span class="val">{t.value} <span class="unit">{t.unit}</span></span>
  {#if !tablet.current}<span class="spark"><Sparkline lines={t.spark} bands={t.bands} /></span>{/if}
  <span class="when">
    {t.at ? ago(t.at) : 'No date in source'} <LoggedBy ids={[t.id]} />{#if t.target}<br />Target {t.target}{/if}
  </span>
  {#if tablet.current && t.chart}
    <span class="plot"><MeasureChart {...t.chart} height={150} plain /></span>
  {/if}
</svelte:element>

<style>
  .tile {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: var(--space-1) var(--space-3);
    width: 100%;
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
    color: var(--text);
    text-align: left;
  }

  .tile.out {
    border-left: 4px solid var(--flare);
    padding-left: calc(var(--space-4) - 3px);
  }

  .name {
    grid-column: 1 / -1;
    display: flex;
    flex-wrap: wrap;
    gap: 0 var(--space-2);
    color: var(--muted);
    font-size: var(--text-sm);
    overflow-wrap: anywhere;
  }

  .flag {
    color: var(--flare-ink);
    font-weight: 700;
  }

  .val {
    font-family: var(--font-display);
    font-size: var(--text-2xl);
    line-height: 1.1;
    overflow-wrap: anywhere;
  }

  .unit {
    font-family: var(--font-body);
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .when {
    grid-column: 1;
    color: var(--muted);
    font-size: var(--text-sm);
  }

  .spark {
    grid-row: 2 / 4;
    grid-column: 2;
    align-self: center;
  }

  .plot {
    grid-column: 1 / -1;
    margin-top: var(--space-2);
  }

  @media screen and (min-width: 720px) {
    .tile {
      height: 100%;
      align-content: start;
    }
  }

  button.tile:hover {
    border-color: var(--action);
  }
</style>
