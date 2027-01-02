<script lang="ts">
  import { onMount } from 'svelte'
  import { Icon } from '@svastha/ui/svelte'
  import { loadDocuments, type DocumentsOnRecord } from '../lib/document-store'
  import { navigate } from '../lib/router.svelte'
  import { groupProviders, providerHref } from '../lib/providers'

  let record = $state.raw<DocumentsOnRecord | null>(null)
  let query = $state('')

  const undescribed = $derived(record?.documents.filter((d) => !d.description).length ?? 0)
  const groups = $derived(record ? groupProviders(record.providers, query) : [])
  const many = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`

  onMount(async () => {
    record = await loadDocuments()
  })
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
        Photograph a prescription, a lab report or a discharge summary. Say who it is from, and it is filed under that
        doctor, hospital or lab.
      </p>
    </div>
  {:else}
    <a class="row all" href="#/documents/all" data-testid="documents-all">
      <span class="body">All documents</span>
      <span class="muted">{record.documents.length}</span>
      <Icon name="chev" />
    </a>
  {/if}

  {#if record.providers.length > 0}
    <label class="find">
      <span class="muted small">Find a doctor, hospital or lab</span>
      <input type="search" bind:value={query} autocomplete="off" data-testid="providers-find" />
    </label>
  {/if}
  {#each groups as group (group.title)}
    <section data-testid="provider-group">
      <h2>{group.title}</h2>
      <ul>
        {#each group.providers as p (p.name)}
          <li>
            <a class="row" href={providerHref(p.name)} data-testid="provider-row">
              <span class="body">
                <span>{p.name}</span>
                <span class="muted small">
                  {[p.documents && many(p.documents, 'document'), p.visits && many(p.visits, 'visit')]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </span>
              <Icon name="chev" />
            </a>
          </li>
        {/each}
      </ul>
    </section>
  {:else}
    {#if query.trim()}<p class="none" data-testid="providers-none">No provider has “{query.trim()}” in its name.</p>{/if}
  {/each}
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
    margin: var(--space-5) 0 var(--space-1);
    font-size: var(--text-lg);
  }

  .all {
    margin-bottom: var(--space-3);
    border-block: 1px solid var(--border);
  }

  .find input {
    display: block;
    margin-top: var(--space-1);
  }

  .none {
    margin: var(--space-3) 0 0;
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
  .row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3) 0;
    color: inherit;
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
