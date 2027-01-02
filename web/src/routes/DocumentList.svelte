<script lang="ts">
  import { onMount } from 'svelte'
  import { Icon } from '@svastha/ui/svelte'
  import { loadDocuments, type DocumentsOnRecord } from '../lib/document-store'
  import {
    DOCUMENT_TYPE_LABELS,
    dateRanges,
    documentDate,
    documentDay,
    filterDocuments,
    inRange,
    typesPresent,
    visitsWith,
    type DateRange,
    type DocumentType,
  } from '../lib/documents'
  import { PROVIDER_KIND_LABELS, providerHref } from '../lib/providers'
  import { navigate } from '../lib/router.svelte'
  import { focusedEventId } from '../lib/spine-focus'
  import { dayKey, toLocalIso } from '../lib/time'
  import DocumentRow from '../components/DocumentRow.svelte'
  import ProviderSheet from '../components/ProviderSheet.svelte'

  /** As shown. Absent for every document, whoever it is from. */
  let { provider }: { provider?: string } = $props()

  let record = $state.raw<DocumentsOnRecord | null>(null)
  let type = $state<DocumentType | undefined>()
  let range = $state<DateRange>('all')
  let renaming = $state(false)

  async function load(): Promise<void> {
    record = await loadDocuments()
  }
  onMount(load)

  const today = dayKey(toLocalIso(new Date()))
  const about = $derived(record?.providers.find((p) => p.name === provider))
  const every = $derived(record ? filterDocuments(record.documents, { provider }, record.names, today) : [])
  const visits = $derived(
    record && provider !== undefined ? visitsWith(provider, record.events, record.hiddenIds, record.names) : [],
  )

  const ranges = $derived(dateRanges([...every.map(documentDay), ...visits.map((v) => dayKey(v.at))]))
  const dated = $derived(every.filter((d) => inRange(documentDay(d), range, today)))
  const shown = $derived(type ? dated.filter((d) => d.description?.type === type) : dated)
  // A visit has no type, so choosing one leaves visits out.
  const shownVisits = $derived(type ? [] : visits.filter((v) => inRange(dayKey(v.at), range, today)))

  async function renamed(name: string): Promise<void> {
    renaming = false
    // In place of this page: Back must not lead to a name that is gone.
    if (name === provider) await load()
    else window.location.replace(providerHref(name))
  }

  function openVisit(id: string): void {
    focusedEventId.set(id)
    navigate('#/timeline')
  }
</script>

{#if record && provider !== undefined && !about}
  <h1>{provider}</h1>
  <p data-testid="provider-missing">No document or visit names this provider.</p>
  <a href="#/documents">Back to Documents</a>
{:else if record}
  <div class="head">
    <div>
      <h1>{provider ?? 'All documents'}</h1>
      {#if about?.kind}<p class="muted">{PROVIDER_KIND_LABELS[about.kind]}</p>{/if}
    </div>
    {#if about}
      <button type="button" class="tonal" onclick={() => (renaming = true)} data-testid="provider-rename">Rename</button>
    {/if}
  </div>

  {#if every.length > 0}
    <div class="chips" role="group" aria-label="Type">
      <button type="button" aria-pressed={!type} onclick={() => (type = undefined)} data-testid="filter-type-all">
        All
      </button>
      {#each typesPresent(every) as t (t.type)}
        <button
          type="button"
          aria-pressed={type === t.type}
          onclick={() => (type = t.type)}
          data-testid="filter-type-{t.type}"
        >
          {DOCUMENT_TYPE_LABELS[t.type]}
          <span class="muted">{t.count}</span>
        </button>
      {/each}
    </div>
  {/if}
  {#if every.length + visits.length > 0}
    <label class="field date">
      Dated
      <select bind:value={range} data-testid="filter-date">
        {#each ranges as r (r.key)}<option value={r.key}>{r.label}</option>{/each}
      </select>
    </label>
  {/if}

  {#if shown.length > 0}
    <ul data-testid="documents-list">
      {#each shown as document (document.id)}
        <li><DocumentRow {document} names={record.names} /></li>
      {/each}
    </ul>
  {:else if every.length > 0}
    <p data-testid="documents-no-match">No documents match.</p>
    <button
      type="button"
      onclick={() => {
        type = undefined
        range = 'all'
      }}
      data-testid="filter-clear"
    >
      Show all {every.length}
    </button>
  {:else if provider === undefined}
    <p class="muted">No documents yet.</p>
  {/if}

  {#if shownVisits.length > 0}
    <h2>Visits</h2>
    <ul data-testid="provider-visits">
      {#each shownVisits as v (v.id)}
        <li>
          <button type="button" class="visit" onclick={() => openVisit(v.id)} data-testid="provider-visit">
            <span class="body">
              <span>{v.reason || 'Visit'}</span>
              <span class="muted small">{documentDate(dayKey(v.at))}</span>
            </span>
            <Icon name="chev" />
          </button>
        </li>
      {/each}
    </ul>
  {/if}

  {#if renaming && about}
    <ProviderSheet
      provider={about}
      providers={record.providers}
      names={record.names}
      onclose={() => (renaming = false)}
      onsaved={renamed}
    />
  {/if}
{/if}

<style>
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
  }

  h1,
  .head p {
    margin: 0;
    overflow-wrap: anywhere;
  }

  h2 {
    margin: var(--space-5) 0 var(--space-1);
    font-size: var(--text-lg);
  }

  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .chips button {
    border-radius: var(--radius-full);
    font-size: var(--text-sm);
  }

  .chips button[aria-pressed='true'] {
    border-color: var(--action);
    background: var(--action-muted);
    color: var(--action-ink);
    font-weight: 700;
  }

  .date {
    max-width: 14rem;
    margin: var(--space-3) 0 var(--space-4);
  }

  select {
    display: block;
    width: 100%;
    min-height: 44px;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  li {
    border-top: 1px solid var(--border);
  }

  .visit {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    padding: var(--space-3) 0;
    border: 0;
    border-radius: 0;
    background: none;
    text-align: left;
  }

  .body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    overflow-wrap: anywhere;
  }

  .small {
    font-size: var(--text-sm);
  }
</style>
