<script lang="ts">
  import { navigate } from '../lib/router.svelte'
  import { getShare } from '../lib/shared'
  import Log from './Log.svelte'

  // A log form open on someone else's record.
  let { ed, kind }: { ed: string; kind: string } = $props()
</script>

{#key `${ed}/${kind}`}
  {#await getShare(ed) then share}
    {#if share}
      <Log {kind} {share} />
    {:else}
      <h1>Not shared</h1>
      <p class="muted" data-testid="person-not-shared">No longer shared with you.</p>
      <button onclick={() => navigate('#/')}>Back to my record</button>
    {/if}
  {/await}
{/key}
