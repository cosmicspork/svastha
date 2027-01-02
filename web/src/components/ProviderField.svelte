<script lang="ts">
  import { PROVIDER_KIND_LABELS, PROVIDER_NAME_MAX, type ProviderInUse } from '../lib/providers'

  let {
    value = $bindable(),
    providers,
    placeholder = 'A doctor, hospital, lab or pharmacy',
    testid,
  }: { value: string; providers: ProviderInUse[]; placeholder?: string; testid: string } = $props()

  const SHOWN = 5
  const listId = $props.id()

  // Opened by the field and closed by a choice, never by leaving: the list
  // closing under a tap on Save would move the button out from under it.
  let open = $state(false)
  const typed = $derived(value.trim().toLowerCase())
  const uses = (p: ProviderInUse) => p.documents + p.visits
  const matches = $derived(
    providers.some((p) => p.name === value.trim())
      ? []
      : providers
          .filter((p) => p.name.toLowerCase().includes(typed))
          .sort((a, b) => uses(b) - uses(a))
          .slice(0, SHOWN),
  )

  function about(p: ProviderInUse): string {
    const count = (n: number, what: string) => (n ? [`${n} ${what}${n === 1 ? '' : 's'}`] : [])
    return [p.kind ? PROVIDER_KIND_LABELS[p.kind] : [], count(p.documents, 'document'), count(p.visits, 'visit')]
      .flat()
      .join(', ')
  }
</script>

<div class="provider">
  <label class="field">
    Provider
    <input
      bind:value
      autocomplete="off"
      maxlength={PROVIDER_NAME_MAX}
      {placeholder}
      aria-describedby={open && matches.length > 0 ? listId : undefined}
      onfocus={() => (open = true)}
      oninput={() => (open = true)}
      data-testid={testid}
    />
  </label>
  {#if open && matches.length > 0}
    <p class="muted small" id={listId}>{typed ? 'Used before' : 'Pick one you have used, or type a new name'}</p>
    <ul aria-labelledby={listId} data-testid="{testid}-options">
      {#each matches as p (p.name)}
        <li>
          <button
            type="button"
            onclick={() => {
              value = p.name
              open = false
            }}
            data-testid="{testid}-option"
          >
            <span class="name">{p.name}</span>
            <span class="muted small">{about(p)}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .small {
    margin: 0;
    font-size: var(--text-sm);
  }

  p {
    padding-top: var(--space-2);
  }

  ul {
    list-style: none;
    margin: var(--space-1) 0 0;
    padding: 0 var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }

  li + li {
    border-top: 1px solid var(--border);
  }

  button {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 0 var(--space-3);
    width: 100%;
    padding: var(--space-2) 0;
    border: 0;
    background: none;
    text-align: left;
  }

  .name {
    min-width: 0;
    overflow-wrap: anywhere;
  }
</style>
