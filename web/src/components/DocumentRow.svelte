<script lang="ts">
  import { Icon } from '@svastha/ui/svelte'
  import { descriptionText, documentDate, documentTitle, pagesText, type CapturedDocument } from '../lib/documents'
  import type { ProviderNames } from '../lib/providers'
  import { dayKey } from '../lib/time'
  import DocumentThumb from './DocumentThumb.svelte'

  let { document, names }: { document: CapturedDocument; names: ProviderNames } = $props()

  const said = $derived(document.description ? descriptionText(document.description, names) : '')
</script>

<a class="row" href="#/documents/{encodeURIComponent(document.id)}" data-testid="document-row">
  <DocumentThumb pages={document.pages} />
  <span class="body">
    <span>{documentTitle(document.description)}</span>
    {#if document.caption}<span class="small">{document.caption}</span>{/if}
    {#if said}<span class="muted small" data-testid="document-said">{said}</span>{/if}
    <span class="muted small">{pagesText(document.pages)}, captured {documentDate(dayKey(document.capturedAt))}</span>
  </span>
  <Icon name="chev" />
</a>

<style>
  .row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3) 0;
    color: inherit;
    text-decoration: none;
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
