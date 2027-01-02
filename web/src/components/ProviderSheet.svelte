<script lang="ts">
  import { untrack } from 'svelte'
  import { typedProviders } from '../lib/document-store'
  import {
    PROVIDER_KINDS,
    PROVIDER_KIND_LABELS,
    PROVIDER_NAME_MAX,
    renameProvider,
    type ProviderInUse,
    type ProviderKind,
    type ProviderNames,
  } from '../lib/providers'
  import ChoiceChips from './ChoiceChips.svelte'
  import Sheet from './Sheet.svelte'

  let {
    provider,
    providers,
    names,
    onclose,
    onsaved,
  }: {
    provider: ProviderInUse
    providers: ProviderInUse[]
    names: ProviderNames
    onclose: () => void
    onsaved: (name: string) => Promise<void>
  } = $props()

  const opened = untrack(() => provider)
  let name = $state(opened.name)
  let kind = $state<ProviderKind | ''>(opened.kind ?? '')
  let saving = $state(false)
  let error = $state('')

  const merges = $derived(name.trim() !== opened.name && providers.some((p) => p.name === name.trim()))
  const uses = $derived(
    [
      [opened.documents, 'document'],
      [opened.visits, 'visit'],
    ]
      .flatMap(([n, what]) => (n ? [`${n} ${what}${n === 1 ? '' : 's'}`] : []))
      .join(' and '),
  )

  async function save(): Promise<void> {
    if (!name.trim()) {
      error = 'Enter a name.'
      return
    }
    saving = true
    error = ''
    try {
      await renameProvider(names, await typedProviders(), opened.name, { name, ...(kind && { kind }) })
      await onsaved(name.trim())
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not save. Try again.'
    } finally {
      saving = false
    }
  }
</script>

<Sheet {onclose}>
  <form
    data-testid="provider-sheet"
    onsubmit={(e) => {
      e.preventDefault()
      void save()
    }}
  >
    <h2>Rename provider</h2>
    <label class="field">
      Name
      <input bind:value={name} autocomplete="off" maxlength={PROVIDER_NAME_MAX} data-testid="provider-name" />
    </label>
    <ChoiceChips
      label="Kind"
      options={PROVIDER_KINDS.map((k) => [k, PROVIDER_KIND_LABELS[k]] as const)}
      bind:value={kind}
      testid="provider-kind"
    />
    {#if merges}
      <p data-testid="provider-merge">
        You already have a provider with this name. Saving makes the two one, and they can't be told apart afterwards.
      </p>
    {/if}
    <p class="muted small">
      The new name shows on the {uses} that use it. It is only a name you typed, and is not looked up anywhere.
    </p>
    {#if error}<p class="error" role="alert" data-testid="provider-error">{error}</p>{/if}
    <div class="buttons">
      <button type="button" class="ghost" onclick={onclose}>Cancel</button>
      <button type="submit" class="primary" disabled={saving} data-testid="provider-save">Save name</button>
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

  .small {
    font-size: var(--text-sm);
  }

  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-2);
  }
</style>
