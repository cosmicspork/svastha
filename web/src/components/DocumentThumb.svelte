<script lang="ts">
  import { onDestroy } from 'svelte'
  import { Icon } from '@svastha/ui/svelte'
  import { attachmentBytes } from '../lib/attachments'
  import type { AttachmentRef } from '../lib/timeline'

  // The first photographed page, or an icon for a PDF or a page this device does
  // not hold. Loaded only once it is near the screen: these are full-size photos.
  let { pages, large = false }: { pages: AttachmentRef[]; large?: boolean } = $props()

  const photo = $derived(pages.find((p) => p.mime.startsWith('image/')))
  let url = $state('')
  let gone = false

  async function load(): Promise<void> {
    const page = photo
    const bytes = page && (await attachmentBytes(page.sha256))
    if (bytes && !gone) url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: page.mime }))
  }

  function whenNear(node: HTMLElement) {
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        observer.disconnect()
        void load()
      },
      { rootMargin: '200px' },
    )
    observer.observe(node)
    return { destroy: () => observer.disconnect() }
  }

  onDestroy(() => {
    gone = true
    if (url) URL.revokeObjectURL(url)
  })
</script>

<span class="thumb" class:large use:whenNear aria-hidden="true">
  {#if url}<img src={url} alt="" />{:else}<Icon name={photo ? 'image' : 'docs'} />{/if}
</span>

<style>
  .thumb {
    flex: none;
    display: grid;
    place-items: center;
    width: 44px;
    height: 56px;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--muted);
  }

  .thumb.large {
    width: 100%;
    height: 16rem;
  }

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: top;
  }

  .large img {
    object-fit: contain;
  }
</style>
