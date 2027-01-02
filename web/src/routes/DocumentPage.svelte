<script lang="ts">
  import { onMount } from 'svelte'
  import { attachmentBytes } from '../lib/attachments'
  import { loadDocuments, type DocumentsOnRecord } from '../lib/document-store'
  import { DOCUMENT_TYPE_LABELS, documentDate, documentTitle, pagesText } from '../lib/documents'
  import { providerHref, shownName } from '../lib/providers'
  import { navigate } from '../lib/router.svelte'
  import { focusedEventId } from '../lib/spine-focus'
  import { dayKey, formatTime } from '../lib/time'
  import AttachmentViewer from '../components/AttachmentViewer.svelte'
  import DescribeSheet from '../components/DescribeSheet.svelte'
  import DocumentThumb from '../components/DocumentThumb.svelte'

  /** Any event of the capture. */
  let { id }: { id: string } = $props()

  let record = $state.raw<DocumentsOnRecord | null>(null)
  let describing = $state(false)
  let viewing = $state(false)

  async function load(): Promise<void> {
    record = await loadDocuments()
  }
  onMount(load)

  const document = $derived(record?.documents.find((d) => d.eventIds.includes(id)))
  const facts = $derived.by((): [string, string][] => {
    if (!record || !document) return []
    const { type, provider, date } = document.description ?? {}
    return [
      ['Type', type ? DOCUMENT_TYPE_LABELS[type] : 'Not set'],
      ['Provider', provider ? shownName(record.names, provider) : 'Not set'],
      ['Date on it', date ? documentDate(date) : 'Not set'],
      ['Captured', [documentDate(dayKey(document.capturedAt)), formatTime(document.capturedAt)].filter(Boolean).join(', ')],
    ]
  })

  async function saved(): Promise<void> {
    await load()
    describing = false
  }

  function onTimeline(): void {
    focusedEventId.set(document!.id)
    navigate('#/timeline')
  }
</script>

{#if record && !document}
  <h1>Document</h1>
  <p data-testid="document-missing">This document is hidden, or is not on this device yet.</p>
  <a href="#/documents">Back to Documents</a>
{:else if record && document}
  <div class="head">
    <h1>{documentTitle(document.description)}</h1>
    <button type="button" class="tonal" onclick={() => (describing = true)} data-testid="document-describe">
      {document.description ? 'Edit description' : 'Describe'}
    </button>
  </div>
  {#if document.caption}<p>{document.caption}</p>{/if}

  <button type="button" class="pages" onclick={() => (viewing = true)} data-testid="document-open">
    <DocumentThumb pages={document.pages} large />
    <span>Open {pagesText(document.pages)}</span>
  </button>

  <dl data-testid="document-facts">
    {#each facts as [term, value] (term)}
      <div>
        <dt>{term}</dt>
        <dd class:muted={value === 'Not set'}>
          {#if term === 'Provider' && value !== 'Not set'}<a href={providerHref(value)}>{value}</a>{:else}{value}{/if}
        </dd>
      </div>
    {/each}
  </dl>

  <button type="button" class="ghost" onclick={onTimeline} data-testid="document-timeline">See it on the timeline</button>

  {#if describing}
    <DescribeSheet
      {document}
      providers={record.providers}
      names={record.names}
      onclose={() => (describing = false)}
      onsaved={saved}
    />
  {/if}
  {#if viewing}
    <AttachmentViewer
      pages={document.pages}
      caption={document.caption || documentTitle(document.description)}
      recordedIso={document.capturedAt}
      loadBytes={attachmentBytes}
      onclose={() => (viewing = false)}
    />
  {/if}
{/if}

<style>
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
  }

  h1 {
    margin: 0;
  }

  .pages {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    padding: var(--space-3);
  }

  dl {
    margin: var(--space-4) 0;
  }

  dl div {
    display: flex;
    gap: var(--space-3);
    padding: var(--space-2) 0;
    border-top: 1px solid var(--border);
  }

  dt {
    flex: none;
    width: 7rem;
    color: var(--muted);
  }

  dd {
    min-width: 0;
    margin: 0;
    overflow-wrap: anywhere;
  }
</style>
