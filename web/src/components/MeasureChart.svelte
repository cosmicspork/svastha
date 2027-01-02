<script lang="ts">
  import { axisTicks, type Reading } from '../lib/measure'
  import type { Band, Standing } from '../lib/targets'

  let {
    readings,
    lines,
    unit,
    span,
    labelledby,
    bands = [],
    standings = new Map(),
    height = 200,
    plain = false,
  }: {
    /** Oldest first, all dated. */
    readings: Reading[]
    /** Names of a reading's values when there is more than one. */
    lines: string[]
    unit: string
    span: [number, number]
    /** The id of the text that says the same thing in words. Without one the
     * chart is hidden from screen readers, so what is around it must say it. */
    labelledby?: string
    /** The target to draw for each line, in the chart's unit. */
    bands?: (Band | null)[]
    /** Where each reading stands against its target, by reading id. */
    standings?: Map<string, (Standing | null)[]>
    height?: number
    /** No legend, for a chart too small to need one explained. */
    plain?: boolean
  } = $props()

  const PAD = { top: 12, right: 12, bottom: 24, left: 40 }
  let width = $state(340)

  const every = $derived(readings.flatMap((r) => r.values.filter((v) => v !== null)))
  const limits = $derived(bands.flatMap((b) => [b?.low, b?.high].filter((n) => typeof n === 'number')))
  const ticks = $derived(axisTicks(Math.min(...every, ...limits), Math.max(...every, ...limits)))

  function x(ms: number): number {
    const [from, to] = span
    const inner = width - PAD.left - PAD.right
    return PAD.left + (to > from ? ((ms - from) / (to - from)) * inner : inner / 2)
  }
  function y(value: number): number {
    const [low, high] = [ticks[0], ticks.at(-1)!]
    return PAD.top + ((high - value) / (high - low)) * (height - PAD.top - PAD.bottom)
  }

  const isOut = (s: Standing | null | undefined): boolean => s === 'above' || s === 'below'
  const anyOut = $derived(readings.some((r) => standings.get(r.id)?.some(isOut)))

  const drawn = $derived(
    (lines.length > 0 ? lines : ['']).map((_, i) =>
      readings.flatMap((r) => {
        const value = r.values[i]
        return value === null || value === undefined ? [] : [{ id: r.id, x: x(r.ms!), y: y(value), out: isOut(standings.get(r.id)?.[i]) }]
      }),
    ),
  )
  // Past this many, the dots touch and hide the line they sit on.
  const dots = $derived(readings.length <= 40)

  const dates = $derived.by(() => {
    const [from, to] = span
    const long = to - from > 300 * 86_400_000
    const text = (ms: number): string =>
      new Date(ms).toLocaleDateString(undefined, long ? { month: 'short', year: 'numeric' } : { month: 'short', day: 'numeric' })
    if (to <= from) return [{ x: x(from), anchor: 'middle', text: text(from) }]
    return [
      { x: x(from), anchor: 'start', text: text(from) },
      { x: x((from + to) / 2), anchor: 'middle', text: text((from + to) / 2) },
      { x: x(to), anchor: 'end', text: text(to) },
    ].filter((d, i, all) => i === 0 || d.text !== all[i - 1].text)
  })

  // The list under the chart holds every value, so pointing is a shortcut for
  // those who can use it rather than the only way to read a point.
  let pointed = $state<Reading | null>(null)
  function point(e: PointerEvent): void {
    const at = e.clientX - (e.currentTarget as SVGElement).getBoundingClientRect().left
    pointed = readings.reduce((best, r) => (Math.abs(x(r.ms!) - at) < Math.abs(x(best.ms!) - at) ? r : best))
  }
  const pointedX = $derived(pointed ? x(pointed.ms!) : 0)
  const pointedDay = $derived(
    pointed ? new Date(pointed.ms!).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '',
  )
</script>

<!-- Spans, because a tile on Today puts the chart inside a button. -->
<span class="chart" bind:clientWidth={width}>
  <svg
    {width}
    {height}
    role={labelledby ? 'img' : undefined}
    aria-hidden={labelledby ? undefined : true}
    aria-labelledby={labelledby}
    onpointermove={point}
    onpointerdown={point}
    onpointerleave={() => (pointed = null)}
    data-testid="measure-chart"
  >
    {#each bands as band, i (i)}
      {#if band}
        {@const top = band.high === null ? PAD.top : y(band.high)}
        {@const bottom = band.low === null ? height - PAD.bottom : y(band.low)}
        <g data-testid="measure-band">
          <!-- Two filled bands would blend into one; with two lines, each
               target is only its limits. -->
          {#if lines.length < 2}
            <rect class="band" x={PAD.left} y={top} width={Math.max(width - PAD.left - PAD.right, 0)} height={bottom - top} />
          {/if}
          {#each [band.low, band.high] as limit, j (j)}
            {#if limit !== null}
              <line class="limit" x1={PAD.left} x2={width - PAD.right} y1={y(limit)} y2={y(limit)} />
            {/if}
          {/each}
        </g>
      {/if}
    {/each}
    {#each ticks as tick (tick)}
      <line class="grid" x1={PAD.left} x2={width - PAD.right} y1={y(tick)} y2={y(tick)} />
      <text x={PAD.left - 8} y={y(tick)} dy="0.32em" text-anchor="end">{tick}</text>
    {/each}
    {#each dates as d (d.anchor)}
      <text x={d.x} y={height - 6} text-anchor={d.anchor}>{d.text}</text>
    {/each}
    {#if pointed}<line class="cross" x1={pointedX} x2={pointedX} y1={PAD.top} y2={height - PAD.bottom} />{/if}
    {#each drawn as line, i (i)}
      <polyline class="line" class:second={i === 1} points={line.map((p) => `${p.x},${p.y}`).join(' ')} />
      {#each line as p, j (p.id)}
        {#if j === line.length - 1}
          <circle class="dot" class:out={p.out} cx={p.x} cy={p.y} r="6" data-testid="measure-latest-dot" />
        {:else if dots || p.out}
          <circle class="dot" class:out={p.out} cx={p.x} cy={p.y} r="4" />
        {/if}
      {/each}
    {/each}
  </svg>
  {#if pointed}
    <span class="tip" style:left="{Math.min(Math.max(pointedX, 64), width - 64)}px" aria-hidden="true">
      <strong>{pointed.shown} {unit}</strong>
      <span>{pointedDay}</span>
    </span>
  {/if}
</span>

{#if !plain && (lines.length > 1 || limits.length > 0 || anyOut)}
  <div class="legend" aria-hidden="true">
    {#each lines as line, i (line)}
      <span>
        <svg width="24" height="8"><line class="line" class:second={i === 1} x1="0" x2="24" y1="4" y2="4" /></svg>
        {line}
      </span>
    {/each}
    {#if limits.length > 0}
      <span>
        <svg width="24" height="12">
          {#if lines.length < 2}<rect class="band" width="24" height="12" />{/if}
          <line class="limit" x1="0" x2="24" y1="6" y2="6" />
        </svg>
        Target
      </span>
    {/if}
    {#if anyOut}
      <span>
        <svg width="12" height="12"><circle class="dot out" cx="6" cy="6" r="4" /></svg>
        Outside target
      </span>
    {/if}
  </div>
{/if}

<style>
  .chart {
    display: block;
    position: relative;
  }

  .chart > svg {
    display: block;
    /* Let a vertical swipe that starts on the chart scroll the page. */
    touch-action: pan-y;
  }

  text {
    font-family: var(--font-data);
    font-size: 11px;
    fill: var(--muted);
  }

  .grid {
    stroke: var(--grid);
  }

  .cross {
    stroke: var(--muted);
  }

  .line {
    fill: none;
    stroke: var(--cat-vital);
    stroke-width: 2;
    stroke-linejoin: round;
    stroke-linecap: round;
  }

  .line.second {
    stroke-dasharray: 5 4;
  }

  .dot {
    fill: var(--cat-vital);
    stroke: var(--bg);
    stroke-width: 2;
  }

  .dot.out {
    fill: var(--bg);
    stroke: var(--flare-ink);
  }

  .band {
    fill: var(--band);
  }

  .limit {
    stroke: var(--action);
    stroke-dasharray: 2 4;
  }

  .tip {
    position: absolute;
    top: 0;
    transform: translateX(-50%);
    display: flex;
    flex-direction: column;
    padding: var(--space-1) var(--space-2);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-1);
    font-size: var(--text-xs);
    white-space: nowrap;
    pointer-events: none;
  }

  .tip span {
    color: var(--muted);
  }

  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1) var(--space-4);
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .legend span {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
  }
</style>
