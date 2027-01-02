<script lang="ts">
  import { onMount } from 'svelte'
  import { navigate } from '../lib/router.svelte'
  import { allEvents, type StoredEvent } from '../lib/events'
  import { loadHiddenIds } from '../lib/curation'
  import { withoutReplacedTranscripts } from '../lib/transcripts'
  import { getShare, sharedEventsFor } from '../lib/shared'
  import { allDescriptions, describedPages } from '../lib/documents'
  import { allProviderNames, withShownProviders } from '../lib/providers'
  import { closeInMeaning, searchEvents, type SearchHit } from '../lib/search'
  import { meaningReady, meaningScores, updateIndex } from '../lib/meaning'
  import { OWN } from '../lib/meaning-store'
  import { meaning_floor } from '../lib/svastha'
  import { CATEGORY_META } from '../lib/category'
  import { categorize } from '../lib/category'
  import { focusedEventId } from '../lib/spine-focus'
  import { measureHref, measureKey } from '../lib/measure'
  import { chatTurns, refreshChat, conversationState, isLocalTurn } from '../lib/chat'
  import { askAndRecord, indexCandidates, indexOwnRecord, localAnswerer } from '../lib/ask'
  import { InferenceError } from '../lib/inference'
  import { loadDictionaryIndex, dictionaryStatus } from '../lib/dictionary'
  import CitationList from '../components/CitationList.svelte'
  import EventDetail from '../components/EventDetail.svelte'
  import LoggedBy from '../components/LoggedBy.svelte'
  import { provideNamesOf } from '../lib/logged-by'
  import { describeEvent } from '../lib/timeline'

  // Optional `?person=<ed>`: search a shared record instead of your own. The
  // header's search icon passes it when you're already viewing that person.
  // Read once from the hash query (the router strips the query from its params).
  const params = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
  const person = params.get('person') ?? undefined
  provideNamesOf(person)
  // A query carried in the URL so returning here (Back from a hit's timeline
  // jump) restores the search rather than a blank box.
  const initialQuery = params.get('q') ?? ''

  let events = $state<StoredEvent[]>([])
  let pagesSaid = $state.raw<Map<string, string>>(new Map())
  let scopeLabel = $state<string | null>(null)
  let query = $state(initialQuery)
  // The hit whose detail is expanded in place (null = all collapsed).
  let expandedId = $state<string | null>(null)
  let aiOn = $state(false)
  let sending = $state(false)
  let ready = $state(false)
  // Whether this device has an endpoint to answer with.
  let localReady = $state(false)
  // The current endpoint host. It labels the mode pill; each completed local
  // answer keeps its own host in the transcript so Settings changes do not
  // rewrite where an earlier answer came from.
  let localHost = $state('')
  let askError = $state('')
  // The offline code dictionary, hydrated the same way Spine/ClinicianSummary do
  // it — a code with no display of its own is searchable only through this.
  let dictionary = $state<Map<string, string>>(new Map())
  $effect(() => {
    void $dictionaryStatus.version
    void $dictionaryStatus.enabled
    void loadDictionaryIndex().then((d) => (dictionary = d))
  })

  const result = $derived(
    aiOn ? { hits: [] as SearchHit[], truncated: false } : searchEvents(events, query, dictionary, pagesSaid),
  )
  // --- search by meaning ---
  // `meaningOn` is null until known, so neither the "off" note nor the headings
  // flash up first.
  let meaningOn = $state<boolean | null>(null)
  let scored = $state<{ query: string; scores: Map<string, number> }>({ query: '', scores: new Map() })
  // Moves when more of the record is indexed, so an open search picks it up.
  let indexed = $state(0)
  let indexing = $state(false)

  const owner = person ?? OWN
  const looking = $derived(scored.query !== query.trim())
  const close = $derived(
    !meaningOn || aiOn || looking
      ? []
      : closeInMeaning(events, scored.scores, meaning_floor(), result.hits, dictionary, pagesSaid),
  )

  async function startIndexing(): Promise<void> {
    indexing = true
    const progress = (done: number) => (indexed = done)
    try {
      if (!person) await indexOwnRecord(progress)
      else {
        const names = await loadDictionaryIndex()
        await updateIndex(owner, indexCandidates(events, new Map(), new Map(), names), progress)
      }
    } catch {
      // What is indexed so far still answers, and the next visit carries on.
    } finally {
      indexing = false
    }
  }

  // Waits for a pause in typing: the keyword hits are already on screen.
  $effect(() => {
    const text = query.trim()
    void indexed
    if (!meaningOn || aiOn || !text) return
    const timer = setTimeout(async () => {
      const scores = await meaningScores(owner, text, new Set(events.map((e) => e.event.id)))
      if (query.trim() === text) scored = { query: text, scores }
    }, 250)
    return () => clearTimeout(timer)
  })

  const convoState = $derived(conversationState($chatTurns))
  // "On-device" is true only with AI off, where nothing leaves at all. With AI
  // on, the label is the place the question goes.
  const modeLabel = $derived(
    !aiOn ? 'On-device' : localHost || 'This device',
  )

  onMount(async () => {
    if (person) {
      const share = await getShare(person)
      scopeLabel = share ? share.label : null
      events = share ? await sharedEventsFor(person) : []
    } else {
      const [stored, hidden, names, descriptions] = await Promise.all([
        allEvents(),
        loadHiddenIds(),
        allProviderNames(),
        allDescriptions(),
      ])
      events = withShownProviders(withoutReplacedTranscripts(stored, hidden), names)
      pagesSaid = describedPages(descriptions, names)
    }
    // AI answers only ever run against your own record, so the toggle is offered
    // only there.
    if (!person) {
      await refreshChat()
      const local = await localAnswerer()
      localReady = local.ready
      localHost = local.host
    }
    ready = true
    meaningOn = await meaningReady()
    if (meaningOn) void startIndexing()
  })

  function toggleAi(): void {
    if (!localReady) return
    aiOn = !aiOn
  }

  async function ask(): Promise<void> {
    const text = query.trim()
    if (!text || sending || !localReady) return
    sending = true
    askError = ''
    try {
      await askAndRecord(text)
      query = ''
    } catch (err) {
      // Only an unusable endpoint lands here — a question the record cannot
      // answer comes back as a normal, honest turn.
      askError =
        err instanceof InferenceError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Could not answer on this device.'
      // The question stays in the composer rather than the transcript, so "Try
      // again" has something to re-send and the failed attempt leaves no trace
      // that reads as still-pending.
      query = text
    } finally {
      sending = false
    }
  }

  function onKeydown(e: KeyboardEvent): void {
    if (aiOn && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void ask()
    }
  }

  function toggle(hit: SearchHit): void {
    // Expand the hit's detail in place rather than leaving the search — the
    // reported "jumps to the top of the timeline" was a hit flinging you away.
    expandedId = expandedId === hit.event.event.id ? null : hit.event.event.id
  }

  function openHit(hit: SearchHit): void {
    // The optional secondary action: land on the record's timeline and focus
    // the entry via the shared one-shot signal (see spine-focus.ts). Back
    // returns here because the query is kept in the URL (effect below).
    focusedEventId.set(hit.event.event.id)
    navigate(person ? `#/person/${person}/timeline` : '#/timeline')
  }

  // Mirror the query into the URL so a timeline jump (and Back) restores the
  // search. replaceState avoids a history entry per keystroke and doesn't
  // re-trigger the router (matchRoute ignores the query string).
  $effect(() => {
    const next = new URLSearchParams()
    if (person) next.set('person', person)
    if (query.trim()) next.set('q', query)
    const qs = next.toString()
    window.history.replaceState(null, '', qs ? `#/search?${qs}` : '#/search')
  })

  function hueClass(hit: SearchHit): string {
    return CATEGORY_META[categorize(hit.event.event)].hueClass
  }
</script>

{#snippet hitList(hits: SearchHit[], testid: string)}
  <ul class="hits">
    {#each hits as hit (hit.event.event.id)}
      {@const open = expandedId === hit.event.event.id}
      <li>
        <button
          class="hit"
          onclick={() => toggle(hit)}
          aria-expanded={open}
          data-testid={testid}
        >
          <span class="dot {hueClass(hit)}" aria-hidden="true">●</span>
          <span class="hit-body">
            <span class="hit-label">{hit.label}</span>
            <span class="hit-sub muted">
              {#if hit.coding}<span class="data">{hit.coding}</span> · {/if}{hit.category}
              <LoggedBy ids={[hit.event.event.id]} />
            </span>
          </span>
          <span class="caret" class:open aria-hidden="true">›</span>
        </button>
        {#if open}
          <div class="hit-detail" data-testid="search-hit-detail">
            <EventDetail
              effectiveAt={hit.event.event.effective_at}
              kind={hit.event.event.kind}
              code={hit.event.event.code ?? null}
              value={describeEvent(hit.event.event).value}
              source={hit.event.event.provenance.source}
              sourceDoc={hit.event.event.provenance.source_doc}
              category={categorize(hit.event.event)}
              ids={[hit.event.event.id]}
              testid="search-event-detail"
            />
            {#if !person && measureKey(hit.event.event)}
              <a class="open-measure" href={measureHref(measureKey(hit.event.event)!)} data-testid="search-open-measure">
                See over time
              </a>
            {/if}
            <button
              type="button"
              class="open-timeline"
              onclick={() => openHit(hit)}
              data-testid="search-open-timeline"
            >
              Open in timeline →
            </button>
          </div>
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

<h1>Search</h1>
{#if scopeLabel}
  <p class="scope muted" data-testid="search-scope">Searching {scopeLabel}'s record</p>
{/if}

<div class="results" data-testid="search-results">
  {#if aiOn}
    {#if $chatTurns.length === 0}
      <p class="muted" data-testid="search-ai-empty">
        Ask a question about your record — a medication history, when a symptom last showed up. The
        answer cites the entries it used, and is not medical advice.
      </p>
      <p class="muted" data-testid="search-ai-expectations">
        {#if meaningOn}
          Answers look for entries that match your words or come close in meaning.
        {:else}
          Answers match the words in your entries, so ask with the names you logged — "lipid panel",
          not "cholesterol numbers".
        {/if}
        Each question stands on its own — name what you're asking about
        each time.
      </p>
    {:else}
      <ol class="transcript" data-testid="search-transcript">
        {#each $chatTurns as turn (turn.id)}
          <li class="turn {turn.role}" data-testid="search-turn" data-role={turn.role}>
            <span class="who muted"
              >{turn.role === 'user'
                ? 'You'
                : isLocalTurn(turn)
                  ? turn.sourceHost || localHost
                  : 'Node'}</span
            >
            <p class="text">{turn.text}</p>
            {#if turn.role === 'node'}
              <CitationList citations={turn.citations} />
            {/if}
          </li>
        {/each}
      </ol>
    {/if}
    {#if askError}
      <div class="failcard" role="alert" data-testid="search-ask-error">
        <p class="error">{askError}</p>
        <div class="failacts">
          <button
            type="button"
            class="tonal"
            onclick={() => void ask()}
            disabled={sending}
            data-testid="search-ask-retry"
          >
            Try again
          </button>
        </div>
      </div>
    {:else if convoState === 'waiting'}
      <p class="muted waiting" data-testid="search-waiting">
        Reading your record…
      </p>
    {/if}
  {:else if query.trim() === ''}
    <p class="muted" data-testid="search-prompt">Type to search titles, codes and notes across your record.</p>
  {:else}
    {#if result.hits.length > 0}
      {#if meaningOn}<h2 class="group">Matches the word</h2>{/if}
      {@render hitList(result.hits, 'search-hit')}
      {#if result.truncated}
        <p class="muted more" data-testid="search-truncated">Showing the first {result.hits.length} matches — refine your search to narrow them.</p>
      {/if}
    {:else if ready && (!meaningOn || (!looking && !indexing && close.length === 0))}
      <p class="muted" data-testid="search-empty">No matches for “{query}”.</p>
    {/if}
    {#if meaningOn && (looking || indexing || close.length > 0)}
      <h2 class="group">Close in meaning</h2>
      {#if close.length > 0}
        {@render hitList(close, 'search-meaning-hit')}
      {/if}
      {#if looking || indexing}
        <p class="muted more" role="status" data-testid="search-meaning-waiting">
          {indexing && indexed < events.length
            ? `Reading your entries: ${indexed} of ${events.length}.`
            : `Looking through ${events.length} entries on this device.`}
        </p>
      {/if}
    {:else if meaningOn === false}
      <p class="muted more" data-testid="search-meaning-off">
        Search by meaning is off. With it on, “numbness” also finds “tingling in feet”.
        <a href="#/settings/ai">Turn it on in Settings</a>
      </p>
    {/if}
  {/if}

  <!-- With no endpoint there is no Ask toggle to notice, so this card is the
       only route to setting one up. Never shown on someone else's record. -->
  {#if ready && !person && !localReady}
    <div class="hintcard" data-testid="search-ai-hint">
      <h2>Ask AI</h2>
      <p class="muted">
        Ask a question and get an answer that cites your own entries. Answers come from an endpoint
        you choose.
      </p>
      <button
        type="button"
        class="tonal"
        onclick={() => navigate('#/settings/ai')}
        data-testid="search-ai-setup"
      >
        Set up in Settings
      </button>
    </div>
  {/if}
</div>

<div class="composer dock" class:ai={aiOn}>
  <div class="bar">
    {#if aiOn}
      <textarea
        bind:value={query}
        onkeydown={onKeydown}
        rows="1"
        placeholder="Ask a question…"
        disabled={sending}
        data-testid="search-input"
      ></textarea>
      <button
        type="button"
        class="send"
        aria-label="Ask"
        onclick={() => void ask()}
        disabled={sending || query.trim() === ''}
        data-testid="search-send"
      >
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M5 12h14M13 6l6 6-6 6" />
        </svg>
      </button>
    {:else}
      <svg class="mag" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
        <circle cx="11" cy="11" r="7" /><path d="M21 21l-4-4" />
      </svg>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        bind:value={query}
        placeholder="Search your record…"
        autocomplete="off"
        data-testid="search-input"
      />
    {/if}
  </div>

  <div class="modebar">
    {#if ready && localReady}
      <button
        type="button"
        class="aiswitch"
        aria-pressed={aiOn}
        onclick={toggleAi}
        data-testid="search-ai-toggle"
      >
        <span class="track" class:on={aiOn}><span class="knob"></span></span>
        <span>Ask AI</span>
      </button>
    {:else}
      <span></span>
    {/if}
    <span class="mode-pill" class:remote={aiOn} data-testid="search-mode">{modeLabel}</span>
  </div>
</div>

<style>
  .scope {
    margin: calc(-1 * var(--space-2)) 0 var(--space-4);
    font-size: var(--text-sm);
  }

  .results {
    /* Clear the fixed composer at the bottom. */
    padding-bottom: 8rem;
  }

  .hits {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
  }

  .hit {
    display: flex;
    gap: var(--space-3);
    align-items: flex-start;
    width: 100%;
    text-align: left;
    padding: var(--space-3) var(--space-1);
    border: none;
    border-bottom: 1px solid var(--border);
    border-radius: 0;
    background: transparent;
  }

  .hit:hover {
    background: var(--action-muted);
    border-color: var(--border);
  }

  .dot {
    font-size: 10px;
    line-height: 1.6;
    color: var(--cat-other);
  }

  .hit-body {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .hit-label {
    line-height: 1.3;
  }

  .hit-sub {
    font-size: var(--text-xs);
  }

  .group {
    margin: var(--space-5) 0 var(--space-1);
    font-size: var(--text-lg);
  }

  .more {
    font-size: var(--text-xs);
    margin-top: var(--space-3);
  }

  .hit-body {
    flex: 1;
  }

  .caret {
    flex: none;
    align-self: center;
    color: var(--muted);
    transition: transform var(--duration-base) ease;
  }

  .caret.open {
    transform: rotate(90deg);
  }

  .hit-detail {
    padding: 0 var(--space-1) var(--space-3);
  }

  .open-measure {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    margin-right: var(--space-4);
    font-size: var(--text-sm);
  }

  .open-timeline {
    min-height: auto;
    min-width: auto;
    margin-top: var(--space-1);
    padding: var(--space-1) 0;
    border: none;
    background: none;
    color: var(--action);
    font-size: var(--text-sm);
  }

  /* --- AI transcript (mirrors the old Ask screen) --- */
  .transcript {
    list-style: none;
    margin: 0 0 var(--space-4);
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .turn {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .turn.user {
    align-items: flex-end;
    text-align: right;
  }
  .who {
    font-size: var(--text-xs);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .turn .text {
    margin: 0;
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-lg);
    background: var(--surface);
    border: 1px solid var(--border);
    max-width: 90%;
    overflow-wrap: anywhere;
    white-space: pre-line;
  }
  .turn.user .text {
    background: var(--action-muted);
    border-color: var(--action);
  }
  .waiting {
    font-size: var(--text-sm);
  }

  .hintcard,
  .failcard {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-2);
    margin-top: var(--space-4);
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
  }

  .hintcard h2 {
    margin: 0;
    font-size: var(--text-lg);
  }

  .hintcard p,
  .failcard p {
    margin: 0;
    font-size: var(--text-sm);
  }

  .failcard {
    border-color: var(--danger);
  }

  .failacts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .composer {
    position: fixed;
    left: var(--rail-inset);
    right: 0;
    bottom: 0;
    z-index: 40;
    max-width: 40rem;
    margin: 0 auto;
    background: var(--surface);
    border-top: 1px solid var(--border);
    padding: var(--space-3) max(var(--space-4), env(safe-area-inset-left))
      calc(var(--space-3) + env(safe-area-inset-bottom));
  }

  .bar {
    display: flex;
    gap: var(--space-2);
    align-items: center;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--bg);
    padding: var(--space-1) var(--space-2);
  }

  .bar .mag {
    color: var(--muted);
    flex: none;
    margin-left: var(--space-2);
  }

  .bar input,
  .bar textarea {
    flex: 1;
    min-width: 0;
    min-height: 36px;
    border: none;
    background: transparent;
    padding: var(--space-2);
    font: inherit;
    color: var(--text);
    resize: none;
  }

  .bar input:focus,
  .bar textarea:focus {
    outline: none;
  }

  .send {
    flex: none;
    width: 40px;
    min-width: 40px;
    height: 40px;
    padding: 0;
    border-radius: var(--radius-full);
    border: none;
    background: var(--action);
    color: var(--bg);
    display: grid;
    place-items: center;
  }

  .modebar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    margin-top: var(--space-2);
    min-height: 28px;
  }

  .aiswitch {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-height: 28px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--text);
    font-size: var(--text-sm);
  }

  .track {
    width: 38px;
    height: 22px;
    border-radius: var(--radius-full);
    background: var(--border);
    flex: none;
    display: flex;
    align-items: center;
    padding: 2px;
  }

  .track.on {
    background: var(--action);
  }

  .knob {
    width: 18px;
    height: 18px;
    border-radius: var(--radius-full);
    background: var(--surface);
    transition: transform var(--duration-fast) ease;
  }

  .track.on .knob {
    transform: translateX(16px);
  }

  .mode-pill {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-family: var(--font-data);
    font-size: var(--text-xs);
    letter-spacing: 0.04em;
    color: var(--muted);
    border: 1px solid var(--border);
    border-radius: var(--radius-full);
    padding: var(--space-1) var(--space-3);
    white-space: nowrap;
  }

  .mode-pill.remote {
    color: var(--action);
    border-color: var(--action);
  }
</style>
