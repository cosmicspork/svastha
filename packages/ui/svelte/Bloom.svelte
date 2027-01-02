<script lang="ts" generics="T extends NavItem">
  // The phone's navigation: one round mark in the thumb corner. Pressing it
  // fans the items out on a 90° arc; slide toward one and let go. A quick tap
  // leaves the fan open, where the petals are ordinary links. The geometry, the
  // hit test and the release rules are bloom.ts's.
  //
  // From 720px the Rail takes over and this draws nothing.
  import {
    aimAngle,
    bloomHit,
    bloomRadius,
    bloomRelease,
    CANCEL_RADIUS,
    MARK,
    petalPosition,
    type NavItem,
    type Side,
  } from '../bloom'
  import Icon from './Icon.svelte'
  import Mark from './Mark.svelte'

  let {
    items,
    side = 'right',
    dot = false,
    onselect,
    open = $bindable(false),
  }: {
    items: T[]
    side?: Side
    /** Something is waiting for the person: the mark carries the amber dot too. */
    dot?: boolean
    /** Called with the item chosen, in place of following its link. Required for
     * an item with no `href`, which does nothing otherwise. */
    onselect?: (item: T) => void
    open?: boolean
  } = $props()

  let width = $state(typeof window === 'undefined' ? 390 : window.innerWidth)
  let selected = $state(-1)
  let held = $state(false)
  let pointer: { id: number; t0: number; left: boolean; wasOpen: boolean } | null = null
  let mark: HTMLButtonElement | undefined = $state()

  const radius = $derived(bloomRadius(width))
  const plan = $derived(
    items.map((item, i) => ({ item, ...petalPosition(i, items.length, radius, side) })),
  )
  const aim = $derived(aimAngle(selected, items.length, side))

  function close() {
    open = false
    selected = -1
  }

  function choose(item: T) {
    close()
    // The petal pressed is inert once the fan closes, which would drop focus to
    // the page's start. A sheet the choice opens also hands focus back to here.
    mark?.focus({ preventScroll: true })
    if (onselect) onselect(item)
    else if (item.href) location.assign(item.href)
  }

  function select(i: number) {
    if (i === selected) return
    selected = i
    // A tick under the thumb on the phones that offer it.
    if (i >= 0) navigator.vibrate?.(8)
  }

  function offset(e: PointerEvent): { dx: number; dy: number } {
    const box = mark!.getBoundingClientRect()
    return { dx: e.clientX - (box.left + box.width / 2), dy: e.clientY - (box.top + box.height / 2) }
  }

  function down(e: PointerEvent) {
    // One finger steers; a right or middle click does nothing.
    if (pointer || e.button !== 0) return
    e.preventDefault()
    mark!.setPointerCapture(e.pointerId)
    pointer = { id: e.pointerId, t0: performance.now(), left: false, wasOpen: open }
    held = true
    open = true
  }

  function move(e: PointerEvent) {
    if (!pointer || e.pointerId !== pointer.id) return
    const { dx, dy } = offset(e)
    if (Math.hypot(dx, dy) >= CANCEL_RADIUS) pointer.left = true
    select(bloomHit(dx, dy, items.length, side))
  }

  function up(e: PointerEvent, cancelled: boolean) {
    if (!pointer || e.pointerId !== pointer.id) return
    const p = pointer
    pointer = null
    held = false
    const what = bloomRelease({
      selected,
      pressMs: performance.now() - p.t0,
      leftCircle: p.left,
      wasOpen: p.wasOpen,
      cancelled,
    })
    if (what === 'navigate') choose(items[selected])
    else if (what === 'open') selected = -1
    else close()
  }

  // A keyboard or screen reader activation arrives as a click with no pointer
  // behind it; a real press has already been handled above.
  function click(e: MouseEvent) {
    if (e.detail !== 0) return
    open = !open
    selected = -1
  }

  function key(e: KeyboardEvent) {
    if (e.key !== 'Escape' || !open) return
    close()
    mark?.focus()
  }

  function follow(e: MouseEvent, item: T) {
    // Left to the browser: a new tab or window.
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    choose(item)
  }
</script>

<svelte:window bind:innerWidth={width} onkeydown={key} />

<nav
  class={['bloom', { open, held, left: side === 'left' }]}
  aria-label="Main"
  style="--mark: {MARK.size}px; --mark-side: {MARK.offsetSide}px; --mark-bottom: {MARK.offsetBottom}px"
>
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions (Escape closes it too) -->
  <div class="scrim" onclick={close}></div>
  <p class="hint" aria-hidden="true">
    {#if selected >= 0}
      Let go to open {items[selected].label}. Slide back to the mark to cancel.
    {:else}
      Tap a destination, or next time hold the mark and slide.
    {/if}
  </p>
  <div class="origin">
    <button
      bind:this={mark}
      class="mark"
      type="button"
      aria-label={dot ? 'Navigate, something is waiting for you' : 'Navigate'}
      aria-expanded={open}
      onpointerdown={down}
      onpointermove={move}
      onpointerup={(e) => up(e, false)}
      onpointercancel={(e) => up(e, true)}
      oncontextmenu={(e) => e.preventDefault()}
      onclick={click}
    >
      <span class="fiddlehead"><Mark small /></span>
      <i class={['aim', { on: selected >= 0 }]} style="transform: rotate({aim}deg)"></i>
      {#if dot}<i class="dot"></i>{/if}
    </button>
    {#each plan as p, i (p.item.key)}
      <span
        class={['label', { sel: selected === i }]}
        style="--lx: {p.label.x}px; --ly: {p.label.y}px; --d: {i * 22 + 40}ms"
        aria-hidden="true">{p.item.label}</span
      >
      <svelte:element
        this={p.item.href ? 'a' : 'button'}
        type={p.item.href ? undefined : 'button'}
        role={p.item.href ? 'link' : 'button'}
        aria-haspopup={p.item.href ? undefined : 'dialog'}
        class={[
          'petal',
          { sel: selected === i, here: p.item.current, more: p.item.more, primary: p.item.primary },
        ]}
        href={p.item.href}
        aria-label={p.item.dot ? `${p.item.label}, something is waiting for you` : p.item.label}
        aria-current={p.item.current ? 'page' : undefined}
        inert={!open}
        style="--tx: {p.petal.x}px; --ty: {p.petal.y}px; --d: {i * 22}ms"
        onclick={(e: MouseEvent) => follow(e, p.item)}
        ><Icon name={p.item.icon} />{#if p.item.dot}<i class="dot"></i>{/if}</svelte:element
      >
    {/each}
  </div>
</nav>

<style>
  .bloom {
    position: fixed;
    inset: 0;
    z-index: 30;
    pointer-events: none;
  }
  @media (min-width: 720px) {
    .bloom {
      display: none;
    }
  }
  @media print {
    .bloom {
      display: none;
    }
  }
  .scrim {
    position: absolute;
    inset: 0;
    background: color-mix(in srgb, var(--bg) 92%, transparent);
    opacity: 0;
    transition: opacity var(--duration-base);
  }
  .open .scrim {
    opacity: 1;
    pointer-events: auto;
  }
  .hint {
    position: absolute;
    inset: calc(18px + env(safe-area-inset-top, 0px)) var(--space-4) auto;
    margin: 0;
    text-align: center;
    font-size: var(--text-sm);
    opacity: 0;
  }
  .open .hint {
    opacity: 1;
  }
  /* Everything hangs off a zero-size origin at the mark's centre. */
  .origin {
    position: absolute;
    width: 0;
    height: 0;
    right: calc(var(--mark-side) + var(--mark) / 2);
    bottom: calc(var(--mark-bottom) + var(--mark) / 2 + env(safe-area-inset-bottom, 0px));
  }
  .left .origin {
    right: auto;
    left: calc(var(--mark-side) + var(--mark) / 2);
  }
  .mark {
    position: absolute;
    left: calc(var(--mark) / -2);
    top: calc(var(--mark) / -2);
    width: var(--mark);
    height: var(--mark);
    border-radius: 50%;
    border: 0;
    padding: 0;
    background: var(--action);
    color: var(--on-action);
    box-shadow: var(--shadow-2);
    pointer-events: auto;
    display: grid;
    place-items: center;
    /* The press belongs to the fan: no scroll, selection or long-press menu. */
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
    transition: transform var(--duration-base);
  }
  .held .mark {
    transform: scale(0.94);
  }
  .fiddlehead {
    width: 48px;
    height: 48px;
    pointer-events: none;
  }
  /* Held: a ring opens around the mark, and one bead on it leans toward the
     petal under the thumb. The fiddlehead itself never turns. */
  .mark::after {
    content: '';
    position: absolute;
    inset: -7px;
    border-radius: 50%;
    border: 2px solid var(--action);
    opacity: 0;
    transform: scale(0.8);
    transition:
      opacity var(--duration-fast),
      transform var(--duration-fast);
    pointer-events: none;
  }
  .held .mark::after {
    opacity: 1;
    transform: scale(1);
  }
  .aim {
    position: absolute;
    inset: -7px;
    opacity: 0;
    pointer-events: none;
    transition:
      opacity var(--duration-fast),
      transform var(--duration-fast) ease-out;
  }
  .aim::before {
    content: '';
    position: absolute;
    left: 50%;
    top: -5px;
    width: 12px;
    height: 12px;
    margin-left: -6px;
    border-radius: 50%;
    background: var(--action);
    box-shadow: 0 0 0 2px var(--bg);
  }
  .held .aim.on {
    opacity: 1;
  }
  .dot {
    position: absolute;
    border-radius: 50%;
    background: var(--flare);
  }
  .mark .dot {
    top: 1px;
    right: 1px;
    width: 12px;
    height: 12px;
    box-shadow: 0 0 0 2px var(--bg);
  }
  .petal .dot {
    top: 2px;
    right: 2px;
    width: 8px;
    height: 8px;
  }
  .petal {
    position: absolute;
    left: -24px;
    top: -24px;
    width: 48px;
    height: 48px;
    min-width: 0;
    min-height: 0;
    padding: 0;
    border-radius: 50%;
    border: 1px solid var(--border-strong);
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--shadow-1);
    display: grid;
    place-items: center;
    text-decoration: none;
    opacity: 0;
    transform: translate(0, 0) scale(0.4);
    transition:
      transform var(--duration-base) cubic-bezier(0.2, 0.9, 0.3, 1.15),
      opacity var(--duration-fast),
      background 80ms,
      color 80ms;
    transition-delay: var(--d, 0ms);
  }
  .open .petal {
    opacity: 1;
    pointer-events: auto;
    transform: translate(var(--tx), var(--ty)) scale(1);
  }
  .petal.primary {
    background: var(--action-muted);
    border-color: var(--action);
  }
  .petal.here {
    border: 2px solid var(--action);
  }
  .petal.more {
    border-style: dashed;
  }
  .open .petal.sel,
  .open:not(.held) .petal:hover {
    transform: translate(var(--tx), var(--ty)) scale(1.22);
    transition-delay: 0ms;
    z-index: 1;
    background: var(--action);
    color: var(--on-action);
    border-color: var(--action);
  }
  .label {
    position: absolute;
    left: 0;
    top: 0;
    padding: 2px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-full);
    background: var(--surface);
    font-size: var(--text-sm);
    white-space: nowrap;
    opacity: 0;
    transform: translate(-50%, -50%);
    transition:
      opacity var(--duration-fast),
      transform var(--duration-base);
    transition-delay: var(--d, 0ms);
  }
  .open .label {
    opacity: 1;
    transform: translate(-50%, -50%) translate(var(--lx), var(--ly));
  }
  .open .label.sel {
    background: var(--action);
    border-color: var(--action);
    color: var(--on-action);
    font-weight: 700;
    transition-delay: 0ms;
  }
</style>
