<script lang="ts">
  import type { Band } from '../lib/targets'

  // A shape at a glance, hidden from screen readers: the tile around it says the
  // latest value, its flag and its target in words, and links to the full chart.
  let { lines, bands = [] }: { lines: (number | null)[][]; bands?: (Band | null)[] } = $props()

  const W = 112
  const H = 44
  const PAD = 5

  const limits = $derived(bands.flatMap((b) => [b?.low, b?.high]).filter((v) => typeof v === 'number'))
  const all = $derived([...lines.flat().filter((v) => v !== null), ...limits])
  const low = $derived(Math.min(...all))
  const span = $derived(Math.max(...all) - low || 1)
  const y = (v: number) => H - PAD - ((v - low) / span) * (H - 2 * PAD)
  const x = (i: number, n: number) => PAD + (i * (W - 2 * PAD)) / (n - 1)

  /** Two lines are one measure's pair, whose bands would overlap, so a pair's
   * limits are drawn as edges. */
  const band = $derived(lines.length === 1 ? bands[0] : null)
  const path = (values: (number | null)[]) =>
    values.flatMap((v, i) => (v === null ? [] : [`${x(i, values.length).toFixed(1)} ${y(v).toFixed(1)}`])).join(' L')
</script>

{#if (lines[0]?.length ?? 0) > 1}
  <svg viewBox="0 0 {W} {H}" aria-hidden="true">
    {#if band}
      {@const top = band.high === null ? 0 : y(band.high)}
      {@const bottom = band.low === null ? H : y(band.low)}
      <rect x="0" y={top} width={W} height={Math.max(2, bottom - top)} rx="2" />
    {:else}
      {#each limits as limit, i (i)}<line x1="0" x2={W} y1={y(limit)} y2={y(limit)} />{/each}
    {/if}
    {#each lines as values, i (i)}
      {@const d = path(values)}
      {#if d}<path d="M{d}" class:second={i > 0} />{/if}
    {/each}
  </svg>
{/if}

<style>
  svg {
    display: block;
    width: 112px;
    height: 44px;
  }
  rect {
    fill: var(--band);
  }
  line {
    stroke: var(--action);
    stroke-dasharray: 3 4;
    opacity: 0.7;
  }
  path {
    fill: none;
    stroke: var(--cat-vital);
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .second {
    stroke-width: 1.5;
    stroke-dasharray: 4 3;
  }
</style>
