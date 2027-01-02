<script lang="ts">
  import { DOCUMENT_TYPES, DOCUMENT_TYPE_LABELS, type DescriptionForm } from '../lib/documents'
  import {
    kindOf,
    PROVIDER_KINDS,
    PROVIDER_KIND_LABELS,
    shownName,
    type ProviderInUse,
    type ProviderNames,
  } from '../lib/providers'
  import ChoiceChips from './ChoiceChips.svelte'
  import ProviderField from './ProviderField.svelte'

  let {
    form = $bindable(),
    providers,
    names,
    date = true,
  }: { form: DescriptionForm; providers: ProviderInUse[]; names: ProviderNames; date?: boolean } = $props()

  const provider = $derived(shownName(names, form.provider.trim()))
  const asksKind = $derived(provider !== '' && kindOf(names, provider) === undefined)
</script>

<div class="fields" data-testid="describe-fields">
  <ChoiceChips
    label="Type"
    options={DOCUMENT_TYPES.map((t) => [t, DOCUMENT_TYPE_LABELS[t]] as const)}
    bind:value={form.type}
    testid="describe-type"
  />
  <ProviderField bind:value={form.provider} {providers} testid="describe-provider" />
  {#if asksKind}
    <ChoiceChips
      label="What kind of provider? (optional)"
      options={PROVIDER_KINDS.map((k) => [k, PROVIDER_KIND_LABELS[k]] as const)}
      bind:value={form.kind}
      testid="describe-kind"
    />
  {/if}
  {#if date}
    <label class="field date">
      Date on the document
      <input type="date" bind:value={form.date} data-testid="describe-date" />
      <span class="small">The date printed or written on it, not when you captured it.</span>
    </label>
  {/if}
</div>

<style>
  .fields {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }

  .date input {
    max-width: 14rem;
  }

  .small {
    display: block;
    margin-top: var(--space-1);
    font-size: var(--text-sm);
  }
</style>
