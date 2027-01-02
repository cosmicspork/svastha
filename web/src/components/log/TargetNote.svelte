<script lang="ts">
  import { Icon } from '@svastha/ui/svelte'
  import { heldName } from '../../lib/held.svelte'
  import type { LogTarget } from '../../lib/log-target'

  // Where this form sends what it is given, under the title of every form that
  // is open on someone else's record. In your own it shows nothing.
  let { target }: { target?: LogTarget } = $props()
  const held = $derived(heldName())
</script>

{#if target || held}
<div class="note" data-testid="log-target">
  {#if !target}
    <Icon name="key" />
    <p>
      <b>You are writing in {held}'s record, not your own.</b> It is signed with {held}'s key, which this device holds.
    </p>
  {:else if target.direct}
    <Icon name="user" />
    <p>
      <b>This goes straight into {target.name}'s record.</b> It is signed with your key and shown as logged by you
      everywhere.
    </p>
  {:else}
    <Icon name="send" />
    <p>
      <b>This goes to {target.name} for approval.</b> It is encrypted to them and waits in their suggestions. It joins
      their record only if they approve it, signed by them and marked as suggested by you.
    </p>
  {/if}
</div>
{/if}

<style>
  .note {
    display: flex;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
    padding: var(--space-3);
    background: var(--action-muted);
    border-radius: var(--radius-lg);
    font-size: var(--text-sm);
    --icon-size: 20px;
  }

  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
</style>
