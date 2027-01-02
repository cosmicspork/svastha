<script lang="ts">
  import Sheet from './Sheet.svelte'
  import QrCamera from './QrCamera.svelte'
  import { toExchangeCode } from '../lib/qr-scan'

  let { onclose, ondetect }: { onclose: () => void; ondetect: (code: string) => void } = $props()

  let error = $state('')
</script>

<Sheet {onclose}>
  <h2>Scan their code</h2>
  {#if error}
    <p class="error" data-testid="scanner-error">{error} Paste their code instead.</p>
    <button class="primary" onclick={onclose} data-testid="scanner-fallback">Paste instead</button>
  {:else}
    <QrCamera accept={toExchangeCode} {ondetect} onfail={(reason) => (error = reason)} />
    <p class="muted">
      Point the camera at the other person's QR. The image is read on this device only — no frames
      leave your phone.
    </p>
    <button onclick={onclose} data-testid="scanner-cancel">Cancel</button>
  {/if}
</Sheet>

<style>
  h2 {
    margin: 0 0 var(--space-2);
  }
</style>
