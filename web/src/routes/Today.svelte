<script lang="ts">
  import { onMount } from 'svelte'
  import { Icon } from '@svastha/ui/svelte'
  import type { IconName } from '@svastha/ui/icons'
  import { get } from '../lib/db'
  import { navigate } from '../lib/router.svelte'
  import { fingerprint } from '../lib/exchange'
  import { allEvents, type StoredEvent } from '../lib/events'
  import { buildCodeNameIndex } from '../lib/code-names'
  import { measureHref, measureKey } from '../lib/measure'
  import { ago, measuresOnRecord, measureTile, watchedMeasures, type Tile } from '../lib/today'
  import { clock, dayText, dueList, logHref, reminderName, type DueItem } from '../lib/reminders'
  import { dayKey, formatTime, toLocalIso } from '../lib/time'
  import { buildSummary, medicationFrequency, type SummaryRow } from '../lib/summary'
  import { tablet } from '../lib/detail-pane.svelte'
  import { symptomEntries, withinWindow } from '../lib/symptoms'
  import {
    allNames,
    allPriorities,
    allRegimens,
    allReminders,
    allStatuses,
    allTargets,
    hiddenConceptsFrom,
    loadHiddenIds,
    setReminder,
  } from '../lib/curation'
  import { dictionaryStatus, loadDictionaryIndex } from '../lib/dictionary'
  import { pendingDraftCount, pendingProposals } from '../lib/proposals'
  import {
    acceptInvite,
    declineInvite,
    getShare,
    pendingInvites,
    sharedEventsFor,
    type PendingInvite,
    type Share,
  } from '../lib/shared'
  import InstallSheet from '../components/InstallSheet.svelte'
  import MeasureChart from '../components/MeasureChart.svelte'
  import Sparkline from '../components/Sparkline.svelte'
  import { shouldNudgeInstall, dismissInstallNudge } from '../lib/install'

  // Your own day, or someone else's with `ed`: theirs is read-only and has none
  // of their curation, which a share does not carry, so it shows what was last
  // measured rather than what they chose to watch.
  let { ed }: { ed?: string } = $props()

  const VITALS_SHOWN = 6
  const RESULTS_SHOWN = 3
  const MEDS_SHOWN = 6
  const SYMPTOMS_SHOWN = 4

  let share = $state<Share | undefined>(undefined)
  let events = $state.raw<StoredEvent[]>([])
  let curation = $state.raw({
    hiddenIds: new Set<string>(),
    priorities: new Map() as Awaited<ReturnType<typeof allPriorities>>,
    targets: new Map() as Awaited<ReturnType<typeof allTargets>>,
    status: new Map() as Awaited<ReturnType<typeof allStatuses>>,
    names: new Map<string, string>(),
    regimen: new Map() as Awaited<ReturnType<typeof allRegimens>>,
    reminders: new Map() as Awaited<ReturnType<typeof allReminders>>,
  })
  let dictionary = $state.raw<Map<string, string>>(new Map())
  let loaded = $state(false)
  let showInstallSheet = $state(false)

  let now = $state.raw(new Date())
  const today = $derived(now.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }))

  async function load(): Promise<void> {
    now = new Date()
    if (ed) {
      share = await getShare(ed)
      events = share ? await sharedEventsFor(ed) : []
    } else {
      const [own, hiddenIds, priorities, targets, status, names, regimen, reminders] = await Promise.all([
        allEvents(),
        loadHiddenIds(),
        allPriorities(),
        allTargets(),
        allStatuses(),
        allNames(),
        allRegimens(),
        allReminders(),
      ])
      events = own
      curation = { hiddenIds, priorities, targets, status, names, regimen, reminders }
    }
    loaded = true
  }
  onMount(load)

  // Left open overnight, yesterday's list would still be standing here.
  function onVisible(): void {
    if (document.visibilityState === 'visible') void load()
  }

  // Apart from the above so that a slow answer here never holds up the record.
  onMount(async () => {
    if (!ed && (await shouldNudgeInstall())) showInstallSheet = true
  })

  $effect(() => {
    void $dictionaryStatus.version
    void $dictionaryStatus.enabled
    void loadDictionaryIndex().then((d) => (dictionary = d))
  })

  const nameIndex = $derived(buildCodeNameIndex(events))
  const tileOf = (key: string): Tile | null =>
    measureTile(key, events, { hiddenIds: curation.hiddenIds, targets: curation.targets, nameIndex, dictionary, now })
  const tilesOf = (keys: string[]) => keys.map(tileOf).filter((t) => t !== null)

  const onRecord = $derived(measuresOnRecord(events, curation.hiddenIds))
  const tiles = $derived(
    ed
      ? tilesOf(onRecord.slice(0, VITALS_SHOWN))
      : tilesOf(watchedMeasures(events, curation.hiddenIds, curation.priorities)),
  )
  /** What could be watched, while nothing is. */
  const suggestions = $derived(ed || tiles.length > 0 ? [] : tilesOf(onRecord.slice(0, VITALS_SHOWN)))

  const summary = $derived(
    buildSummary(events, {
      now: now.getTime(),
      hiddenIds: curation.hiddenIds,
      dictionary,
      status: curation.status,
      names: curation.names,
      regimen: curation.regimen,
      priority: curation.priorities,
    }),
  )
  const meds = $derived(summary.medications.filter((r) => r.status === 'active'))
  const symptoms = $derived(
    withinWindow(
      symptomEntries(events, { events: curation.hiddenIds, concepts: hiddenConceptsFrom(curation.priorities) }),
      '14d',
      now,
    ),
  )

  function medText(row: SummaryRow): string {
    const f = medicationFrequency(row)
    return [row.detail, f.kind === 'missing' ? '' : f.text].filter(Boolean).join(' · ')
  }

  const results = $derived(summary.recentResults.recent.slice(0, RESULTS_SHOWN))

  /** The page a result's readings are on, or null for one that is in words. */
  function resultHref(focusId: string): string | null {
    const event = events.find((e) => e.event.id === focusId)?.event
    const key = event && !ed ? measureKey(event) : null
    return key ? measureHref(key) : null
  }

  const due = $derived(ed ? [] : dueList(curation.reminders, events, curation.hiddenIds, now))
  const left = $derived(due.filter((i) => i.state === 'due').length)

  function dueText(i: DueItem): string {
    if (i.state === 'skipped') return 'Skipped for today'
    if (i.state === 'logged') {
      const time = formatTime(i.loggedAt!)
      return time ? `Logged at ${time}` : 'Logged'
    }
    return i.day === dayKey(toLocalIso(now)) ? `Due at ${clock(i.reminder.at)}` : `Due since ${dayText(i.day)}`
  }

  async function skip(i: DueItem, skipped: string | undefined): Promise<void> {
    await setReminder(i.id, { ...i.reminder, skipped })
    curation = { ...curation, reminders: await allReminders() }
  }

  const waiting = $derived(ed ? 0 : pendingDraftCount($pendingProposals))

  async function accept(invite: PendingInvite): Promise<void> {
    const own = (await get<'a' | 'b'>('prefs', 'hue')) ?? 'a'
    await acceptInvite(invite, own === 'a' ? 'b' : 'a')
  }

  async function dismissInstall(): Promise<void> {
    await dismissInstallNudge()
    showInstallSheet = false
  }

  const START: { icon: IconName; title: string; sub: string; href: string; id: string }[] = [
    { id: 'paper', icon: 'camera', title: 'Photograph a paper record', sub: 'A prescription, a lab report, a discharge summary', href: '#/log/paper' },
    { id: 'import', icon: 'import', title: 'Import a hospital export', sub: 'C-CDA or FHIR files', href: '#/import' },
  ]
</script>

{#snippet tileBody(t: Tile)}
  <span class="name">{t.name}{#if t.flag}<span class="flag" data-testid="today-flag-{t.key}">{t.flag}</span>{/if}</span>
  <span class="val">{t.value} <span class="unit">{t.unit}</span></span>
  {#if !tablet.current}<span class="spark"><Sparkline lines={t.spark} bands={t.bands} /></span>{/if}
  <span class="when">
    {t.at ? ago(t.at) : 'No date in source'}{#if t.target}<br />Target {t.target}{/if}
  </span>
  {#if tablet.current && t.chart}
    <span class="plot"><MeasureChart {...t.chart} height={150} plain /></span>
  {/if}
{/snippet}

{#if ed && loaded && !share}
  <h1>Not shared</h1>
  <p class="muted" data-testid="person-not-shared">No longer shared with you.</p>
  <button onclick={() => navigate('#/')} data-testid="person-back">Back to my record</button>
{:else if loaded}
  <div data-testid="today">
    <h1 style:color={share ? `var(--person-${share.hue})` : undefined}>{share ? share.label || fingerprint(share.ownerEd) : 'Today'}</h1>
    <p class="muted sub">{today}{share ? ' · Read-only' : ''}</p>
    {#if share?.stale}
      <p class="muted" data-testid="person-stale">No longer shared with you.</p>
    {/if}

    {#if !ed}
      {#each $pendingInvites as invite (invite.mailboxId)}
        <div class="invite" data-testid="home-invite-banner">
          <p><strong>{invite.label || 'Someone'}</strong> shared their vault with you — accept?</p>
          <p class="data muted" data-testid="home-invite-fingerprint">{fingerprint(invite.fromEd)}</p>
          <div class="btns">
            <button class="primary" onclick={() => accept(invite)} data-testid="home-invite-accept">Accept</button>
            <button onclick={() => declineInvite(invite)} data-testid="home-invite-decline">Decline</button>
          </div>
        </div>
      {/each}
      {#if waiting > 0}
        <button type="button" class="line" onclick={() => navigate('#/proposals')} data-testid="today-suggestions">
          <Icon name="inbox" />
          <span class="body">{waiting} {waiting === 1 ? 'suggestion' : 'suggestions'} waiting for you</span>
          <Icon name="chev" />
        </button>
      {/if}
    {/if}

    <div class="dash">
    <div>
    {#if due.length > 0}
      <section data-testid="today-due">
        <div class="heading">
          <h2>Due today</h2>
          <span class="muted small" data-testid="today-due-count">{left} of {due.length} left</span>
          <a href="#/settings/reminders">Reminders</a>
        </div>
        <ul class="due">
          {#each due as i (i.id)}
            {@const name = reminderName(i.reminder, nameIndex, dictionary)}
            <li class:done={i.state !== 'due'} data-testid="today-due-item" data-state={i.state}>
              <Icon name={i.state === 'due' ? 'clock' : 'check'} />
              <span class="body">{name}<span class="muted small">{dueText(i)}</span></span>
              {#if i.state === 'due'}
                <button onclick={() => navigate(logHref(i.reminder))} aria-label="Log {name}" data-testid="today-due-log">Log</button>
                <button class="ghost" onclick={() => skip(i, i.day)} aria-label="Skip {name} for today" data-testid="today-due-skip">Skip</button>
              {:else if i.state === 'skipped'}
                <button class="ghost" onclick={() => skip(i, undefined)} aria-label="Undo skipping {name}" data-testid="today-due-undo">Undo</button>
              {/if}
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if events.length === 0}
      {#if ed}
        <p class="muted" data-testid="today-empty">Nothing has arrived from this record yet.</p>
      {:else}
        <section data-testid="today-empty">
          <h2>Start with one thing</h2>
          <p class="muted">
            Log a reading, a symptom or something you take. What you watch will show here.
          </p>
          <div class="btns">
            <button class="primary" onclick={() => navigate('#/log/vitals')} data-testid="start-vitals">Log a reading</button>
            <button onclick={() => navigate('#/log/symptom')}>Log a symptom</button>
            <button onclick={() => navigate('#/medications')}>Add something I take</button>
          </div>
          {#each START as s (s.id)}
            <button type="button" class="line" onclick={() => navigate(s.href)} data-testid="start-{s.id}">
              <Icon name={s.icon} />
              <span class="body">{s.title}<span class="muted small">{s.sub}</span></span>
              <Icon name="chev" />
            </button>
          {/each}
        </section>
      {/if}
    {:else}
      {#if tiles.length > 0}
        <section data-testid="today-watched">
          <h2>{ed ? 'Latest readings' : 'Watched'}</h2>
          <ul class="tiles">
            {#each tiles as t (t.key)}
              <li>
                {#if ed}
                  <div class="tile" data-testid="today-tile-{t.key}">{@render tileBody(t)}</div>
                {:else}
                  <button type="button" class="tile" class:out={t.flag} onclick={() => navigate(measureHref(t.key))} data-testid="today-tile-{t.key}">
                    {@render tileBody(t)}
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {:else if suggestions.length > 0}
        <section data-testid="today-nothing-watched">
          <h2>Watched</h2>
          <p class="muted">Nothing yet. Open a measure and choose Watch to keep it here.</p>
          <div class="btns">
            {#each suggestions as t (t.key)}
              <button type="button" onclick={() => navigate(measureHref(t.key))} data-testid="today-suggest-{t.key}">{t.name}</button>
            {/each}
          </div>
        </section>
      {/if}

    {/if}
    </div>

    {#if events.length > 0}
    <div class="side">
      {#if tablet.current}
        <section>
          <div class="heading">
            <h2>{ed ? 'Medications' : 'Taking now'}</h2>
            <span class="muted small">{meds.length}</span>
            <a href={ed ? `#/person/${ed}/summary` : '#/medications'} data-testid="today-meds">All medications</a>
          </div>
          <ul class="list" data-testid="today-med-list">
            {#each meds.slice(0, MEDS_SHOWN) as r (r.key)}
              <li><span class="body">{r.label}{#if medText(r)}<span class="muted small">{medText(r)}</span>{/if}</span></li>
            {:else}
              <li class="muted">None recorded</li>
            {/each}
          </ul>
        </section>
        <section>
          <div class="heading">
            <h2>Recent symptoms</h2>
            <a href={ed ? `#/person/${ed}/timeline` : '#/symptoms'} data-testid="today-symptoms">{ed ? 'Timeline' : 'Symptom log'}</a>
          </div>
          {#if symptoms.length > 0}<p class="muted small">{symptoms.length} in 14 days</p>{/if}
          <ul class="list" data-testid="today-symptom-list">
            {#each symptoms.slice(0, SYMPTOMS_SHOWN) as s (s.id)}
              <li>
                <span class="body">{s.name}{#if s.at}<span class="muted small">{ago(s.at)}</span>{/if}</span>
                {#if s.severity !== null}<span class="data">{s.severity}/10</span>{/if}
              </li>
            {:else}
              <li class="muted">None in 14 days</li>
            {/each}
          </ul>
        </section>
      {:else}
      <section class="counts" aria-label="Medications and symptoms">
        <button type="button" onclick={() => navigate(ed ? `#/person/${ed}/summary` : '#/medications')} data-testid="today-meds">
          <span class="num">{meds.length}</span>
          <!-- A share carries no record of what its owner stopped. -->
          <span class="muted small">{ed ? (meds.length === 1 ? 'medication on record' : 'medications on record') : 'taking now'}</span>
        </button>
        <button type="button" onclick={() => navigate(ed ? `#/person/${ed}/timeline` : '#/symptoms')} data-testid="today-symptoms">
          <span class="num">{symptoms.length}</span>
          <span class="muted small">{symptoms.length === 1 ? 'symptom' : 'symptoms'} in 14 days</span>
        </button>
      </section>
      {/if}

      {#if results.length > 0}
        <section class="results" data-testid="today-results">
          <h2>Recent results</h2>
          {#each results as r (r.key)}
            {@const href = resultHref(r.focusId)}
            <svelte:element
              this={href ? 'button' : 'div'}
              role={href ? 'button' : undefined}
              type={href ? 'button' : undefined}
              class="line"
              onclick={href ? () => navigate(href) : undefined}
            >
              <span class="body">{r.label}{#if r.date}<span class="muted small">{ago(r.date)}</span>{/if}</span>
              <span class="data">{r.detail}</span>
            </svelte:element>
          {/each}
        </section>
      {/if}
    </div>
    {/if}
    </div>
  </div>
{/if}

<svelte:document onvisibilitychange={onVisible} />

{#if showInstallSheet}
  <InstallSheet onclose={dismissInstall} />
{/if}

<style>
  h1 {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .sub {
    margin: 0 0 var(--space-4);
  }

  h2 {
    font-size: var(--text-lg);
    margin: 0 0 var(--space-2);
  }

  section {
    margin-top: var(--space-5);
  }

  .heading {
    display: flex;
    align-items: baseline;
    gap: var(--space-2);
  }

  .heading a {
    flex: none;
    margin-left: auto;
  }

  .due {
    list-style: none;
    margin: 0;
    padding: 0 var(--space-4);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
  }

  .due li {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    min-height: 56px;
    padding: var(--space-2) 0;
  }

  .due li + li {
    border-top: 1px solid var(--border);
  }

  .due .done {
    color: var(--muted);
  }

  .small {
    font-size: var(--text-sm);
  }

  .btns {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .invite {
    border: 1px solid var(--action);
    border-radius: var(--radius-sm);
    padding: var(--space-3);
    margin-bottom: var(--space-4);
  }

  .line {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    min-height: 52px;
    padding: var(--space-2) 0;
    border: 0;
    border-top: 1px solid var(--border);
    border-radius: 0;
    background: none;
    color: var(--text);
    text-align: left;
  }

  section .btns + .line {
    margin-top: var(--space-5);
  }

  .body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    overflow-wrap: anywhere;
  }

  .tiles {
    display: grid;
    gap: var(--space-3);
    list-style: none;
    margin: 0;
    padding: 0;
  }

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

  button.tile:hover,
  .counts button:hover {
    border-color: var(--action);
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

  .counts {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--space-3);
  }

  .counts button {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
    text-align: left;
  }

  .side p {
    margin: 0 0 var(--space-2);
  }

  .list {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .list li {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    min-height: 52px;
    padding: var(--space-2) 0;
    border-top: 1px solid var(--border);
  }

  .plot {
    grid-column: 1 / -1;
    margin-top: var(--space-2);
  }

  @media screen and (min-width: 720px) {
    .tiles {
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 17rem), 1fr));
    }

    .tile {
      height: 100%;
      align-content: start;
    }

    .side {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      column-gap: var(--space-5);
    }

    .side .results {
      grid-column: 1 / -1;
    }
  }

  @media screen and (min-width: 1100px) {
    .dash {
      display: grid;
      grid-template-columns: minmax(0, 2fr) minmax(280px, 1fr);
      gap: var(--space-6);
      align-items: start;
    }

    .side {
      display: block;
    }

    .dash > div > section:first-child {
      margin-top: 0;
    }
  }

  .num {
    font-family: var(--font-display);
    font-size: var(--text-2xl);
    line-height: 1.1;
    color: var(--text);
  }
</style>
