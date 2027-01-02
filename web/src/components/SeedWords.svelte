<script lang="ts">
  import { copySensitive } from '../lib/clipboard'

  // A new seed phrase, shown once to be written down, then checked.
  let { mnemonic, onconfirmed }: { mnemonic: string; onconfirmed: () => void } = $props()
  const words = $derived(mnemonic.split(' '))
  let confirming = $state(false)
  let confirmPositions = $state<number[]>([])
  let confirmInputs = $state<Record<number, string>>({})
  let confirmError = $state('')

  let mnemonicCopied = $state(false)

  async function copyMnemonic() {
    await copySensitive(words.join(' '))
    mnemonicCopied = true
    setTimeout(() => (mnemonicCopied = false), 2500)
  }

  function pickConfirmPositions() {
    const positions = new Set<number>()
    while (positions.size < 3) {
      positions.add(1 + Math.floor(Math.random() * words.length))
    }
    confirmPositions = [...positions].sort((a, b) => a - b)
    confirmInputs = {}
    confirmError = ''
    confirming = true
  }

  function submitConfirm(e: SubmitEvent) {
    e.preventDefault()
    const ok = confirmPositions.every(
      (pos) => (confirmInputs[pos] ?? '').trim().toLowerCase() === words[pos - 1],
    )
    if (!ok) {
      confirmError = "Those don't match — check the words and try again."
      return
    }
    confirmError = ''
    onconfirmed()
  }
</script>

{#if !confirming}
  <div class="stack">
    <p class="muted">
      Write these 24 words down on paper, in order. Avoid a screenshot — a photo
      or file can be copied off this device.
    </p>
    <ol class="mnemonic-grid">
      {#each words as word, i (i)}
        <li data-testid="mnemonic-word-{i + 1}">{word}</li>
      {/each}
    </ol>
    <button
      class="tonal"
      style:width="100%"
      onclick={copyMnemonic}
      data-testid="copy-mnemonic"
    >
      {mnemonicCopied ? 'Copied — clears in 60 s' : 'Copy phrase'}
    </button>
    <p class="warnnote">
      Paper is still the safest home for these words. If you copy, paste into a password manager
      right away — the clipboard clears itself in 60 seconds.
    </p>
    <button class="primary" onclick={pickConfirmPositions} data-testid="wrote-it-down">
      I wrote it down
    </button>
  </div>
{:else}
  <form class="stack" onsubmit={submitConfirm}>
    <p>Type these words to confirm you wrote them down correctly.</p>
    {#each confirmPositions as pos (pos)}
      <label>
        Word #{pos}
        <input
          bind:value={confirmInputs[pos]}
          autocomplete="off"
          autocapitalize="off"
          data-testid="confirm-word-{pos}"
        />
      </label>
    {/each}
    {#if confirmError}
      <p class="error" data-testid="confirm-error">{confirmError}</p>
    {/if}
    <button type="submit" class="primary" data-testid="confirm-words-submit">Continue</button>
  </form>
{/if}

<style>
  .mnemonic-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: var(--space-2);
    font-family: var(--font-data);
    list-style: decimal;
    padding-left: var(--space-5);
    user-select: none;
  }

  label {
    display: block;
    font-size: var(--text-sm);
    color: var(--muted);
  }

  /* Honest-tradeoff caption under the copy-phrase button (Settings.svelte
     repeats this verbatim for the seed reveal). */
  .warnnote {
    font-size: var(--text-xs);
    color: var(--muted);
    border-left: 2px solid var(--flare);
    padding-left: var(--space-3);
  }
</style>
