<script lang="ts">
  import { onMount } from 'svelte'
  import { dictionaryStatus, loadDictionaryIndex } from '../lib/dictionary'
  import { fingerprint } from '../lib/exchange'
  import { pullMailbox, withdrawSuggestion } from '../lib/mailbox'
  import { navigate } from '../lib/router.svelte'
  import { getShare, type Share } from '../lib/shared'
  import { suggestionsChanged } from '../lib/suggestions'
  import { isWaiting, viewSuggestions, type SuggestionView } from '../lib/suggestions-view'
  import SuggestionRow from '../components/SuggestionRow.svelte'

  // What you suggested for someone else's record, and what they decided.
  let { ed }: { ed: string } = $props()

  let share = $state.raw<Share | undefined>()
  let views = $state.raw<SuggestionView[]>([])
  let loaded = $state(false)
  let dictionary = $state.raw<Map<string, string>>(new Map())
  let busy = $state('')
  let error = $state('')

  const name = $derived(share ? share.label || fingerprint(share.ownerEd) : '')
  const waiting = $derived(views.filter(isWaiting))
  const decided = $derived(views.filter((v) => !isWaiting(v)))

  $effect(() => {
    void $suggestionsChanged
    void load(ed)
  })
  $effect(() => {
    void $dictionaryStatus.version
    void loadDictionaryIndex().then((d) => (dictionary = d))
  })
  // An answer may have come since the last sync.
  onMount(() => void pullMailbox().catch(() => {}))

  async function load(of: string): Promise<void> {
    share = await getShare(of)
    views = share ? await viewSuggestions(share) : []
    loaded = true
  }

  async function withdraw(v: SuggestionView): Promise<void> {
    if (!share) return
    busy = v.suggestion.id
    error = ''
    try {
      await withdrawSuggestion(v.suggestion, share.ownerX)
    } catch {
      error = 'Could not reach the relay. Nothing was withdrawn.'
    } finally {
      busy = ''
    }
  }
</script>

{#snippet message(v: SuggestionView, canWithdraw: boolean)}
  <li>
    <div class="entries">
      {#each v.entries as { events, outcome } (events[0].id)}
        <SuggestionRow {events} {outcome} {name} {dictionary} />
      {/each}
    </div>
    {#if canWithdraw}
      <button type="button" disabled={busy !== ''} onclick={() => withdraw(v)} data-testid="suggestion-withdraw">
        {busy === v.suggestion.id ? 'Withdrawing…' : 'Withdraw'}
      </button>
    {/if}
  </li>
{/snippet}

{#if loaded && !share}
  <h1>Not shared</h1>
  <p class="muted" data-testid="person-not-shared">No longer shared with you.</p>
  <button onclick={() => navigate('#/')}>Back to my record</button>
{:else if loaded}
  <h1>Your suggestions</h1>
  <p class="muted">Entries you suggested for {name} from this device.</p>
  {#if error}<p class="error" role="alert">{error}</p>{/if}

  {#if views.length === 0}
    <p data-testid="suggestions-none">None yet.</p>
  {/if}
  {#if waiting.length > 0}
    <section data-testid="suggestions-waiting">
      <h2>Waiting for {name}</h2>
      <ul>
        {#each waiting as v (v.suggestion.id)}{@render message(v, true)}{/each}
      </ul>
    </section>
  {/if}
  {#if decided.length > 0}
    <section data-testid="suggestions-decided">
      <h2>Decided</h2>
      <ul>
        {#each decided as v (v.suggestion.id)}{@render message(v, false)}{/each}
      </ul>
    </section>
  {/if}
{/if}

<style>
  section {
    margin-top: var(--space-5);
  }

  h2 {
    margin: 0;
    font-size: var(--text-base);
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  li {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) 0;
  }

  li + li {
    border-top: 1px solid var(--border);
  }

  .entries {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
  }

  li button {
    flex: none;
  }
</style>
