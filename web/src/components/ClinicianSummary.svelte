<script lang="ts">
  import { onMount } from 'svelte'
  import { allEvents, type StoredEvent } from '../lib/events'
  import {
    allCurationByPrefix,
    allStatuses,
    allNames,
    allRegimens,
    allAllergies,
    allPriorities,
    allTargets,
    setPriority,
    type ConceptPriority,
    type ConceptStatus,
    type Regimen,
    type AllergyDetails,
    type Target,
  } from '../lib/curation'
  import {
    buildSummary,
    rowMatches,
    splitProblems,
    allergyGroups,
    type SummaryRow,
    type WindowedSection,
  } from '../lib/summary'
  import { loadDictionaryIndex, dictionaryStatus } from '../lib/dictionary'
  import { shortenSystem } from '../lib/codes'
  import { focusedEventId } from '../lib/spine-focus'
  import { measureHref, measureKey } from '../lib/measure'
  import { targetsText } from '../lib/targets'
  import { navigate } from '../lib/router.svelte'
  import { recordHere } from '../lib/record'
  import { sharedEventsFor } from '../lib/shared'
  import { DetailPane } from '../lib/detail-pane.svelte'
  import SummarySection from './SummarySection.svelte'
  import RowActionSheet from './RowActionSheet.svelte'

  // Same contract as Spine.svelte: `readonly` (the person screen, or a doctor
  // share opened cold) supplies its own already-loaded events and skips the
  // own-vault fetch and all local curation reads. A read-only view never reads
  // the local `cur-*` store (a viewer is never sent it — see
  // docs/ARCHITECTURE.md, "Curation overlay"), but a doctor-share recipient MAY
  // be handed the owner's `status:`/`name:`/`regimen:`/`allergy:`/`priority:`/`target:`
  // overlay for the shared concepts, already verified, via `status`/`names`/
  // `regimen`/`priority`/`targets` — so it renders the same Current/Stopped and Active/Resolved
  // grouping, name overrides, regimen detail, and pinned order the owner sees,
  // just inert (no action sheet, no hidden-concept list). Person-view
  // (no maps) shows a single current/active group, as before. A grant-based
  // person view still passes none of them: only a doctor-share bundle carries
  // curation out of the vault.
  let {
    events: providedEvents,
    readonly = false,
    status: providedStatus,
    names: providedNames,
    regimen: providedRegimen,
    allergy: providedAllergy,
    priority: providedPriority,
    targets: providedTargets,
    medicationsFirst = false,
    heading,
    timelineHref,
    beside = false,
  }: {
    events?: StoredEvent[]
    readonly?: boolean
    status?: Map<string, ConceptStatus>
    names?: Map<string, string>
    /** The verified `regimen:` overlay a doctor-share bundle carried, in
     * read-only mode. Drives the same sub-line, "As needed" chip/sub-group and
     * panel rows the owner sees — the recipient just cannot edit them. */
    regimen?: Map<string, Regimen>
    /** The verified `allergy:` overlay a doctor-share bundle carried, in
     * read-only mode: the category, reaction and severity the owner recorded. */
    allergy?: Map<string, AllergyDetails>
    /** The verified `priority:` overlay a doctor-share bundle carried, in
     * read-only mode — pins only, so the recipient's Problems and Allergies
     * lead with what the owner pinned. */
    priority?: Map<string, ConceptPriority>
    /** The verified `target:` overlay a doctor-share bundle carried, in
     * read-only mode: the owner's own targets, beside the readings they cover. */
    targets?: Map<string, Target>
    /** Medications before allergies: a live doctor link, whose reader comes
     * back to follow numbers and doses. */
    medicationsFirst?: boolean
    /** When set, the summary owns its page title and renders it inline with the
     * Print action (the own Summary page). Left unset where the host already
     * has an h1 (the shared-person screen), so the Print action sits alone. */
    heading?: string
    /** Where "see on timeline" goes — `#/timeline` for your own record,
     * `#/person/{ed}/timeline` for a shared one. Unset drops the action
     * entirely, which is what a doctor-share preview (no route to leave to)
     * wants. */
    timelineHref?: string
    /** Open rows beside the list on a wide screen. Off where the host gives the
     * summary less than a page (the doctor-share preview, in a sheet). */
    beside?: boolean
  } = $props()

  // A co-managed record is not `readonly`: see Spine.svelte.
  const vault = recordHere()

  let ownEvents = $state<StoredEvent[]>([])
  let hiddenIds = $state<Set<string>>(new Set())
  let statusMap = $state<Map<string, ConceptStatus>>(new Map())
  let nameMap = $state<Map<string, string>>(new Map())
  let regimenMap = $state<Map<string, Regimen>>(new Map())
  let allergyMap = $state<Map<string, AllergyDetails>>(new Map())
  let priorityMap = $state<Map<string, ConceptPriority>>(new Map())
  let targetMap = $state<Map<string, Target>>(new Map())
  let loaded = $state(false)

  const events = $derived(readonly ? (providedEvents ?? []) : ownEvents)
  // In read-only mode the status/name overlay is whatever the caller passed
  // (a share's verified curation, or nothing); otherwise it's this device's own
  // loaded curation.
  const effectiveStatus = $derived(readonly ? (providedStatus ?? new Map()) : statusMap)
  const effectiveNames = $derived(readonly ? (providedNames ?? new Map()) : nameMap)
  const effectiveRegimen = $derived(readonly ? (providedRegimen ?? new Map()) : regimenMap)
  const effectiveAllergy = $derived(readonly ? (providedAllergy ?? new Map()) : allergyMap)
  const effectivePriority = $derived(readonly ? (providedPriority ?? new Map()) : priorityMap)
  const effectiveTargets = $derived(readonly ? (providedTargets ?? new Map()) : targetMap)

  // The offline code dictionary (see lib/dictionary.ts): empty unless enabled.
  // Hydrated once and re-hydrated when the Settings toggle bumps the version.
  let dictionary = $state<Map<string, string>>(new Map())
  $effect(() => {
    void $dictionaryStatus.version
    void $dictionaryStatus.enabled
    void loadDictionaryIndex().then((d) => (dictionary = d))
  })

  // `now` is read once at mount, not per derivation: a window that re-evaluated
  // on every keystroke could reclassify a row mid-session (and makes the render
  // depend on wall-clock time for no benefit — the boundary is a year away).
  const now = Date.now()

  const summary = $derived(
    buildSummary(events, {
      now,
      // Hides are a device-local redaction, never applied to someone else's
      // shared record; only the own-vault render folds them.
      hiddenIds: readonly ? undefined : hiddenIds,
      dictionary,
      status: effectiveStatus,
      names: effectiveNames,
      regimen: effectiveRegimen,
      allergy: effectiveAllergy,
      priority: effectivePriority,
    }),
  )

  // A visit is a lookup, not a read-through: type a few letters and every
  // section narrows to the matching concepts. Matches the label and the value
  // shown next to it (a dose, a result), so "10 mg" and "penicillin" both work.
  let filter = $state('')
  const needle = $derived(filter.trim().toLowerCase())
  const keep = (rows: SummaryRow[]): SummaryRow[] => rows.filter((row) => rowMatches(row, needle))
  const keepWindowed = (s: WindowedSection): WindowedSection => ({
    recent: keep(s.recent),
    older: keep(s.older),
  })

  // Meds split into current / stopped; problems into active / resolved. Same
  // underlying `status` ('active' | 'inactive'), different clinician wording.
  // Without a status overlay (Person view, or a share that carried none) every
  // row is 'active', so "stopped"/"resolved" stay empty and their groups don't
  // render.
  const currentMeds = $derived(keep(summary.medications.filter((r) => r.status === 'active')))
  const stoppedMeds = $derived(keep(summary.medications.filter((r) => r.status === 'inactive')))
  // "As needed" is a sub-group of *current*, not a third status: a PRN med is
  // one you are still on. Splitting it out keeps the scheduled list — the one a
  // clinician reads as "what they take every day" — from being padded by meds
  // taken twice a year.
  const scheduledMeds = $derived(currentMeds.filter((r) => r.regimen?.as_needed !== true))
  const prnMeds = $derived(currentMeds.filter((r) => r.regimen?.as_needed === true))
  // Doses with no standing medication behind them (a one-off ibuprofen): after
  // the med list, never in it — a dose is a moment, not something the person
  // is on. Inert even for the owner: there is no standing concept to curate.
  const takenRecently = $derived(keep(summary.takenRecently))
  // A pinned resolved problem stays in the main list (with a "Resolved" chip);
  // see `splitProblems`.
  const problemLists = $derived(splitProblems(summary.problems))
  const activeProblems = $derived(keep(problemLists.active))
  const resolvedProblems = $derived(keep(problemLists.resolved))
  const allergies = $derived(keep(summary.allergies))
  // Whether grouping is on is decided by the whole list, not the filtered one:
  // typing in the filter must not make the sub-headings come and go.
  const allergiesGrouped = $derived(allergyGroups(summary.allergies) !== null)
  const allergyGroupsShown = $derived(allergiesGrouped ? allergyGroups(allergies) : null)
  const immunizations = $derived(keepWindowed(summary.immunizations))
  const vitals = $derived(keepWindowed(summary.latestVitals))
  const results = $derived(keepWindowed(summary.recentResults))
  const work = $derived(keep(summary.work))

  /** "older than 12 months" — the windowed sections' collapsed-group wording,
   * named from the window the summary was actually built with. */
  const olderLabel = $derived(
    summary.windowMonths === 12 ? 'older than a year' : `older than ${summary.windowMonths} months`,
  )
  const noneRecently = $derived(
    summary.windowMonths === 12
      ? 'Nothing in the last year'
      : `Nothing in the last ${summary.windowMonths} months`,
  )

  const matchCount = $derived(
    currentMeds.length +
      stoppedMeds.length +
      takenRecently.length +
      activeProblems.length +
      resolvedProblems.length +
      allergies.length +
      immunizations.recent.length +
      immunizations.older.length +
      vitals.recent.length +
      vitals.older.length +
      results.recent.length +
      results.older.length +
      work.length,
  )

  let hiddenProblemsOpen = $state(false)
  let hiddenAllergiesOpen = $state(false)
  let stoppedMedsOpen = $state(false)
  let resolvedOpen = $state(false)
  let olderImmunizationsOpen = $state(false)
  let olderVitalsOpen = $state(false)
  let olderResultsOpen = $state(false)

  // A filter searches the whole record, so it opens the collapsed groups too —
  // otherwise the one row you typed three letters to find sits behind a toggle
  // labelled "Show 14 older" and reads as "not here".
  const searching = $derived(needle !== '')
  const showStoppedMeds = $derived(stoppedMedsOpen || searching)
  const showResolved = $derived(resolvedOpen || searching)
  const showOlderImmunizations = $derived(olderImmunizationsOpen || searching)
  const showOlderVitals = $derived(olderVitalsOpen || searching)
  const showOlderResults = $derived(olderResultsOpen || searching)

  /** Every row on screen, in the order it is drawn. */
  const listed = $derived(
    [
      allergyGroupsShown ? allergyGroupsShown.flatMap((g) => g.rows) : allergies,
      activeProblems,
      showResolved ? resolvedProblems : [],
      scheduledMeds,
      prnMeds,
      takenRecently,
      showStoppedMeds ? stoppedMeds : [],
      vitals.recent,
      showOlderVitals ? vitals.older : [],
      results.recent,
      showOlderResults ? results.older : [],
      work,
      immunizations.recent,
      showOlderImmunizations ? immunizations.older : [],
    ].flatMap((rows) => rows.map((r) => r.key)),
  )
  const detail = new DetailPane(() => (beside ? listed : null))

  /** The systems the installed dictionary actually carries, shortened to match
   * a row's `coding.system`. Drives the honest third hint state in
   * SummarySection: a code in a system nothing ships for (NDC, CPT) is never
   * going to be named by a dictionary update. */
  const coveredSystems = $derived(
    new Set(
      $dictionaryStatus.fileStatuses
        .filter((f) => f.state === 'verified')
        .map((f) => shortenSystem(f.system)),
    ),
  )

  /** Jump to this concept on the timeline: focus the event the row stands for
   * (the spine scrolls it into view and pulses it), then navigate. */
  function viewOnTimeline(row: SummaryRow): void {
    if (!timelineHref) return
    focusedEventId.set(row.focusId)
    navigate(timelineHref)
  }
  const onviewtimeline = $derived(timelineHref ? viewOnTimeline : undefined)

  const eventById = $derived(new Map(events.map(({ event }) => [event.id, event])))
  function rowMeasure(row: SummaryRow): string | null {
    return row.eventIds.reduce<string | null>((key, id) => key ?? measureKey(eventById.get(id)!), null)
  }
  // A measure page is for a record this device can edit, so a read-only one has
  // no link.
  const onmeasure = $derived(
    readonly ? undefined : (row: SummaryRow) => navigate(measureHref(rowMeasure(row)!, vault)),
  )
  const hasMeasure = (row: SummaryRow): boolean => rowMeasure(row) !== null
  function targetOf(row: SummaryRow): string {
    const measure = rowMeasure(row)
    return measure === null ? '' : targetsText(measure, effectiveTargets)
  }

  // The row-action sheet: which row was tapped and which section it belongs to
  // (meds vs. problems drives the status wording). Null when closed.
  type Section = 'med' | 'problem' | 'allergy' | 'work'
  let action = $state<{ row: SummaryRow; section: Section } | null>(null)

  function openAction(row: SummaryRow, section: Section) {
    action = { row, section }
  }

  function closeAction() {
    action = null
  }

  /** Re-read the status/name/regimen overlay after a write so the derived
   * summary re-splits, re-labels, and re-doses — the same way the dictionary
   * effect re-hydrates. */
  async function reloadCuration() {
    ;[statusMap, nameMap, regimenMap, allergyMap, priorityMap, targetMap] = await Promise.all([
      allStatuses(vault),
      allNames(vault),
      allRegimens(vault),
      allAllergies(vault),
      allPriorities(vault),
      allTargets(vault),
    ])
  }

  /** Back to normal: the empty value, not a delete (see curation.ts's
   * `ConceptPriority`). */
  async function unhide(row: SummaryRow) {
    await setPriority(row.key, '', vault)
    await reloadCuration()
  }

  /** date-part only, parsed as local midnight to avoid a timezone shift on a
   * date-only fact — same convention SummarySection uses. */
  function fmtDate(iso: string): string {
    const d = new Date(`${iso.slice(0, 10)}T00:00:00`)
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
  }

  onMount(async () => {
    if (readonly) {
      loaded = true
      return
    }
    ownEvents = await (vault ? sharedEventsFor(vault) : allEvents())
    // Fold the same hides the spine honors, so a redacted entry stays out of
    // the summary too (silently — no placeholder).
    const hideRecords = await allCurationByPrefix('hide:', vault)
    hiddenIds = new Set(
      hideRecords
        .filter((r) => (r.value as { hidden?: boolean } | undefined)?.hidden === true)
        .map((r) => r.key.slice('hide:'.length)),
    )
    await reloadCuration()
    loaded = true
  })
</script>

<!-- The owner's way back to a hidden concept: quiet, at the end of its
     section, and never on paper or in a read-only render (a recipient's bundle
     holds no hidden concept to list). -->
{#snippet hiddenManage(rows: SummaryRow[], noun: 'problems' | 'allergies', open: boolean, toggle: () => void)}
  {#if rows.length > 0}
    <div class="hidden-manage" data-testid="hidden-{noun}">
      <button
        type="button"
        class="ghost collapse-toggle"
        aria-expanded={open}
        onclick={toggle}
        data-testid="hidden-{noun}-toggle"
      >
        {rows.length} hidden · manage
      </button>
      {#if open}
        <p class="hidden-note muted">
          {#if vault}
            Hidden {noun} stay on the timeline of this record. They leave its summary and any doctor link made from it.
          {:else}
            Hidden {noun} stay on your timeline. They leave this summary and any doctor link you make.
          {/if}
        </p>
        <ul class="hidden-list">
          {#each rows as row (row.key)}
            <li class="hidden-row" data-testid="hidden-row">
              <span class="hidden-label">{row.label}</span>
              <button
                type="button"
                class="ghost hidden-unhide"
                onclick={() => unhide(row)}
                data-testid="hidden-unhide"
              >
                Unhide
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
{/snippet}

{#if loaded}
  <div class="summary" data-testid="clinician-summary">
    <div class="toolbar" class:titled={heading}>
      {#if heading}<h1 class="sum-heading">{heading}</h1>{/if}
      <button type="button" class="ghost print-btn" onclick={() => window.print()} data-testid="summary-print">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M6 9V3h12v6" /><path d="M6 18H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2" /><rect x="6" y="14" width="12" height="7" rx="1" />
        </svg>
        Print
      </button>
    </div>

    <div class:md={detail.beside}>
    <div class="filter-row">
      <input
        type="search"
        class="filter"
        placeholder="Find a medication, problem, result…"
        aria-label="Filter this summary"
        bind:value={filter}
        data-testid="summary-filter"
      />
      {#if needle !== '' && matchCount === 0}
        <p class="no-match muted" data-testid="summary-no-match">
          Nothing here matches “{filter.trim()}”.
        </p>
      {/if}
    </div>

    {#if medicationsFirst}{@render medications()}{/if}
    {#snippet allergiesAndProblems()}
    <!-- Allergies lead: they are the one section a clinician must not miss,
         and "None recorded" is itself the answer they came for. -->
    <div class="split-group">
      <SummarySection
        {detail}
        title="Allergies"
        rows={allergies}
        hueClass="cat-symptom"
        alwaysShow={needle === ''}
        emptyText="None recorded"
        dictionaryEnabled={$dictionaryStatus.enabled}
        {coveredSystems}
        curateLabel="Details, pin, hide, or rename"
        allergy
        groups={allergyGroupsShown}
        {readonly}
        {onviewtimeline}
        onrowtap={readonly ? undefined : (row) => openAction(row, 'allergy')}
      />
      {#if !readonly}
        {@render hiddenManage(
          summary.hidden.allergies,
          'allergies',
          hiddenAllergiesOpen,
          () => (hiddenAllergiesOpen = !hiddenAllergiesOpen),
        )}
      {/if}
    </div>

    <!-- Problems: Active (always shown) then a collapsed Resolved group. The
         same layout for owner and recipient; a recipient's rows are inert
         (no onrowtap) and the collapsed group appears only when the share
         carried a resolved-problem status record. -->
    <div class="split-group">
      <SummarySection
        {detail}
        title="Problems"
        rows={activeProblems}
        hueClass="cat-clinical"
        alwaysShow={needle === ''}
        emptyText="None recorded"
        dictionaryEnabled={$dictionaryStatus.enabled}
          {coveredSystems}
        curateLabel="Resolve, pin, or rename"
        inactiveChip="Resolved"
        {readonly}
        {onviewtimeline}
        onrowtap={readonly ? undefined : (row) => openAction(row, 'problem')}
      />
      {#if resolvedProblems.length > 0}
        <button
          type="button"
          class="ghost collapse-toggle"
          aria-expanded={showResolved}
          onclick={() => (resolvedOpen = !resolvedOpen)}
          data-testid="problems-resolved-toggle"
        >
          {showResolved ? 'Hide' : 'Show'}
          {resolvedProblems.length} resolved
        </button>
        {#if showResolved}
          <SummarySection
        {detail}
            title="Resolved"
            rows={resolvedProblems}
            hueClass="cat-clinical"
            heading="h3"
            dictionaryEnabled={$dictionaryStatus.enabled}
          {coveredSystems}
            curateLabel="Reactivate, pin, or rename"
            {readonly}
            {onviewtimeline}
            onrowtap={readonly ? undefined : (row) => openAction(row, 'problem')}
          />
        {/if}
      {/if}
      {#if !readonly}
        {@render hiddenManage(
          summary.hidden.problems,
          'problems',
          hiddenProblemsOpen,
          () => (hiddenProblemsOpen = !hiddenProblemsOpen),
        )}
      {/if}
    </div>
    {/snippet}
    {#snippet medications()}
    <div class="split-group">
      <SummarySection
        {detail}
        title="Medications"
        rows={scheduledMeds}
        hueClass="cat-med"
        alwaysShow={needle === '' && prnMeds.length === 0}
        emptyText="None recorded"
        dictionaryEnabled={$dictionaryStatus.enabled}
          {coveredSystems}
        curateLabel="Mark stopped or rename"
        detailLabel="Dose"
          frequency
        {readonly}
        {onviewtimeline}
        onrowtap={readonly ? undefined : (row) => openAction(row, 'med')}
      />
      {#if prnMeds.length > 0}
        <SummarySection
        {detail}
          title="As needed"
          rows={prnMeds}
          hueClass="cat-med"
          heading="h3"
          dictionaryEnabled={$dictionaryStatus.enabled}
          {coveredSystems}
          curateLabel="Mark stopped or rename"
          detailLabel="Dose"
          frequency
          {readonly}
          {onviewtimeline}
          onrowtap={readonly ? undefined : (row) => openAction(row, 'med')}
        />
      {/if}
      {#if takenRecently.length > 0}
        <SummarySection
        {detail}
          title="Taken recently"
          rows={takenRecently}
          hueClass="cat-med"
          heading="h3"
          dictionaryEnabled={$dictionaryStatus.enabled}
          {coveredSystems}
          detailLabel="Dose"
          {readonly}
          {onviewtimeline}
        />
      {/if}
      {#if stoppedMeds.length > 0}
        <button
          type="button"
          class="ghost collapse-toggle"
          aria-expanded={showStoppedMeds}
          onclick={() => (stoppedMedsOpen = !stoppedMedsOpen)}
          data-testid="meds-stopped-toggle"
        >
          {showStoppedMeds ? 'Hide' : 'Show'}
          {stoppedMeds.length} stopped
        </button>
        {#if showStoppedMeds}
          <SummarySection
        {detail}
            title="Stopped"
            rows={stoppedMeds}
            hueClass="cat-med"
            heading="h3"
            dictionaryEnabled={$dictionaryStatus.enabled}
          {coveredSystems}
            curateLabel="Mark current or rename"
            detailLabel="Dose"
          frequency
            {readonly}
            {onviewtimeline}
            onrowtap={readonly ? undefined : (row) => openAction(row, 'med')}
          />
        {/if}
      {/if}
      <!-- Owner-only: the medications page reads this device's curation, which
           a recipient's copy of this component has no route to. It lists this
           device's own, so a co-managed record has no link to it either. -->
      {#if !readonly && !vault}
        <button
          type="button"
          class="ghost all-meds"
          onclick={() => navigate('#/medications')}
          data-testid="all-medications-link"
        >
          All medications ›
        </button>
      {/if}
    </div>
    {/snippet}
    {@render allergiesAndProblems()}
    {#if !medicationsFirst}{@render medications()}{/if}

    <!-- Windowed sections: the last year leads, everything older sits behind a
         toggle. Nothing is dropped — an older row is one tap away, and the
         toggle states how many there are. -->
    {#if vitals.recent.length > 0 || vitals.older.length > 0}
      <div class="split-group">
        <SummarySection
        {detail}
          title="Latest vitals"
          rows={vitals.recent}
          hueClass="cat-vital"
          alwaysShow={vitals.older.length > 0}
          emptyText={noneRecently}
          dictionaryEnabled={$dictionaryStatus.enabled}
          {coveredSystems}
          {readonly}
          {onviewtimeline}
          {onmeasure}
          {hasMeasure}
              {targetOf}
        />
        {#if vitals.older.length > 0}
          <button
            type="button"
            class="ghost collapse-toggle"
            aria-expanded={showOlderVitals}
            onclick={() => (olderVitalsOpen = !olderVitalsOpen)}
            data-testid="vitals-older-toggle"
          >
            {showOlderVitals ? 'Hide' : 'Show'}
            {vitals.older.length}
            {olderLabel}
          </button>
          <!-- Always rendered, hidden on screen until the toggle opens it: paper
               has no toggle, so a printed handoff must carry these rows. -->
          <div class="older" class:open={showOlderVitals}>
            <SummarySection
        {detail}
              title="Earlier vitals"
              rows={vitals.older}
              hueClass="cat-vital"
              heading="h3"
              dictionaryEnabled={$dictionaryStatus.enabled}
          {coveredSystems}
              {readonly}
              {onviewtimeline}
              {onmeasure}
              {hasMeasure}
              {targetOf}
            />
          </div>
        {/if}
      </div>
    {/if}

    {#if results.recent.length > 0 || results.older.length > 0}
      <div class="split-group">
        <SummarySection
        {detail}
          title="Recent results"
          rows={results.recent}
          hueClass="cat-clinical"
          alwaysShow={results.older.length > 0}
          emptyText={noneRecently}
          dictionaryEnabled={$dictionaryStatus.enabled}
          {coveredSystems}
          {readonly}
          {onviewtimeline}
          {onmeasure}
          {hasMeasure}
              {targetOf}
        />
        {#if results.older.length > 0}
          <button
            type="button"
            class="ghost collapse-toggle"
            aria-expanded={showOlderResults}
            onclick={() => (olderResultsOpen = !olderResultsOpen)}
            data-testid="results-older-toggle"
          >
            {showOlderResults ? 'Hide' : 'Show'}
            {results.older.length}
            {olderLabel}
          </button>
          <!-- Always rendered, hidden on screen until the toggle opens it: paper
               has no toggle, so a printed handoff must carry these rows. -->
          <div class="older" class:open={showOlderResults}>
            <SummarySection
        {detail}
              title="Earlier results"
              rows={results.older}
              hueClass="cat-clinical"
              heading="h3"
              dictionaryEnabled={$dictionaryStatus.enabled}
          {coveredSystems}
              {readonly}
              {onviewtimeline}
              {onmeasure}
              {hasMeasure}
              {targetOf}
            />
          </div>
        {/if}
      </div>
    {/if}

    <!-- A job's exposures ride its row; hidden entirely when there is no work
         history, like vitals, rather than claiming "None recorded". -->
    {#if work.length > 0}
      <SummarySection
        {detail}
        title="Work & exposures"
        rows={work}
        hueClass="cat-work"
        dictionaryEnabled={$dictionaryStatus.enabled}
        {coveredSystems}
        curateLabel="Mark past or rename"
        detailLabel="Duration"
        {readonly}
        {onviewtimeline}
        onrowtap={readonly ? undefined : (row) => openAction(row, 'work')}
      />
    {/if}

    <!-- Immunizations trail vitals and results: a visit asks what has been
         measured lately far more often than for shot history (nurse feedback,
         #214). -->
    {#if immunizations.recent.length > 0 || immunizations.older.length > 0}
      <div class="split-group">
        <SummarySection
        {detail}
          title="Immunizations"
          rows={immunizations.recent}
          hueClass="cat-clinical"
          alwaysShow={immunizations.older.length > 0}
          emptyText={noneRecently}
          dictionaryEnabled={$dictionaryStatus.enabled}
          {coveredSystems}
          detailLabel="Doses"
          {readonly}
          {onviewtimeline}
        />
        {#if immunizations.older.length > 0}
          <button
            type="button"
            class="ghost collapse-toggle"
            aria-expanded={showOlderImmunizations}
            onclick={() => (olderImmunizationsOpen = !olderImmunizationsOpen)}
            data-testid="immunizations-older-toggle"
          >
            {showOlderImmunizations ? 'Hide' : 'Show'}
            {immunizations.older.length}
            {olderLabel}
          </button>
          <!-- Always rendered, hidden on screen until the toggle opens it: paper
               has no toggle, so a printed handoff must carry these rows. -->
          <div class="older" class:open={showOlderImmunizations}>
            <SummarySection
        {detail}
              title="Earlier immunizations"
              rows={immunizations.older}
              hueClass="cat-clinical"
              heading="h3"
              dictionaryEnabled={$dictionaryStatus.enabled}
          {coveredSystems}
              detailLabel="Doses"
              {readonly}
              {onviewtimeline}
            />
          </div>
        {/if}
      </div>
    {/if}

    {#if summary.cycle && !searching}
      <section class="section cycle-section" data-testid="summary-section-cycle">
        <h2 class="section-head">
          <span class="dot cat-cycle" aria-hidden="true"></span>
          Cycle
        </h2>
        <ul class="rows">
          {#if summary.cycle.lastStartIso}
            <li class="row" data-testid="cycle-last-start">
              <span class="label">Last period started</span>
              <span class="detail data">{fmtDate(summary.cycle.lastStartIso)} · day {summary.cycle.currentDay}</span>
            </li>
          {/if}
          {#if summary.cycle.medianLength !== null}
            <li class="row" data-testid="cycle-length">
              <span class="label">Cycle length</span>
              <span class="detail data"
                >{summary.cycle.medianLength} days median ({summary.cycle.minLength}–{summary.cycle
                  .maxLength})</span
              >
            </li>
          {:else}
            <li class="row" data-testid="cycle-insufficient">
              <span class="note muted">Not enough recorded cycles for length statistics yet.</span>
            </li>
          {/if}
          {#if summary.cycle.typicalPeriodDays !== null}
            <li class="row" data-testid="cycle-duration">
              <span class="label">Period duration</span>
              <span class="detail data">{summary.cycle.typicalPeriodDays} days typical</span>
            </li>
          {/if}
        </ul>
        <p class="cycle-footer muted" data-testid="cycle-footer">
          Based on {summary.cycle.cycleCount} recorded {summary.cycle.cycleCount === 1
            ? 'cycle'
            : 'cycles'}.
        </p>
      </section>
    {/if}

    <p class="coverage muted" data-testid="summary-coverage">
      Summary of structured records imported from source documents. Narrative notes and entries the
      source left uncoded are not included.
    </p>
    </div>
  </div>

  {#if action && !readonly}
    <RowActionSheet
      row={action.row}
      section={action.section}
      name={nameMap.get(action.row.key) ?? ''}
      regimen={regimenMap.get(action.row.key)}
      allergy={allergyMap.get(action.row.key)}
      priority={priorityMap.get(action.row.key) ?? ''}
      onclose={closeAction}
      onsaved={reloadCuration}
    />
  {/if}
{/if}

<style>
  .toolbar {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
  }

  /* With a heading, the title anchors the left and Print sits opposite it —
     a proper page header rather than a lone floating button. */
  .toolbar.titled {
    justify-content: space-between;
  }

  .sum-heading {
    margin: 0;
  }

  .print-btn {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-height: 36px;
    min-width: 0;
    font-size: var(--text-sm);
  }

  .filter-row {
    margin-bottom: var(--space-4);
  }

  /* A collapsed "older than a year" group stays in the DOM so the print
     stylesheet can reveal it; on screen it is simply not there. */
  @media screen {
    .older:not(.open) {
      display: none;
    }
  }

  .filter {
    width: 100%;
  }

  .no-match {
    margin: var(--space-2) 0 0;
    font-size: var(--text-sm);
  }

  /* The Current+Stopped / Active+Resolved pairing: the inner SummarySection
     already carries the section's bottom margin, so the group is a bare wrapper
     that keeps the collapsed group's toggle and rows tucked under their parent. */
  .split-group {
    margin-bottom: var(--space-5);
  }

  .split-group :global(.section) {
    margin-bottom: var(--space-2);
  }

  .collapse-toggle {
    min-height: 36px;
    padding: var(--space-1) var(--space-2);
    font-size: var(--text-sm);
    margin-bottom: var(--space-2);
  }

  .hidden-note {
    margin: 0 0 var(--space-2);
    font-size: var(--text-xs);
  }

  .hidden-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .hidden-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) 0;
    border-bottom: 1px solid var(--border);
    font-size: var(--text-sm);
  }

  .hidden-label {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--muted);
  }

  .hidden-unhide {
    flex: none;
    min-height: 36px;
    padding: var(--space-1) var(--space-2);
    font-size: var(--text-sm);
    color: var(--action);
  }

  .all-meds {
    min-height: 36px;
    padding: var(--space-1) var(--space-2);
    font-size: var(--text-sm);
    color: var(--action);
  }

  .coverage {
    margin: var(--space-5) 0 0;
    font-size: var(--text-xs);
    line-height: 1.5;
  }

  /* The cycle section is bespoke (labelled stat rows, not the generic
     SummarySection folds), so it carries its own copy of the section idiom —
     dot + display heading + baseline-aligned rows — to match the sections above
     it. Class names mirror SummarySection so the @media print rules below reach
     it too. */
  .cycle-section {
    margin-bottom: var(--space-5);
  }

  .cycle-section .section-head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-family: var(--font-display);
    font-size: var(--text-lg);
    margin-bottom: var(--space-2);
  }

  .cycle-section .dot {
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: currentColor;
  }

  .cycle-section .rows {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .cycle-section .row {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: var(--space-2);
    padding: var(--space-1) 0;
    border-bottom: 1px solid var(--border);
  }

  .cycle-section .detail {
    margin-left: auto;
    flex: none;
  }

  .cycle-section .note {
    font-size: var(--text-sm);
  }

  .cycle-footer {
    margin: var(--space-2) 0 0;
    font-size: var(--text-xs);
  }

  /* Print: a clean black-on-white handoff regardless of theme, one section per
     unbroken block, and none of the app chrome (nav, the log FAB, the view
     toggle, the print button itself, tag chips). The :global rules reach the
     chrome that lives outside this component; they only apply while the summary
     view — and thus this component — is mounted.

     TWIN: routes/Medications.svelte and components/PharmacyMedList.svelte
     carry near-identical blocks, and all three must change together. Svelte styles are component-scoped, so a shared
     stylesheet would have to give up the `.summary`-scoped :global rules that
     keep these from leaking onto every other screen. Duplication is the cheaper
     honesty. */
  @media print {
    :global(body) {
      background: #fff;
      color: #000;
    }
    :global(.app-header),
    :global(.settings-nav),
    :global(.seg),
    :global(.switcher),
    :global(.tag-chip) {
      display: none !important;
    }
    .print-btn,
    .filter-row,
    .collapse-toggle,
    .hidden-manage,
    .all-meds {
      display: none;
    }
    /* Codes live in the expanded panel on screen, where they're one tap away.
       Paper has no taps — but printing every panel open turns a one-page
       handoff into four. Instead the panel stays shut and each row reveals the
       code it carries for exactly this purpose, restoring the compact
       one-line-per-row printout with its coding demoted alongside. */
    .summary :global(.paper) {
      display: inline !important;
    }
    /* The panel and the on-screen affordances around it: the swipe action
       labels (positioned under the row face) and the expand chevron. */
    .summary :global(.panel-wrap),
    .summary :global(.action),
    .summary :global(.chevron) {
      display: none !important;
    }
    /* The row face carries the app background so it can slide over the swipe
       actions beneath it. On paper that prints as a grey block behind every
       row. */
    .summary :global(.row) {
      background: transparent !important;
    }
    .summary :global(.section) {
      break-inside: avoid;
    }
    .summary :global(.section-head),
    .summary :global(.label),
    .summary :global(.code),
    .summary :global(.hint),
    .summary :global(.detail),
    .summary :global(.date),
    .summary :global(.count),
    .cycle-section .note,
    .cycle-footer,
    .coverage {
      color: #000;
    }
  }
</style>
