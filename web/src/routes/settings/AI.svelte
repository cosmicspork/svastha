<script lang="ts">
  import { onMount } from 'svelte'
  import {
    validateEndpoint,
    normalizeEndpoint,
    loadConfig,
    saveInferenceConfig,
    forgetConfig,
    hasStoredApiKey,
    hasConsented,
    recordConsent,
    endpointOrigin,
    probeTarget,
    testConnection,
    endpointHost,
    imageConsentAt,
    recordImageConsent,
    revokeImageConsent,
    saveVisionModel,
    type InferenceConfig,
  } from '../../lib/inference'
  import {
    pageReadingEnabled,
    enableAssets,
    disableAssets,
  } from '../../lib/ocr-assets'
  import {
    MODEL_BYTES,
    downloadModel,
    indexedCount,
    modelState,
    removeModel,
    type ModelState,
  } from '../../lib/meaning'
  import { indexOwnRecord } from '../../lib/ask'
  import { OPT_IN_CATEGORIES, loadOptIns, saveOptIns } from '../../lib/answerScope'
  import { CATEGORY_META, type Category } from '../../lib/category'
  import ImageConsentSheet from '../../components/ImageConsentSheet.svelte'
  import Sheet from '../../components/Sheet.svelte'
  import { formatDay, dayKey } from '../../lib/time'
  import BulkReadSheet from '../../components/BulkReadSheet.svelte'
  import { readingBacklog, type BulkPage } from '../../lib/bulk-read'
  import { MAX_UNUSABLE_REPLIES } from '../../lib/read-attempts'

  let endpoint = $state('')
  let model = $state('')
  let apiKey = $state('')
  let configured = $state(false)
  let keyStoredButUnreadable = $state(false)

  let showConsent = $state(false)

  // Handwriting works against the saved endpoint, not the one being typed above:
  // the image consent names where pages go, so it has to be a place that exists.
  let saved = $state<InferenceConfig | null>(null)
  let visionModel = $state('')
  let visionStatus = $state('')
  let imagesSince = $state<string | null>(null)
  let showImageConsent = $state(false)

  async function loadSaved(): Promise<void> {
    saved = await loadConfig()
    visionModel = saved?.visionModel ?? ''
    imagesSince = saved ? await imageConsentAt(saved.endpoint) : null
  }

  async function saveVision(e: SubmitEvent) {
    e.preventDefault()
    await saveVisionModel(visionModel)
    await loadSaved()
    visionStatus = 'Saved.'
  }

  async function toggleImages() {
    if (imagesSince === null) {
      showImageConsent = true
      return
    }
    await revokeImageConsent()
    await loadSaved()
  }

  async function allowImages() {
    if (!saved) return
    await recordImageConsent(saved.endpoint)
    showImageConsent = false
    await loadSaved()
  }

  let error = $state('')
  let status = $state('')
  let busy = $state(false)

  // Model ids a successful "Test connection" discovered. Empty until one runs,
  // and empty forever for an endpoint that does not expose /models — hence the
  // free-type fallback rather than a select that could trap someone with no
  // options in it.
  let modelOptions = $state<string[]>([])
  let typingModel = $state(false)
  const modelIsPicker = $derived(modelOptions.length > 0 && !typingModel)

  // Page reading is enabled unless this device explicitly turns it off. Its
  // runtime stays lazy: this is only the preference, not a claim that assets
  // have been downloaded and verified.
  let ocrOn = $state(false)
  let ocrBusy = $state(false)
  let ocrError = $state('')
  let ocrProgress = $state(0)
  let ocrSizeMb = $state(0)
  let unreadPages = $state<BulkPage[]>([])
  let setAsideCount = $state(0)
  let showBulkRead = $state(false)

  // Search by meaning. Off until the model is downloaded (lib/meaning.ts).
  const modelMb = Math.round(MODEL_BYTES / (1024 * 1024))
  let meaning = $state<ModelState>('off')
  let meaningBusy = $state(false)
  let meaningError = $state('')
  let meaningProgress = $state(0)
  let meaningIndexed = $state(0)

  async function toggleMeaning() {
    meaningError = ''
    meaningProgress = 0
    meaningBusy = true
    try {
      if (meaning === 'ready') await removeModel()
      else await downloadModel((done, total) => (meaningProgress = done / total))
    } catch (err) {
      meaningError = err instanceof Error ? err.message : 'Could not change search by meaning.'
    } finally {
      meaning = await modelState()
      meaningBusy = false
    }
    await indexRecord()
  }

  async function indexRecord() {
    try {
      await indexOwnRecord((done) => (meaningIndexed = done))
      meaningIndexed = await indexedCount()
    } catch {
      meaningError = 'Some entries could not be indexed yet. Opening Search tries again.'
    }
  }

  async function loadBacklog(): Promise<void> {
    const backlog = await readingBacklog()
    unreadPages = backlog.unread
    setAsideCount = backlog.setAside.length
  }

  // Opt-in entries. Off unless the owner turns them on — see answerScope.ts.
  // What each category actually covers, said in the owner's words rather than
  // the taxonomy's, because "Mind" alone does not tell anyone that a gratitude
  // note is in scope.
  const OPT_IN_SUBCOPY: Partial<Record<Category, string>> = {
    cycle: 'Periods, flow, cycle symptoms',
    mind: 'Mood, mindfulness, gratitude',
  }
  let optIns = $state<Set<Category>>(new Set())
  let optInBusy = $state(false)
  let optInError = $state('')

  onMount(async () => {
    optIns = await loadOptIns()
    ocrOn = await pageReadingEnabled()
    meaning = await modelState()
    meaningIndexed = await indexedCount()
    await loadSaved()
    const config = saved
    if (config) {
      endpoint = config.endpoint
      model = config.model
      configured = true
      // A stored key that will not unseal reads as absent everywhere else; say so
      // here rather than silently sending requests with no credential.
      keyStoredButUnreadable = !config.apiKey && (await hasStoredApiKey())
    }
    await loadBacklog()
  })

  async function beginSave(e: SubmitEvent) {
    e.preventDefault()
    error = ''
    status = ''
    const problem = validateEndpoint(endpoint)
    if (problem) {
      error = problem
      return
    }
    // Consent is to this endpoint's origin, so editing to a different host asks
    // again — the sheet's promises are all about a specific recipient.
    if (!(await hasConsented(endpoint))) {
      showConsent = true
      return
    }
    await persist()
  }

  async function acceptConsent() {
    await recordConsent(endpoint)
    showConsent = false
    await persist()
  }

  async function persist() {
    busy = true
    try {
      // Key first: it is the only step that can fail on a locked vault, and a
      // configured endpoint with no credential is worse than no save at all.
      await saveInferenceConfig(endpoint, model, apiKey)
      // A different model gets a fresh try at the pages the last one failed.
      await loadBacklog()
      await loadSaved()
      apiKey = ''
      keyStoredButUnreadable = false
      endpoint = normalizeEndpoint(endpoint)
      configured = true
      status = 'Saved.'
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not save.'
    } finally {
      busy = false
    }
  }

  /**
   * Test what is in the form, with the headers the real call sends.
   *
   * Both halves used to be wrong in the same direction — it tested the *saved*
   * config, so an edited endpoint was never the one probed, and it sent a bare
   * GET, which a browser treats as a simple request and never preflights. An
   * endpoint could pass here and fail every question.
   */
  async function test() {
    error = ''
    status = ''
    busy = true
    try {
      const target = probeTarget({ endpoint, apiKey }, await loadConfig())
      const models = await testConnection(target.endpoint, target.apiKey)
      modelOptions = models
      if (models.length > 0) typingModel = false
      status = models.length
        ? `Reachable — ${models.length} model${models.length === 1 ? '' : 's'} available.`
        : 'Reachable.'
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not reach the endpoint.'
    } finally {
      busy = false
    }
  }

  async function toggleOcr() {
    ocrError = ''
    if (ocrOn) {
      await disableAssets()
      ocrOn = false
      return
    }
    ocrBusy = true
    ocrProgress = 0
    try {
      await enableAssets((done, total) => (ocrProgress = total > 0 ? done / total : 0))
      ocrOn = true
    } catch (err) {
      // Nothing is switched on unless every file verified.
      ocrError = err instanceof Error ? err.message : 'Could not prepare the reader.'
    } finally {
      ocrBusy = false
    }
  }

  async function closeBulkRead(): Promise<void> {
    showBulkRead = false
    await loadBacklog()
  }

  /**
   * Flip one category and commit it.
   *
   * The switch is **not** moved until the local write has landed. This device's
   * own answers read the persisted value on the next question, so rendering the
   * new position first would show a choice `ask.ts` does not honour — worst
   * while turning a category *off*, where the switch would read "excluded" and
   * the entries would keep going out. On a failed write the switch stays where
   * it was, which is the truth.
   */
  async function toggleOptIn(category: Category) {
    optInError = ''
    optInBusy = true
    const next = new Set(optIns)
    if (next.has(category)) next.delete(category)
    else next.add(category)
    try {
      await saveOptIns(next)
      optIns = next
    } catch {
      // Nothing written — leave the switch where it was.
      optInError = "That couldn't be saved on this device, so nothing changed. Try again."
    } finally {
      optInBusy = false
    }
  }

  async function disconnect() {
    await forgetConfig()
    await loadSaved()
    endpoint = ''
    model = ''
    apiKey = ''
    modelOptions = []
    configured = false
    keyStoredButUnreadable = false
    status = ''
    error = ''
  }
</script>

<h1>AI</h1>

<section class="stack">
  <h2>This device</h2>
  <p class="muted intro">
    Point this device at an OpenAI-compatible endpoint and it can read your documents and answer
    questions about your record. Whatever you point it at sees the parts of
    your record it is asked about, so choose it the way you would choose a person to hand a file to.
  </p>

  <form class="stack" onsubmit={beginSave}>
    <label>
      Endpoint
      <input
        type="url"
        bind:value={endpoint}
        placeholder="https://your-endpoint/v1"
        data-testid="inference-endpoint"
      />
    </label>
    <label>
      Model
      {#if modelIsPicker}
        <select bind:value={model} data-testid="inference-model-select">
          {#if model && !modelOptions.includes(model)}
            <option value={model}>{model}</option>
          {/if}
          {#each modelOptions as id (id)}
            <option value={id}>{id}</option>
          {/each}
        </select>
      {:else}
        <input bind:value={model} placeholder="a text model id" data-testid="inference-model" />
      {/if}
    </label>
    {#if modelOptions.length > 0}
      <!-- Always an escape hatch: an endpoint can list models it will not serve,
           and a picker with the wrong ids in it must not be the only way to type
           one. -->
      <button
        type="button"
        class="linkish"
        onclick={() => (typingModel = !typingModel)}
        data-testid="inference-model-mode"
      >
        {modelIsPicker ? 'Type a model id instead' : 'Choose from the list'}
      </button>
    {/if}
    <label>
      API key <span class="muted">(if the endpoint needs one)</span>
      <input
        type="password"
        bind:value={apiKey}
        placeholder={configured ? 'unchanged' : ''}
        autocomplete="off"
        data-testid="inference-api-key"
      />
    </label>

    {#if keyStoredButUnreadable}
      <p class="error" data-testid="inference-key-unreadable">
        There's an API key saved here that this device can no longer unseal. Enter it again to
        replace it.
      </p>
    {/if}
    {#if error}
      <p class="error" data-testid="inference-error">{error}</p>
    {/if}
    {#if status}
      <p class="ok" data-testid="inference-status">{status}</p>
    {/if}

    <div class="swatches">
      <button type="submit" class="primary" disabled={busy} data-testid="inference-save">Save</button>
      <button
        type="button"
        onclick={test}
        disabled={busy || endpoint.trim() === ''}
        data-testid="inference-test"
      >
        Test connection
      </button>
      {#if configured}
        <button type="button" onclick={disconnect} disabled={busy} data-testid="inference-forget">
          Forget
        </button>
      {/if}
    </div>
  </form>

  <p class="muted note">
    The endpoint must use <strong>https</strong>. A browser blocks plain http from this app, so a
    model running on your own machine needs a certificate — a tunnel or reverse proxy in front of it
    is enough. The API key is stored sealed on this device, and it is unavailable while the vault is
    locked.
  </p>
</section>

<section class="stack">
  <h2>Opt-in entries</h2>
  <p class="muted intro">
    Cycle and Mind entries stay out of AI answers unless you turn them on here — the same rule
    doctor shares follow.
  </p>

  <div class="optin" role="group" aria-label="Opt-in entries">
    {#each OPT_IN_CATEGORIES as cat (cat)}
      <button
        type="button"
        role="switch"
        class="optin-row {CATEGORY_META[cat].hueClass}"
        aria-checked={optIns.has(cat)}
        disabled={optInBusy}
        onclick={() => toggleOptIn(cat)}
        data-testid="answer-optin-{cat}"
      >
        <span class="optin-text">
          <span class="optin-name">
            <span class="glyph" aria-hidden="true">{CATEGORY_META[cat].glyph}</span>
            {CATEGORY_META[cat].label}
          </span>
          <span class="optin-sub muted">{OPT_IN_SUBCOPY[cat] ?? ''}</span>
        </span>
        <span class="switch" aria-hidden="true"><span class="knob"></span></span>
      </button>
    {/each}
  </div>

  {#if optInError}
    <p class="error" data-testid="answer-optin-error">{optInError}</p>
  {/if}

  <p class="muted note">
    While off, a question that only these entries could answer gets an honest “your record doesn't
    say” — not a quiet guess without them.
  </p>
</section>

<section class="stack">
  <h2>Reading pages on this device</h2>
  <p class="muted intro">
    Reads text out of a photographed page here. The image stays on this device, and only the text it
    contains is sent for coding. Digital PDFs are read exactly and need
    none of this; the reader is for pages that are pictures.
  </p>
  <p class="muted intro">
    It reads print, not handwriting. A page it isn't sure of comes back as "couldn't read this page"
    instead of a guess, and you can then type it in or use a vision model (below).
  </p>

  <div class="swatches">
    <button type="button" onclick={toggleOcr} disabled={ocrBusy} data-testid="ocr-toggle">
      {ocrOn ? 'Turn off' : 'Turn on'}
    </button>
  </div>
  {#if ocrBusy}
    <p class="muted" data-testid="ocr-progress">
      Preparing the reader… {Math.round(ocrProgress * 100)}%
    </p>
  {/if}
  {#if ocrError}
    <p class="error" data-testid="ocr-error">{ocrError}</p>
  {/if}
  <p class="muted note">
    Reading pages is on by default. The first photographed or scanned page needs an approximately
    10 MB download, checked against the checksums this app shipped with before it can run. Turn it
    off here to avoid that download on a metered connection.
  </p>
  {#if unreadPages.length > 0}
    <div class="bulk-read-card" data-testid="bulk-read-card">
      <h3>Read your unread pages</h3>
      <p class="muted" data-testid="bulk-read-count">
        {unreadPages.length === 1 ? "1 page hasn't been read yet." : `${unreadPages.length} pages haven't been read yet.`}
      </p>
      <button type="button" class="tonal" onclick={() => (showBulkRead = true)} data-testid="bulk-read-start">
        Read pages
      </button>
    </div>
  {/if}
  {#if setAsideCount > 0}
    <p class="muted note" data-testid="bulk-read-set-aside">
      {setAsideCount === 1 ? '1 page is' : `${setAsideCount} pages are`} no longer offered, because
      the model's replies couldn't be used {MAX_UNUSABLE_REPLIES} times in a row. Choose a different
      model to have {setAsideCount === 1 ? 'it' : 'them'} offered again, or open a page and read it
      yourself with "Read this page".
    </p>
  {/if}
</section>

<section class="stack">
  <h2>Handwriting</h2>
  <p class="muted intro">
    A vision model can transcribe a handwritten page for you to check. That means sending the picture
    of the page, which is a separate permission from sending text.
  </p>
  {#if saved}
    <form class="stack" onsubmit={saveVision}>
      <label>
        Vision model <span class="muted">(at {endpointHost(saved.endpoint)})</span>
        <input
          bind:value={visionModel}
          oninput={() => (visionStatus = '')}
          placeholder="a model id that accepts images"
          list="vision-models"
          data-testid="vision-model"
        />
        <datalist id="vision-models">
          {#each modelOptions as id (id)}<option value={id}></option>{/each}
        </datalist>
      </label>
      {#if visionStatus}<p class="ok" role="status" data-testid="vision-status">{visionStatus}</p>{/if}
      <div class="swatches">
        <button type="submit" disabled={visionModel.trim() === (saved.visionModel ?? '')} data-testid="vision-save">
          Save vision model
        </button>
      </div>
    </form>
    <div class="optin images">
      <button
        type="button"
        role="switch"
        class="optin-row"
        aria-checked={imagesSince !== null}
        onclick={toggleImages}
        data-testid="image-consent-toggle"
      >
        <span class="optin-text">
          <span class="optin-name">Allow page images to go to {endpointHost(saved.endpoint)}</span>
          <span class="optin-sub muted">
            {#if imagesSince}
              On since {formatDay(dayKey(imagesSince))}. A page still goes only when you choose to read it.
              Pages already sent can't be taken back.
            {:else}
              Off: no page image is sent. You are asked the first time you choose to read a page.
            {/if}
          </span>
        </span>
        <span class="switch" aria-hidden="true"><span class="knob"></span></span>
      </button>
    </div>
    <p class="muted note">Changing the endpoint to another address turns this off.</p>
  {:else}
    <p class="muted note" data-testid="vision-needs-endpoint">Save an endpoint above to set this up.</p>
  {/if}
</section>

<section class="stack">
  <h2>Search by meaning</h2>
  <p class="muted intro">
    Finds entries that mean the same thing in other words, so “numbness” also finds “tingling in
    feet”. A small model on this device does it. What it builds from your entries stays here: it is
    never synced, exported or sent anywhere. It works best in English.
  </p>
  <div class="swatches">
    <button type="button" onclick={toggleMeaning} disabled={meaningBusy} data-testid="meaning-toggle">
      {meaning === 'ready' ? 'Turn off' : meaning === 'stale' ? 'Update' : 'Turn on'}
    </button>
  </div>
  {#if meaningBusy && meaning !== 'ready'}
    <p class="muted" role="status" data-testid="meaning-progress">
      Downloading the model… {Math.round(meaningProgress * 100)}%
    </p>
  {/if}
  {#if meaningError}
    <p class="error" data-testid="meaning-error">{meaningError}</p>
  {/if}
  <p class="muted note" data-testid="meaning-status">
    {#if meaning === 'ready'}
      Model downloaded ({modelMb} MB). {meaningIndexed.toLocaleString()}
      {meaningIndexed === 1 ? 'entry' : 'entries'} indexed.
    {:else if meaning === 'stale'}
      This version of the app uses a newer model, so search is matching words only. Updating
      downloads {modelMb} MB.
    {:else}
      Needs a one-time download of {modelMb} MB, kept on this device.
    {/if}
  </p>
</section>

{#if showImageConsent && saved}
  <ImageConsentSheet
    config={saved}
    acceptLabel="Allow page images"
    onaccept={allowImages}
    onclose={() => (showImageConsent = false)}
  />
{/if}

{#if showConsent}
  <Sheet onclose={() => (showConsent = false)}>
    <div data-testid="inference-consent">
      <h2>Before you connect</h2>
      <ul class="consent-points">
        <li>
          <strong>{endpointOrigin(endpoint) || endpoint}</strong> will receive the parts of your
          record it is asked about, decrypted.
        </li>
        <li>
          The API key is stored on this device and cannot be limited to this app. Use a key issued
          for this purpose, and revoke it if you lose the device.
        </li>
        <li>The relay never sees any of this — it goes straight from this device to the endpoint.</li>
      </ul>
      <div class="swatches">
        <button class="primary" onclick={acceptConsent} data-testid="inference-consent-accept">
          I understand
        </button>
        <button onclick={() => (showConsent = false)} data-testid="inference-consent-cancel">
          Cancel
        </button>
      </div>
    </div>
  </Sheet>
{/if}

{#if showBulkRead}
  <BulkReadSheet pages={unreadPages} onclose={closeBulkRead} />
{/if}

<style>
  section {
    margin-top: var(--space-6);
  }

  .intro {
    font-size: var(--text-sm);
    margin: 0 0 var(--space-3);
  }

  .bulk-read-card {
    margin-top: var(--space-4);
    padding: var(--space-4);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }

  .bulk-read-card h3 {
    margin: 0 0 var(--space-1);
  }

  .note {
    font-size: var(--text-xs);
    margin-top: var(--space-3);
  }

  label {
    display: block;
    font-size: var(--text-sm);
    color: var(--muted);
  }

  label input,
  label select {
    width: 100%;
  }

  .linkish {
    align-self: flex-start;
    padding: 0;
    border: none;
    background: none;
    color: var(--action);
    font-size: var(--text-xs);
    min-height: 0;
  }

  .swatches {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-3);
  }

  .ok {
    color: var(--action);
    font-size: var(--text-sm);
  }

  /* The opt-in group, matching the doctor-share sheet's: a bordered surface box
     that separates "off unless you say so" from the ordinary settings around it,
     so the two places the owner meets this choice look like one rule. */
  .optin {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    padding: var(--space-2) var(--space-3);
  }

  .images {
    margin-top: var(--space-4);
  }

  .optin-row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    padding: var(--space-2) 0;
    background: none;
    border: none;
    text-align: left;
    color: var(--text);
  }

  .optin-row + .optin-row {
    border-top: 1px solid var(--border);
  }

  .optin-text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .optin-name {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--text-sm);
  }

  .optin-name .glyph {
    /* The hue class colors just the glyph, as the category chips do. */
    color: currentColor;
  }

  .optin-sub {
    font-size: var(--text-xs);
    color: var(--muted);
  }

  .switch {
    flex: none;
    position: relative;
    width: 40px;
    height: 24px;
    border-radius: var(--radius-full);
    background: var(--border);
    transition: background 0.15s ease;
  }

  .knob {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: var(--surface);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 0.15s ease;
  }

  .optin-row[aria-checked='true'] .switch {
    background: var(--action);
  }

  .optin-row[aria-checked='true'] .knob {
    transform: translateX(16px);
  }

  .consent-points {
    margin: 0 0 var(--space-4);
    padding-left: var(--space-4);
    font-size: var(--text-sm);
  }

  .consent-points li + li {
    margin-top: var(--space-2);
  }
</style>
