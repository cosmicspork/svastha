<script lang="ts">
  import { petalPlan, type NavItem, type Side } from '../bloom'
  import { ICONS, type IconName } from '../icons'
  import { applyTheme, type ThemePref } from '../theme'
  import { Bloom, Icon, Rail } from '../svelte'

  let side = $state<Side>('right')
  let theme = $state<ThemePref>('system')
  let current = $state('today')

  const all: NavItem[] = [
    { key: 'today', label: 'Today', href: '#today', icon: 'today' },
    { key: 'log', label: 'Log', href: '#log', icon: 'log', primary: true },
    { key: 'meds', label: 'Medications', href: '#meds', icon: 'meds' },
    { key: 'symptoms', label: 'Symptoms', href: '#symptoms', icon: 'symptoms' },
    { key: 'timeline', label: 'Timeline', href: '#timeline', icon: 'timeline' },
    { key: 'search', label: 'Search', href: '#search', icon: 'search' },
    { key: 'summary', label: 'Summary', href: '#summary', icon: 'summary' },
    { key: 'docs', label: 'Documents', href: '#docs', icon: 'docs' },
    { key: 'patterns', label: 'Patterns', href: '#patterns', icon: 'patterns' },
    { key: 'share', label: 'Sharing', href: '#share', icon: 'share' },
    { key: 'inbox', label: 'Suggestions', href: '#inbox', icon: 'inbox', dot: true },
  ]
  const settings: NavItem = { key: 'settings', label: 'Settings', href: '#settings', icon: 'settings' }
  const more: NavItem = { key: 'more', label: 'More', href: '#more', icon: 'dots', more: true, dot: true }
  const mark = <T extends NavItem>(items: T[]) => items.map((i) => ({ ...i, current: i.key === current }))
  const go = (item: NavItem) => (current = item.key)
</script>

<div class="app">
  <Rail
    items={mark(all)}
    fixed={mark([settings])}
    home={{ href: '#today', label: 'Svastha, go to Today' }}
    onselect={go}
  />
  <main>
    <h1>Shared UI</h1>
    <p>Open: <strong data-testid="current">{current}</strong></p>
    <div class="seg" role="group" aria-label="Theme">
      {#each ['system', 'light', 'dark'] as const as pref (pref)}
        <button type="button" aria-pressed={theme === pref} onclick={() => applyTheme((theme = pref))}>{pref}</button>
      {/each}
    </div>
    <div class="seg" role="group" aria-label="Thumb side">
      {#each ['left', 'right'] as const as s (s)}
        <button type="button" aria-pressed={side === s} onclick={() => (side = s)}>{s}</button>
      {/each}
    </div>
    <h2>Icons</h2>
    <ul>
      {#each Object.keys(ICONS) as IconName[] as name (name)}
        <li><Icon {name} />{name}</li>
      {/each}
    </ul>
  </main>
  <Bloom items={petalPlan(mark(all), more)} {side} dot onselect={go} />
</div>

<style>
  .app {
    display: flex;
  }
  main {
    flex: 1;
    min-width: 0;
    padding: var(--space-4) var(--space-4) 120px;
  }
  .seg {
    max-width: var(--read);
    margin-bottom: var(--space-3);
  }
  ul {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(110px, 1fr));
    gap: var(--space-3);
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-sm);
  }
</style>
