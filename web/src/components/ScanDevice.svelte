<script lang="ts">
  // The new device's half of adding a device: scan, type the one-time code, set
  // a passphrase. Nothing is stored until the passphrase is submitted.
  import QrCamera from './QrCamera.svelte'
  import { keyPairs } from '../lib/exchange'
  import {
    CODE_LENGTH,
    DamagedHandoffError,
    WrongCodeError,
    isHandoff,
    normalizeOneTimeCode,
    openHandoff,
    type Handoff,
  } from '../lib/deviceHandoff'

  let {
    progress,
    onopened,
    ontype,
  }: {
    progress: string
    /** Store the identity under this passphrase and go in. */
    onopened: (handoff: Handoff, passphrase: string) => Promise<void>
    /** Type the seed phrase instead. */
    ontype: () => void
  } = $props()

  let cameraError = $state('')
  let payload = $state('')
  let code = $state('')
  let handoff = $state.raw<Handoff | null>(null)
  let passphrase = $state('')
  let error = $state('')
  let busy = $state(false)

  const complete = $derived(normalizeOneTimeCode(code).length === CODE_LENGTH)

  function scanAgain() {
    payload = ''
    code = ''
    error = ''
    cameraError = ''
  }

  async function submitCode(e: SubmitEvent) {
    e.preventDefault()
    error = ''
    busy = true
    try {
      handoff = await openHandoff(payload, code)
      code = ''
    } catch (err) {
      error =
        err instanceof WrongCodeError || err instanceof DamagedHandoffError
          ? err.message
          : 'Could not read that code. Try again.'
    } finally {
      busy = false
    }
  }

  async function submitPassphrase(e: SubmitEvent) {
    e.preventDefault()
    if (!handoff) return
    error = ''
    if (passphrase.length < 8) {
      error = 'Use at least 8 characters.'
      return
    }
    busy = true
    try {
      await onopened(handoff, passphrase)
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not add this device. Try again.'
    } finally {
      busy = false
    }
  }
</script>

{#if handoff}
  <form class="stack" onsubmit={submitPassphrase}>
    <h2>Set a passphrase for this device</h2>
    <div class="note">
      <p>The code opened. This device will hold the same identity as your other device.</p>
      <p class="data" data-testid="scan-fingerprint">{keyPairs(handoff.ed25519Hex)}</p>
      <p>Check these letters and numbers against Settings, Security on the other device.</p>
    </div>
    <label>
      Passphrase
      <input
        type="password"
        bind:value={passphrase}
        autocomplete="new-password"
        data-testid="scan-passphrase"
      />
    </label>
    <p class="muted">It locks your seed phrase here. It can be different on each device.</p>
    {#if error}
      <p class="error" role="alert" data-testid="scan-error">{error}</p>
    {/if}
    {#if progress}
      <p class="muted" data-testid="scan-progress">{progress}</p>
    {/if}
    <button type="submit" class="primary" disabled={busy} data-testid="scan-finish">Continue</button>
  </form>
{:else if payload}
  <form class="stack" onsubmit={submitCode}>
    <h2>Type the code from your other device</h2>
    <label>
      15 letters, shown under the QR code
      <input
        class="code"
        bind:value={code}
        autocomplete="off"
        autocapitalize="characters"
        spellcheck="false"
        data-testid="scan-code"
      />
    </label>
    {#if error}
      <p class="error" role="alert" data-testid="scan-error">{error}</p>
    {/if}
    <div class="row">
      <button type="submit" class="primary" disabled={busy || !complete} data-testid="scan-open">
        {busy ? 'Opening…' : 'Add this device'}
      </button>
      <button type="button" class="ghost" disabled={busy} onclick={scanAgain} data-testid="scan-again">
        Scan again
      </button>
    </div>
  </form>
{:else}
  <div class="stack">
    <h2>Scan the code on your other device</h2>
    <p class="muted">
      On the device you already use, open Settings, Sync &amp; devices, Add a device.
    </p>
    {#if cameraError}
      <p class="error" role="alert" data-testid="scanner-error">
        {cameraError} You can type the seed phrase instead.
      </p>
    {:else}
      <QrCamera
        accept={(text) => (isHandoff(text) ? text : null)}
        ondetect={(text) => (payload = text)}
        onfail={(reason) => (cameraError = reason)}
      />
      <p class="muted">The image is read on this device only.</p>
    {/if}
    <button class="ghost" onclick={ontype} data-testid="scan-type-seed">
      Type the seed phrase instead
    </button>
  </div>
{/if}

<style>
  label {
    display: block;
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .code {
    font: 500 var(--text-lg) var(--font-data);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .note {
    font-size: var(--text-sm);
    border-left: 2px solid var(--action);
    padding-left: var(--space-3);
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
</style>
