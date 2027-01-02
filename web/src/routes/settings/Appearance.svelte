<script lang="ts">
  import { onMount, tick } from 'svelte'
  import { device, get, put } from '../../lib/db'
  import { loadTheme, setTheme, type ThemePref } from '../../lib/theme'
  import { CATEGORY_META } from '../../lib/category'
  import { LOG_KINDS } from '../../lib/log-kinds'
  import {
    applyStoredOrder,
    BLOOM_ORDER_ON_PREF,
    BLOOM_ORDER_PREF,
  } from '../../lib/bloom-order'
  import { byUse } from '../../lib/log-order'
  import { BLOOM_PETALS } from '@svastha/ui/bloom'
  import { Icon } from '@svastha/ui/svelte'
  import {
    ALWAYS_SHOWN,
    arrange,
    DEFAULT_NAV,
    moveDestination,
    setDestinationHidden,
    SETTINGS,
    type Destination,
  } from '../../lib/nav'
  import { loadNavPrefs, navPrefs, navSide, saveNavPrefs, saveNavSide } from '../../lib/navPrefs'

  let theme = $state<ThemePref>('system')
  onMount(async () => {
    theme = await loadTheme()
  })
  async function pickTheme(pref: ThemePref) {
    theme = pref
    await setTheme(pref)
  }

  let hue = $state<'a' | 'b'>('a')
  onMount(async () => {
    const stored = await get<'a' | 'b'>('prefs', 'hue')
    if (stored) hue = stored
  })
  async function setHue(value: 'a' | 'b') {
    hue = value
    await put('prefs', value, 'hue')
  }

  onMount(loadNavPrefs)
  const nav = $derived(arrange($navPrefs))
  const isDefaultNav = $derived($navPrefs.order.length === 0 && $navPrefs.hidden.length === 0)

  /** Keep focus beside the row that changed: the button just pressed may have
   * been disabled by the move, or have left with its row. */
  async function focusFirst(...testids: string[]) {
    await tick()
    for (const id of testids) {
      const button = document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
      if (button && !button.disabled) return button.focus()
    }
  }

  async function moveDest(d: Destination, delta: -1 | 1) {
    await saveNavPrefs(moveDestination($navPrefs, d.key, delta))
    const at = nav.shown.findIndex((x) => x.key === d.key)
    orderAnnouncement = `${d.label}, position ${at + 1} of ${nav.shown.length}, ${at < BLOOM_PETALS ? 'a petal' : 'under More'}`
    const [up, down] = [`nav-up-${d.key}`, `nav-down-${d.key}`]
    await (delta === -1 ? focusFirst(up, down) : focusFirst(down, up))
  }

  async function toggleDest(d: Destination, hide: boolean) {
    await saveNavPrefs(setDestinationHidden($navPrefs, d.key, hide))
    orderAnnouncement = `${d.label} ${hide ? 'hidden' : 'shown'}`
    await focusFirst(`nav-toggle-${d.key}`)
  }

  async function resetDests() {
    await saveNavPrefs(DEFAULT_NAV)
    orderAnnouncement = 'Default order restored'
  }

  // Two prefs (see bloom-order.ts): the saved manual order, and whether it's
  // in effect. Toggling back to Automatic keeps the saved order around, so a
  // hand-built arrangement survives a round-trip through Automatic.
  let customOrderOn = $state(false)
  let savedOrder = $state<string[] | null>(null)
  // Announced via the aria-live region below the list — the keyed {#each}
  // reorders silently otherwise.
  let orderAnnouncement = $state('')
  onMount(async () => {
    customOrderOn = (await device.get<boolean>('prefs', BLOOM_ORDER_ON_PREF)) === true
    savedOrder = (await device.get<string[]>('prefs', BLOOM_ORDER_PREF)) ?? null
  })

  const orderedKinds = $derived(
    customOrderOn && savedOrder ? applyStoredOrder(LOG_KINDS, savedOrder, (k) => k.kind) : [],
  )

  async function useAutomaticOrder() {
    customOrderOn = false
    await device.put('prefs', false, BLOOM_ORDER_ON_PREF)
  }

  async function useCustomOrder() {
    if (customOrderOn) return
    if (!savedOrder) {
      // First time: seed from today's automatic order, so Custom starts from
      // the order the owner already sees rather than the factory default.
      const seeded = (await byUse()).map((k) => k.kind)
      savedOrder = seeded
      await device.put('prefs', seeded, BLOOM_ORDER_PREF)
    }
    customOrderOn = true
    await device.put('prefs', true, BLOOM_ORDER_ON_PREF)
  }

  async function moveKind(kind: string, delta: -1 | 1) {
    const current = orderedKinds.map((k) => k.kind)
    const i = current.indexOf(kind)
    const j = i + delta
    if (i < 0 || j < 0 || j >= current.length) return
    ;[current[i], current[j]] = [current[j], current[i]]
    // `current` is a fresh plain array, not the $state proxy — IndexedDB's
    // structured-clone put can't serialize a reactivity proxy.
    savedOrder = current
    const label = LOG_KINDS.find((k) => k.kind === kind)?.label ?? kind
    orderAnnouncement = `${label}, position ${j + 1} of ${current.length}`
    await device.put('prefs', current, BLOOM_ORDER_PREF)
    // A move into first/last place disables the arrow that was just pressed,
    // which would drop keyboard focus to <body>; hand it to the row's other
    // arrow instead.
    await tick()
    if (delta === -1 && j === 0) {
      document.querySelector<HTMLButtonElement>(`[data-testid="bloom-down-${kind}"]`)?.focus()
    } else if (delta === 1 && j === current.length - 1) {
      document.querySelector<HTMLButtonElement>(`[data-testid="bloom-up-${kind}"]`)?.focus()
    }
  }
</script>

<h1>Appearance</h1>

<section class="stack">
  <div class="setrow">
    <span class="l">Theme</span>
    <div class="seg" style:width="13rem">
      <button
        aria-pressed={theme === 'light'}
        onclick={() => pickTheme('light')}
        data-testid="theme-light"
      >
        Light
      </button>
      <button
        aria-pressed={theme === 'dark'}
        onclick={() => pickTheme('dark')}
        data-testid="theme-dark"
      >
        Dark
      </button>
      <button
        aria-pressed={theme === 'system'}
        onclick={() => pickTheme('system')}
        data-testid="theme-system"
      >
        System
      </button>
    </div>
  </div>
  <div class="setrow">
    <span class="l">Timeline accent<small>Colors the spine of your own record</small></span>
    <div class="swatches">
      <button
        class="swatch"
        style:background="var(--person-a)"
        aria-pressed={hue === 'a'}
        onclick={() => setHue('a')}
        data-testid="hue-a"
        aria-label="Indigo"
      ></button>
      <button
        class="swatch"
        style:background="var(--person-b)"
        aria-pressed={hue === 'b'}
        onclick={() => setHue('b')}
        data-testid="hue-b"
        aria-label="Madder"
      ></button>
    </div>
  </div>
  <div class="setrow">
    <span class="l">Navigation mark<small>Which thumb opens navigation on a phone</small></span>
    <div class="seg" style:width="10rem">
      <button
        aria-pressed={$navSide === 'right'}
        onclick={() => saveNavSide('right')}
        data-testid="nav-side-right"
      >
        Right
      </button>
      <button
        aria-pressed={$navSide === 'left'}
        onclick={() => saveNavSide('left')}
        data-testid="nav-side-left"
      >
        Left
      </button>
    </div>
  </div>
</section>

<section data-testid="nav-destinations">
  <h2>Destinations</h2>
  <p class="muted order-hint">
    For this device only. On a phone the first {BLOOM_PETALS} are petals and the rest sit under More; on a
    wide screen they are all in the side rail.
  </p>
  <ul class="order-list">
    {#each nav.shown as d, i (d.key)}
      {#if i === 0}
        <li class="zone">Petals</li>
      {:else if i === BLOOM_PETALS}
        <li class="zone">Under More</li>
      {/if}
      <li class="order-row" data-testid="nav-shown-{d.key}">
        <span class="order-glyph"><Icon name={d.icon} /></span>
        <span class="order-label">{d.label}</span>
        <button
          class="order-move"
          onclick={() => moveDest(d, -1)}
          disabled={i === 0}
          aria-label="Move {d.label} up"
          data-testid="nav-up-{d.key}"><Icon name="up" /></button
        >
        <button
          class="order-move"
          onclick={() => moveDest(d, 1)}
          disabled={i === nav.shown.length - 1}
          aria-label="Move {d.label} down"
          data-testid="nav-down-{d.key}"><Icon name="dn" /></button
        >
        {#if d.key === ALWAYS_SHOWN}
          <span class="order-move fixed"><Icon name="lock" /><span class="visually-hidden">Always shown</span></span>
        {:else}
          <button
            class="order-move"
            onclick={() => toggleDest(d, true)}
            aria-label="Hide {d.label}"
            data-testid="nav-toggle-{d.key}"><Icon name="check" /></button
          >
        {/if}
      </li>
    {/each}
    <li class="order-row">
      <span class="order-glyph"><Icon name={SETTINGS.icon} /></span>
      <span class="order-label">{SETTINGS.label}<small>Always last</small></span>
      <span class="order-move fixed"><Icon name="lock" /></span>
    </li>
    {#if nav.hidden.length > 0}
      <li class="zone">Hidden</li>
      {#each nav.hidden as d (d.key)}
        <li class="order-row" data-testid="nav-hidden-{d.key}">
          <span class="order-glyph"><Icon name={d.icon} /></span>
          <span class="order-label muted">{d.label}</span>
          <button
            class="order-move"
            onclick={() => toggleDest(d, false)}
            aria-label="Show {d.label}"
            data-testid="nav-toggle-{d.key}"><Icon name="eyeoff" /></button
          >
        </li>
      {/each}
    {/if}
  </ul>
  {#if !isDefaultNav}
    <button class="ghost" onclick={resetDests} data-testid="nav-reset">Reset to the default order</button>
  {/if}
  <p class="visually-hidden" aria-live="polite">{orderAnnouncement}</p>
</section>

<section class="stack">
  <div class="setrow">
    <span class="l">Log sheet order<small>Automatic puts what you log most first</small></span>
    <div class="seg" style:width="12rem">
      <button
        aria-pressed={!customOrderOn}
        onclick={useAutomaticOrder}
        data-testid="bloom-order-auto"
      >
        Automatic
      </button>
      <button
        aria-pressed={customOrderOn}
        onclick={useCustomOrder}
        data-testid="bloom-order-custom"
      >
        Custom
      </button>
    </div>
  </div>
  {#if customOrderOn}
    <ul class="order-list" data-testid="bloom-order-list">
      {#each orderedKinds as k, i (k.kind)}
        <li class="order-row">
          <span class="order-glyph {CATEGORY_META[k.category].hueClass}" aria-hidden="true">
            {k.glyph ?? CATEGORY_META[k.category].glyph}
          </span>
          <span class="order-label">{k.label}</span>
          <button
            class="order-move"
            onclick={() => moveKind(k.kind, -1)}
            disabled={i === 0}
            aria-label="Move {k.label} up"
            data-testid="bloom-up-{k.kind}"
          >
            ↑
          </button>
          <button
            class="order-move"
            onclick={() => moveKind(k.kind, 1)}
            disabled={i === orderedKinds.length - 1}
            aria-label="Move {k.label} down"
            data-testid="bloom-down-{k.kind}"
          >
            ↓
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  section {
    margin-top: var(--space-6);
  }

  .setrow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    margin-bottom: var(--space-3);
  }

  .setrow .l {
    font-size: var(--text-sm);
  }

  .setrow .l small {
    display: block;
    color: var(--muted);
    font-size: var(--text-xs);
  }

  .swatches {
    display: flex;
    gap: var(--space-3);
  }

  .swatch {
    width: 44px;
    height: 44px;
    border-radius: 50%;
    border: 2px solid transparent;
    padding: 0;
  }

  .swatch[aria-pressed='true'] {
    border-color: var(--text);
  }

  .order-list {
    list-style: none;
    margin: 0;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }

  .order-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
  }

  .order-row + .order-row {
    border-top: 1px solid var(--border);
  }

  .order-glyph {
    display: grid;
    place-items: center;
    width: 1.6em;
    text-align: center;
  }

  .order-label {
    flex: 1;
    min-width: 0;
    font-size: var(--text-sm);
  }

  .order-label small {
    display: block;
    color: var(--muted);
    font-size: var(--text-xs);
  }

  .zone {
    padding: var(--space-3) var(--space-2) var(--space-1);
    color: var(--muted);
    font-size: var(--text-xs);
  }

  .order-move {
    flex: none;
    display: grid;
    place-items: center;
    min-width: 44px;
    min-height: 44px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--muted);
    font-size: var(--text-base);
  }

  .order-move:disabled {
    opacity: 0.3;
  }

  .order-move:hover:not(:disabled) {
    color: var(--text);
  }

  .order-hint {
    margin: var(--space-2) 0;
    font-size: var(--text-xs);
  }

  /* Same idiom as Data.svelte's hidden file input — present for assistive
     tech, invisible otherwise. */
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
  }
</style>
