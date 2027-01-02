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
  import { heldName } from '../lib/held.svelte'
  import { addsTo } from '../lib/log-target'
  import { notArrived } from '../lib/co-write'
  import { buildTimeline } from '../lib/timeline'
  import { provideRecord } from '../lib/record'
  import { session } from '../lib/session.svelte'
  import { suggestionsChanged } from '../lib/suggestions'
  import { isWaiting, viewSuggestions, type SuggestionView } from '../lib/suggestions-view'
  import { provideNamesOf } from '../lib/logged-by'
  import LoggedBy from '../components/LoggedBy.svelte'
  import LogSheet from '../components/LogSheet.svelte'
  import SuggestionRow from '../components/SuggestionRow.svelte'
  import ShareScope from '../components/ShareScope.svelte'
  import InstallSheet from '../components/InstallSheet.svelte'
  import MeasureTile from '../components/MeasureTile.svelte'
  import { shouldNudgeInstall, dismissInstallNudge } from '../lib/install'

  // Your own day, or someone else's with `ed`. One you co-manage reads like your
  // own. Any other is read-only and has none of their curation, which a share does
  // not carry, so it shows what was last measured rather than what they watch.
  let { ed }: { ed?: string } = $props()
  // svelte-ignore state_referenced_locally
  const reloadNames = provideNamesOf(ed)
  // svelte-ignore state_referenced_locally
  provideRecord(ed)

  const VITALS_SHOWN = 6
  const RESULTS_SHOWN = 3
  const SUGGESTIONS_SHOWN = 2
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
  let sent = $state.raw<SuggestionView[]>([])
  let suggesting = $state(false)
  let late = $state.raw<Awaited<ReturnType<typeof notArrived>>>({ waiting: [], refused: [] })
  const adds = $derived(addsTo(share))
  const managed = $derived(adds === 'log')
  /** Whether this has an overlay to show, and can change it. */
  const full = $derived(!ed || managed)
  const personName = $derived(share ? share.label || fingerprint(share.ownerEd) : '')
  let dictionary = $state.raw<Map<string, string>>(new Map())
  let loaded = $state(false)
  let showInstallSheet = $state(false)

  let now = $state.raw(new Date())
  const today = $derived(now.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }))

  async function load(): Promise<void> {
    now = new Date()
    void reloadNames()
    if (ed) {
      share = await getShare(ed)
      events = share ? await sharedEventsFor(ed) : []
      sent = share ? await viewSuggestions(share) : []
      late = await notArrived(ed, session.identity?.ed25519_public_hex ?? '')
    } else events = await allEvents()
    // Empty for a record this device only reads.
    const [hiddenIds, priorities, targets, status, names, regimen, reminders] = await Promise.all([
      loadHiddenIds(ed),
      allPriorities(ed),
      allTargets(ed),
      allStatuses(ed),
      allNames(ed),
      allRegimens(ed),
      allReminders(ed),
    ])
    curation = { hiddenIds, priorities, targets, status, names, regimen, reminders }
    loaded = true
  }
  onMount(load)
  // An answer, or a suggestion taken back, while this is open.
  $effect(() => {
    if (ed && $suggestionsChanged > 0) void load()
  })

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
    full
      ? tilesOf(watchedMeasures(events, curation.hiddenIds, curation.priorities))
      : tilesOf(onRecord.slice(0, VITALS_SHOWN)),
  )
  /** What could be watched, while nothing is. */
  const suggestions = $derived(!full || tiles.length > 0 ? [] : tilesOf(onRecord.slice(0, VITALS_SHOWN)))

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
    const key = event && full ? measureKey(event) : null
    return key ? measureHref(key, ed) : null
  }

  const due = $derived(!full ? [] : dueList(curation.reminders, events, curation.hiddenIds, now))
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
    await setReminder(i.id, { ...i.reminder, skipped }, ed)
    curation = { ...curation, reminders: await allReminders(ed) }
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

{#if ed && loaded && !share}
  <h1>Not shared</h1>
  <p class="muted" data-testid="person-not-shared">No longer shared with you.</p>
  <button onclick={() => navigate('#/')} data-testid="person-back">Back to my record</button>
{:else if loaded}
  <div data-testid="today">
    <h1 style:color={share ? `var(--person-${share.hue})` : undefined}>{share ? personName : 'Today'}</h1>
    <p class="muted sub">{today}{share ? (managed ? ' · You co-manage this record' : adds ? ' · You can suggest entries' : ' · Read-only') : ''}</p>
    {#if share?.stale}
      <p class="muted" data-testid="person-stale">No longer shared with you.</p>
    {/if}

    {#if adds}
      <button type="button" class="tonal suggest" onclick={() => (suggesting = true)} data-testid="person-{adds}">
        <Icon name="log" /> {managed ? `Log for ${personName}` : 'Suggest an entry'}
      </button>
    {/if}
    {#if managed}
      <p class="muted small">What you log is signed in your name.</p>
    {/if}
    {#each [{ list: late.waiting, id: 'waiting' }, { list: late.refused, id: 'refused' }] as { list, id } (id)}
      {#if list.length > 0}
        <section class="late" data-testid="person-{id}">
          <p>
            {#if id === 'waiting'}
              <b>Not sent yet.</b> {list.length === 1 ? 'This waits' : 'These wait'} on your device until it can reach the relay.
            {:else}
              <b>Not in {personName}'s record.</b> Your role changed before {list.length === 1 ? 'this was' : 'these were'} sent.
              Tell {personName} if it matters.
            {/if}
          </p>
          <ul>
            {#each buildTimeline(list, 'all', dictionary).flatMap((d) => d.entries.map((e) => ({ e, day: d.label }))) as { e, day } (e.eventIds[0])}
              <li>{e.label} <span class="data">{e.value}</span> <span class="muted small">{day}</span></li>
            {/each}
          </ul>
        </section>
      {/if}
    {/each}
    {#if sent.length > 0}
      <section data-testid="person-suggestions">
        <div class="heading">
          <h2>Your suggestions</h2>
          <span class="muted small">{sent.filter(isWaiting).length} waiting</span>
          <a href="#/person/{ed}/suggestions">See all</a>
        </div>
        {#each sent.slice(0, SUGGESTIONS_SHOWN) as v (v.suggestion.id)}
          {#each v.entries as { events, outcome } (events[0].id)}
            <SuggestionRow
              {events}
              {outcome}
              {dictionary}
              name={personName}
            />
          {/each}
        {/each}
      </section>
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
          <a href={ed ? `#/person/${ed}/reminders` : '#/settings/reminders'}>Reminders</a>
        </div>
        <ul class="due">
          {#each due as i (i.id)}
            {@const name = reminderName(i.reminder, nameIndex, dictionary)}
            <li class:done={i.state !== 'due'} data-testid="today-due-item" data-state={i.state}>
              <Icon name={i.state === 'due' ? 'clock' : 'check'} />
              <span class="body">{name}<span class="muted small">{dueText(i)}</span></span>
              {#if i.state === 'due'}
                <button onclick={() => navigate(logHref(i.reminder, ed))} aria-label="Log {name}" data-testid="today-due-log">Log</button>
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
          <h2>{full ? 'Watched' : 'Latest readings'}</h2>
          <ul class="tiles">
            {#each tiles as t (t.key)}
              <li>
                <MeasureTile tile={t} onclick={full ? () => navigate(measureHref(t.key, ed)) : undefined} />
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
              <button type="button" onclick={() => navigate(measureHref(t.key, ed))} data-testid="today-suggest-{t.key}">{t.name}</button>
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
            <h2>{full ? 'Taking now' : 'Medications'}</h2>
            <span class="muted small">{meds.length}</span>
            <a href={ed ? `#/person/${ed}/summary` : '#/medications'} data-testid="today-meds">All medications</a>
          </div>
          <ul class="list" data-testid="today-med-list">
            {#each meds.slice(0, MEDS_SHOWN) as r (r.key)}
              <li><span class="body">{r.label}{#if medText(r)}<span class="muted small">{medText(r)}</span>{/if} <LoggedBy ids={[r.focusId]} /></span></li>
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
                <span class="body">{s.name}{#if s.at}<span class="muted small">{ago(s.at)}</span>{/if} <LoggedBy ids={[s.id]} /></span>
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
          <span class="muted small">{full ? 'taking now' : meds.length === 1 ? 'medication on record' : 'medications on record'}</span>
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
              <span class="body">{r.label}{#if r.date}<span class="muted small">{ago(r.date)}</span>{/if} <LoggedBy ids={[r.focusId]} /></span>
              <span class="data">{r.detail}</span>
            </svelte:element>
          {/each}
        </section>
      {/if}
    </div>
    {/if}
    </div>
    {#if share}<ShareScope {share} />{/if}
    {#if !ed && heldName()}
      <section class="held" data-testid="today-held">
        <a href="#/records/handover"><Icon name="key" /><span>Hand this record over<small>When {heldName()} is ready to hold it</small></span></a>
        <a href="#/records/remove"><Icon name="trash" /><span>Remove from this device</span></a>
      </section>
    {/if}
  </div>
{/if}

<svelte:document onvisibilitychange={onVisible} />

{#if suggesting && share}
  <LogSheet {share} onclose={() => (suggesting = false)} />
{/if}

{#if showInstallSheet}
  <InstallSheet onclose={dismissInstall} />
{/if}

<style>
  h1 {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .suggest {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    --icon-size: 20px;
  }

  .held {
    margin-top: var(--space-5);
    border-top: 1px solid var(--border);
    --icon-size: 20px;
  }

  .held a {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    min-height: 52px;
    color: var(--text);
    text-decoration: none;
  }

  .held a + a {
    border-top: 1px solid var(--border);
  }

  .held span {
    display: grid;
  }

  .held small {
    color: var(--muted);
    font-size: var(--text-sm);
  }

  .late {
    margin-top: var(--space-4);
    padding: var(--space-3) var(--space-4);
    border-radius: var(--radius-lg);
    background: var(--flare-muted);
    font-size: var(--text-sm);
  }

  .late p,
  .late ul {
    margin: 0;
  }

  .late ul {
    padding-left: var(--space-4);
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

  .counts button:hover {
    border-color: var(--action);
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

  @media screen and (min-width: 720px) {
    .tiles {
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 17rem), 1fr));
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
