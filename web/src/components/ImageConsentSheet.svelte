<script lang="ts">
  import Sheet from './Sheet.svelte'
  import { endpointHost, type InferenceConfig } from '../lib/inference'

  // The one place page images are allowed, whether the owner got here from a
  // page or from Settings, so both say the same thing about what leaves.
  let {
    config,
    acceptLabel,
    onaccept,
    onclose,
  }: {
    config: InferenceConfig
    acceptLabel: string
    onaccept: () => void | Promise<void>
    onclose: () => void
  } = $props()

  const host = $derived(endpointHost(config.endpoint))
</script>

<Sheet {onclose}>
  <div data-testid="image-consent">
    <h2>Let {host} read page images?</h2>
    <p><strong>The picture of a page you choose will leave this device.</strong></p>
    <dl>
      <dt>Goes to</dt>
      <dd class="data">{config.endpoint}</dd>
      <dt>Model</dt>
      <dd class="data">{config.visionModel || 'None named yet'}</dd>
      <dt>What is sent</dt>
      <dd>The image of that one page. Nothing else from your record.</dd>
      <dt>What comes back</dt>
      <dd>Lines of text for you to check. The model is told to mark what it can't read, not to guess.</dd>
    </dl>
    <p class="muted small">
      This is separate from the permission you gave for text. Whoever runs the endpoint can see each
      page you send.
    </p>
    <p class="muted small">
      You give it once. After that, a page still goes only when you choose "Read with your vision
      model" on it. You can take the permission back in Settings, AI. Pages already sent can't be
      taken back.
    </p>
    <div class="actions">
      <button type="button" class="primary" onclick={onaccept} data-testid="image-consent-accept">
        {acceptLabel}
      </button>
      <button type="button" class="ghost" onclick={onclose} data-testid="image-consent-cancel">Not now</button>
    </div>
  </div>
</Sheet>

<style>
  dl {
    margin: var(--space-3) 0;
    display: grid;
    grid-template-columns: auto 1fr;
    gap: var(--space-2) var(--space-4);
    font-size: var(--text-sm);
  }

  dt {
    color: var(--muted);
  }

  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .small {
    font-size: var(--text-sm);
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-3);
    margin-top: var(--space-4);
  }
</style>
