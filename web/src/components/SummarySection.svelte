<script lang="ts">
  import type { Snippet } from 'svelte'
  import { medicationFrequency, allergySubline, type AllergyGroup, type SummaryRow } from '../lib/summary'
  import LoggedBy from './LoggedBy.svelte'
  import { namesHere } from '../lib/logged-by'
  import { REGIMEN_ROUTE_LABELS, ALLERGY_CATEGORY_LABELS } from '../lib/curation'
  import {
    startSwipe,
    trackSwipe,
    resolveSwipe,
    isSwiping,
    SWIPE_THRESHOLD_PX,
    type Swipe,
  } from '../lib/swipe'

  import { DetailPane } from '../lib/detail-pane.svelte'

  let {
    title,
    rows,
    hueClass,
    alwaysShow = false,
    emptyText = '',
    dictionaryEnabled = false,
    coveredSystems = new Set<string>(),
    readonly = false,
    heading = 'h2',
    frequency = false,
    headingHidden = false,
    curateLabel = 'Edit',
    detailLabel = 'Value',
    inactiveChip = '',
    allergy = false,
    groups,
    onrowtap,
    onviewtimeline,
    onmeasure,
    hasMeasure = () => true,
    targetOf = () => '',
    detail = new DetailPane(),
    rowAction,
  }: {
    title: string
    rows: SummaryRow[]
    /** A `cat-*` class from base.css tinting the section's leading dot. */
    hueClass: string
    /** Render even when empty (Allergies — clinical absence can't be proven
     * from imported data, so the section must not just vanish). */
    alwaysShow?: boolean
    emptyText?: string
    /** Whether the offline code dictionary (see lib/dictionary.ts) is enabled —
     * changes the hint shown under an unresolved row's code. */
    dictionaryEnabled?: boolean
    /** The shortened system names the installed dictionary actually covers
     * (`shortenSystem`'d, so they compare against `row.coding.system`). A code
     * in a system outside this set can never be named by a dictionary update,
     * and the hint says so rather than promising one. */
    coveredSystems?: Set<string>
    /** True for a recipient's read-only render (doctor-share preview / Person
     * view), which has no Settings screen to point the "download it" hint at. */
    readonly?: boolean
    /** The section heading level. A sub-group (Current/Stopped, Active/Resolved)
     * renders `h3` under the parent's `h2`; standalone sections keep `h2`. */
    heading?: 'h2' | 'h3'
    /** Medication rows only: show how often it is taken on its own line under
     * the name, with where the row came from. */
    frequency?: boolean
    /** Hide the heading visually while keeping it in the accessibility tree.
     * The medications page's catch-all shelf is deliberately unlabelled on
     * screen — it is the rows that have *no* label — but a screen reader still
     * needs the group named, and the testid derives from `title` either way. */
    headingHidden?: boolean
    /** What the curate action is called on this section's rows ("Mark past or
     * rename"), used on the swipe-right label and the panel button. */
    curateLabel?: string
    /** What `row.detail` is called in the expanded panel — "Dose" for meds,
     * "Doses" for immunizations, a measured "Value" elsewhere. */
    detailLabel?: string
    /** A chip naming an inactive row's status ("Resolved"), for a section that
     * lists inactive rows among active ones — a pinned resolved problem leads
     * the active Problems list rather than hiding behind the resolved toggle,
     * and must not read as active there. Empty renders no chip. */
    inactiveChip?: string
    /** Allergy rows: the reaction/category sub-line, the severe chip, and the
     * recorded details in the panel. */
    allergy?: boolean
    /** Allergies only, once at least one has a category (see summary.ts's
     * `allergyGroups`): sub-headings over `rows`, which is ignored then. */
    groups?: AllergyGroup[] | null
    /** Owner-only: opens the status/name action sheet. Reached by the panel's
     * curate button or a swipe right — never a plain tap, which expands the
     * row. Absent (or `readonly`) drops both affordances. */
    onrowtap?: (row: SummaryRow) => void
    /** Jump to this concept on the timeline. Reached by the panel's button or a
     * swipe left. Absent drops both. */
    onviewtimeline?: (row: SummaryRow) => void
    /** Open this row's readings over time. Absent drops the button. */
    onmeasure?: (row: SummaryRow) => void
    /** Whether a row holds numbers at all: a result can be words. */
    hasMeasure?: (row: SummaryRow) => boolean
    /** The owner's target for what a row measures, in words, or ''. */
    targetOf?: (row: SummaryRow) => string
    /** Which rows are open, shared by the sections of one list so that a wide
     * screen shows one of them beside it. */
    detail?: DetailPane
    /** A control beside the row, for the one thing a section's rows are there to
     * have done. Beside and not inside: the row is itself a button. */
    rowAction?: Snippet<[SummaryRow]>
  } = $props()

  // A recipient is never sent the overlay (see ClinicianSummary), so their rows
  // expand and link to the timeline but never offer the action sheet.
  const canCurate = $derived(!readonly && onrowtap !== undefined)
  const canViewTimeline = $derived(onviewtimeline !== undefined)
  const grouped = $derived(allergy && !!groups)

  // --- swipe: right = curate, left = see on timeline ---
  // One finger at a time, so a single active-row cursor is enough; the gesture
  // rules live in lib/swipe.ts.
  let activeKey = $state<string | null>(null)
  let swipe = $state<Swipe>(startSwipe(0, 0))
  // A committed horizontal drag ends with a click on the same button; that one
  // must not also expand the row.
  let swallowClick = false

  const offset = (row: SummaryRow): number =>
    activeKey === row.key && isSwiping(swipe) ? swipe.dx : 0

  function onDown(e: PointerEvent, row: SummaryRow): void {
    if (!canCurate && !canViewTimeline) return
    activeKey = row.key
    swipe = startSwipe(e.clientX, e.clientY)
    swallowClick = false
  }

  function onMove(e: PointerEvent): void {
    if (activeKey === null) return
    const before = swipe.axis
    swipe = trackSwipe(swipe, e.clientX, e.clientY)
    if (swipe.axis === 'y') {
      activeKey = null // vertical — let the page scroll
      return
    }
    if (isSwiping(swipe)) {
      swallowClick = true
      // Capture on the lock, once: the finger may leave the row's box mid-drag.
      if (before === null) (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    }
  }

  function onUp(row: SummaryRow): void {
    if (activeKey === null) return
    const action = resolveSwipe(swipe)
    // Guard each direction on its own affordance: a swipe toward an action the
    // row doesn't have does nothing rather than falling through to the other.
    if (action === 'right' && canCurate) onrowtap?.(row)
    else if (action === 'left' && canViewTimeline) onviewtimeline?.(row)
    activeKey = null
    swipe = startSwipe(0, 0)
  }

  function onClick(key: string): void {
    if (swallowClick) {
      swallowClick = false
      return
    }
    detail.press(key)
  }

  /** date-part only, parsed as local midnight to avoid a timezone shift on a
   * date-only clinical fact; year included because onset/result years matter. */
  function fmtDate(iso: string): string {
    const d = new Date(`${iso.slice(0, 10)}T00:00:00`)
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
  }

  /** The hint under an unresolved row's code, in three states:
   *
   * - dictionary off: point at Settings. Empty for a read-only recipient —
   *   there's no Settings screen to send them to, so the code alone has to
   *   speak for itself.
   * - dictionary on, but nothing ships for this code's system (NDC, CPT):
   *   say so. "The dictionary may name it after an
   *   update" would be a promise no update can keep.
   * - dictionary on and the system covered: the code is genuinely absent from
   *   this edition, and a later one may carry it. */
  function unresolvedHint(row: SummaryRow): string {
    if (!dictionaryEnabled) {
      return readonly ? '' : 'download the code dictionary in Settings to name coded entries'
    }
    if (row.coding && !coveredSystems.has(row.coding.system)) {
      return `no dictionary available for ${row.coding.system} codes`
    }
    return 'no name found — the dictionary may name it after an update'
  }

  const names = namesHere()

  const panelId = (key: string): string => `sum-panel-${key.replace(/[^a-zA-Z0-9]+/g, '-')}`

  const ORIGIN_LABELS = { records: 'from records', self: 'added by you', both: 'records + you' } as const

  function openRegimen(e: Event, row: SummaryRow): void {
    e.stopPropagation()
    onrowtap?.(row)
  }
</script>

{#if rows.length > 0 || alwaysShow}
  <section class="section" data-testid="summary-section-{title.toLowerCase().replace(/\s+/g, '-')}">
    <svelte:element
      this={heading}
      class="section-head"
      class:sub={heading === 'h3'}
      class:visually-hidden={headingHidden}
    >
      <span class="dot {hueClass}" aria-hidden="true"></span>
      {title}
    </svelte:element>
    {#if rows.length === 0}
      <p class="empty muted" data-testid="summary-empty">{emptyText}</p>
    {:else if groups}
      {#each groups as group (group.id)}
        <h3 class="group-head" data-testid="summary-group-{group.id}">{group.title}</h3>
        {@render rowList(group.rows)}
      {/each}
    {:else}
      {@render rowList(rows)}
    {/if}
  </section>
{/if}

{#snippet rowList(list: SummaryRow[])}
      <ul class="rows">
        {#each list as row (row.key)}
          {@const open = detail.isOpen(row.key)}
          {@const dx = offset(row)}
          <li
            class="row-item"
            data-testid="summary-row"
            data-status={row.status}
            data-pinned={row.pinned ? 'true' : undefined}
          >
            <div class="face">
              <div class="swipe-frame">
                <!-- Swipe affordances, revealed as the face slides off them. -->
                {#if canCurate}
                  <span class="action curate" aria-hidden="true" style:opacity={dx > 8 ? 1 : 0}>
                    {curateLabel}
                  </span>
                {/if}
                {#if canViewTimeline}
                  <span class="action timeline" aria-hidden="true" style:opacity={dx < -8 ? 1 : 0}>
                    Timeline
                  </span>
                {/if}
                <button
                  type="button"
                  class="row md-row"
                  class:picked={open}
                  class:sliding={activeKey === row.key && isSwiping(swipe)}
                  class:armed={Math.abs(dx) >= SWIPE_THRESHOLD_PX}
                  style:transform={dx === 0 ? undefined : `translateX(${dx}px)`}
                  aria-expanded={open}
                  aria-controls={panelId(row.key)}
                  onpointerdown={(e) => onDown(e, row)}
                  onpointermove={onMove}
                  onpointerup={() => onUp(row)}
                  onpointercancel={() => onUp(row)}
                  onclick={() => onClick(row.key)}
                  data-testid="summary-row-trigger"
                >
                  <span class="row-main">
                    {#if row.pinned}
                      <span class="pin" data-testid="summary-pinned">
                        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M12 17v5" /><path d="M9 10.76V6h6v4.76l2 3.24H7z" /><path d="M8 3h8" />
                        </svg>
                        <span class="visually-hidden">Pinned:</span>
                      </span>
                    {/if}
                    <span class="label-stack">
                      {#if row.nameResolved}
                        <span class="label" data-testid="summary-label">{row.label}</span>
                      {:else}
                        <!-- Nothing named this concept, so the coding IS the row's
                             identity — without it every unnamed entry would read
                             "Unnamed entry" and be indistinguishable. Named rows
                             keep their code in the panel, out of the way. -->
                        <span class="label" data-testid="summary-label"
                          >{row.label} ·
                          <span class="code data">{row.coding?.system} {row.coding?.code}</span></span
                        >
                        {@const hint = unresolvedHint(row)}
                        {#if hint}
                          <span class="hint" data-testid="summary-unnamed-hint">{hint}</span>
                        {/if}
                      {/if}
                      {#if frequency}
                        {@const f = medicationFrequency(row)}
                        <span class="freq-line" data-testid="summary-frequency-line">
                          {#if f.kind !== 'missing'}
                            <span class="freq" data-testid="summary-frequency">{f.text}</span>
                          {:else if canCurate}
                            <!-- Not a nested <button>: the whole row is one. Swallow the
                                 pointer and click so the row neither expands nor starts a
                                 swipe, and open the same editor "Edit details" opens. -->
                            <span
                              class="freq gap"
                              role="button"
                              tabindex="0"
                              data-testid="summary-frequency-missing"
                              onpointerdown={(e) => e.stopPropagation()}
                              onclick={(e) => openRegimen(e, row)}
                              onkeydown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault()
                                  openRegimen(e, row)
                                }
                              }}>Frequency not recorded</span
                            >
                          {:else}
                            <span class="freq muted" data-testid="summary-frequency-missing"
                              >Frequency not recorded</span
                            >
                          {/if}
                          {#if row.origin && !(row.origin === 'self' && $names.has(row.focusId))}
                            <span class="origin" data-testid="summary-origin">{ORIGIN_LABELS[row.origin]}</span>
                          {/if}
                        </span>
                      {/if}
                      {#if row.usage}
                        <span class="subline muted" data-testid="summary-usage">{row.usage}</span>
                      {/if}
                      {#if row.subline}
                        <span class="subline muted" data-testid="summary-subline">{row.subline}</span>
                      {/if}
                      {#if allergy}
                        {@const line = allergySubline(row, grouped)}
                        {#if line}
                          <span class="subline muted" data-testid="summary-allergy-line">{line}</span>
                        {/if}
                      {/if}
                    </span>
                    <LoggedBy ids={[row.focusId]} />
                    {#if row.chip}
                      <span class="prn" data-testid="summary-status-chip">{row.chip}</span>
                    {/if}
                    {#if allergy && row.allergy?.severity === 'severe'}
                      <span class="severe" data-testid="summary-severe-chip">Severe</span>
                    {/if}
                    {#if row.regimen?.as_needed}
                      <span class="prn" data-testid="summary-prn-chip">As needed</span>
                    {/if}
                    {#if inactiveChip && row.status === 'inactive'}
                      <span class="prn" data-testid="summary-inactive-chip">{inactiveChip}</span>
                    {/if}
                    {#if row.coding && row.nameResolved}
                      <!-- Print only (see ClinicianSummary's @media print): paper
                           has no panel to open, and a one-line row with the code
                           demoted beside it is a far shorter handoff than a page
                           of forced-open panels. -->
                      <span class="code data muted paper" data-testid="summary-coding-print"
                        >{row.coding.system} {row.coding.code}</span
                      >
                    {/if}
                    {#if row.detail}
                      <span class="detail data">{row.detail}</span>
                    {/if}
                    {#if row.count > 1 && !row.hideCount}
                      <span class="count muted" title="{row.count} records">×{row.count}</span>
                    {/if}
                  </span>
                  <span class="trail">
                    {#if row.date && !row.hideDate}
                      <span class="date data muted">{fmtDate(row.date)}</span>
                    {/if}
                    <span class="chevron" class:open aria-hidden="true">›</span>
                  </span>
                </button>
              </div>
              {@render rowAction?.(row)}
            </div>
            <!-- Always in the DOM (so aria-controls resolves and the grid-rows
                 expand animates); collapsed to 0fr until open. Same idiom as
                 the timeline's provenance panel. -->
            <div class="panel-wrap md-pane" class:open>
              <div class="panel-inner md-card">
                <p class="md-title">{row.label}</p>
                <dl class="panel {hueClass}" id={panelId(row.key)} data-testid="summary-row-panel">
                  {#if row.coding}
                    <div class="prow">
                      <dt>Code</dt>
                      <dd class="data" data-testid="summary-coding">
                        {row.coding.system}
                        {row.coding.code}
                      </dd>
                    </div>
                  {/if}
                  {#if row.detail}
                    <div class="prow">
                      <dt>{detailLabel}</dt>
                      <dd class="data">{row.detail}</dd>
                    </div>
                  {/if}
                  {#if targetOf(row)}
                    <div class="prow" data-testid="summary-target">
                      <dt>Target</dt>
                      <dd>{targetOf(row)}</dd>
                    </div>
                  {/if}
                  {#if allergy && row.allergy}
                    {@const a = row.allergy}
                    <!-- Mild and moderate live here only: the face marks the one
                         severity that changes what a reader does. -->
                    {#if a.category}
                      <div class="prow" data-testid="summary-allergy-category">
                        <dt>Category</dt>
                        <dd>{ALLERGY_CATEGORY_LABELS[a.category]}</dd>
                      </div>
                    {/if}
                    {#if a.reaction}
                      <div class="prow" data-testid="summary-allergy-reaction">
                        <dt>Reaction</dt>
                        <dd>{a.reaction}</dd>
                      </div>
                    {/if}
                    {#if a.severity}
                      <div class="prow" data-testid="summary-allergy-severity">
                        <dt>Severity</dt>
                        <dd>{a.severity[0].toUpperCase() + a.severity.slice(1)}</dd>
                      </div>
                    {/if}
                  {/if}
                  {#if row.regimen}
                    {@const r = row.regimen}
                    <!-- The owner's curated regimen (curation.ts's `regimen:`).
                         Each field renders only when it was actually recorded:
                         a blank "Prescriber —" row would read as a claim that
                         nobody prescribed it. The rows stay flat siblings
                         because a `dl` groups with divs of dt/dd, so a wrapper
                         around them would not be conforming. -->
                    {#if r.schedule}
                      <div class="prow" data-testid="summary-regimen-schedule">
                        <dt>Schedule</dt>
                        <dd>{r.schedule}</dd>
                      </div>
                    {/if}
                    {#if r.route}
                      <div class="prow" data-testid="summary-regimen-route">
                        <dt>Route</dt>
                        <dd>{REGIMEN_ROUTE_LABELS[r.route]}</dd>
                      </div>
                    {/if}
                    {#if r.as_needed}
                      <div class="prow" data-testid="summary-regimen-as-needed">
                        <dt>As needed</dt>
                        <dd>Yes</dd>
                      </div>
                    {/if}
                    {#if r.prescriber}
                      <div class="prow" data-testid="summary-regimen-prescriber">
                        <dt>Prescriber</dt>
                        <dd>{r.prescriber}</dd>
                      </div>
                    {/if}
                    {#if r.started}
                      <div class="prow" data-testid="summary-regimen-started">
                        <dt>Started</dt>
                        <dd>{fmtDate(r.started)}</dd>
                      </div>
                    {/if}
                    {#if r.stopped}
                      <div class="prow" data-testid="summary-regimen-stopped">
                        <dt>Stopped</dt>
                        <dd>{fmtDate(r.stopped)}</dd>
                      </div>
                    {/if}
                    {#if r.instructions}
                      <div class="prow" data-testid="summary-regimen-instructions">
                        <dt>Instructions</dt>
                        <dd>{r.instructions}</dd>
                      </div>
                    {/if}
                  {/if}
                  {#if row.date}
                    <div class="prow">
                      <dt>Recorded</dt>
                      <dd>{fmtDate(row.date)}</dd>
                    </div>
                  {/if}
                  <div class="prow">
                    <dt>Records</dt>
                    <dd>{row.count} {row.count === 1 ? 'entry' : 'entries'}</dd>
                  </div>
                  {#if canCurate || canViewTimeline || onmeasure}
                    <div class="panel-actions">
                      {#if onmeasure && hasMeasure(row)}
                        <button
                          type="button"
                          class="tonal panel-btn"
                          onclick={() => onmeasure?.(row)}
                          data-testid="summary-row-measure"
                        >
                          See over time
                        </button>
                      {/if}
                      {#if canViewTimeline}
                        <button
                          type="button"
                          class="tonal panel-btn"
                          onclick={() => onviewtimeline?.(row)}
                          data-testid="summary-row-timeline"
                        >
                          See on timeline
                        </button>
                      {/if}
                      {#if canCurate}
                        <button
                          type="button"
                          class="tonal panel-btn"
                          onclick={() => onrowtap?.(row)}
                          data-testid="summary-row-curate"
                        >
                          {curateLabel}
                        </button>
                      {/if}
                    </div>
                  {/if}
                </dl>
              </div>
            </div>
          </li>
        {/each}
      </ul>
{/snippet}

<style>
  .section {
    margin-bottom: var(--space-5);
  }

  .section-head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-family: var(--font-display);
    font-size: var(--text-lg);
    margin-bottom: var(--space-2);
  }

  /* A Current/Stopped or Active/Resolved sub-group heading: smaller and quieter
     than the parent section's h2, and no leading dot (the parent carries it). */
  .section-head.sub {
    font-size: var(--text-md);
    margin-bottom: var(--space-1);
  }

  .section-head.sub .dot {
    display: none;
  }

  .dot {
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: currentColor;
  }

  .empty {
    margin: 0;
    font-size: var(--text-sm);
  }

  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
  }

  /* The face's positioning context: the swipe actions sit under it, clipped so
     they can't bleed past the row's edges. The expand panel is a sibling of
     this frame, so it never slides or clips with the face. */
  .face {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }

  .swipe-frame {
    /* Where a list column is narrow, the action drops under the row. */
    flex: 1 1 14rem;
    min-width: 0;
    position: relative;
    overflow: hidden;
    border-radius: var(--radius-sm);
  }

  .action {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    padding: 0 var(--space-3);
    font-size: var(--text-xs);
    font-family: var(--font-data);
    letter-spacing: 0.04em;
    pointer-events: none;
  }

  .action.curate {
    justify-content: flex-start;
    background: var(--action-muted);
    color: var(--action);
  }

  /* The two directions read as different actions at a glance: curating tints
     fern (the app's action hue), the timeline jump stays a neutral surface. */
  .action.timeline {
    justify-content: flex-end;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--muted);
  }

  /* Baseline-aligned and wrapping: lab names are long, so the row must reflow
     rather than overflow. The date pushes to the right on one line but drops
     below on a narrow screen. Resets the global button chrome; the 44px
     min-height is the touch target. */
  .row {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    min-height: 44px;
    padding: var(--space-2) var(--space-1);
    border: none;
    border-bottom: 1px solid var(--border);
    border-radius: 0;
    background: var(--bg);
    color: inherit;
    text-align: left;
    /* Vertical pans scroll the page; horizontal pans are ours to interpret. */
    touch-action: pan-y;
  }

  /* Snap-back / rest transition; suppressed while the finger is actively
     dragging so the face tracks the pointer 1:1. Reduced-motion strips it. */
  .row:not(.sliding) {
    transition: transform var(--duration-base) cubic-bezier(0.2, 0.9, 0.3, 1);
  }

  .row:hover,
  .row:focus-visible {
    background: var(--surface);
    outline-offset: -2px;
  }

  /* Past the threshold: the action under the finger will fire on release. */
  .row.armed {
    box-shadow: 0 0 0 1px var(--action);
  }

  /* Content that wraps lives here; .trail (date + chevron) is a non-wrapping
     cluster centered on the row, so the date never strands the chevron on a
     line of its own — the same split SpineEntry uses. */
  .row-main {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .trail {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  .label-stack {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .label {
    font-family: var(--font-body);
    min-width: 0;
    overflow-wrap: anywhere;
  }

  /* Promoted inline next to "Unnamed entry" — the only rows that still show a
     code on the face. */
  .code {
    font-size: var(--text-xs);
  }

  /* Carried in the DOM for the print stylesheet alone. */
  .paper {
    display: none;
  }

  .hint {
    font-size: var(--text-xs);
    color: var(--flare);
  }

  /* A work row's industry and exposures; a medication's usage line. */
  .subline {
    font-size: var(--text-xs);
    overflow-wrap: anywhere;
  }

  .freq-line {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--space-1) var(--space-2);
    font-size: var(--text-xs);
    overflow-wrap: anywhere;
  }

  /* The owner can fix a gap in one tap; a recipient (and paper) just sees it. */
  .freq.gap {
    color: var(--flare);
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }

  .origin {
    padding: 0 var(--space-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--muted);
    white-space: nowrap;
  }

  @media print {
    .freq.gap {
      color: inherit;
      text-decoration: none;
    }
  }

  /* An allergy group's sub-heading: quieter than the section's, like the
     Current/Stopped sub-groups. */
  .group-head {
    font-family: var(--font-display);
    font-size: var(--text-md);
    margin: var(--space-3) 0 var(--space-1);
  }

  .severe {
    flex: none;
    padding: 0 var(--space-2);
    border-radius: var(--radius-full);
    background: var(--danger-muted);
    color: var(--danger);
    font-size: var(--text-xs);
    font-weight: 700;
    white-space: nowrap;
  }

  /* "As needed" is a chip, not a shelf: it qualifies a current medication
     rather than moving it, so it rides the row face where the eye already is. */
  .prn {
    flex: none;
    padding: 0 var(--space-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--muted);
    font-size: var(--text-xs);
    white-space: nowrap;
  }

  /* A pinned row's mark: the row leads its section, and the mark says why. */
  .pin {
    flex: none;
    align-self: center;
    display: inline-flex;
    color: var(--action);
  }

  /* Off-screen but in the accessibility tree — see `headingHidden`. */
  .visually-hidden,
  .section-head.visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
  }

  .detail {
    min-width: 0;
    word-break: normal;
    overflow-wrap: anywhere;
  }

  .count {
    font-size: var(--text-xs);
  }

  .date {
    flex: none;
    font-size: var(--text-xs);
    white-space: nowrap;
  }

  .chevron {
    flex: none;
    color: var(--muted);
    font-size: var(--text-sm);
    line-height: 1;
    transition: transform var(--duration-base) ease;
  }

  .chevron.open {
    transform: rotate(90deg);
  }

  /* Height-only expand: animating grid-template-rows 0fr->1fr needs no fixed
     height. The base.css reduced-motion kill-switch drops the transition. */
  .panel-wrap {
    display: grid;
    grid-template-rows: 0fr;
    transition: grid-template-rows var(--duration-base) ease;
  }

  .panel-wrap.open {
    grid-template-rows: 1fr;
  }

  .panel-inner {
    min-height: 0;
    overflow: hidden;
  }

  /* Mirrors the timeline's EventDetail panel so a code reads the same in both
     places: quiet background, category-tinted left rule, dt/dd metadata rows. */
  .panel {
    margin: var(--space-1) 0 var(--space-2);
    padding: var(--space-3);
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    background: color-mix(in srgb, var(--surface) 55%, var(--bg));
    border: 1px solid var(--border);
    border-left-width: 2px;
    border-left-color: currentColor;
    border-radius: 0 var(--radius-lg) var(--radius-lg) 0;
  }

  .prow {
    display: flex;
    gap: var(--space-3);
    color: var(--text);
  }

  .panel dt {
    flex: none;
    width: 6rem;
    font-size: var(--text-xs);
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
  }

  .panel dd {
    margin: 0;
    min-width: 0;
    font-size: var(--text-sm);
    overflow-wrap: anywhere;
  }

  .panel-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    padding-top: var(--space-1);
  }

  .panel-btn {
    min-height: 36px;
    padding: var(--space-1) var(--space-3);
    font-size: var(--text-sm);
    color: var(--action);
  }
</style>
