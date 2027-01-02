<script lang="ts">
  import { onMount } from 'svelte'
  import { Icon } from '@svastha/ui/svelte'
  import { get } from '../lib/db'
  import { heldName } from '../lib/held.svelte'
  import { disablePush, isPushEnabledPref } from '../lib/push'
  import { listRecords, removeOpenRecord } from '../lib/records'
  import { RelayClient } from '../lib/relay'
  import { navigate } from '../lib/router.svelte'
  import { session } from '../lib/session.svelte'
  import { syncStatus } from '../lib/sync'

  let loaded = $state(false)
  let only = $state(false)
  let relayUrl = $state('')
  let typed = $state('')
  let busy = $state(false)
  let error = $state('')
  const name = $derived(heldName() ?? 'My record')
  const whose = $derived(heldName() ? `${heldName()}'s record` : 'your record')

  onMount(async () => {
    only = (await listRecords()).length < 2
    relayUrl = (await get<string>('prefs', 'relayUrl')) ?? ''
    loaded = true
  })

  /** So that the relay stops waking this device for it. */
  async function stopPush(): Promise<void> {
    if (!relayUrl || !session.identity || !(await isPushEnabledPref())) return
    const registration = await navigator.serviceWorker?.getRegistration()
    if (registration) await disablePush(registration.pushManager, new RelayClient(relayUrl, session.identity))
  }

  async function remove(e: SubmitEvent): Promise<void> {
    e.preventDefault()
    if (typed.trim() !== 'REMOVE' || !session.wrapKey) return
    busy = true
    error = ''
    try {
      await stopPush().catch((err) => console.warn('turning push off:', err))
      await removeOpenRecord(session.wrapKey)
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not remove it. Try again.'
      busy = false
    }
  }
</script>

{#if loaded && only}
  <h1>Nothing to remove</h1>
  <p class="muted" data-testid="remove-only">This is the only record on this device.</p>
{:else if loaded}
  <h1>Remove {whose} from this device</h1>
  <ul>
    <li><Icon name="check" /><span>Removes the entries, documents and keys of {whose} from this device.</span></li>
    <li><Icon name="check" /><span>Every other record on this device stays as it is.</span></li>
    <li><Icon name="x" /><span>Does not delete what is on {name}'s other devices, or on a relay.</span></li>
  </ul>
  <div class="note" data-testid="remove-warning">
    <Icon name="alert" />
    <p>
      {#if !relayUrl}
        <b>This device may have the only copy.</b> {name} has no relay here, so the seed phrase alone would bring back an
        empty record. <a href="#/settings/data">Download an encrypted backup</a> first, and make sure the seed phrase is
        written down. The backup opens only with it.
      {:else if $syncStatus.pendingCount > 0}
        <b>{$syncStatus.pendingCount === 1 ? '1 change has' : `${$syncStatus.pendingCount} changes have`} not reached the relay yet.</b>
        Anything still waiting when you remove the record is lost. Make sure the seed phrase is written down too.
      {:else}
        <b>Make sure the seed phrase is written down first.</b> Without it, and with no other device holding it, this record
        cannot be opened again.
      {/if}
    </p>
  </div>
  <form onsubmit={remove}>
    <label class="field">
      Type REMOVE to confirm
      <input bind:value={typed} autocomplete="off" autocapitalize="characters" data-testid="remove-confirm" />
    </label>
    {#if error}<p class="error" data-testid="remove-error">{error}</p>{/if}
    <div class="row">
      <button type="button" class="ghost" onclick={() => navigate('#/')}>Cancel</button>
      <button type="submit" class="danger-outline" disabled={busy || typed.trim() !== 'REMOVE'} data-testid="remove-record">
        {busy ? 'Removing…' : `Remove ${whose}`}
      </button>
    </div>
  </form>
{/if}

<style>
  ul {
    display: grid;
    gap: var(--space-2);
    margin: var(--space-4) 0;
    padding: 0;
    list-style: none;
    --icon-size: 20px;
  }

  li {
    display: flex;
    gap: var(--space-2);
  }

  .note {
    display: flex;
    gap: var(--space-3);
    margin: var(--space-4) 0;
    padding: var(--space-3);
    background: var(--flare-muted);
    border-radius: var(--radius-lg);
    font-size: var(--text-sm);
    --icon-size: 20px;
  }

  .note p {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .field {
    display: grid;
    gap: var(--space-1);
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--space-2);
    margin-top: var(--space-4);
  }
</style>
