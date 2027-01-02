<script lang="ts">
  import type { ConceptPriority, Target } from '../lib/curation'
  import type { StoredEvent } from '../lib/events'
  import { measureTile, watchedMeasures } from '../lib/today'
  import MeasureTile from './MeasureTile.svelte'

  // What the owner pinned leads a live link, as it leads their own Today.
  let {
    events,
    priority,
    targets,
  }: { events: StoredEvent[]; priority: Map<string, ConceptPriority>; targets: Map<string, Target> } = $props()

  const tiles = $derived(
    watchedMeasures(events, new Set(), priority)
      .map((key) => measureTile(key, events, { targets }))
      .filter((t) => t !== null),
  )
</script>

{#if tiles.length > 0}
  <section data-testid="share-watched">
    <h2>Watched measures</h2>
    <ul>
      {#each tiles as t (t.key)}<li><MeasureTile tile={t} /></li>{/each}
    </ul>
    {#if tiles.some((t) => t.target)}
      <p class="muted">Targets are the patient's own, set in the app. They are not lab reference ranges.</p>
    {/if}
  </section>
{/if}

<style>
  section {
    margin-bottom: var(--space-5);
  }

  h2 {
    font-size: var(--text-lg);
    margin: 0 0 var(--space-2);
  }

  ul {
    display: grid;
    gap: var(--space-3);
    list-style: none;
    margin: 0;
    padding: 0;
  }

  @media screen and (min-width: 720px) {
    ul {
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 17rem), 1fr));
    }
  }

  p {
    font-size: var(--text-sm);
  }
</style>
