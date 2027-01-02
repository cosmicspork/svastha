<script lang="ts">
  import { Icon } from '@svastha/ui/svelte'
  import { CATEGORIES, CATEGORY_META, type Category } from '../lib/category'
  import { categoriesText, offeredRoles, ROLES, withList, type Access, type Role } from '../lib/roles'

  // Role and categories for one person, with what they come to in plain words
  // beside them, so nobody confirms a role without having read what it allows.
  let {
    name,
    role = $bindable(),
    categories = $bindable(),
    current,
    coWrites,
  }: {
    name: string
    role: Role
    categories: Category[]
    /** What they have now, when this changes an existing grant. */
    current?: Access
    /** Whether their relay can hold a co-manager; undefined until it has said. */
    coWrites?: boolean
  } = $props()

  // One they already have stays on the list, whatever the relay says.
  const offered = $derived(offeredRoles(!!coWrites || current?.role === 'co_manager'))

  const ordinary = CATEGORIES.filter((c) => !CATEGORY_META[c].sensitive)
  const sensitive = CATEGORIES.filter((c) => CATEGORY_META[c].sensitive)
  const label = (c: Category) => CATEGORY_META[c].label

  function toggle(c: Category): void {
    categories = CATEGORIES.filter((x) => (x === c ? !categories.includes(c) : categories.includes(x)))
  }

  const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)
  const reads = $derived.by(() => {
    if (categories.length === 0) return 'nothing yet: choose a category'
    const text = categoriesText(categories)
    return /^(All|Everything)/.test(text) ? lower(text) : text
  })
  const unseen = $derived(CATEGORIES.filter((c) => !categories.includes(c)))
</script>

<div class="cols">
  <div>
    <h2 id="role-heading">What can {name} do?</h2>
    <div class="roles" role="radiogroup" aria-labelledby="role-heading">
      {#each offered as r (r)}
        <label class:on={role === r} data-testid="role-{r}">
          <input type="radio" name="role" value={r} bind:group={role} />
          <span>
            <b>{ROLES[r].label}{#if current?.role === r}<span class="tag">Now</span>{/if}</b>
            <span class="muted small">{ROLES[r].summary}</span>
          </span>
        </label>
      {/each}
      {#if coWrites === false && !offered.includes('co_manager')}
        <p class="muted small" data-testid="role-unsupported">
          Co-manager is not offered here. Your relay does not support it yet.
        </p>
      {/if}
      <p class="muted small">
        Holding a record for a child, or for a parent who can no longer decide, is not a role you give.
        <a href="#/records/add">Add a record you hold</a> instead.
      </p>
    </div>

    {#if role === 'co_manager'}
      <p class="warn" data-testid="role-co-note">
        <b>Co-manager entries land without your approval.</b> Each one is signed by {name} and shown as "logged by
        {name}". You can revoke at any time. Earlier entries stay, under their name.
      </p>
    {/if}

    <h2>In which categories?</h2>
    {#snippet chips(list: Category[], name: string)}
      <div class="chips" role="group" aria-label={name}>
        {#each list as c (c)}
          <button
            type="button"
            class="chip"
            aria-pressed={categories.includes(c)}
            onclick={() => toggle(c)}
            data-testid="role-cat-{c}"
          >
            {#if categories.includes(c)}<Icon name="check" />{:else if CATEGORY_META[c].sensitive}<Icon name="eyeoff" />{/if}
            {label(c)}
          </button>
        {/each}
      </div>
    {/snippet}
    {@render chips(ordinary, 'Categories')}
    <p class="muted small sensitive">Sensitive. Left out unless you name them.</p>
    {@render chips(sensitive, 'Sensitive categories')}
  </div>

  <div class="panel" data-testid="role-effect">
    <h3>{name} will be able to</h3>
    <ul>
      <li>
        <Icon name="check" />
        <span>Read {reads}</span>
      </li>
      {#each ROLES[role].can as line (line)}
        <li><Icon name="check" /><span>{line}</span></li>
      {/each}
      {#each ROLES[role].cannot as line (line)}
        <li class="no"><Icon name="x" /><span>Not: {lower(line)}</span></li>
      {/each}
      {#if unseen.length > 0}
        <li class="no"><Icon name="eyeoff" /><span>Not: see {withList(unseen.map(label))}</span></li>
      {/if}
    </ul>
    <p class="muted small" data-testid="role-limit">
      Their app keeps to these categories, in this version or later. Your record has one key, so encryption alone does
      not hold them to it. Share only with someone you trust with that.
    </p>
  </div>
</div>

<style>
  .cols {
    display: grid;
    gap: var(--space-5);
    align-items: start;
    margin: var(--space-4) 0;
  }

  @media (min-width: 720px) {
    .cols {
      grid-template-columns: 1fr 1fr;
    }
  }

  h2 {
    font-size: var(--text-lg);
    margin: 0 0 var(--space-2);
  }

  .roles {
    display: grid;
    gap: var(--space-2);
    margin-bottom: var(--space-5);
  }

  .roles label {
    display: flex;
    gap: var(--space-3);
    padding: var(--space-3);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-lg);
    background: var(--surface);
    cursor: pointer;
  }

  .roles label.on {
    border-color: var(--action);
    box-shadow: inset 0 0 0 1px var(--action);
    background: var(--action-muted);
  }

  .roles input {
    flex: none;
    width: 20px;
    min-height: 0;
    height: 20px;
    margin: 2px 0 0;
    accent-color: var(--action);
  }

  .roles b,
  .roles .small {
    display: block;
  }

  .tag {
    margin-left: var(--space-2);
    padding: 1px 8px;
    border-radius: var(--radius-full);
    background: var(--border);
    font-size: var(--text-sm);
    font-weight: 400;
  }

  .small {
    font-size: var(--text-sm);
  }

  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border-color: var(--border-strong);
    border-radius: var(--radius-full);
    font-size: var(--text-sm);
    --icon-size: 16px;
  }

  .chip[aria-pressed='true'] {
    background: var(--action-muted);
    border-color: var(--action);
    box-shadow: inset 0 0 0 1px var(--action);
    font-weight: 700;
  }

  .warn {
    margin: 0 0 var(--space-5);
    padding: var(--space-3);
    border-radius: var(--radius-lg);
    background: var(--flare-muted);
    font-size: var(--text-sm);
    overflow-wrap: anywhere;
  }

  .roles p {
    margin: 0;
  }

  .sensitive {
    margin: var(--space-3) 0 var(--space-2);
  }

  .panel {
    padding: var(--space-4);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
  }

  h3 {
    margin: 0;
    font-size: var(--text-base);
  }

  ul {
    list-style: none;
    margin: var(--space-2) 0 var(--space-3);
    padding: 0;
    --icon-size: 16px;
  }

  li {
    display: flex;
    gap: var(--space-2);
    padding: 3px 0;
  }

  li :global(svg) {
    flex: none;
    margin-top: 4px;
    color: var(--action-ink);
  }

  li.no,
  li.no :global(svg) {
    color: var(--muted);
  }

  .panel p {
    margin: 0;
  }
</style>
