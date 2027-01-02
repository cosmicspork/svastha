<script lang="ts">
  import { namesHere } from '../lib/logged-by'
  import { withList } from '../lib/roles'

  // "logged by Anand", beside an entry the record's owner did not log. Nothing
  // for one they did.
  let { ids }: { ids: string[] } = $props()

  const names = namesHere()
  const by = $derived([...new Set(ids.flatMap((id) => $names.get(id) ?? []))])
</script>

{#if by.length > 0}<span class="by" data-testid="logged-by">logged by {withList(by)}</span>{/if}

<style>
  .by {
    padding: 0 var(--space-2);
    border-radius: var(--radius-full);
    background: var(--border);
    color: var(--text);
    font-family: var(--font-ui);
    font-size: var(--text-xs);
    font-weight: 400;
    overflow-wrap: anywhere;
  }
</style>
