<script lang="ts">
  import { Icon } from '@svastha/ui/svelte'
  import { extractExchangeCode, fingerprint, parseExchangeCode, type ExchangeCode } from '../lib/exchange'
  import { downloadJson } from '../lib/export'
  import { buildHandover, handoverFilename } from '../lib/handover'
  import { heldName } from '../lib/held.svelte'
  import { navigate } from '../lib/router.svelte'
  import { session } from '../lib/session.svelte'

  // Giving a held record to the person it belongs to.
  let how = $state<'fresh' | 'seed'>('fresh')
  let started = $state(false)
  let pasted = $state('')
  let busy = $state(false)
  let made = $state(false)
  let missing = $state(0)
  let error = $state('')
  const name = $derived(heldName() ?? '')

  const code = $derived.by((): { to?: ExchangeCode; error?: string } => {
    if (!pasted.trim()) return {}
    try {
      const to = parseExchangeCode(extractExchangeCode(pasted))
      if (to.ed25519Hex === session.identity?.ed25519_public_hex) {
        return { error: `That is the code of the record open here. Use the one from ${name}'s own device.` }
      }
      return { to }
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'That code could not be read.' }
    }
  })

  function start(): void {
    if (how === 'seed') navigate('#/settings/security')
    else started = true
  }

  async function make(): Promise<void> {
    if (!code.to || !session.identity) return
    busy = true
    error = ''
    try {
      const now = new Date()
      const built = await buildHandover(session.identity, code.to.x25519Hex, now)
      downloadJson(handoverFilename(now), built.file)
      missing = built.missing
      made = true
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not make the file. Try again.'
    } finally {
      busy = false
    }
  }
</script>

{#if !name}
  <h1>Nothing to hand over</h1>
  <p class="muted" data-testid="handover-none">This is your own record. Open one you hold for someone else first.</p>
{:else if !started}
  <h1>Hand over {name}'s record</h1>
  <div class="note">
    <Icon name="alert" />
    <p>
      <b>Whoever has held a seed phrase can never be revoked.</b> If you give {name} this seed phrase, you still know it,
      and you could still open the record.
    </p>
  </div>
  <div class="how" role="radiogroup" aria-label="How to hand it over">
    <label class:on={how === 'fresh'} data-testid="handover-fresh">
      <input type="radio" name="how" value="fresh" bind:group={how} />
      <span>
        <b>Move to a fresh identity</b>
        <small>
          {name} makes a new seed phrase on their own device, and you never see it. The record moves to it, and this seed
          phrase opens nothing they add from then on.
        </small>
      </span>
    </label>
    <label class:on={how === 'seed'} data-testid="handover-seed">
      <input type="radio" name="how" value="seed" bind:group={how} />
      <span><b>Give {name} the current seed phrase</b><small>Quick. You both hold it from then on.</small></span>
    </label>
  </div>
  <div class="row">
    <button type="button" class="ghost" onclick={() => navigate('#/')}>Not now</button>
    <button type="button" class="primary" onclick={start} data-testid="handover-start">
      {how === 'fresh' ? 'Start the handover' : 'Show the seed phrase'}
    </button>
  </div>
{:else if !made}
  <h1>Hand over {name}'s record</h1>
  <ol>
    <li>On {name}'s own device, open Svastha and create a record. They write down their new seed phrase.</li>
    <li>There, open Settings, then Your data, and show the code under Take over a record.</li>
    <li>Paste the code here.</li>
  </ol>
  <label class="field">
    {name}'s code
    <textarea bind:value={pasted} rows="3" autocomplete="off" placeholder="svastha1:…" data-testid="handover-code"></textarea>
  </label>
  {#if code.error}<p class="error" data-testid="handover-code-error">{code.error}</p>{/if}
  {#if code.to}
    <p data-testid="handover-to">
      <span class="data">{fingerprint(code.to.ed25519Hex)}</span><br />
      <span class="muted small">Check that these 16 characters match the ones on their screen.</span>
    </p>
  {/if}
  <p class="muted small">
    Entries, documents, tags, targets and reminders move. People this record is shared with, doctor links and the AI
    endpoint do not. {name} sets those up again.
  </p>
  {#if error}<p class="error" data-testid="handover-error">{error}</p>{/if}
  <div class="row">
    <button type="button" class="ghost" onclick={() => (started = false)}>Back</button>
    <button type="button" class="primary" disabled={!code.to || busy} onclick={make} data-testid="handover-make">
      {busy ? 'Making the file…' : 'Make the handover file'}
    </button>
  </div>
{:else}
  <h1>Send {name} the file</h1>
  <div data-testid="handover-made">
    <ol>
      <li>Send {name} the file that was just saved. Only their new record can open it.</li>
      <li>
        On their device, go back to Take over a record and choose the file. It shows 16 characters,
        which must be these: <span class="data" data-testid="handover-from">{fingerprint(session.identity!.ed25519_public_hex)}</span>
      </li>
      <li>Check together that everything is there, and log in their record from then on. What you add here stays here.</li>
      <li>Then <a href="#/records/remove">remove this copy from this device</a>.</li>
    </ol>
    {#if missing > 0}
      <p data-testid="handover-missing">
        {missing} {missing === 1 ? 'document or photo is' : 'documents or photos are'} not on this device, so the file leaves
        {missing === 1 ? 'it' : 'them'} out. Make the file on a device that has {missing === 1 ? 'it' : 'them'} before you
        remove anything.
      </p>
    {/if}
    <p class="muted small">
      The old copy on the relay is not deleted, and the old seed phrase still opens it. Destroy that phrase once {name} has
      the record.
    </p>
  </div>
{/if}

<style>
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

  ol {
    display: grid;
    gap: var(--space-2);
    padding-left: var(--space-5);
  }

  .small {
    font-size: var(--text-sm);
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
