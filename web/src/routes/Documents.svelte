<script lang="ts">
  import { onMount } from 'svelte'
  import { Icon } from '@svastha/ui/svelte'
  import { loadDocuments, type DocumentsOnRecord } from '../lib/document-store'
  import { navigate } from '../lib/router.svelte'
  import { PROVIDER_KIND_LABELS, type ProviderInUse } from '../lib/providers'
  import DocumentRow from '../components/DocumentRow.svelte'
  import ProviderSheet from '../components/ProviderSheet.svelte'

  let record = $state.raw<DocumentsOnRecord | null>(null)
  let renaming = $state.raw<ProviderInUse | null>(null)

  const undescribed = $derived(record?.documents.filter((d) => !d.description).length ?? 0)
  const many = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`

  async function load(): Promise<void> {
    record = await loadDocuments()
  }
  onMount(load)

  async function renamed(): Promise<void> {
    await load()
    renaming = null
  }
</script>

<div class="head">
  <div>
    <h1>Documents</h1>
    {#if record && record.documents.length > 0}
      <p class="muted" data-testid="documents-count">{many(record.documents.length, 'document')}</p>
    {/if}
  </div>
  <button type="button" class="tonal" onclick={() => navigate('#/log/paper')} data-testid="documents-add">
    Add a document
  </button>
</div>

{#if record}
  {#if undescribed > 0}
    <a class="undescribed" href="#/documents/describe" data-testid="documents-undescribed">
      <Icon name="alert" />
      <span class="body">
        <span>{undescribed} not described yet</span>
        <span class="muted small">No type, provider or date, so they are harder to find</span>
      </span>
      <span class="go">Describe</span>
    </a>
  {/if}

  {#if record.documents.length === 0}
    <div data-testid="documents-empty">
      <p>No documents yet.</p>
      <p class="muted">
        Photograph a prescription, a lab report or a discharge summary, and say who it is from.
      </p>
    </div>
  {:else}
    <ul data-testid="documents-list">
      {#each record.documents as document (document.id)}
        <li><DocumentRow {document} names={record.names} /></li>
      {/each}
    </ul>
  {/if}

  {#if record.providers.length > 0}
    <h2>Providers</h2>
    <ul data-testid="providers-list">
      {#each record.providers as p (p.name)}
        <li>
          <button type="button" class="provider" onclick={() => (renaming = p)} data-testid="provider-row">
            <span class="body">
              <span>{p.name}</span>
              <span class="muted small">
                {[
                  p.kind && PROVIDER_KIND_LABELS[p.kind],
                  p.documents && many(p.documents, 'document'),
                  p.visits && many(p.visits, 'visit'),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </span>
            <Icon name="edit" />
          </button>
        </li>
      {/each}
    </ul>
  {/if}

  {#if renaming}
    <ProviderSheet
      provider={renaming}
      providers={record.providers}
      names={record.names}
      onclose={() => (renaming = null)}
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
  }

  h2 {
    margin-top: var(--space-5);
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  li {
    border-top: 1px solid var(--border);
  }

  .undescribed,
  .provider {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    padding: var(--space-3) 0;
    border: 0;
    border-radius: 0;
    background: none;
    color: inherit;
    text-align: left;
    text-decoration: none;
  }

  .undescribed {
    margin-bottom: var(--space-4);
    padding: var(--space-3);
    border-radius: var(--radius-lg);
    background: var(--flare-muted);
  }

  .undescribed :global(svg) {
    color: var(--flare-ink);
  }

  .go {
    color: var(--action-ink);
    font-weight: 700;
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
