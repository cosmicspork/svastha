<script lang="ts">
  import { Icon } from '@svastha/ui/svelte'
  import { CATEGORIES } from '../lib/category'
  import { categoriesText } from '../lib/roles'
  import { fingerprint } from '../lib/exchange'
  import type { Share } from '../lib/shared'

  // Says which categories a shared record holds here, so that one which was left
  // out is not read as one with nothing in it.
  let { share }: { share: Share } = $props()

  const categories = $derived(share.access?.categories)
  const name = $derived(share.label || fingerprint(share.ownerEd))
</script>

{#if categories && categories.length < CATEGORIES.length && !share.stale}
  <p class="muted" data-testid="share-scope">
    <Icon name="lock" />
    <span>
      {name} shares {categoriesText(categories).replace(/^E/, 'e')} with you. Nothing else of theirs is on this device.
    </span>
  </p>
{/if}

<style>
  p {
    display: flex;
    gap: var(--space-2);
    margin: var(--space-4) 0 0;
    font-size: var(--text-sm);
    --icon-size: 16px;
  }

  p :global(svg) {
    margin-top: 3px;
  }
</style>
