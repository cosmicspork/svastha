<script lang="ts">
  import { heldName } from '../../lib/held.svelte'
  import { onMount } from 'svelte'
  import { navigate } from '../../lib/router.svelte'
  import { toLocalIso } from '../../lib/time'
  import { allEvents, logEvent } from '../../lib/events'
  import { enqueue, drain } from '../../lib/sync'
  import { storeAttachment, type PendingAttachment } from '../../lib/attachments'
  import { paperRecordDrafts } from '../../lib/drafts'
  import { loadDocuments, saveDescriptionForm } from '../../lib/document-store'
  import { captureTime, descriptionForm, isPage, readDescriptionForm } from '../../lib/documents'
  import type { ProviderInUse, ProviderNames } from '../../lib/providers'
  import DescribeFields from '../DescribeFields.svelte'
  import AttachmentPicks from './AttachmentPicks.svelte'
  import BulkReadSheet from '../BulkReadSheet.svelte'
  import Sheet from '../Sheet.svelte'
  import { getLogTarget } from '../../lib/log-target'
  import TargetNote from './TargetNote.svelte'
  import { unreadAttachmentPages, type BulkPage } from '../../lib/bulk-read'

  const target = getLogTarget()
  const whose = $derived(target?.name ?? heldName())

  let photos = $state<PendingAttachment[]>([])
  let caption = $state('')
  let description = $state(descriptionForm(undefined, new Map()))
  let providers = $state.raw<ProviderInUse[]>([])
  let names = $state.raw<ProviderNames>(new Map())
  onMount(async () => {
    // Only asked on this device's own record, where Documents can edit it.
    if (!target) ({ providers, names } = await loadDocuments())
  })
  // Kept so that trying again after a failed description does not log the
  // capture a second time.
  let loggedPages: string[] | null = null
  let processing = $state(false)
  let saving = $state(false)
  let error = $state('')
  let unreadPages = $state<BulkPage[]>([])
  let showReadOffer = $state(false)
  let showBulkRead = $state(false)

  // Time control, mirroring LogShell: default to now, offer an "Earlier" picker.
  let earlier = $state(false)
  let earlierValue = $state('')

  function nowLocalInput(): string {
    return toLocalIso(new Date()).slice(0, 16)
  }

  function openEarlier() {
    earlierValue = nowLocalInput()
    earlier = true
  }

  function effectiveAt(): string {
    const now = new Date()
    if (earlier && earlierValue) {
      const picked = new Date(earlierValue)
      // Clamp: the input's max is advisory, so a future-dated capture can't slip in.
      return toLocalIso(picked < now ? picked : now)
    }
    return toLocalIso(now)
  }

  const canSave = $derived(photos.length > 0 && !processing)
  const hasPdf = $derived(photos.some((p) => p.mime === 'application/pdf'))
  // >1 mixed items are "items" (a page count is wrong once a PDF is in); a
  // photos-only batch keeps "pages"; a single item is just "Save".
  const saveLabel = $derived(
    photos.length <= 1 ? 'Save' : hasPdf ? `Save ${photos.length} items` : `Save ${photos.length} pages`,
  )

  // The same on a second try, which then logs the same pages again rather than
  // a second document beside a half-logged one.
  let timed: { asked: string; at: string } | null = null

  async function captureAt(events = allEvents): Promise<string> {
    const asked = effectiveAt()
    if (timed?.asked !== asked) timed = { asked, at: captureTime(asked, await events()) }
    return timed.at
  }

  async function storePicks() {
    const captured = []
    for (const p of photos) captured.push(await storeAttachment(p.bytes, p.mime))
    return captured
  }

  async function logCapture(): Promise<string[]> {
    // Store the bytes first so a device that pulls the events can already
    // fetch their att- blobs; then enqueue those blobs (logEvent only handles
    // the ev- ones), then create the events.
    const captured = await storePicks()
    await enqueue(captured.map((c) => `att-${c.sha256}`))
    void drain()
    const logged = await logEvent(paperRecordDrafts(captured, caption, await captureAt()))
    return logged.filter(({ event }) => isPage(event)).map(({ event }) => event.id)
  }

  async function save() {
    if (!canSave || saving) return
    saving = true
    error = ''
    try {
      if (target) {
        const captured = await storePicks()
        await target.save(
          paperRecordDrafts(captured, caption, await captureAt(() => target.events())),
          captured.map((c) => c.sha256),
        )
        // Reading pages suggests entries for this device's own record.
        return navigate(`#/person/${target.ed}/timeline`)
      }
      loggedPages ??= await logCapture()
      if (readDescriptionForm(description, names)) await saveDescriptionForm(loggedPages, description)
      unreadPages = await unreadAttachmentPages()
      if (unreadPages.length > 0) showReadOffer = true
      else navigate('#/timeline')
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not save — try again.'
      saving = false
    }
  }

  function closeBulkRead(): void {
    showBulkRead = false
    navigate('#/timeline')
  }

  function declineReadOffer(): void {
    showReadOffer = false
    navigate('#/timeline')
  }

  function cancel() {
    navigate(target ? `#/person/${target.ed}` : '#/')
  }
</script>

<div class="head">
  <span class="dot" style:background="var(--cat-note)"></span>
  <h1>Paper record{whose ? ` for ${whose}` : ''}</h1>
</div>

<TargetNote {target} />

<p class="muted intro">
  Photograph a handout, a doctor's note, or any paper record — or attach a PDF you were sent.
  It's stored encrypted.
</p>

<div class="stack">
  <AttachmentPicks bind:items={photos} bind:processing bind:error testid="paper" />

  {#if photos.length > 0 && !target}
    <DescribeFields bind:form={description} {providers} {names} />
    <p class="muted hint">You can skip this and describe it later from Documents.</p>
  {/if}

  <label class="field">
    Caption
    <input
      type="text"
      bind:value={caption}
      placeholder="e.g. GI consult — Dr. Rao"
      maxlength="120"
      data-testid="paper-caption"
    />
  </label>

  <div class="when">
    {#if earlier}
      <input
        type="datetime-local"
        bind:value={earlierValue}
        max={nowLocalInput()}
        data-testid="effective-at"
      />
      <button type="button" onclick={() => (earlier = false)} data-testid="time-now">Now</button>
    {:else}
      <span class="muted">Captured: today</span>
      <button type="button" onclick={openEarlier} data-testid="time-earlier">Earlier</button>
    {/if}
  </div>

  {#if error}
    <p class="error" data-testid="save-error">{error}</p>
  {/if}
</div>

<div class="action-bar">
  <div class="action-bar-inner dock">
    <button type="button" class="ghost" onclick={cancel} data-testid="log-cancel">Cancel</button>
    <button
      type="button"
      class="primary"
      disabled={saving || !canSave}
      onclick={save}
      data-testid="save"
    >
      {saving ? 'Saving…' : target ? `Save in ${target.name}'s record` : saveLabel}
    </button>
  </div>
</div>

{#if showReadOffer}
  <Sheet onclose={declineReadOffer}>
    <div data-testid="bulk-read-import-offer">
      <h2>Read your unread pages?</h2>
      <p class="muted">Svastha can work through your unread pages one at a time.</p>
      <div class="offer-actions">
        <button
          type="button"
          class="primary"
          onclick={() => {
            showReadOffer = false
            showBulkRead = true
          }}
          data-testid="bulk-read-import-start"
        >
          Read pages
        </button>
        <button type="button" onclick={declineReadOffer} data-testid="bulk-read-import-decline">Not now</button>
      </div>
    </div>
  </Sheet>
{/if}

{#if showBulkRead}
  <BulkReadSheet pages={unreadPages} onclose={closeBulkRead} />
{/if}


<style>
  .head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  .offer-actions {
    display: flex;
    gap: var(--space-2);
  }


  .hint {
    font-size: var(--text-sm);
  }

  .head h1 {
    font-size: var(--text-xl);
  }

  .dot {
    flex: none;
    width: 9px;
    height: 9px;
    border-radius: 50%;
  }

  .intro {
    margin: var(--space-2) 0 var(--space-4);
    font-size: var(--text-sm);
  }

  .stack {
    padding-bottom: 96px;
  }

  .when {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }

  .when input {
    width: auto;
    flex: 1;
  }

  .action-bar {
    position: fixed;
    left: var(--rail-inset);
    right: 0;
    bottom: 0;
    background: var(--surface);
    border-top: 1px solid var(--border);
  }

  .action-bar-inner {
    max-width: 40rem;
    margin: 0 auto;
    display: flex;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4) calc(var(--space-3) + env(safe-area-inset-bottom));
  }

  .action-bar-inner .primary {
    flex: 1;
  }
</style>
