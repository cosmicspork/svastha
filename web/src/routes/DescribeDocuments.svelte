<script lang="ts">
  import { onMount } from 'svelte'
  import { loadDocuments, saveDescriptionForm, type DocumentsOnRecord } from '../lib/document-store'
  import { descriptionForm, documentDate, pagesText, readDescriptionForm } from '../lib/documents'
  import { navigate } from '../lib/router.svelte'
  import { dayKey } from '../lib/time'
  import DescribeFields from '../components/DescribeFields.svelte'
  import DocumentThumb from '../components/DocumentThumb.svelte'

  let record = $state.raw<DocumentsOnRecord | null>(null)
  let chosen = $state<string[]>([])
  let form = $state(descriptionForm(undefined, new Map()))
  let sameDate = $state(false)
  let saving = $state(false)
  let error = $state('')

  onMount(async () => {
    record = await loadDocuments()
  })

  const undescribed = $derived(record?.documents.filter((d) => !d.description) ?? [])
  const wanted = $derived({ ...form, date: sameDate ? form.date : '' })
  const ready = $derived(chosen.length > 0 && !!record && !!readDescriptionForm(wanted, record.names))
  const count = $derived(`${chosen.length} ${chosen.length === 1 ? 'document' : 'documents'}`)

  async function save(): Promise<void> {
    saving = true
    error = ''
    try {
      const pageIds = undescribed.filter((d) => chosen.includes(d.id)).flatMap((d) => d.pageIds)
      await saveDescriptionForm(pageIds, wanted)
      navigate('#/documents')
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not save. Try again.'
      saving = false
    }
  }
</script>

<h1>Describe documents</h1>

{#if record && undescribed.length === 0}
  <p data-testid="describe-none">Every document has a description.</p>
  <a href="#/documents">Back to Documents</a>
{:else if record}
  <p class="muted">Choose the ones that share a type or a provider, and describe them together.</p>

  <form
    onsubmit={(e) => {
      e.preventDefault()
      void save()
    }}
  >
    <fieldset aria-label="Documents">
      {#each undescribed as d (d.id)}
        <label class="row" data-testid="describe-choice">
          <input type="checkbox" value={d.id} bind:group={chosen} />
          <DocumentThumb pages={d.pages} />
          <span class="body">
            <span>{d.caption || pagesText(d.pages)}</span>
            <span class="muted small">
              {d.caption ? `${pagesText(d.pages)}, captured` : 'Captured'} {documentDate(dayKey(d.capturedAt))}
            </span>
          </span>
        </label>
      {/each}
    </fieldset>

    <DescribeFields bind:form providers={record.providers} names={record.names} date={sameDate} />
    <label class="check">
      <input type="checkbox" bind:checked={sameDate} data-testid="describe-same-date" />
      <span>
        They all have the same date
        <span class="muted small">If not, leave this off and add each date on its own page.</span>
      </span>
    </label>

    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <div class="buttons">
      <button type="button" class="ghost" onclick={() => navigate('#/documents')}>Cancel</button>
      <button type="submit" class="primary" disabled={!ready || saving} data-testid="describe-save">
        {chosen.length > 0 ? `Describe ${count}` : 'Describe'}
      </button>
    </div>
  </form>
{/if}

<style>
  form {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }

  fieldset {
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }

  .row,
  .check {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }

  .row {
    padding: var(--space-3) 0;
    border-top: 1px solid var(--border);
    cursor: pointer;
  }

  .row input,
  .check input {
    flex: none;
    width: 24px;
    height: 24px;
    min-height: 0;
    margin: 0;
  }

  .body,
  .check > span {
    min-width: 0;
    display: flex;
    flex-direction: column;
    overflow-wrap: anywhere;
  }

  .small {
    font-size: var(--text-sm);
  }

  .error {
    margin: 0;
  }

  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-2);
  }
</style>
