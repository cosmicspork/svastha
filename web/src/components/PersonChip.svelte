<script lang="ts">
  import { Icon } from '@svastha/ui/svelte'
  import { get } from '../lib/db'
  import { navigate, route } from '../lib/router.svelte'
  import { listShares, type Share } from '../lib/shared'
  import { fingerprint } from '../lib/exchange'
  import { initials } from '../lib/today'
  import Sheet from './Sheet.svelte'

  // Whose record is open, on every screen, and the way to another one.
  let open = $state(false)
  let shares = $state<Share[]>([])
  let ownName = $state('')
  let hue = $state<'a' | 'b'>('a')

  const ed = $derived(route.path.startsWith('/person/') ? route.params.ed : undefined)
  const person = $derived(shares.find((s) => s.ownerEd === ed))

  async function load(): Promise<void> {
    shares = await listShares()
    ownName = (await get<string>('prefs', 'displayName'))?.trim() ?? ''
    hue = (await get<'a' | 'b'>('prefs', 'hue')) ?? 'a'
  }

  // Names and shares can change on another screen, so read them again on each.
  $effect(() => {
    void route.path
    void route.params
    void load()
  })

  const nameOf = (s: Share) => s.label || fingerprint(s.ownerEd)
  const shown = $derived(
    ed ? (person ? nameOf(person) : 'Not shared') : ownName || 'My record',
  )

  async function openSheet(): Promise<void> {
    await load()
    open = true
  }

  function pick(hash: string): void {
    open = false
    navigate(hash)
  }
</script>

{#snippet avatar(name: string, color: 'a' | 'b')}
  <span class="avatar" style:background="var(--person-{color})" aria-hidden="true">
    {#if name}{initials(name)}{:else}<Icon name="user" />{/if}
  </span>
{/snippet}

<button
  type="button"
  class="chip"
  aria-haspopup="dialog"
  aria-label="Record open: {shown}{ed ? ', read-only' : ''}. Switch record"
  onclick={openSheet}
  data-testid="person-chip"
>
  {@render avatar(ed ? (person?.label ?? '') : ownName, ed ? (person?.hue ?? 'b') : hue)}
  <b>{shown}</b>
  <Icon name="down" />
</button>

{#if open}
  <Sheet onclose={() => (open = false)}>
    <h2>Whose record?</h2>
    <ul>
      <li>
        <button type="button" aria-current={ed ? undefined : 'true'} onclick={() => pick('#/')} data-testid="open-own">
          {@render avatar(ownName, hue)}
          <span class="body">
            <b>{ownName || 'My record'}</b>
            <span class="muted">Your record{ed ? '' : ', open now'}</span>
          </span>
        </button>
      </li>
      {#each shares as share (share.ownerEd)}
        <li>
          <button
            type="button"
            aria-current={share.ownerEd === ed ? 'true' : undefined}
            onclick={() => pick(`#/person/${share.ownerEd}`)}
            data-testid="open-person-{share.ownerEd}"
          >
            {@render avatar(share.label, share.hue)}
            <span class="body">
              <b>{nameOf(share)}</b>
              <span class="muted">
                {share.stale ? 'No longer shared with you' : 'Read-only'}{share.ownerEd === ed ? ', open now' : ''}
              </span>
            </span>
          </button>
        </li>
      {/each}
    </ul>
    <button type="button" class="ghost" onclick={() => pick('#/share/people')} data-testid="manage-sharing">
      Manage sharing
    </button>
  </Sheet>
{/if}

<style>
  .chip {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
    padding: 0 var(--space-3) 0 var(--space-1);
    border-radius: var(--radius-full);
    --icon-size: 16px;
  }

  .chip b {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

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

  h2 {
    margin: 0 0 var(--space-2);
  }

  ul {
    list-style: none;
    margin: 0 0 var(--space-3);
    padding: 0;
  }

  li + li {
    border-top: 1px solid var(--border);
  }

  li button {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    min-height: 56px;
    padding: var(--space-2) 0;
    border: 0;
    border-radius: 0;
    background: none;
    text-align: left;
  }

  .body {
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow-wrap: anywhere;
  }
</style>
