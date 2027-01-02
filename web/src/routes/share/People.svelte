<script lang="ts">
  import { renameOpenRecord } from '../../lib/records'
  import { onMount } from 'svelte'
  import { get, put } from '../../lib/db'
  import { navigate } from '../../lib/router.svelte'
  import { session } from '../../lib/session.svelte'
  import { RelayClient, relayTakesCoWrites } from '../../lib/relay'
  import type { WasmKeyring } from '../../lib/svastha'
  import type { Category } from '../../lib/category'
  import { Icon } from '@svastha/ui/svelte'
  import {
    buildExchangeCode,
    parseExchangeCode,
    extractExchangeCode,
    exchangeLinkFor,
    codeQrSvg,
    fingerprint,
    ExchangeCodeError,
    type ExchangeCode,
  } from '../../lib/exchange'
  import { setPersonLabel } from '../../lib/curation'
  import { listShares, removeShare, type Share } from '../../lib/shared'
  import {
    enrollGrantee,
    changeRole,
    closeRole,
    getGrantMeta,
    removeGrantMeta,
    buildOutgoing,
    granteesToReKey,
    type OutgoingGrant,
  } from '../../lib/grants'
  import { categoriesText, DEFAULT_CATEGORIES, ownRoles, ROLES, withList, type Access, type Role } from '../../lib/roles'
  import { KeyringBlobKey, revokeAndRotate } from '../../lib/keyring'
  import { dropUncovered } from '../../lib/mailbox'
  import { settleOwn, takeIn } from '../../lib/sync'
  import { adoptRotatedKeyring } from '../../lib/vault'
  import Avatar from '../../components/Avatar.svelte'
  import QrScanner from '../../components/QrScanner.svelte'
  import RoleForm from '../../components/RoleForm.svelte'
  import Sheet from '../../components/Sheet.svelte'

  let relayUrl = $state('')
  let relay = $state<RelayClient | null>(null)
  let displayName = $state('')
  let coWrites = $state<boolean | undefined>()

  // --- the grant graph, both directions (single source of truth: grantMeta) ---
  let outgoing = $state<OutgoingGrant[]>([])
  let incoming = $state<Share[]>([])

  async function refresh(): Promise<void> {
    if (!relay) return
    const [grantees, meta, roles] = await Promise.all([relay.listGrants(), getGrantMeta(), ownRoles()])
    outgoing = buildOutgoing(grantees, meta, roles, session.identity?.ed25519_public_hex)
    incoming = await listShares()
    loaded = true
  }

  // One card per person, with each direction on its own line.
  interface Person {
    ed: string
    name: string
    hue: 'a' | 'b'
    out?: OutgoingGrant
    in?: Share
  }
  let loaded = $state(false)
  const people = $derived.by((): Person[] => {
    const byEd = new Map<string, Person>()
    for (const g of outgoing) byEd.set(g.ed, { ed: g.ed, name: g.label, hue: 'b', out: g })
    for (const s of incoming) {
      const known = byEd.get(s.ownerEd)
      byEd.set(s.ownerEd, { ed: s.ownerEd, name: known?.name || s.label, hue: s.hue, out: known?.out, in: s })
    }
    return [...byEd.values()].sort((a, b) => a.name.localeCompare(b.name) || a.ed.localeCompare(b.ed))
  })
  const nameOf = (p: { name: string; ed: string }) => p.name || fingerprint(p.ed)

  const myCode = $derived(
    session.identity
      ? buildExchangeCode(
          session.identity.ed25519_public_hex,
          session.identity.x25519_public_hex,
          displayName,
        )
      : '',
  )
  const myQrSvg = $derived(myCode ? codeQrSvg(exchangeLinkFor(window.location.origin, myCode)) : '')
  let copied = $state(false)

  async function saveDisplayName(): Promise<void> {
    await put('prefs', displayName, 'displayName')
    await renameOpenRecord(displayName.trim())
  }

  async function copyCode(): Promise<void> {
    await navigator.clipboard.writeText(myCode)
    copied = true
    setTimeout(() => (copied = false), 2000)
  }

  const myFingerprint = $derived(
    session.identity ? fingerprint(session.identity.ed25519_public_hex) : '',
  )

  let showScanner = $state(false)
  // A scanned QR lands on `#/share?code=…` which redirects here as
  // `#/share/people?code=…` (see Share.svelte). Read it once, then strip it so a
  // refresh doesn't re-show the confirm box.
  const incomingCode = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('code')
  if (incomingCode) {
    history.replaceState(null, '', `${window.location.pathname}${window.location.search}#/share/people`)
  }
  let adding = $state(!!incomingCode)
  let pasteInput = $state(incomingCode ?? '')
  let label = $state('')
  let expiry = $state('') // yyyy-mm-dd, empty = no expiry
  let enrollBusy = $state(false)
  let enrollError = $state('')
  let enrollDone = $state('')

  const parsed = $derived.by((): { code: ExchangeCode | null; error: string } => {
    if (!pasteInput.trim()) return { code: null, error: '' }
    try {
      return { code: parseExchangeCode(extractExchangeCode(pasteInput)), error: '' }
    } catch (err) {
      return {
        code: null,
        error: err instanceof ExchangeCodeError ? err.message : 'Could not read that code.',
      }
    }
  })

  function onScan(code: string): void {
    showScanner = false
    pasteInput = code
  }

  // --- the role step: a new person once their code reads, or an existing one ---
  let changing = $state<OutgoingGrant | null>(null)
  let role = $state<Role>('viewer')
  let categories = $state<Category[]>([...DEFAULT_CATEGORIES])
  const subject = $derived.by((): { ed: string; name: string; access?: Access } | null => {
    if (changing) return { ed: changing.ed, name: changing.label, access: changing.access }
    return parsed.code ? { ed: parsed.code.ed25519Hex, name: label.trim() || parsed.code.label } : null
  })
  const shown = $derived(subject ? nameOf(subject) : '')
  const unchanged = $derived(
    !!changing && changing.access.role === role && changing.access.categories?.join() === categories.join(),
  )
  const isSelf = $derived(subject?.ed === session.identity?.ed25519_public_hex)

  function change(g: OutgoingGrant): void {
    enrollDone = ''
    changing = g
    role = g.access.role
    // From before roles there is no list to start from, and nothing was named,
    // so the sensitive ones start off like they do for anyone new.
    categories = [...(g.access.categories ?? DEFAULT_CATEGORIES)]
  }

  function leave(): void {
    adding = false
    changing = null
    pasteInput = label = expiry = enrollError = ''
    role = 'viewer'
    categories = [...DEFAULT_CATEGORIES]
  }

  async function saveChange(): Promise<void> {
    if (!changing || !relay || !session.identity || !session.keyring) {
      enrollError = NOT_CONNECTED
      return
    }
    enrollBusy = true
    enrollError = ''
    try {
      const key = new KeyringBlobKey(session.keyring, session.identity)
      await changeRole({ relay, identity: session.identity, key, takeIn }, changing.ed, role, $state.snapshot(categories))
      await Promise.all([dropUncovered(), settleOwn()])
      if (changing.label) await setPersonLabel(changing.ed, changing.label).catch(() => {})
      enrollDone = `Saved. ${shown}'s app follows the next time it syncs.`
      leave()
      await refresh()
    } catch (err) {
      enrollError = failure(err)
    } finally {
      enrollBusy = false
    }
  }

  const NOT_CONNECTED = 'Still connecting to the relay. Try again in a moment.'
  const failure = (err: unknown) =>
    err instanceof Error && !(err instanceof TypeError) ? err.message : 'Could not reach the relay. Nothing was changed.'

  async function enroll(): Promise<void> {
    const code = parsed.code
    if (!code || !relay || !session.identity) return
    if (!session.keyring) {
      enrollError = NOT_CONNECTED
      return
    }
    enrollBusy = true
    enrollError = ''
    enrollDone = ''
    try {
      const expiresAt = expiry ? Math.floor(new Date(`${expiry}T23:59:59`).getTime() / 1000) : undefined
      await enrollGrantee({
        relay,
        identity: session.identity,
        key: new KeyringBlobKey(session.keyring, session.identity),
        keyring: session.keyring,
        ownerLabel: displayName,
        grantee: {
          ed: code.ed25519Hex,
          x25519: code.x25519Hex,
          label: label.trim() || code.label,
          role,
          categories: $state.snapshot(categories),
          expiresAt,
        },
      })
      // Not worth failing a share that has gone through.
      await setPersonLabel(code.ed25519Hex, label.trim() || code.label).catch(() => {})
      enrollDone = "Shared. They'll see an invite next time they sync."
      leave()
      await refresh()
    } catch (err) {
      enrollError = failure(err)
    } finally {
      enrollBusy = false
    }
  }

  let confirming = $state<{ revoke: OutgoingGrant | null } | null>(null)
  let rotateBusy = $state(false)
  let rotateError = $state('')

  async function doRotate(): Promise<void> {
    if (!confirming || !relay || !session.identity || !session.keyring) return
    const revoke = confirming.revoke
    rotateBusy = true
    rotateError = ''
    try {
      const meta = await getGrantMeta()
      if (revoke) {
        const key = new KeyringBlobKey(session.keyring, session.identity)
        await closeRole({ relay, identity: session.identity, key, takeIn }, revoke.ed)
        await Promise.all([dropUncovered(), settleOwn()])
      }
      const rotated = await revokeAndRotate({
        relay,
        identity: session.identity,
        keyring: session.keyring,
        grantees: granteesToReKey(meta, revoke ? revoke.ed : null),
        revoke: revoke ? revoke.ed : null,
      })
      adoptRotatedKeyring(rotated as unknown as WasmKeyring)
      if (revoke) await removeGrantMeta(revoke.ed)
      confirming = null
      leave()
      await refresh()
    } catch (err) {
      rotateError = err instanceof Error ? err.message : 'Rotation failed.'
    } finally {
      rotateBusy = false
    }
  }

  async function forget(ownerEd: string): Promise<void> {
    await removeShare(ownerEd)
    await refresh()
  }

  const expiryText = (g: OutgoingGrant) =>
    g.expiresAt ? `Ends ${new Date(g.expiresAt * 1000).toLocaleDateString()}` : ''

  /** Everyone else who gets the new key when one person is revoked. */
  const stillTrusted = $derived(
    withList(outgoing.filter((g) => g.ed !== confirming?.revoke?.ed && !g.legacy).map((g) => g.label || fingerprint(g.ed))),
  )

  onMount(async () => {
    displayName = (await get<string>('prefs', 'displayName')) ?? ''
    relayUrl = (await get<string>('prefs', 'relayUrl')) ?? ''
    if (relayUrl && session.identity) {
      relay = new RelayClient(relayUrl, session.identity)
      // Left unknown when it does not answer: the form then offers the other roles.
      void relayTakesCoWrites(relayUrl).then((yes) => (coWrites = yes), () => {})
      await refresh()
    }
  })
</script>

{#snippet who(person: { ed: string; name: string; hue?: 'a' | 'b' })}
  <div class="who">
    <Avatar name={person.name} hue={person.hue ?? 'b'} />
    <span class="grow">
      <b data-testid="enroll-label">{nameOf(person)}</b>
      <span class="data muted" data-testid="enroll-fingerprint">{fingerprint(person.ed)}</span>
    </span>
  </div>
{/snippet}

{#if subject && relayUrl}
  <button class="back" onclick={leave} data-testid="role-back"><Icon name="back" />Your people</button>
  <h1>{changing ? `What you share with ${shown}` : `Share with ${shown}`}</h1>
  {@render who(subject)}
  {#if !changing}
    <p class="muted">Check that these 16 characters match the ones on their screen before you share.</p>
    <div class="fields">
      <label class="field">
        A name for them (optional)
        <input bind:value={label} placeholder={parsed.code?.label} data-testid="enroll-name" />
      </label>
      <label class="field">
        Ends on (optional)
        <input type="date" bind:value={expiry} data-testid="enroll-expiry" />
      </label>
    </div>
  {/if}

  {#if isSelf}
    <p class="error" data-testid="enroll-self">This is your own code. Ask them for theirs.</p>
  {:else}
    {#if changing && changing.access.categories === null}
      <p class="muted" data-testid="role-before">
        You shared this before roles existed, so {shown} reads everything now, sensitive categories included.
      </p>
    {/if}
    <RoleForm name={shown} bind:role bind:categories current={subject.access} {coWrites} />
    <p class="muted small">
      This is only what you share with {shown}. What they share with you is their choice.
    </p>
    {#if enrollError}
      <p class="error" data-testid="enroll-error">{enrollError}</p>
    {/if}
    <div class="actions">
      <button class="ghost" onclick={leave}>Cancel</button>
      {#if changing}
        <button
          class="primary"
          disabled={enrollBusy || unchanged || categories.length === 0}
          onclick={saveChange}
          data-testid="role-save">Save changes</button
        >
      {:else}
        <button
          class="primary"
          disabled={enrollBusy || categories.length === 0}
          onclick={enroll}
          data-testid="enroll-submit">Share as {ROLES[role].label}</button
        >
      {/if}
    </div>
    {#if changing}
      <section class="panel">
        <h2>Stop sharing with {shown}</h2>
        <p class="muted small">Your record gets a new key. {shown} gets nothing new from that moment.</p>
        <button
          class="danger-outline"
          onclick={() => (confirming = { revoke: changing })}
          data-testid="grant-revoke-{changing.ed}">Revoke</button
        >
      </section>
    {/if}
  {/if}
{:else}
  <div class="head">
    <div>
      <h1>Your people</h1>
      <p class="muted">
        Each direction is separate. What you share with someone says nothing about what they share with you.
      </p>
    </div>
    {#if relayUrl}
      <button class="tonal" onclick={() => ((adding = true), (enrollDone = ''))} data-testid="add-someone">
        Add someone
      </button>
    {/if}
  </div>

  {#if !relayUrl}
    <p class="muted" data-testid="share-needs-relay">
      Sharing routes through a relay. <button
        class="link"
        onclick={() => navigate('#/settings/sync')}
        data-testid="go-connect-relay">Connect one in Settings</button
      > to get started.
    </p>
  {:else}
    {#if enrollDone}
      <p role="status" data-testid="enroll-done">{enrollDone}</p>
    {/if}
    {#if loaded && people.length === 0}
      <p data-testid="no-people">Nobody yet.</p>
      <p class="muted">
        Share your record with a partner, a relative or a caregiver, and choose what each of them can see and do.
      </p>
    {/if}
    <ul class="people">
      {#each people as p (p.ed)}
        <li data-testid="person-{p.ed}">
          <div class="who">
            <Avatar name={p.name} hue={p.hue} />
            <span class="grow"><b>{nameOf(p)}</b><span class="data muted">{fingerprint(p.ed)}</span></span>
          </div>
          {#if p.out?.kind === 'node'}
            <p class="note">
              The processing node is retired. This grant can still read your record until you revoke it. Revoke it here,
              then stop the node.
            </p>
          {/if}
          <div class="dir" data-testid={p.out ? `grant-${p.ed}` : undefined}>
            <Icon name="up" />
            <span class="grow">
              <span class="muted small">You share with {nameOf(p)}</span>
              {#if !p.out}
                <span class="muted">Nothing</span>
              {:else if !p.out.access.open}
                <b>Not finished revoking</b>
                <span class="muted small">Revoke again to replace your record's key.</span>
              {:else}
                <b>{ROLES[p.out.access.role].label}</b>
                <span class="muted small">{categoriesText(p.out.access.categories)}</span>
                {#if expiryText(p.out)}<span class="muted small">{expiryText(p.out)}</span>{/if}
                {#if !p.out.changeable && p.out.kind !== 'node'}
                  <span class="muted small">To change this, use the device you shared from.</span>
                {/if}
              {/if}
            </span>
            {#if p.out}
              {@const g = p.out}
              {#if g.changeable && g.access.open}
                <button onclick={() => change(g)} data-testid="grant-change-{p.ed}">Change</button>
              {:else}
                <button
                  class="danger-outline"
                  onclick={() => (confirming = { revoke: g })}
                  data-testid="grant-revoke-{p.ed}">Revoke</button
                >
              {/if}
            {/if}
          </div>
          <div class="dir" data-testid={p.in ? `incoming-${p.ed}` : undefined}>
            <Icon name="dn" />
            <span class="grow">
              <span class="muted small">{nameOf(p)} shares with you</span>
              {#if !p.in}
                <span class="muted">Nothing</span>
              {:else if p.in.stale}
                <span class="muted" data-testid="share-stale-{p.ed}">No longer shared</span>
              {:else}
                <b>{ROLES[p.in.access?.role ?? 'viewer'].label}</b>
                <span class="muted small">{categoriesText(p.in.access?.categories ?? null)}</span>
              {/if}
            </span>
            {#if p.in}
              <span class="row">
                <button class="ghost" onclick={() => forget(p.ed)} data-testid="forget-{p.ed}">Remove</button>
                <button class="tonal" onclick={() => navigate(`#/person/${p.ed}`)}>Open</button>
              </span>
            {/if}
          </div>
        </li>
      {/each}
    </ul>

    <section class="panel">
      <h2>Rotate your record's key</h2>
      <p class="muted small">
        Makes a new key and shares it again with everyone you still trust, without revoking anyone. For when a key may
        have been exposed.
      </p>
      <button onclick={() => (confirming = { revoke: null })} data-testid="rotate-now">Rotate now</button>
    </section>
  {/if}
{/if}

{#if adding && !subject && !showScanner}
  <Sheet onclose={leave}>
    <h2>Add someone</h2>
    <p class="muted">
      Show them your code, or scan theirs. Then compare the four groups of letters and numbers out loud.
    </p>
    <label class="field">
      Your name, as they will see it
      <input bind:value={displayName} onchange={saveDisplayName} data-testid="display-name" />
    </label>
    {#if myQrSvg}
      <!-- App-generated code, never user input: see exchange.ts's codeQrSvg doc comment. -->
      <!-- eslint-disable-next-line svelte/no-at-html-tags -->
      <div class="qr" data-testid="my-qr">{@html myQrSvg}</div>
    {/if}
    <p class="data" data-testid="my-fingerprint">{myFingerprint}</p>
    <details>
      <summary>Your code as text</summary>
      <p class="data" data-testid="my-code">{myCode}</p>
    </details>
    <div class="row">
      <button class="primary" onclick={() => (showScanner = true)} data-testid="enroll-scan">Scan their code</button>
      <button onclick={copyCode} data-testid="copy-code">{copied ? 'Copied' : 'Copy my code'}</button>
    </div>
    <label class="field">
      Or paste their code
      <textarea
        bind:value={pasteInput}
        rows="3"
        autocomplete="off"
        placeholder="svastha1:…"
        data-testid="enroll-paste"
      ></textarea>
    </label>
    {#if parsed.error}
      <p class="error" data-testid="enroll-parse-error">{parsed.error}</p>
    {/if}
  </Sheet>
{/if}

{#if confirming}
  {@const revoke = confirming.revoke}
  {@const name = revoke ? revoke.label || fingerprint(revoke.ed) : ''}
  <Sheet onclose={() => rotateBusy || (confirming = null)}>
    <div data-testid="rotate-confirm">
      <h2>{revoke ? `Stop sharing with ${name}?` : "Rotate your record's key?"}</h2>
      <ul class="effects">
        {#if revoke}<li><Icon name="check" /><span>{name} can no longer read anything new.</span></li>{/if}
        {#if revoke?.access.role === 'co_manager'}
          <li><Icon name="check" /><span>{name} can no longer log or edit here. What they logged stays, under their name.</span></li>
        {/if}
        <li>
          <Icon name="check" />
          <span>
            Your record gets a new key{stillTrusted ? `, shared again with ${stillTrusted}` : ''}. This needs a
            connection and takes a moment.
          </span>
        </li>
        <li class="muted" data-testid="revoke-caveat">
          <Icon name="x" />
          <span>It cannot take back what {revoke ? name : 'anyone'} has already seen or saved.</span>
        </li>
      </ul>
      {#if rotateError}
        <p class="error" data-testid="rotate-error">{rotateError}</p>
      {/if}
      <div class="actions">
        <button class="ghost" onclick={() => (confirming = null)} disabled={rotateBusy} data-testid="rotate-cancel">
          {revoke ? 'Keep sharing' : 'Cancel'}
        </button>
        <button
          class={revoke ? 'danger-outline' : 'primary'}
          onclick={doRotate}
          disabled={rotateBusy}
          data-testid="rotate-confirm-yes">{revoke ? 'Revoke and rotate key' : 'Rotate'}</button
        >
      </div>
    </div>
  </Sheet>
{/if}

{#if showScanner}
  <QrScanner onclose={() => (showScanner = false)} ondetect={onScan} />
{/if}

<style>
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0 var(--space-3);
    margin-bottom: var(--space-4);
  }

  .head > div {
    flex: 1 1 16rem;
  }

  h2 {
    font-size: var(--text-lg);
    margin: 0 0 var(--space-2);
  }

  .back {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    padding-left: 0;
    border: 0;
    background: none;
    color: var(--action-ink);
  }

  .who {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    margin-bottom: var(--space-3);
  }

  .grow {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .people {
    display: grid;
    gap: var(--space-4);
    align-items: start;
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .people > li,
  .panel {
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
    padding: var(--space-3) var(--space-4);
  }

  .panel {
    margin-top: var(--space-5);
    padding: var(--space-4);
  }

  .dir {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3) 0;
    border-top: 1px solid var(--border);
  }

  .dir .grow {
    flex: 1 1 9rem;
  }

  .row,
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .actions {
    justify-content: flex-end;
    margin-top: var(--space-4);
  }

  .fields {
    display: grid;
    gap: 0 var(--space-4);
    margin-bottom: var(--space-5);
  }

  @media (min-width: 720px) {
    .fields {
      grid-template-columns: 1fr 1fr;
    }
  }

  @media (min-width: 1100px) {
    .people {
      grid-template-columns: 1fr 1fr;
    }
  }

  .field {
    display: block;
    font-size: var(--text-sm);
    color: var(--muted);
    margin-top: var(--space-3);
  }

  .field input,
  .field textarea {
    margin-top: var(--space-2);
    font-size: var(--text-base);
    color: var(--text);
  }

  .small {
    font-size: var(--text-sm);
  }

  .note {
    padding: var(--space-3);
    border-radius: var(--radius-sm);
    background: var(--flare-muted);
    font-size: var(--text-sm);
  }

  .qr {
    margin-top: var(--space-3);
  }

  .qr :global(svg) {
    width: 200px;
    height: 200px;
  }

  summary {
    min-height: 44px;
    align-content: center;
    cursor: pointer;
  }

  .effects {
    list-style: none;
    margin: 0;
    padding: 0;
    --icon-size: 16px;
  }

  .effects li {
    display: flex;
    gap: var(--space-2);
    padding: var(--space-1) 0;
  }

  .effects li :global(svg) {
    margin-top: 4px;
  }

  .link {
    display: inline;
    padding: 0;
    min-height: 0;
    border: none;
    background: none;
    color: var(--action);
    text-decoration: underline;
    font: inherit;
  }
</style>
