<script lang="ts">
  import { Icon } from '@svastha/ui/svelte'
  import { get } from '../lib/db'
  import { navigate, route } from '../lib/router.svelte'
  import { listShares, type Share } from '../lib/shared'
  import { fingerprint } from '../lib/exchange'
  import { heldName } from '../lib/held.svelte'
  import { listRecords, switchTo, type RecordRow } from '../lib/records'
  import { currentDb } from '../lib/db'
  import { session } from '../lib/session.svelte'
  import { addsTo } from '../lib/log-target'
  import Avatar from './Avatar.svelte'
  import Sheet from './Sheet.svelte'

  // Whose record is open, on every screen, and the way to another one.
  let open = $state(false)
  let shares = $state<Share[]>([])
  let ownName = $state('')
  let hue = $state<'a' | 'b'>('a')

  // The other records this device holds. Each opens as a page of its own.
  let others = $state<RecordRow[]>([])
  let switching = $state(false)

  const ed = $derived(route.path.startsWith('/person/') ? route.params.ed : undefined)
  const person = $derived(shares.find((s) => s.ownerEd === ed))

  async function load(): Promise<void> {
    shares = await listShares()
    ownName = (await get<string>('prefs', 'displayName'))?.trim() ?? ''
    const here = await currentDb()
    others = (await listRecords()).filter((r) => r.db !== here)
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

  const allows = (s: Share | undefined) =>
    ({ log: 'you co-manage it', suggest: 'you can suggest entries', none: 'read-only' })[addsTo(s) ?? 'none']

  async function openSheet(): Promise<void> {
    await load()
    open = true
  }

  async function openOther(r: RecordRow): Promise<void> {
    if (!session.wrapKey) return
    switching = true
    await switchTo(r.db, session.wrapKey)
  }

  function pick(hash: string): void {
    open = false
    navigate(hash)
  }
</script>

<button
  type="button"
  class="chip"
  aria-haspopup="dialog"
  aria-label="Record open: {shown}{ed ? `, ${allows(person)}` : ''}. Switch record"
  onclick={openSheet}
  data-testid="person-chip"
>
  <Avatar name={ed ? (person?.label ?? '') : ownName} hue={ed ? (person?.hue ?? 'b') : hue} />
  <b>{shown}</b>
  <Icon name="down" />
</button>

{#if open}
  <Sheet onclose={() => (open = false)}>
    <h2>Whose record?</h2>
    <ul>
      <li>
        <button type="button" aria-current={ed ? undefined : 'true'} onclick={() => pick('#/')} data-testid="open-own">
          <Avatar name={ownName} {hue} />
          <span class="body">
            <b>{ownName || 'My record'}</b>
            <span class="muted">{heldName() ? 'You hold this record' : 'Your record'}{ed ? '' : ', open now'}</span>
          </span>
        </button>
      </li>
      {#each others as r (r.db)}
        <li>
          <button type="button" disabled={switching} onclick={() => openOther(r)} data-testid="open-record">
            <Avatar name={r.name} hue={r.held ? 'b' : 'a'} />
            <span class="body">
              <b>{r.name || 'My record'}</b>
              <span class="muted">{r.held ? 'You hold this record' : 'Your record'}</span>
            </span>
          </button>
        </li>
      {/each}
      {#each shares as share (share.ownerEd)}
        <li>
          <button
            type="button"
            aria-current={share.ownerEd === ed ? 'true' : undefined}
            onclick={() => pick(`#/person/${share.ownerEd}`)}
            data-testid="open-person-{share.ownerEd}"
          >
            <Avatar name={share.label} hue={share.hue} />
            <span class="body">
              <b>{nameOf(share)}</b>
              <span class="muted">
                {share.stale ? 'No longer shared with you' : allows(share).replace(/^./, (c) => c.toUpperCase())}{share.ownerEd === ed ? ', open now' : ''}
              </span>
            </span>
          </button>
        </li>
      {/each}
    </ul>
    <button type="button" class="ghost" onclick={() => pick('#/share/people')} data-testid="manage-sharing">
      Manage sharing
    </button>
    <button type="button" class="ghost" onclick={() => pick('#/records/add')} data-testid="add-record">
      Add a record you hold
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
