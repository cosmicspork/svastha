<script lang="ts">
  import { onDestroy } from 'svelte'
  import { searchCodes, warmCodes, type CodeChoice, type PickerKind } from '../../lib/code-picker'
  import { shortenSystem, type Code } from '../../lib/codes'

  // A text field that offers matching dictionary entries as it is typed in.
  // Picking one is optional: whatever is typed saves as free text.
  let {
    kind,
    label,
    placeholder,
    name = $bindable(),
    code = $bindable(),
    dictionary,
    testid,
  }: {
    kind: PickerKind
    label: string
    placeholder: string
    name: string
    /** The picked entry. Typing over it takes it back. */
    code?: Code
    dictionary: Map<string, string>
    testid: string
  } = $props()

  let choices = $state.raw<CodeChoice[]>([])
  /** The text the person chose to keep as typed, so the list stays away. */
  let keptAsTyped = $state('')
  let timer: ReturnType<typeof setTimeout> | undefined
  onDestroy(() => clearTimeout(timer))

  // After the field has painted: on a phone the first index takes a moment.
  $effect(() => {
    if (dictionary.size === 0) return
    const warm = setTimeout(() => warmCodes(kind, dictionary), 50)
    return () => clearTimeout(warm)
  })

  function onInput(): void {
    if (code && code.display !== name.trim()) code = undefined
    clearTimeout(timer)
    timer = setTimeout(() => (choices = searchCodes(kind, dictionary, name)), 120)
  }

  const open = $derived(!code && name.trim() !== '' && choices.length > 0 && keptAsTyped !== name.trim())

  function pick(choice: CodeChoice): void {
    name = choice.display
    code = choice
    choices = []
  }
</script>

<div class="coded">
  <label class="field">
    {label}
    <input bind:value={name} oninput={onInput} autocomplete="off" {placeholder} data-testid="{testid}-name" />
  </label>

  {#if code}
    <p class="muted small" data-testid="{testid}-code">{shortenSystem(code.system)} {code.code}, from the dictionary</p>
  {:else if open}
    <ul aria-label="{label} matches" data-testid="{testid}-matches">
      {#each choices as choice (`${choice.system}|${choice.code}`)}
        <li>
          <button type="button" onclick={() => pick(choice)} data-testid="{testid}-match">
            <span>{choice.display}</span>
            <span class="muted small">{shortenSystem(choice.system)}</span>
          </button>
        </li>
      {/each}
      <li>
        <button type="button" onclick={() => (keptAsTyped = name.trim())} data-testid="{testid}-as-typed">
          <span>Use “{name.trim()}” as typed</span>
        </button>
      </li>
    </ul>
  {/if}
</div>

<style>
  .coded {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .small {
    margin: 0;
    font-size: var(--text-xs);
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    overflow: hidden;
  }

  li + li {
    border-top: 1px solid var(--border);
  }

  li button {
    width: 100%;
    min-height: 44px;
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-2);
    border: none;
    border-radius: 0;
    background: none;
    text-align: left;
    overflow-wrap: anywhere;
  }
</style>
