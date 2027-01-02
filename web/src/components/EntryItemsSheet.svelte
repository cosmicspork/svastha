<script lang="ts">
  import { CATEGORY_META } from '../lib/category'
  import { formatDay, formatTime, dayKey } from '../lib/time'
  import type { EntryPart, TimelineEntry } from '../lib/timeline'
  import Sheet from './Sheet.svelte'
  import TagEditor from './TagEditor.svelte'

  // Tag, rename or hide one item of a timeline row, leaving the row grouped.
  let {
    entry,
    tagsByEvent,
    onclose,
    onTagsChanged,
    onToggleHidden,
    onRename,
  }: {
    entry: TimelineEntry
    tagsByEvent: Map<string, string[]>
    onclose: () => void
    onTagsChanged: (eventId: string, tags: string[]) => void
    onToggleHidden: (eventIds: string[], hidden: boolean) => Promise<void>
    /** An empty name goes back to what was recorded. */
    onRename: (eventId: string, name: string) => Promise<void>
  } = $props()

  const grouped = $derived(entry.parts.length > 1)
  const meta = $derived(CATEGORY_META[entry.category])
  const time = $derived(formatTime(entry.effective_at))

  /** The one item whose editor is open, by its first event id. */
  let editing = $state<{ id: string; what: 'tags' | 'name' } | null>(null)
  let name = $state('')

  function toggle(part: EntryPart, what: 'tags' | 'name'): void {
    const id = part.eventIds[0]
    if (editing?.id === id && editing.what === what) {
      editing = null
      return
    }
    name = part.recordedAs ? part.named : ''
    editing = { id, what }
  }

  async function saveName(id: string, next: string): Promise<void> {
    await onRename(id, next)
    editing = null
  }
</script>

<Sheet {onclose}>
  <div class="items-sheet" data-testid="entry-items-sheet">
    <h2>{grouped ? `${entry.parts.length} items logged together` : 'Change this entry'}</h2>
    <p class="muted when">
      {formatDay(dayKey(entry.effective_at))}{#if time}, {time}{/if}.
      {#if grouped}Change one item without ungrouping the entry.{/if}
    </p>

    <ul>
      {#each entry.parts as part (part.eventIds[0])}
        {@const id = part.eventIds[0]}
        <li data-testid="entry-item">
          <p class="what" class:muted={part.hidden}>
            <span class={meta.hueClass} aria-hidden="true">{meta.glyph}</span>
            <span class="label">{part.label}</span>
            {#if part.value}<span class="value data">{part.value}</span>{/if}
            {#each tagsByEvent.get(id) ?? [] as tag (tag)}<span class="tag">#{tag}</span>{/each}
          </p>
          {#if part.recordedAs}
            <p class="muted recorded" data-testid="entry-item-recorded">Recorded as {part.recordedAs}</p>
          {/if}

          {#if part.hidden}
            <div class="btns">
              <span class="muted">Hidden</span>
              <button type="button" onclick={() => onToggleHidden(part.eventIds, false)} data-testid="entry-item-unhide">
                Show
              </button>
            </div>
          {:else}
            <div class="btns">
              <button
                type="button"
                aria-expanded={editing?.id === id && editing.what === 'tags'}
                onclick={() => toggle(part, 'tags')}
                data-testid="entry-item-tag"
              >
                Tag
              </button>
              {#if part.renamable}
                <button
                  type="button"
                  aria-expanded={editing?.id === id && editing.what === 'name'}
                  onclick={() => toggle(part, 'name')}
                  data-testid="entry-item-rename"
                >
                  Rename
                </button>
              {/if}
              <button type="button" onclick={() => onToggleHidden(part.eventIds, true)} data-testid="entry-item-hide">
                Hide
              </button>
            </div>
            {#if editing?.id === id && editing.what === 'tags'}
              <TagEditor eventId={id} onChange={(next) => onTagsChanged(id, next)} />
            {:else if editing?.id === id}
              <form
                onsubmit={(e) => {
                  e.preventDefault()
                  void saveName(id, name)
                }}
              >
                <label>
                  Your name for it
                  <input
                    bind:value={name}
                    autocomplete="off"
                    placeholder={part.recordedAs ?? part.named}
                    data-testid="entry-item-name"
                  />
                </label>
                <p class="muted recorded">Only this entry changes. Leave it blank to go back to what was recorded.</p>
                <button type="submit" class="tonal" data-testid="entry-item-name-save">Save name</button>
              </form>
            {/if}
          {/if}
        </li>
      {/each}
    </ul>

    <button type="button" class="primary" onclick={onclose} data-testid="entry-items-done">Done</button>
  </div>
</Sheet>

<style>
  .items-sheet {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }

  h2 {
    margin: 0;
    font-family: var(--font-display);
    font-size: var(--text-lg);
  }

  p {
    margin: 0;
  }

  .when,
  .recorded {
    font-size: var(--text-sm);
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  li {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-3) 0;
    border-top: 1px solid var(--border);
  }

  .what {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--space-2);
  }

  .label,
  .value {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .value {
    word-break: normal;
  }

  .tag {
    font-size: var(--text-xs);
    color: var(--action);
    background: var(--action-muted);
    border-radius: 999px;
    padding: 0 var(--space-2);
  }

  .btns {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }

  form,
  label {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: var(--space-2);
  }

  form button {
    align-self: flex-start;
  }
</style>
