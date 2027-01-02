<script lang="ts">
  // The old device's half of adding a device: unlock again, then a QR and its
  // one-time code for two minutes. Nothing here touches the relay.
  import { onDestroy } from 'svelte'
  import Sheet from './Sheet.svelte'
  import { unlock, WrongPassphraseError } from '../lib/keyvault'
  import { codeQrSvg } from '../lib/exchange'
  import { SHOWN_FOR_MS, formatOneTimeCode, sealHandoff } from '../lib/deviceHandoff'

  let { relayUrl, onclose }: { relayUrl: string; onclose: () => void } = $props()

  let passphrase = $state('')
  let error = $state('')
  let busy = $state(false)
  let shown = $state<{ svg: string; code: string } | null>(null)
  let msLeft = $state(SHOWN_FOR_MS)
  let timer: ReturnType<typeof setInterval> | undefined
  let gone = false

  const remaining = $derived.by(() => {
    const s = Math.ceil(msLeft / 1000)
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
  })

  async function showCode(e: SubmitEvent) {
    e.preventDefault()
    error = ''
    busy = true
    try {
      const { identity } = await unlock(passphrase)
      passphrase = ''
      const { payload, code } = await sealHandoff(identity, relayUrl)
      if (gone) return
      shown = { svg: codeQrSvg(payload), code: formatOneTimeCode(code) }
      // Against the clock, not by counting ticks: a throttled timer must not
      // leave the code up for longer.
      const closesAt = Date.now() + SHOWN_FOR_MS
      timer = setInterval(() => {
        msLeft = closesAt - Date.now()
        if (msLeft <= 0) onclose()
      }, 500)
    } catch (err) {
      error = err instanceof WrongPassphraseError ? err.message : 'Could not make a code. Try again.'
    } finally {
      busy = false
    }
  }

  // Leaving the app puts this screen in the recent-apps preview.
  function onVisibility() {
    if (document.hidden && (shown || busy)) onclose()
  }

  onDestroy(() => {
    gone = true
    clearInterval(timer)
  })
</script>

<svelte:document onvisibilitychange={onVisibility} />

<Sheet {onclose}>
  {#if shown}
    <h2>Scan this on the new device</h2>
    <p class="muted">
      On the new device, open Svastha and choose “Add this device by scanning a code”.
    </p>
    <!-- App-generated payload, never user input: see exchange.ts's codeQrSvg doc comment. -->
    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
    <div class="qr" role="img" aria-label="QR code for the new device" data-testid="add-device-qr">{@html shown.svg}</div>
    <p class="muted center">Then type this code on the new device</p>
    <p class="code" data-testid="add-device-code">{shown.code}</p>
    <p class="data muted center" data-testid="add-device-closes">Closes in {remaining}</p>
    <p class="note">
      A photo of the QR code alone is not your seed phrase. It only opens with the 15 letters, so do
      not photograph or screenshot the two together. This code was made on this device, and nothing
      was sent to the relay.
    </p>
    <button class="primary wide" onclick={onclose} data-testid="add-device-done">Done</button>
  {:else}
    <h2>Unlock to add a device</h2>
    <form class="stack" onsubmit={showCode}>
      <p class="muted">
        The code that adds a device carries your seed phrase, sealed. Enter your passphrase to show
        it.
      </p>
      <label>
        Passphrase
        <input
          type="password"
          bind:value={passphrase}
          autocomplete="current-password"
          data-testid="add-device-passphrase"
        />
      </label>
      {#if error}
        <p class="error" role="alert" data-testid="add-device-error">{error}</p>
      {/if}
      <div class="row">
        <button type="button" class="ghost" onclick={onclose}>Cancel</button>
        <button type="submit" class="primary" disabled={busy} data-testid="add-device-show">
          {busy ? 'Making the code…' : 'Show the code'}
        </button>
      </div>
    </form>
  {/if}
</Sheet>

<style>
  h2 {
    margin: 0 0 var(--space-2);
  }

  label {
    display: block;
    font-size: var(--text-sm);
    color: var(--muted);
  }

  /* White in both themes, with a wide margin: scanners need dark on light and a
     quiet zone. Larger than the app's other codes because this one holds more. */
  .qr {
    width: min(100%, 20rem);
    margin: var(--space-3) auto;
    padding: var(--space-3);
    background: #fff;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }

  .qr :global(svg) {
    display: block;
    width: 100%;
    height: auto;
  }

  .center {
    text-align: center;
  }

  .code {
    margin: var(--space-2) 0;
    text-align: center;
    font: 500 var(--text-xl) var(--font-data);
    letter-spacing: 0.08em;
  }

  .note {
    margin: var(--space-4) 0;
    font-size: var(--text-sm);
    border-left: 2px solid var(--action);
    padding-left: var(--space-3);
  }

  .wide {
    width: 100%;
  }

  .row {
    display: flex;
    gap: var(--space-2);
  }

  .row button {
    flex: 1;
  }
</style>
