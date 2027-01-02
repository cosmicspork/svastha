<script lang="ts">
  import { onMount } from 'svelte'
  import { navigate } from '../lib/router.svelte'
  import { CATEGORY_META } from '../lib/category'
  import { loadLogOrder } from '../lib/log-order'
  import type { LogKind } from '../lib/log-kinds'
  import { addsTo, kindsFor } from '../lib/log-target'
  import { fingerprint } from '../lib/exchange'
  import type { Share } from '../lib/shared'
  import Sheet from './Sheet.svelte'

  // With `share`, for adding entries to that person's record.
  let { onclose, share }: { onclose: () => void; share?: Share } = $props()

  const direct = $derived(addsTo(share) === 'log')

  // Nothing is drawn until the order is known: a kind that moved as it loaded
  // would do so under a thumb already on its way down.
  let order = $state<{ kinds: LogKind[]; custom: boolean } | null>(null)
  onMount(async () => {
    const own = await loadLogOrder()
    const allowed = share && kindsFor(share)
    order = allowed ? { ...own, kinds: own.kinds.filter((k) => allowed.includes(k)) } : own
  })

  function pick(kind: string) {
    onclose()
    navigate(share ? `#/person/${share.ownerEd}/log/${kind}` : `#/log/${kind}`)
  }
</script>

<Sheet {onclose}>
  <h2>{share ? `${direct ? 'Log for' : 'Suggest to'} ${share.label || fingerprint(share.ownerEd)}` : 'Log'}</h2>
  {#if order}
    <p class="muted">
      {#if share}
        {direct ? 'It goes straight into their record, signed in your name.' : 'They approve each entry before it joins their record.'}
      {:else}
        {order.custom ? 'In your own order.' : 'What you log most comes first.'}
      {/if}
    </p>
    <div class="kinds" role="group" aria-label="What to log">
      {#each order.kinds as { kind, label, category, glyph } (kind)}
        <button
          type="button"
          class="kind {CATEGORY_META[category].hueClass}"
          data-testid="log-{kind}"
          onclick={() => pick(kind)}
        >
          <span class="glyph" aria-hidden="true">{glyph ?? CATEGORY_META[category].glyph}</span>
          <span class="label">{label}</span>
        </button>
      {/each}
    </div>
  {/if}
</Sheet>

<style>
  h2 {
    margin: 0 0 var(--space-2);
  }

  .kinds {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(84px, 1fr));
    gap: var(--space-3);
    margin-top: var(--space-4);
  }

  .kind {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-3) var(--space-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    cursor: pointer;
  }

  .kind:hover,
  .kind:active {
    border-color: var(--action);
    background: var(--action-muted);
  }

  .glyph {
    font-size: 1.4rem;
  }

  .label {
    font-size: var(--text-xs);
    color: var(--text);
  }
</style>
