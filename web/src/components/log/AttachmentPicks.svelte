<script lang="ts">
  import { onDestroy } from 'svelte'
  import { downscaleToJpeg, MAX_ATTACHMENT_BYTES, type PendingAttachment } from '../../lib/attachments'

  // The "photo or PDF" pickers and the tiles of what was picked. Nothing is
  // stored here: the form that owns `items` stores them when it saves.
  let {
    items = $bindable([]),
    processing = $bindable(false),
    error = $bindable(''),
    testid,
  }: {
    items: PendingAttachment[]
    processing: boolean
    error: string
    testid: string
  } = $props()

  async function onFilesPicked(e: Event) {
    const input = e.currentTarget as HTMLInputElement
    const files = Array.from(input.files ?? [])
    // Clear the input so re-picking the same file fires change again.
    input.value = ''
    if (files.length === 0) return

    processing = true
    error = ''
    try {
      for (const file of files) {
        try {
          const bytes = await downscaleToJpeg(file)
          const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/jpeg' }))
          items = [...items, { bytes, url, mime: 'image/jpeg', name: file.name }]
        } catch {
          error = 'Could not read one of the photos — try again or pick another.'
        }
      }
    } finally {
      processing = false
    }
  }

  async function onPdfsPicked(e: Event) {
    const input = e.currentTarget as HTMLInputElement
    const files = Array.from(input.files ?? [])
    input.value = ''
    if (files.length === 0) return

    processing = true
    error = ''
    try {
      for (const file of files) {
        // Hard-reject at pick time: an oversize attachment can't be stored, and
        // silently dropping it at save (or letting it exceed the relay's blob
        // cap and never sync) would be invisible data loss. Skip it, keep the
        // rest. PDFs are stored raw — no downscale — so file.size is the bytes.
        if (file.size > MAX_ATTACHMENT_BYTES) {
          error =
            'That PDF is over 11 MB — too large to attach. Export a smaller version and try again.'
          continue
        }
        try {
          const bytes = new Uint8Array(await file.arrayBuffer())
          const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }))
          items = [...items, { bytes, url, mime: 'application/pdf', name: file.name }]
        } catch {
          error = 'Could not read one of the files — try again or pick another.'
        }
      }
    } finally {
      processing = false
    }
  }

  /** Human-readable byte size for a pending PDF tile (e.g. "1.8 MB"). */
  function formatSize(bytes: number): string {
    const mb = bytes / (1024 * 1024)
    if (mb >= 1) return `${mb.toFixed(1)} MB`
    return `${Math.max(1, Math.round(bytes / 1024))} KB`
  }

  function removeItem(index: number) {
    const [removed] = items.splice(index, 1)
    if (removed) URL.revokeObjectURL(removed.url)
    items = [...items]
  }

  onDestroy(() => {
    for (const p of items) URL.revokeObjectURL(p.url)
  })
</script>

<label class="pick" data-testid="{testid}-pick">
  <input
    type="file"
    accept="image/*"
    multiple
    onchange={onFilesPicked}
    data-testid="{testid}-file"
  />
  <span class="pick-face">
    <span class="pick-glyph" aria-hidden="true">📷</span>
    <span>{items.length === 0 ? 'Take or choose photos' : 'Add more photos'}</span>
  </span>
</label>

<label class="pick compact" data-testid="{testid}-pick-pdf">
  <input
    type="file"
    accept="application/pdf"
    multiple
    onchange={onPdfsPicked}
    data-testid="{testid}-file-pdf"
  />
  <span class="pick-face">
    <span class="pick-glyph" aria-hidden="true">📄</span>
    <span>Add a PDF</span>
  </span>
</label>

{#if processing}
  <p class="muted" data-testid="{testid}-processing">Processing…</p>
{/if}

{#if items.length > 0}
  <div class="thumbs" data-testid="{testid}-thumbs">
    {#each items as photo, i (photo.url)}
      <div class="thumb">
        {#if photo.mime === 'application/pdf'}
          <div class="pdf-tile" data-testid="{testid}-thumb-pdf">
            <span class="pdf-glyph" aria-hidden="true">📄</span>
            <span class="pdf-name">{photo.name}</span>
            <span class="pdf-size">{formatSize(photo.bytes.length)}</span>
          </div>
        {:else}
          <img src={photo.url} alt={`Page ${i + 1}`} />
        {/if}
        <button
          type="button"
          class="remove"
          aria-label={`Remove item ${i + 1}`}
          onclick={() => removeItem(i)}
          data-testid="{testid}-remove"
        >
          ×
        </button>
        <span class="page-num">{i + 1}</span>
      </div>
    {/each}
  </div>
{/if}

<style>
  /* The file input is the whole tap target; the visible face is styled, the
     input itself is visually hidden but still covers the label for a11y. */
  .pick {
    display: block;
    cursor: pointer;
  }

  .pick input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
    pointer-events: none;
  }

  .pick-face {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    min-height: 88px;
    border: 1px dashed var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
    color: var(--text);
  }

  .pick:hover .pick-face,
  .pick:focus-within .pick-face {
    border-color: var(--action);
    color: var(--action);
  }

  .pick-glyph {
    font-size: var(--text-xl);
  }

  .pick.compact {
    margin-top: var(--space-2);
  }

  .pick.compact .pick-face {
    min-height: 48px;
    font-size: var(--text-sm);
  }

  .pdf-tile {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--space-1);
    width: 100%;
    height: 100%;
    padding: var(--space-1);
    background: var(--surface);
    text-align: center;
  }

  .pdf-glyph {
    font-size: var(--text-lg);
  }

  .pdf-name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-data);
    font-size: var(--text-xs);
    color: var(--text);
  }

  .pdf-size {
    font-family: var(--font-data);
    font-size: var(--text-xs);
    color: var(--muted);
  }

  .thumbs {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-3);
  }

  .thumb {
    position: relative;
    width: 96px;
    height: 96px;
    border-radius: var(--radius-md);
    overflow: hidden;
    border: 1px solid var(--border);
  }

  .thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .remove {
    position: absolute;
    top: 2px;
    right: 2px;
    width: 24px;
    height: 24px;
    min-width: 24px;
    min-height: 24px;
    padding: 0;
    border-radius: 50%;
    border: none;
    background: var(--scrim);
    color: #fff;
    font-size: 16px;
    line-height: 1;
    display: grid;
    place-items: center;
  }

  .page-num {
    position: absolute;
    bottom: 2px;
    left: 4px;
    font-size: var(--text-xs);
    font-family: var(--font-data);
    color: #fff;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.7);
  }
</style>
