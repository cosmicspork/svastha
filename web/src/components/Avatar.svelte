<script lang="ts">
  import { Icon } from '@svastha/ui/svelte'
  import { initials } from '../lib/today'

  // Whose record something is about. The name always stands beside it.
  let { name, hue }: { name: string; hue: 'a' | 'b' } = $props()
</script>

<span class="avatar" style:background="var(--person-{hue})" aria-hidden="true">
  {#if name}{initials(name)}{:else}<Icon name="user" />{/if}
</span>

<style>
  .avatar {
    flex: none;
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    color: var(--bg);
    font-family: var(--font-data);
    font-size: var(--text-sm);
  }
</style>
