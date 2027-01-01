<script lang="ts">
  import { VITAL_CONTEXTS, type VitalContext } from '../../lib/codes'

  let { value = $bindable(null), testid }: { value: VitalContext | null; testid: string } = $props()

  const choices: { key: VitalContext | null; label: string }[] = [
    { key: null, label: 'Not specified' },
    ...VITAL_CONTEXTS,
  ]
</script>

<div class="context">
  <span class="label" id="{testid}-label">When was it taken?</span>
  <div class="segments" role="radiogroup" aria-labelledby="{testid}-label">
    {#each choices as choice (choice.key)}
      <button
        type="button"
        role="radio"
        aria-checked={value === choice.key}
        onclick={() => (value = choice.key)}
        data-testid="{testid}-{choice.key ?? 'none'}"
      >
        {choice.label}
      </button>
    {/each}
  </div>
</div>

<style>
  .context {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .label {
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .segments {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
  }

  .segments button {
    min-width: 0;
    font-size: var(--text-sm);
    padding: var(--space-1) var(--space-3);
  }

  .segments button[aria-checked='true'] {
    border-color: var(--action);
    color: var(--action);
    background: var(--action-muted);
  }
</style>
