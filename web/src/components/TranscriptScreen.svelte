<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte'
  import { attachmentBytes } from '../lib/attachments'
  import { saveTranscript, transcribeWithVision } from '../lib/handwriting'
  import {
    endpointHost,
    hasImageConsent,
    loadConfig,
    recordImageConsent,
    type InferenceConfig,
  } from '../lib/inference'
  import { proposeFromTranscript, type ReadResult } from '../lib/read-page'
  import { line_is_unread } from '../lib/svastha'
  import type { AttachmentRef } from '../lib/timeline'
  import type { Transcript, TranscriptMethod } from '../lib/transcripts'
  import ImageConsentSheet from './ImageConsentSheet.svelte'

  // One page beside its text: asking the owner's vision model for it, checking
  // it, and reading it back later. Drawn over the document viewer, which stays
  // where it was underneath.

  /** What the screen opens on: the vision model's reading, lines to correct (or
   * none, to type them in), or a transcript saved before. */
  export type TranscriptStart =
    | { kind: 'vision' }
    | { kind: 'lines'; lines: string[]; method: TranscriptMethod }
    | { kind: 'saved'; transcript: Transcript }

  let {
    page,
    caption,
    effectiveAt,
    start,
    onsaved,
    onproposals,
    onclose,
  }: {
    page: AttachmentRef
    caption: string
    effectiveAt: string
    start: TranscriptStart
    onsaved: () => void | Promise<void>
    onproposals: () => void
    onclose: () => void
  } = $props()

  type Phase = 'starting' | 'consent' | 'reading' | 'failed' | 'review' | 'saved' | 'view'
  let phase = $state<Phase>('starting')
  let config = $state<InferenceConfig | null>(null)
  let lines = $state<string[]>([])
  let method = $state<TranscriptMethod>('typed')
  let model = $state<string | undefined>()
  let error = $state('')
  let saving = $state(false)
  let found = $state<ReadResult | null>(null)
  /** Why no entries were looked for, or why looking failed. */
  let foundNote = $state('')

  let imageUrl = $state('')
  let panel = $state<HTMLDivElement>()
  let closed = false
  const previouslyFocused = document.activeElement as HTMLElement | null

  const host = $derived(endpointHost(config?.endpoint ?? ''))
  const unread = $derived(lines.flatMap((line, i) => (line_is_unread(line) ? [i + 1] : [])))
  const saveLabel = $derived(
    unread.length === 0
      ? 'Save transcript'
      : unread.length === 1
        ? `Save transcript, leave line ${unread[0]} unread`
        : `Save transcript, leave ${unread.length} lines unread`,
  )
  const empty = $derived(lines.every((line) => line.trim() === ''))
  const readBy = $derived(
    method === 'vision'
      ? `Read by ${model ?? 'your vision model'}`
      : method === 'ocr'
        ? 'Read on this device'
        : 'Typed in by you',
  )

  onMount(async () => {
    panel?.focus()
    config = await loadConfig()
    const bytes = await attachmentBytes(page.sha256)
    if (bytes && !closed) imageUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type: page.mime }))
    await untrack(begin)
  })

  onDestroy(() => {
    closed = true
    if (imageUrl) URL.revokeObjectURL(imageUrl)
    previouslyFocused?.focus?.()
  })

  async function begin(): Promise<void> {
    if (start.kind === 'vision') {
      if (config && !(await hasImageConsent(config.endpoint))) phase = 'consent'
      else await read()
      return
    }
    if (start.kind === 'saved') {
      ;({ lines, method, model } = start.transcript)
      phase = 'view'
      return
    }
    lines = start.lines.length > 0 ? [...start.lines] : ['']
    method = start.method
    phase = 'review'
  }

  async function allowAndRead(): Promise<void> {
    if (!config) return
    await recordImageConsent(config.endpoint)
    await read()
  }

  async function read(): Promise<void> {
    phase = 'reading'
    error = ''
    try {
      const bytes = await attachmentBytes(page.sha256)
      if (!bytes) throw new Error("This page isn't available on this device yet.")
      const reading = await transcribeWithVision(bytes, page.mime)
      lines = reading.lines
      model = reading.model
      method = 'vision'
      phase = 'review'
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not read this page.'
      phase = 'failed'
    }
  }

  function typeItIn(): void {
    lines = ['']
    method = 'typed'
    model = undefined
    phase = 'review'
  }

  async function save(): Promise<void> {
    saving = true
    error = ''
    try {
      lines = await saveTranscript({
        sha256: page.sha256,
        effectiveAt,
        lines: $state.snapshot(lines),
        method,
        model,
      })
      await onsaved()
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not save the transcript.'
      saving = false
      return
    }
    // Saved from here on, whatever happens to the entries.
    found = null
    foundNote = ''
    if (!config?.model) {
      foundNote = 'No model is set up to look for entries in it.'
    } else {
      try {
        found = await proposeFromTranscript(page.sha256, $state.snapshot(lines), method)
        await onsaved()
      } catch (err) {
        foundNote = `Looking for entries in it failed. ${err instanceof Error ? err.message : ''}`.trim()
      }
    }
    saving = false
    phase = 'saved'
  }

  function onKeydown(e: KeyboardEvent): void {
    // Not while there are corrections to lose, and not from under the sheet,
    // which closes itself.
    if (e.key === 'Escape' && (phase === 'view' || phase === 'saved' || phase === 'failed')) onclose()
  }
</script>

<svelte:window onkeydown={onKeydown} />

{#snippet unreadMark()}<span class="unread">can't read</span>{/snippet}

<div
  class="screen"
  role="dialog"
  aria-modal="true"
  aria-labelledby="transcript-title"
  tabindex="-1"
  bind:this={panel}
  data-testid="transcript-screen"
  data-phase={phase}
>
  <div class="inner">
    {#if phase === 'review'}
      <h1 id="transcript-title">Check the transcript</h1>
      <p class="muted">Compare each line with the page. Correct anything that is wrong before you save it.</p>
    {:else if phase === 'saved'}
      <h1 id="transcript-title">Transcript saved</h1>
    {:else}
      <h1 id="transcript-title">{phase === 'view' ? 'Transcript' : 'Read this page'}</h1>
      <p class="muted">{caption}</p>
    {/if}

    <div class="split">
      <div class="page">
        {#if imageUrl}
          <img src={imageUrl} alt={`The page: ${caption}`} />
        {/if}
      </div>

      <div class="side">
        {#if phase === 'reading'}
          <p role="status" data-testid="transcript-reading">
            Sent to {host}. Waiting for its reading, which can take a minute or two.
          </p>
          <button type="button" class="ghost" onclick={onclose}>Stop waiting</button>
        {:else if phase === 'failed'}
          <p class="error" role="alert" data-testid="transcript-error">{error}</p>
          <div class="actions">
            <button type="button" class="primary" onclick={read}>Try again</button>
            <button type="button" onclick={typeItIn}>Type it in myself</button>
            <button type="button" class="ghost" onclick={onclose}>Close</button>
          </div>
        {:else if phase === 'review'}
          <ol class="lines">
            {#each lines as line, i (i)}
              {@const bad = line_is_unread(line)}
              <li>
                <span class="number" aria-hidden="true">{i + 1}</span>
                <div class="grow">
                  <textarea
                    rows="1"
                    class:bad
                    aria-label={`Line ${i + 1}`}
                    aria-describedby={bad ? `unread-${i}` : undefined}
                    bind:value={lines[i]}
                    disabled={saving}
                    data-testid="transcript-line"
                  ></textarea>
                  {#if bad}
                    <p class="help" id={`unread-${i}`} data-testid="transcript-unread">
                      Part of this line could not be read. Type what the page says in place of
                      {@render unreadMark()}, or leave it. Nothing is made from a line while it has one.
                    </p>
                  {/if}
                </div>
              </li>
            {/each}
          </ol>
          <button
            type="button"
            class="ghost"
            onclick={() => (lines = [...lines, ''])}
            disabled={saving}
            data-testid="transcript-add-line"
          >
            Add a line
          </button>
          <p class="muted small">
            {readBy}{#if method === 'vision' && start.kind === 'vision'}{' '}at {host}{/if}. Entries are
            only suggested from the lines you save, and each must quote its line.
          </p>
          {#if error}
            <p class="error" role="alert" data-testid="transcript-error">{error}</p>
          {/if}
          <div class="actions">
            <button
              type="button"
              class="primary"
              onclick={save}
              disabled={saving || empty}
              data-testid="transcript-save"
            >
              {saving ? 'Saving…' : saveLabel}
            </button>
            <button type="button" class="ghost" onclick={onclose} disabled={saving} data-testid="transcript-discard">
              Discard
            </button>
          </div>
        {:else if phase === 'saved'}
          <p role="status"><strong>Search finds this page now.</strong> The transcript is kept with the document.</p>
          <p data-testid="transcript-found">
            {#if found && found.proposed > 0}
              {found.proposed === 1 ? '1 entry was' : `${found.proposed} entries were`} found in it. Nothing
              joins your record until you approve it.
            {:else if found && found.dropped > 0}
              The model suggested entries, but none passed the app's checks against the transcript.
            {:else if found}
              No entries were found in it.
            {:else}
              {foundNote}
            {/if}
          </p>
          {#if unread.length > 0}
            <p class="muted small">
              {unread.length === 1 ? `Line ${unread[0]} has` : `${unread.length} lines have`} a part that
              can't be read, so nothing was made from {unread.length === 1 ? 'it' : 'them'}.
            </p>
          {/if}
          <div class="actions">
            {#if found && found.proposed > 0}
              <button type="button" class="primary" onclick={onproposals} data-testid="transcript-proposals">
                Review proposals
              </button>
            {/if}
            <button type="button" onclick={onclose} data-testid="transcript-close">Back to the document</button>
          </div>
        {:else if phase === 'view'}
          <ol class="lines" data-testid="transcript-view">
            {#each lines as line, i (i)}
              {@const parts = line.split("[can't read]")}
              <li>
                <span class="number" aria-hidden="true">{i + 1}</span>
                <span class="grow">
                  {#each parts as part, j (j)}{#if j > 0}{@render unreadMark()}{/if}{part}{/each}
                </span>
              </li>
            {/each}
          </ol>
          <p class="muted small">{readBy}{method === 'typed' ? '' : ' and checked by you'}. Search finds this text.</p>
          <div class="actions">
            <button type="button" onclick={() => (phase = 'review')} data-testid="transcript-edit">Correct it</button>
            <button type="button" class="ghost" onclick={onclose} data-testid="transcript-close">
              Back to the document
            </button>
          </div>
        {/if}
      </div>
    </div>
  </div>

  {#if phase === 'consent' && config}
    <ImageConsentSheet {config} acceptLabel="Allow and send this page" onaccept={allowAndRead} {onclose} />
  {/if}
</div>

<style>
  /* Above the document viewer (200). */
  .screen {
    position: fixed;
    inset: 0;
    z-index: 210;
    overflow-y: auto;
    background: var(--bg);
    color: var(--text);
    outline: none;
  }

  .inner {
    max-width: 72rem;
    margin: 0 auto;
    padding: calc(var(--space-5) + env(safe-area-inset-top)) var(--space-4)
      calc(var(--space-6) + env(safe-area-inset-bottom));
  }

  h1 {
    margin: 0 0 var(--space-1);
  }

  .split {
    display: grid;
    gap: var(--space-4);
    margin-top: var(--space-4);
  }

  /* On a phone the page stays in view above the lines being checked. */
  .page {
    position: sticky;
    top: 0;
    z-index: 1;
    max-height: 38dvh;
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }

  img {
    display: block;
    width: 100%;
  }

  @media (min-width: 720px) {
    .split {
      grid-template-columns: 1fr 1fr;
      align-items: start;
    }

    .page {
      top: var(--space-4);
      max-height: calc(100dvh - var(--space-6));
    }
  }

  .lines {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .lines li {
    display: flex;
    gap: var(--space-2);
    padding: var(--space-2) 0;
    border-bottom: 1px solid var(--border);
  }

  .number {
    flex: none;
    width: 1.75rem;
    font: 400 var(--text-sm) / 1.7 var(--font-data);
    color: var(--muted);
  }

  .lines li:has(textarea) .number {
    line-height: 44px;
  }

  .grow {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  textarea {
    display: block;
    width: 100%;
    min-height: 44px;
    padding-block: 10px;
    line-height: 1.4;
    resize: none;
    field-sizing: content;
  }

  textarea.bad {
    border-color: var(--flare);
    background: var(--flare-muted);
  }

  .help {
    margin: var(--space-1) 0 0;
    font-size: var(--text-sm);
    color: var(--flare-ink);
  }

  .unread {
    padding: 0 4px;
    border-radius: 3px;
    background: var(--flare-muted);
    color: var(--flare-ink);
    font-weight: 700;
    white-space: nowrap;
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
