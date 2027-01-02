<script lang="ts" generics="T extends string">
  // One optional choice out of a few. Tapping the chosen one takes it back.
  let {
    label,
    options,
    value = $bindable(),
    testid,
  }: { label: string; options: readonly (readonly [T, string])[]; value: T | ''; testid: string } = $props()

  const labelId = $props.id()
</script>

<div>
  <span class="label" id={labelId}>{label}</span>
  <div class="chips" role="group" aria-labelledby={labelId}>
    {#each options as [key, text] (key)}
      <button
        type="button"
        aria-pressed={value === key}
        onclick={() => (value = value === key ? '' : key)}
        data-testid="{testid}-{key}"
      >
        {text}
      </button>
    {/each}
  </div>
</div>

<style>
  .label {
    display: block;
    margin-bottom: var(--space-1);
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  button {
    border-radius: var(--radius-full);
    font-size: var(--text-sm);
  }

  button[aria-pressed='true'] {
    border-color: var(--action);
    background: var(--action-muted);
    color: var(--action-ink);
    font-weight: 700;
  }
</style>
