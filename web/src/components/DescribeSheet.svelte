<script lang="ts">
  import { untrack } from 'svelte'
  import { saveDescriptionForm } from '../lib/document-store'
  import { descriptionForm, type CapturedDocument } from '../lib/documents'
  import type { ProviderInUse, ProviderNames } from '../lib/providers'
  import DescribeFields from './DescribeFields.svelte'
  import Sheet from './Sheet.svelte'

  let {
    document,
    providers,
    names,
    onclose,
    onsaved,
  }: {
    document: CapturedDocument
    providers: ProviderInUse[]
    names: ProviderNames
    onclose: () => void
    onsaved: () => Promise<void>
  } = $props()

  let form = $state(untrack(() => descriptionForm(document.description, names)))
  let saving = $state(false)
  let error = $state('')

  async function save(): Promise<void> {
    saving = true
    error = ''
    try {
      await saveDescriptionForm(document.pageIds, form)
      await onsaved()
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not save. Try again.'
    } finally {
      saving = false
    }
  }
</script>

<Sheet {onclose}>
  <form
    data-testid="describe-sheet"
    onsubmit={(e) => {
      e.preventDefault()
      void save()
    }}
  >
    <h2>Describe this document</h2>
    <DescribeFields bind:form {providers} {names} />
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <div class="buttons">
      <button type="button" class="ghost" onclick={onclose}>Cancel</button>
      <button type="submit" class="primary" disabled={saving} data-testid="describe-save">Save description</button>
    </div>
  </form>
</Sheet>

<style>
  form {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }

  h2,
  p {
    margin: 0;
  }

  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-2);
  }
</style>
