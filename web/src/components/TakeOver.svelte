<script lang="ts">
  import { get } from '../lib/db'
  import { buildExchangeCode, fingerprint } from '../lib/exchange'
  import { readHandover, takeOver, type Handover } from '../lib/handover'
  import { session } from '../lib/session.svelte'
  import Sheet from './Sheet.svelte'

  // The new owner's half of a handover (see routes/HandOver.svelte).
  let offered = $state.raw<Handover | null>(null)
  let busy = $state(false)
  let error = $state('')
  let result = $state('')
  let code = $state('')
  let copied = $state(false)

  async function showCode(): Promise<void> {
    const { identity } = session
    if (!identity) return
    const name = ((await get<string>('prefs', 'displayName')) ?? '').trim()
    code = buildExchangeCode(identity.ed25519_public_hex, identity.x25519_public_hex, name)
  }

  async function copyCode(): Promise<void> {
    await navigator.clipboard.writeText(code)
    copied = true
  }

  async function onFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement
    const file = input.files?.[0]
    input.value = ''
    if (!file || !session.identity) return
    error = result = ''
    try {
      offered = readHandover(await file.text(), session.identity)
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not open that file.'
    }
  }

  async function accept(): Promise<void> {
    if (!offered || !session.identity) return
    busy = true
    try {
      const { entries, refused } = await takeOver(offered, session.identity)
      result = `${entries} ${entries === 1 ? 'entry is' : 'entries are'} now in your record, signed by you.`
      if (refused > 0) {
        result += ` ${refused} ${refused === 1 ? 'part was' : 'parts were'} left out because ${refused === 1 ? 'it' : 'they'} could not be checked.`
      }
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not take the record over. Try again.'
    } finally {
      busy = false
      offered = null
    }
  }
</script>

<h3>Take over a record</h3>
<p class="muted">
  If someone held your record for you, they can hand it over as a file. It joins the record open here and is signed by
  you. They need your code first, and then send you the file.
</p>
{#if code}
  <p class="data code" data-testid="takeover-code">{code}</p>
  <p class="muted">
    Their screen shows 16 characters for it, which must be
    <span class="data">{fingerprint(session.identity!.ed25519_public_hex)}</span>.
  </p>
  <button type="button" onclick={copyCode}>{copied ? 'Copied' : 'Copy the code'}</button>
{:else}
  <button type="button" onclick={showCode} data-testid="takeover-show-code">Show your code</button>
{/if}
<label class="file-picker">
  Choose handover file
  <input class="visually-hidden" type="file" accept=".json" onchange={onFile} data-testid="takeover-input" />
</label>
{#if result}<p data-testid="takeover-result">{result}</p>{/if}
{#if error}<p class="error" data-testid="takeover-error">{error}</p>{/if}

{#if offered}
  <Sheet onclose={() => busy || (offered = null)}>
    <h2>Take over this record?</h2>
    <p data-testid="takeover-from">
      {offered.entries} {offered.entries === 1 ? 'entry' : 'entries'} from
      <span class="data">{fingerprint(offered.from)}</span>
    </p>
    <p>
      Check that these 16 characters match the ones on the screen of the person who sent it. Everything in the file becomes
      part of your record, as if you had logged it.
    </p>
    <div class="row">
      <button type="button" class="ghost" disabled={busy} onclick={() => (offered = null)}>Cancel</button>
      <button type="button" class="primary" disabled={busy} onclick={accept} data-testid="takeover-accept">
        {busy ? 'Taking it over…' : 'Take it over'}
      </button>
    </div>
  </Sheet>
{/if}

<style>
  h3 {
    margin: var(--space-5) 0 0;
    font-size: var(--text-sm);
  }

  /* As the backup picker above it, in settings/Data.svelte. */
  .file-picker {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    padding: var(--space-2) var(--space-4);
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: var(--action-muted);
    cursor: pointer;
    align-self: flex-start;
  }

  .file-picker:focus-within {
    outline: 2px solid var(--action);
    outline-offset: 2px;
  }

  .code {
    margin: 0;
    overflow-wrap: anywhere;
    font-size: var(--text-sm);
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--space-2);
  }
</style>
