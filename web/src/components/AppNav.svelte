<script lang="ts">
  import { onMount } from 'svelte'
  import { Bloom, Icon, Rail } from '@svastha/ui/svelte'
  import { BLOOM_PETALS, petalPlan, type NavItem } from '@svastha/ui/bloom'
  import { navigate, route } from '../lib/router.svelte'
  import { arrange, BACK_TO_OWN, destinationOf, personDestinations, SETTINGS, type Destination } from '../lib/nav'
  import { loadNavPrefs, navPrefs, navSide } from '../lib/navPrefs'
  import { suggestKinds } from '../lib/log-target'
  import { getShare, type Share } from '../lib/shared'
  import { pendingProposals } from '../lib/proposals'
  import Sheet from './Sheet.svelte'
  import LogSheet from './LogSheet.svelte'

  onMount(loadNavPrefs)

  let sheet = $state<'log' | 'more' | null>(null)

  // Whose record is open. Search keeps the person in the hash's query, which the
  // router drops; reading `params` re-runs this on every navigation.
  const person = $derived.by(() => {
    const { ed } = route.params
    if (route.path.startsWith('/person/')) return ed
    if (route.path !== '/search') return undefined
    return new URLSearchParams(window.location.hash.split('?')[1]).get('person') ?? undefined
  })
  const here = $derived(destinationOf(route.path))
  // Read again on each screen, since a pull can change what the owner allows.
  let share = $state.raw<Share | undefined>()
  $effect(() => {
    void route.params
    if (!person) share = undefined
    else void getShare(person).then((s) => (share = s))
  })
  const suggests = $derived(suggestKinds(share).length > 0)
  const shown = $derived(person ? personDestinations(person, suggests) : arrange($navPrefs).shown)
  const foot = $derived(person ? [BACK_TO_OWN, SETTINGS] : [SETTINGS])
  const waiting = $derived(!person && $pendingProposals.length > 0)

  const item = (d: Destination): NavItem => ({
    key: d.key,
    label: d.label,
    icon: d.icon,
    href: d.href,
    current: d.key === here,
    dot: waiting && d.key === 'inbox',
    primary: d.key === 'log',
  })

  const items = $derived(shown.map(item))
  const more = $derived([...shown.slice(BLOOM_PETALS), ...foot])
  const petals = $derived(
    petalPlan(items, {
      key: 'more',
      label: 'More',
      icon: 'dots',
      more: true,
      dot: waiting && more.some((d) => d.key === 'inbox'),
    } satisfies NavItem),
  )

  // A form or a composer fills the bottom of these screens with its own bar,
  // and each has a way out in its header.
  const showMark = $derived(!['/log/:kind', '/person/:ed/log/:kind', '/search', '/import'].includes(route.path))

  // Hiding Suggestions is the owner's choice, and the mark's dot goes with it:
  // it would point at nothing. The bell still counts what is waiting.
  const dot = $derived(waiting && shown.some((d) => d.key === 'inbox'))

  function go(to: { key: string; href?: string }) {
    sheet = to.key === 'log' || to.key === 'more' ? to.key : null
    if (to.href) navigate(to.href)
  }

  function follow(e: MouseEvent, d: Destination) {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    go(d)
  }
</script>

<Rail
  {items}
  fixed={foot.map(item)}
  home={{ href: '#/', label: 'Svastha, go to Today' }}
  onselect={go}
  onhome={() => navigate('#/')}
/>
{#if showMark}
  <Bloom items={petals} side={$navSide} {dot} onselect={go} />
{/if}

{#if sheet === 'log'}
  <LogSheet {share} onclose={() => (sheet = null)} />
{:else if sheet === 'more'}
  <Sheet onclose={() => (sheet = null)}>
    <h2>More</h2>
    <ul data-testid="nav-more">
      {#each more as d (d.key)}
        <li>
          {#if d.href}
            <a href={d.href} aria-current={d.key === here ? 'page' : undefined} onclick={(e) => follow(e, d)}>
              {@render row(d)}
            </a>
          {:else}
            <button type="button" aria-haspopup="dialog" onclick={() => go(d)}>{@render row(d)}</button>
          {/if}
        </li>
      {/each}
    </ul>
    {#if !person}
      <button type="button" class="ghost arrange" onclick={() => go({ key: 'arrange', href: '#/settings/appearance' })}>
        Reorder or hide destinations
      </button>
    {/if}
  </Sheet>
{/if}

{#snippet row(d: Destination)}
  <Icon name={d.icon} />
  <span class="body">
    <span>{d.label}</span>
    <span class="hint">
      {#if d.key === 'inbox' && waiting}<span class="waiting">Something is waiting for you</span>{:else}{d.hint}{/if}
    </span>
  </span>
{/snippet}

<style>
  h2 {
    margin: 0 0 var(--space-2);
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  li + li {
    border-top: 1px solid var(--border);
  }

  li > * {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    min-height: 56px;
    padding: var(--space-2) 0;
    border: 0;
    border-radius: 0;
    background: none;
    color: var(--text);
    text-align: left;
    text-decoration: none;
  }

  [aria-current='page'] .body > :first-child {
    font-weight: 700;
  }

  .body {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .hint {
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .waiting {
    color: var(--flare-ink);
  }

  .arrange {
    padding-left: 0;
    margin-top: var(--space-3);
    color: var(--action);
  }
</style>
