<script lang="ts" generics="T extends NavItem">
  // The navigation from 720px: a compact rail of icons over short labels, then
  // from 1100px a wide one with the labels beside them. Below 720px the Bloom
  // takes over and this draws nothing.
  import type { NavItem } from '../bloom'
  import Icon from './Icon.svelte'
  import Mark from './Mark.svelte'

  let {
    items,
    fixed = [],
    home,
    onselect,
    onhome,
  }: {
    items: T[]
    /** Kept at the foot, apart from the rest: Settings. */
    fixed?: T[]
    /** Where the mark at the top goes. */
    home: { href: string; label: string }
    /** Called with the item chosen, in place of following its link. Required for
     * an item with no `href`, which does nothing otherwise. */
    onselect?: (item: T) => void
    /** Called for the mark at the top, in place of following `home.href`. */
    onhome?: () => void
  } = $props()

  function follow(e: MouseEvent, go: (() => void) | undefined) {
    // Left to the browser: a new tab or window.
    if (!go || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    go()
  }
</script>

{#snippet entry(item: T)}
  <svelte:element
    this={item.href ? 'a' : 'button'}
    type={item.href ? undefined : 'button'}
    role={item.href ? 'link' : 'button'}
    aria-haspopup={item.href ? undefined : 'dialog'}
    class={['item', { primary: item.primary }]}
    href={item.href}
    aria-label={item.dot ? `${item.label}, something is waiting for you` : undefined}
    aria-current={item.current ? 'page' : undefined}
    onclick={(e: MouseEvent) => follow(e, onselect && (() => onselect(item)))}
  >
    <span class="icon"><Icon name={item.icon} />{#if item.dot}<i class="dot"></i>{/if}</span>
    <span>{item.label}</span>
  </svelte:element>
{/snippet}

<nav class="rail" aria-label="Main">
  <a class="brand" href={home.href} aria-label={home.label} onclick={(e) => follow(e, onhome)}>
    <span class="mark"><Mark small /></span>
    <span class="name">Svastha</span>
  </a>
  {#each items as item (item.key)}{@render entry(item)}{/each}
  {#if fixed.length}
    <div class="foot">
      {#each fixed as item (item.key)}{@render entry(item)}{/each}
    </div>
  {/if}
</nav>

<style>
  .rail {
    display: none;
  }
  @media screen and (min-width: 720px) {
    .rail {
      position: sticky;
      top: 0;
      align-self: flex-start;
      flex: none;
      display: flex;
      flex-direction: column;
      gap: 2px;
      width: var(--rail-compact);
      height: 100vh;
      height: 100dvh;
      padding: var(--space-3) var(--space-2);
      overflow-y: auto;
      background: var(--surface);
      border-right: 1px solid var(--border);
    }
  }
  .brand {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    height: 44px;
    margin-bottom: var(--space-2);
    color: var(--action);
    text-decoration: none;
  }
  .mark {
    width: 32px;
    height: 32px;
  }
  .name {
    display: none;
    font: 400 var(--text-xl) var(--font-display);
    color: var(--text);
  }
  .item {
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    min-height: 56px;
    min-width: 0;
    padding: 6px 2px;
    border: 0;
    background: none;
    font-family: inherit;
    border-radius: var(--radius-lg);
    color: var(--muted);
    text-decoration: none;
    font-size: var(--text-xs);
    line-height: 1.2;
    text-align: center;
  }
  .item:hover {
    background: var(--action-muted);
    color: var(--text);
  }
  .item[aria-current='page'] {
    background: var(--action-muted);
    color: var(--text);
    font-weight: 700;
    box-shadow: inset 3px 0 0 var(--action);
  }
  .item.primary {
    margin: var(--space-1) 0 var(--space-2);
    background: var(--action);
    color: var(--on-action);
  }
  .item.primary:hover {
    filter: brightness(1.08);
  }
  .icon {
    position: relative;
  }
  .dot {
    position: absolute;
    top: -3px;
    right: -5px;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--flare);
    box-shadow: 0 0 0 2px var(--surface);
  }
  .foot {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin-top: auto;
    padding-top: var(--space-2);
    border-top: 1px solid var(--border);
  }
  @media (min-width: 1100px) {
    .rail {
      width: var(--rail-wide);
      padding: var(--space-4) var(--space-3);
    }
    .brand {
      justify-content: flex-start;
      padding-left: var(--space-2);
    }
    .name {
      display: inline;
    }
    .item {
      flex-direction: row;
      justify-content: flex-start;
      gap: var(--space-3);
      min-height: 44px;
      padding: 0 var(--space-3);
      font-size: var(--text-base);
      text-align: left;
    }
  }
</style>
