<script lang="ts">
  import { onMount, untrack } from 'svelte'
  import { get, put } from '../lib/db'
  import { allEvents, type StoredEvent } from '../lib/events'
  import { buildTimeline, categoriesPresent, entryEventIds } from '../lib/timeline'
  import { buildCodeNameIndex } from '../lib/code-names'
  import { measureName, measuresIn } from '../lib/measure'
  import { loadDictionaryIndex, dictionaryStatus } from '../lib/dictionary'
  import { CATEGORIES, CATEGORY_META, categorize, type Category } from '../lib/category'
  import { allCurationByPrefix, allTags, hiddenIdsFrom, labelMapFrom, setHidden, setLabel } from '../lib/curation'
  import { allDescriptions, describeTimeline, type Description } from '../lib/documents'
  import { allProviderNames, withShownProviders, type ProviderNames } from '../lib/providers'
  import { attachmentBytes } from '../lib/attachments'
  import { friendlyDocName, getProvenance, provenanceBytes, mimeForDocName } from '../lib/provenance'
  import type { AttachmentRef, TimelineEntry } from '../lib/timeline'
  import EntryItemsSheet from './EntryItemsSheet.svelte'
  import SpineEntry from './SpineEntry.svelte'
  import AttachmentViewer from './AttachmentViewer.svelte'
  import {
    readAndPropose,
    GAVE_UP_TEXT,
    ReadingOffError,
    UnsurePageError,
    type ReadNotice,
    type ReadNoticeAction,
  } from '../lib/read-page'
  import { enableAssets, loadManifest, downloadBytes } from '../lib/ocr-assets'
  import { endpointHost, loadConfig } from '../lib/inference'
  import { transcriptsByPage } from '../lib/transcripts'
  import TranscriptScreen, { type TranscriptStart } from './TranscriptScreen.svelte'
  import { navigate } from '../lib/router.svelte'
  import TagChips from './TagChips.svelte'
  import { focusedEventId } from '../lib/spine-focus'
  import { recordHere } from '../lib/record'
  import { sharedEventsFor } from '../lib/shared'
  import { DetailPane } from '../lib/detail-pane.svelte'

  // A record this device co-manages is not `readonly`: it loads and edits that
  // record's entries and overlay, which `recordHere` names.
  //
  // `readonly` (the person screen, over a share's cached events) supplies its
  // own already-loaded `events` and skips the own-vault fetch, the shared
  // `spine-filter` pref, and all curation reads/writes — a shared timeline's
  // filter shouldn't clobber (or be clobbered by) the owner's own spine, and
  // a viewer is never sent the overlay (see docs/ARCHITECTURE.md, "Curation
  // overlay").
  let {
    hue,
    events: providedEvents,
    readonly = false,
  }: { hue: 'a' | 'b'; events?: StoredEvent[]; readonly?: boolean } = $props()

  const vault = recordHere()

  let ownEvents = $state<StoredEvent[]>([])
  const events = $derived(readonly ? (providedEvents ?? []) : ownEvents)
  let loaded = $state(false)
  let filter = $state<Category | 'all'>('all')
  // Day-group cap, not a scroll virtualizer: a couple logging many times a day
  // accumulates thousands of rows in a year, and rendering them all at once
  // makes first paint (and the entrance stagger) crawl. 60 days covers "what's
  // been going on lately"; older history is one tap away.
  let visibleDays = $state(60)
  let animate = $state(true)

  // The paper-record entry whose viewer is open, or null. Both the owner spine
  // and the read-only (household) spine load bytes from the local `attachments`
  // store — the household pull mirrors att- blobs into it too (see shared.ts).
  let viewerEntry = $state<TimelineEntry | null>(null)

  // The imported source document whose viewer is open, or null. Distinct from
  // `viewerEntry` (a paper-record capture): this reads the local `provenance`
  // store, not `attachments`, and its caption/recordedIso come from the
  // provenance record rather than the entry.
  interface SourceDocViewer {
    page: AttachmentRef
    caption: string
    recordedIso: string
  }
  let sourceDocViewer = $state<SourceDocViewer | null>(null)

  async function openSourceDoc(entry: TimelineEntry): Promise<void> {
    const sha256 = entry.detail.sourceDoc
    if (!sha256) return
    const record = await getProvenance(sha256)
    sourceDocViewer = {
      page: { sha256, mime: record ? mimeForDocName(record.name) : 'text/plain' },
      caption: record ? friendlyDocName(record.name) : 'Source document',
      recordedIso: record?.importedAt ?? entry.effective_at,
    }
  }

  let tagsByEvent = $state<Map<string, string[]>>(new Map())
  let hiddenEvents = $state<Set<string>>(new Set())
  let labels = $state<Map<string, string>>(new Map())
  let allTagsList = $state<string[]>([])
  let selectedTags = $state<Set<string>>(new Set())

  // The offline code dictionary (see lib/dictionary.ts): empty unless the user
  // turned it on. Hydrated once (module-cached) and re-hydrated when the
  // Settings toggle bumps the status version, so labels don't rebuild the Map.
  let dictionary = $state<Map<string, string>>(new Map())
  $effect(() => {
    void $dictionaryStatus.version
    void $dictionaryStatus.enabled
    void loadDictionaryIndex().then((d) => (dictionary = d))
  })

  let descriptions = $state.raw<Map<string, Description>>(new Map())
  let providerNames = $state.raw<ProviderNames>(new Map())

  const days = $derived(
    describeTimeline(
      buildTimeline(
        withShownProviders(events, providerNames),
        filter,
        dictionary,
        readonly ? undefined : { hidden: hiddenEvents, labels },
      ),
      descriptions,
      providerNames,
    ),
  )

  const eventById = $derived(new Map(events.map(({ event }) => [event.id, event])))
  const nameIndex = $derived(buildCodeNameIndex(events))
  function measuresOf(entry: TimelineEntry): { key: string; name: string }[] {
    return measuresIn(entry.eventIds.map((id) => eventById.get(id)!)).map((key) => ({
      key,
      name: measureName(key, nameIndex, dictionary),
    }))
  }

  const filteredDays = $derived.by(() => {
    if (selectedTags.size === 0) return days
    return days
      .map((day) => ({
        ...day,
        entries: day.entries.filter((e) =>
          entryEventIds(e).some((id) => (tagsByEvent.get(id) ?? []).some((t) => selectedTags.has(t))),
        ),
      }))
      .filter((day) => day.entries.length > 0)
  })
  const shown = $derived(filteredDays.slice(0, visibleDays))
  const detail = new DetailPane(() =>
    shown.flatMap((day) =>
      day.entries
        .flatMap((e) => [e, ...e.items])
        .filter((e) => !e.hidden)
        .map((e) => e.eventIds[0]),
    ),
  )
  const present = $derived(new Set(categoriesPresent(events)))
  const filterChips = $derived(CATEGORIES.filter((c) => present.has(c)))

  // Deep-link focus: a citation on the ask screen, a search hit, or a summary
  // row's "see on timeline" targets one event. Honored on a shared spine too —
  // that record's own summary links into it — and harmless when the id isn't
  // here (nothing matches, and the signal clears itself below). Drop the
  // category filter to 'all' if it would hide the target, then let the matching
  // SpineEntry scroll+pulse; clear after it lands.
  const highlightId = $derived($focusedEventId)
  $effect(() => {
    const id = highlightId
    if (id === null) return
    if (
      filter !== 'all' &&
      !events.some((e) => e.event.id === id && categorize(e.event) === filter)
    ) {
      filter = 'all'
    }
    // Expand the day-cap so the target day is actually rendered. Search hits and
    // citations point at any event in the record; one older than the newest
    // `visibleDays` never mounts, so nothing scrolls and you land at the top.
    const idx = filteredDays.findIndex((d) => d.entries.some((e) => entryEventIds(e).includes(id)))
    if (idx >= 0 && idx >= visibleDays) visibleDays = idx + 1
    const entry = filteredDays[idx]?.entries.flatMap((e) => [e, ...e.items]).find((e) => e.eventIds.includes(id))
    if (entry) untrack(() => detail.show(entry.eventIds[0]))
    const timer = setTimeout(() => focusedEventId.set(null), 4000)
    return () => clearTimeout(timer)
  })

  // Per-entry animation delays, staggered across days: ~20ms apiece, capped so
  // a full screen never takes more than 250ms to settle.
  const dayOffsets = $derived.by(() => {
    const offsets: number[] = []
    let total = 0
    for (const day of shown) {
      offsets.push(total)
      total += day.entries.length
    }
    return offsets
  })

  async function loadCuration() {
    const [tagRecords, hideRecords, labelRecords, tags, described, names] = await Promise.all([
      allCurationByPrefix('tag:', vault),
      allCurationByPrefix('hide:', vault),
      allCurationByPrefix('label:', vault),
      allTags(vault),
      allDescriptions(vault),
      // The owner's settings, so a co-manager is not sent them.
      vault ? new Map() : allProviderNames(),
    ])
    descriptions = described
    providerNames = names
    tagsByEvent = new Map(
      tagRecords.map((r) => [
        r.key.slice('tag:'.length),
        (r.value as { tags?: string[] } | undefined)?.tags ?? [],
      ]),
    )
    hiddenEvents = hiddenIdsFrom(hideRecords)
    labels = labelMapFrom(labelRecords)
    allTagsList = tags
  }

  onMount(async () => {
    // Readonly callers (Person.svelte) already awaited their events before
    // rendering this component, so there's nothing left to load here.
    if (readonly) {
      loaded = true
      return
    }
    // The filter kept is the one on your own record.
    const storedFilter = vault ? undefined : await get<Category | 'all'>('prefs', 'spine-filter')
    if (storedFilter) filter = storedFilter
    ownEvents = await (vault ? sharedEventsFor(vault) : allEvents())
    await loadCuration()
    loaded = true
    // One-shot: after the entrance has played, later re-renders (filter
    // changes, "Show older") appear instantly.
    setTimeout(() => (animate = false), 500)
  })

  async function setFilter(next: Category | 'all') {
    filter = next
    animate = false
    if (!readonly && !vault) await put('prefs', next, 'spine-filter')
  }

  /** A hidden item's tags stay off the row, like the item. */
  function tagsOfEntry(entry: TimelineEntry): string[] {
    const ids = entry.parts.filter((p) => !p.hidden).flatMap((p) => p.eventIds)
    return [...new Set(ids.flatMap((id) => tagsByEvent.get(id) ?? []))]
  }

  function toggleTagFilter(tag: string) {
    const next = new Set(selectedTags)
    if (next.has(tag)) next.delete(tag)
    else next.add(tag)
    selectedTags = next
  }

  async function handleTagsChanged(eventId: string, tags: string[]) {
    tagsByEvent = new Map(tagsByEvent).set(eventId, tags)
    allTagsList = await allTags(vault)
  }

  async function handleToggleHidden(eventIds: string[], hidden: boolean) {
    const next = new Set(hiddenEvents)
    for (const id of eventIds) {
      // Every write syncs, so an event already in that state is left alone.
      if (next.has(id) === hidden) continue
      await setHidden(id, hidden, vault)
      if (hidden) next.add(id)
      else next.delete(id)
    }
    hiddenEvents = next
  }

  async function handleRename(eventId: string, name: string) {
    if ((labels.get(eventId) ?? '') === name.trim()) return
    await setLabel(eventId, name, vault)
    const next = new Map(labels)
    if (name.trim()) next.set(eventId, name.trim())
    else next.delete(eventId)
    labels = next
  }

  // The entry whose items sheet is open, by its first event: the entry itself
  // is rebuilt by every change the sheet makes.
  let itemsFor = $state<string | null>(null)
  const itemsEntry = $derived(
    itemsFor === null
      ? undefined
      : days
          .flatMap((d) => d.entries.flatMap((e) => [e, ...e.items]))
          .find((e) => e.eventIds[0] === itemsFor),
  )


  // Reading a page files drafts into the same review queue mailed
  // proposals land in; nothing enters the record until it is approved and signed there.
  //
  // Every outcome goes back into the viewer (see AttachmentViewer's `notice`):
  // the viewer is a fixed, full-screen layer, so anything rendered out here sits
  // behind it — which for a failure means the read simply looked like it did
  // nothing. Success asks rather than navigating, because leaving the document
  // is the owner's call, not a side effect of it having worked.
  let readNotice = $state<ReadNotice | null>(null)
  let readPages = $state<Set<string>>(new Set())

  // The transcript screen, drawn over the viewer for one of its pages.
  let transcriptScreen = $state<{ page: AttachmentRef; start: TranscriptStart } | null>(null)
  const transcripts = $derived(readonly ? new Map() : transcriptsByPage(events, hiddenEvents))

  function openTranscript(page: AttachmentRef, start: TranscriptStart): void {
    transcriptScreen = { page, start }
  }

  async function reloadAfterTranscript(): Promise<void> {
    // Kept until now, so that turning the consent down leaves the offer.
    readNotice = null
    ownEvents = await allEvents()
    await loadCuration()
  }

  const dismiss: ReadNoticeAction = {
    label: 'Close',
    kind: 'ghost',
    onclick: () => {
      readNotice = null
    },
  }

  function count(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`
  }

  async function readPage(
    sha256: string,
    bytes: Uint8Array,
    mime: string,
    fromPage = 1,
  ): Promise<void> {
    readNotice = null
    try {
      const result = await readAndPropose(sha256, bytes, mime, fromPage)
      readPages = new Set(readPages).add(sha256)

      const more = result.toPage < result.totalPages
      const detail = more
        ? `Read pages ${result.fromPage}–${result.toPage} of ${result.totalPages}.`
        : undefined
      const carryOn: ReadNoticeAction[] = more
        ? [
            {
              label: 'Continue',
              kind: 'tonal',
              onclick: () => continueReading(sha256, mime, result.toPage + 1),
            },
          ]
        : []

      if (result.proposed === 0) {
        readNotice = {
          sha256,
          tone: 'error',
          detail,
          text:
            result.dropped > 0
              ? `The model suggested entries for this page, but none passed the app's checks against it.${result.gaveUp ? ` ${GAVE_UP_TEXT}` : ''}`
              : 'Nothing on this page looked like a record entry.',
          actions: [...carryOn, dismiss],
        }
        return
      }

      readNotice = {
        sha256,
        tone: 'ok',
        detail,
        text: result.updated
          ? `Updated ${count(result.proposed, 'proposal', 'proposals')}.`
          : `Proposed ${count(result.proposed, 'entry', 'entries')} from this page.`,
        actions: [
          {
            label: 'Review proposals',
            kind: 'primary',
            onclick: () => {
              viewerEntry = null
              navigate('#/proposals')
            },
          },
          ...carryOn,
          {
            label: 'Keep reading',
            kind: 'ghost',
            onclick: () => {
              readNotice = null
            },
          },
        ],
      }
    } catch (err) {
      readNotice = await failureNotice(sha256, mime, fromPage, err)
    }
  }

  async function failureNotice(
    sha256: string,
    mime: string,
    fromPage: number,
    err: unknown,
  ): Promise<ReadNotice> {
    const text = err instanceof Error ? err.message : 'Could not read this page.'
    if (err instanceof UnsurePageError) return unsureNotice({ sha256, mime }, err)
    if (!(err instanceof ReadingOffError)) return { sha256, tone: 'error', text, actions: [dismiss] }
    return {
      sha256,
      tone: 'error',
      text,
      actions: [
        {
          label: `Prepare reading${await readerSize()}`,
          kind: 'tonal',
          onclick: () => turnOnReading(sha256, mime, fromPage),
        },
        {
          label: 'Not now',
          kind: 'ghost',
          onclick: () => {
            readNotice = null
          },
        },
      ],
    }
  }

  /** What to do about a page this device could not read. Nothing has been sent,
   * and nothing is unless the owner picks the vision model here. */
  async function unsureNotice(page: AttachmentRef, err: UnsurePageError): Promise<ReadNotice> {
    const config = await loadConfig()
    const byHand: ReadNoticeAction = {
      label: err.found.length > 0 ? 'Correct the text it found' : 'Type it in myself',
      kind: 'tonal',
      onclick: () =>
        openTranscript(page, {
          kind: 'lines',
          lines: err.found,
          method: err.found.length > 0 ? 'ocr' : 'typed',
        }),
    }
    const vision: ReadNoticeAction = config?.visionModel
      ? {
          label: 'Read with your vision model',
          kind: 'primary',
          onclick: () => openTranscript(page, { kind: 'vision' }),
        }
      : {
          label: 'Set up a vision model',
          kind: 'primary',
          onclick: () => {
            viewerEntry = null
            navigate('#/settings/ai')
          },
        }
    return {
      sha256: page.sha256,
      tone: 'error',
      text: err.message,
      detail: config?.visionModel
        ? `Your vision model can read handwriting. That sends the picture of this page to ${endpointHost(config.endpoint)}, and only when you choose it.`
        : "To read handwriting, the app can send a page's picture to a vision model you choose. None is set up.",
      actions: [vision, byHand, dismiss],
    }
  }

  /** The reader's download size, from the same manifest Settings quotes. Left
   * off entirely when the manifest can't be reached — no number beats a wrong
   * one on a button that spends someone's data. */
  async function readerSize(): Promise<string> {
    try {
      return ` (${(downloadBytes(await loadManifest()) / 1024 / 1024).toFixed(0)} MB)`
    } catch {
      return ''
    }
  }

  /** The same enable flow Settings → AI runs, offered where the owner met the
   * switch instead of only being told where to find it. */
  async function turnOnReading(sha256: string, mime: string, fromPage: number): Promise<void> {
    readNotice = { sha256, tone: 'ok', text: 'Preparing the reader…', actions: [] }
    try {
      await enableAssets()
    } catch (err) {
      readNotice = {
        sha256,
        tone: 'error',
        text: err instanceof Error ? err.message : 'Could not prepare the reader.',
        actions: [dismiss],
      }
      return
    }
    await continueReading(sha256, mime, fromPage)
  }

  /** Read another pass of the same document. The bytes are fetched again rather
   * than held, exactly as the viewer's own read action does. */
  async function continueReading(sha256: string, mime: string, fromPage: number): Promise<void> {
    const bytes = await attachmentBytes(sha256)
    if (bytes) await readPage(sha256, bytes, mime, fromPage)
  }

</script>

{#snippet row(entry: TimelineEntry, delay: number, nested = false)}
  <SpineEntry
    {entry}
    {animate}
    {delay}
    {nested}
    tags={readonly ? [] : tagsOfEntry(entry)}
    editable={!readonly}
    highlightEventId={highlightId}
    onTagsChanged={handleTagsChanged}
    onToggleHidden={handleToggleHidden}
    onChangeItems={() => (itemsFor = entry.eventIds[0])}
    onOpenViewer={(e) => (viewerEntry = e)}
    onOpenSourceDoc={() => openSourceDoc(entry)}
    expanded={detail.isOpen(entry.eventIds[0])}
    beside={detail.beside}
    onPress={() => detail.press(entry.eventIds[0])}
    onShow={() => detail.show(entry.eventIds[0])}
    measures={readonly ? [] : measuresOf(entry)}
  />
{/snippet}

{#if loaded}
  <div class:md={detail.beside}>
  {#if events.length > 0 && filterChips.length > 1}
    <div class="filters" data-testid="spine-filters">
      <button
        type="button"
        class="filter-chip"
        aria-pressed={filter === 'all'}
        onclick={() => setFilter('all')}
        data-testid="filter-all"
      >
        All
      </button>
      {#each filterChips as category (category)}
        <button
          type="button"
          class="filter-chip"
          aria-pressed={filter === category}
          onclick={() => setFilter(category)}
          data-testid="filter-{category}"
        >
          <span class={CATEGORY_META[category].hueClass} aria-hidden="true">
            {CATEGORY_META[category].glyph}
          </span>
          {CATEGORY_META[category].label}
        </button>
      {/each}
    </div>
  {/if}

  {#if !readonly && allTagsList.length > 0}
    <TagChips tags={allTagsList} selected={selectedTags} onToggle={toggleTagFilter} testIdPrefix="spine-tag-filter" />
  {/if}

  <div class="spine" class:empty={events.length === 0} style:--spine-color={`var(--person-${hue})`}>
    {#if events.length === 0}
      <div class="tick" data-testid="day-tick"></div>
      <p class="empty-copy" data-testid="empty-state">
        {readonly
          ? "They haven't logged anything yet."
          : vault
            ? 'Nothing logged yet.'
            : 'Nothing logged yet. Start with today — tap Log.'}
      </p>
    {:else}
      {#each shown as day, dayIndex (day.day)}
        <section class="day">
          <div class="day-head">
            <div class="tick" data-testid="day-tick"></div>
            <span class="day-label" class:today={day.label === 'Today'} data-testid="day-label">
              {day.label}
            </span>
          </div>
          <!-- Keyed on an event the entry holds: time and category alone are
               not unique once a same-minute dose and statement get a row each
               (see timeline.ts's grouping). No event is in two entries. -->
          {#each day.entries as entry, i (entry.eventIds[0])}
            {@const delay = Math.min((dayOffsets[dayIndex] + i) * 20, 250)}
            {#if entry.items.length > 0}
              <div class="visit" data-testid="visit-card">
                {@render row(entry, delay)}
                <ul class="visit-items">
                  {#each entry.items as item (item.eventIds[0])}
                    <li>{@render row(item, delay, true)}</li>
                  {/each}
                </ul>
              </div>
            {:else}
              {@render row(entry, delay)}
            {/if}
          {/each}
        </section>
      {/each}
      {#if filteredDays.length > visibleDays}
        <button
          type="button"
          class="show-older"
          onclick={() => (visibleDays += 60)}
          data-testid="show-older"
        >
          Show older
        </button>
      {/if}
    {/if}
  </div>

  </div>

  {#if viewerEntry?.attachments}
    <AttachmentViewer
      pages={viewerEntry.attachments}
      caption={[viewerEntry.label, viewerEntry.value].filter(Boolean).join(' · ')}
      recordedIso={viewerEntry.effective_at}
      source={viewerEntry.detail.source}
      loadBytes={attachmentBytes}
      onread={vault && !readonly ? undefined : readPage}
      notice={readNotice}
      {readPages}
      transcribed={new Set(transcripts.keys())}
      ontranscript={readonly || vault
        ? undefined
        : (page) => openTranscript(page, { kind: 'saved', transcript: transcripts.get(page.sha256)! })}
      covered={transcriptScreen !== null}
      onclose={() => (viewerEntry = null)}
    />
    {#if transcriptScreen}
      <TranscriptScreen
        page={transcriptScreen.page}
        start={transcriptScreen.start}
        caption={viewerEntry.label}
        effectiveAt={viewerEntry.effective_at}
        onsaved={reloadAfterTranscript}
        onproposals={() => {
          transcriptScreen = null
          viewerEntry = null
          navigate('#/proposals')
        }}
        onclose={() => (transcriptScreen = null)}
      />
    {/if}
  {/if}

  {#if itemsEntry}
    <EntryItemsSheet
      entry={itemsEntry}
      {tagsByEvent}
      onclose={() => (itemsFor = null)}
      onTagsChanged={handleTagsChanged}
      onToggleHidden={handleToggleHidden}
      onRename={handleRename}
    />
  {/if}

  {#if sourceDocViewer}
    <AttachmentViewer
      pages={[sourceDocViewer.page]}
      caption={sourceDocViewer.caption}
      recordedIso={sourceDocViewer.recordedIso}
      loadBytes={provenanceBytes}
      onclose={() => (sourceDocViewer = null)}
    />
  {/if}
{/if}

<style>
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
    margin-bottom: var(--space-4);
  }

  .filter-chip {
    min-width: 0;
    min-height: 36px;
    border-radius: 999px;
    font-size: var(--text-xs);
    padding: var(--space-1) var(--space-3);
  }

  .filter-chip[aria-pressed='true'] {
    border-color: var(--action);
    color: var(--action);
    background: var(--action-muted);
  }

  /* The rule is a border, not a positioned box: the open entry's pane is placed
     against `.md` and a positioned spine would take it instead. */
  .spine {
    padding-left: calc(var(--space-5) - 2px);
    border-left: 2px solid var(--spine-color);
    min-height: 12rem;
  }

  .spine.empty {
    position: relative;
  }

  .day {
    margin-bottom: var(--space-4);
  }

  .day-head {
    position: relative;
    padding: var(--space-1) 0;
  }

  /* A visit and what was recorded at it, as one card. */
  .visit {
    /* The heading's dot sits on the rule, so it has to step back out past the
       card's own padding and border. */
    --entry-inset: calc(var(--space-3) + 1px);
    margin: var(--space-2) 0;
    padding: var(--space-1) var(--space-3);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
  }

  .visit-items {
    list-style: none;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--border);
  }

  .tick {
    position: absolute;
    left: calc(-1 * var(--space-5) - 3px);
    top: 50%;
    transform: translateY(-50%);
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--spine-color);
  }

  /* The empty state keeps the original static tick (no .day-head wrapper), so
     its containing block is .spine's padding box, which starts right of the
     2px rule, not the content-indented .day-head. The default -space-5 offset
     would push it off the left of the viewport; -5px centers it on the rule. */
  .spine > .tick {
    left: -5px;
    top: var(--space-2);
    transform: none;
  }

  .day-label {
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .day-label.today {
    font-family: var(--font-display);
    font-size: var(--text-lg);
    color: var(--text);
  }

  .empty-copy {
    color: var(--muted);
    padding-top: var(--space-1);
  }

  .show-older {
    margin-top: var(--space-2);
  }
</style>
