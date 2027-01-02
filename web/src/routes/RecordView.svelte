<script lang="ts">
  import { onMount } from 'svelte'
  import { get } from '../lib/db'
  import { navigate } from '../lib/router.svelte'
  import { getShare, sharedEventsFor, standingAccess, type Share } from '../lib/shared'
  import { manages } from '../lib/roles'
  import { provideRecord } from '../lib/record'
  import type { StoredEvent } from '../lib/events'
  import { provideNamesOf } from '../lib/logged-by'
  import ShareScope from '../components/ShareScope.svelte'
  import Spine from '../components/Spine.svelte'
  import ClinicianSummary from '../components/ClinicianSummary.svelte'

  // One record view for your own vault and for a shared person's record. `ed`
  // set → that person's record (read-only, unless you co-manage it); absent →
  // your own (writable).
  // `view` comes from the route (/timeline vs /summary, /person/:ed/timeline vs
  // …/summary) rather than an in-page toggle, so own and shared records look and
  // behave identically — the dashboard's Timeline/Summary buttons pick which.
  let { ed, view }: { ed?: string; view: 'timeline' | 'summary' } = $props()

  // svelte-ignore state_referenced_locally
  provideNamesOf(ed)
  // svelte-ignore state_referenced_locally
  provideRecord(ed)

  let hue = $state<'a' | 'b'>('a')
  let share = $state<Share | undefined>(undefined)
  let events = $state<StoredEvent[]>([])
  let loaded = $state(false)
  const readonly = $derived(!share || !manages(standingAccess(share)))

  onMount(async () => {
    if (ed) {
      share = await getShare(ed)
      events = share ? await sharedEventsFor(ed) : []
    } else {
      const stored = await get<'a' | 'b'>('prefs', 'hue')
      if (stored) hue = stored
    }
    loaded = true
  })
</script>

{#if !ed}
  {#if view === 'timeline'}
    <h1>Timeline</h1>
    <Spine {hue} />
  {:else}
    <ClinicianSummary beside heading="Summary" timelineHref="#/timeline" />
  {/if}
{:else if loaded}
  {#if !share}
    <h1>Not shared</h1>
    <p class="muted" data-testid="person-not-shared">No longer shared with you.</p>
    <button onclick={() => navigate('#/')} data-testid="person-back">Back to my record</button>
  {:else}
    <h1 style:color={`var(--person-${share.hue})`}>{share.label}</h1>
    {#if share.stale}
      <p class="muted" data-testid="person-stale">No longer shared with you.</p>
    {/if}
    {#if view === 'timeline'}
      <Spine hue={share.hue} {events} {readonly} />
    {:else}
      <ClinicianSummary beside {events} {readonly} timelineHref={`#/person/${ed}/timeline`} />
    {/if}
    <ShareScope {share} />
  {/if}
{/if}
