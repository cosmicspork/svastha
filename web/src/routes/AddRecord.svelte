<script lang="ts">
  import { Icon } from '@svastha/ui/svelte'
  import { WasmIdentity } from '../lib/svastha'
  import { session } from '../lib/session.svelte'
  import { addRecord, switchTo } from '../lib/records'
  import { checkRelayInfo, normalizeRelayUrl } from '../lib/relay'
  import { navigate } from '../lib/router.svelte'
  import SeedWords from '../components/SeedWords.svelte'

  // A record held for someone who cannot manage their own. It is theirs, with its
  // own seed, and not a share.
  type How = 'new' | 'restore'
  const HOW: { key: How; label: string; hint: string }[] = [
    { key: 'new', label: 'Start a new record', hint: 'Makes a new seed phrase for them. You write it down and keep it safe.' },
    { key: 'restore', label: 'Restore from their seed phrase', hint: 'For a record that already exists on another device.' },
  ]
  let how = $state<How>('new')
  let name = $state('')
  let phrase = $state('')
  let relay = $state('')
  let made = $state('')
  let busy = $state(false)
  let error = $state('')

  function start(e: SubmitEvent): void {
    e.preventDefault()
    error = ''
    if (!name.trim()) error = 'Give them a name, so you can always tell whose record is open.'
    else if (how === 'new') made = WasmIdentity.generate().mnemonic ?? ''
    else void add(phrase.trim().toLowerCase().replace(/\s+/g, ' '), relay.trim())
  }

  async function add(mnemonic: string, relayUrl = ''): Promise<void> {
    const { identity, vaultKey, wrapKey } = session
    if (!identity || !vaultKey || !wrapKey) return
    busy = true
    error = ''
    try {
      try {
        WasmIdentity.from_mnemonic(mnemonic, '')
      } catch {
        throw new Error("That doesn't look like a valid seed phrase. Check the words and their order.")
      }
      const url = relayUrl && normalizeRelayUrl(relayUrl)
      if (url) await checkRelayInfo(url)
      const added = await addRecord({ identity, vaultKey, wrapKey }, mnemonic, name.trim(), url)
      session.wrapKey = added.wrapKey
      await switchTo(added.db, added.wrapKey)
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not add the record. Try again.'
      busy = false
    }
  }
</script>

{#if made}
  <h1>{name.trim()}'s seed phrase</h1>
  {#if error}<p class="error" data-testid="add-record-error">{error}</p>{/if}
  {#if busy}
    <p class="muted">Opening {name.trim()}'s record…</p>
  {:else}
    <p class="lead">This opens {name.trim()}'s record, and only theirs. Keep it apart from your own.</p>
    <SeedWords mnemonic={made} onconfirmed={() => add(made)} />
    <button type="button" class="ghost" onclick={() => (made = '')}>Cancel</button>
  {/if}
{:else}
  <h1>Add a record you hold</h1>
  <p class="muted lead">For someone who cannot manage their own: a child, or a parent who can no longer decide.</p>
  <div class="note">
    <Icon name="key" />
    <p>
      This is their record, with its own seed phrase, keys and sharing. Nothing is pooled with yours: an entry in one
      never appears in the other, in search or in an export.
    </p>
  </div>

  <form class="stack" onsubmit={start}>
    <div class="how" role="radiogroup" aria-label="How to add it">
      {#each HOW as h (h.key)}
        <label class:on={how === h.key} data-testid="add-record-{h.key}">
          <input type="radio" name="how" value={h.key} bind:group={how} />
          <span><b>{h.label}</b><small>{h.hint}</small></span>
        </label>
      {/each}
    </div>
    <label class="field">
      Their name
      <input bind:value={name} autocomplete="off" data-testid="add-record-name" />
    </label>
    {#if how === 'restore'}
      <label class="field">
        Their seed phrase
        <textarea bind:value={phrase} rows="3" autocomplete="off" autocapitalize="off" spellcheck="false" data-testid="add-record-phrase"></textarea>
      </label>
      <label class="field">
        Relay URL (optional, brings their entries from backup)
        <input bind:value={relay} placeholder="https://relay.example.com" data-testid="add-record-relay" />
      </label>
    {/if}
    <p class="muted small">
      It opens with this device's passphrase or passkey, so anyone who can unlock this device can open it. You switch
      between records with the name at the top, which always shows whose record is open.
    </p>
    <p class="muted small">
      For another adult who can decide for themselves, <a href="#/share/people">share with a role</a> instead. A seed
      phrase should not be held jointly by two capable adults.
    </p>
    {#if error}<p class="error" data-testid="add-record-error">{error}</p>{/if}
    <div class="row">
      <button type="button" class="ghost" onclick={() => navigate('#/')}>Cancel</button>
      <button type="submit" class="primary" disabled={busy} data-testid="add-record-submit">
        {busy ? 'Adding…' : how === 'new' ? 'Continue to the seed phrase' : 'Add the record'}
      </button>
    </div>
  </form>
{/if}

<style>
  .lead {
    margin: 0 0 var(--space-4);
  }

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

  .note p {
    margin: 0;
  }

  .small {
    margin: var(--space-3) 0 0;
    font-size: var(--text-sm);
  }

  .how {
    display: grid;
    gap: var(--space-2);
  }

  .how label {
    display: flex;
    gap: var(--space-3);
    padding: var(--space-3);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-lg);
    background: var(--surface);
    cursor: pointer;
  }

  .how label.on {
    border-color: var(--action);
    box-shadow: inset 0 0 0 1px var(--action);
    background: var(--action-muted);
  }

  .how input {
    flex: none;
    width: 20px;
    min-height: 0;
    height: 20px;
    margin: 2px 0 0;
    accent-color: var(--action);
  }

  .how span {
    display: grid;
  }

  .how small {
    color: var(--muted);
    font-size: var(--text-sm);
  }

  .field {
    display: grid;
    gap: var(--space-1);
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .row {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-2);
  }
</style>
