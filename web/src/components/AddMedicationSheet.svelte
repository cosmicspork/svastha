<script lang="ts">
  import { logEvent } from '../lib/events'
  import { setRegimen, setStatus, REGIMEN_ROUTES, REGIMEN_ROUTE_LABELS } from '../lib/curation'
  import { planAddMedication, type AddMedicationFields, type TakenMedication } from '../lib/addMedication'
  import { medicationNames, searchMedications, type MedicationMatch } from '../lib/medicationSearch'
  import { toLocalIso } from '../lib/time'
  import type { SummaryRow } from '../lib/summary'
  import { tick } from 'svelte'
  import Sheet from './Sheet.svelte'

  // "Add something I take" — a standing medication the owner is on (a
  // supplement, an over-the-counter regular) that no record imported. One
  // signed statement carrying the name, plus the regimen curation beside it for
  // everything that may change later.
  let {
    medications,
    dictionary,
    taken = null,
    onclose,
    onsaved,
    onedit,
  }: {
    /** The owner's folded medications, for the duplicate check. */
    medications: SummaryRow[]
    /** The offline code dictionary (dictionary.ts), empty when it is not
     * downloaded: the name is then saved as typed. */
    dictionary: Map<string, string>
    /** Adding from "Taken recently": the name is the logged doses' own, so it is
     * shown and not typed. */
    taken?: TakenMedication | null
    onclose: () => void
    /** Re-read events and curation after the write; awaited before closing. */
    onsaved: () => Promise<void>
    /** Open the existing medication's details instead (the duplicate case). */
    onedit: (row: SummaryRow) => void
  } = $props()

  // svelte-ignore state_referenced_locally -- a sheet is mounted per medication
  const saved = taken?.row.regimen
  // svelte-ignore state_referenced_locally
  let fields = $state<AddMedicationFields>({
    name: '',
    code: null,
    // The last amount logged is the likeliest dose, and it is there to change.
    dose: saved?.dose ?? taken?.row.detail ?? '',
    schedule: saved?.schedule ?? '',
    route: saved?.route ?? '',
    as_needed: saved?.as_needed ?? false,
    started: saved?.started ?? '',
  })
  let saving = $state(false)
  let error = $state('')

  const today = toLocalIso(new Date()).slice(0, 10)
  const plan = $derived(planAddMedication(fields, medications, new Date(), taken))

  const names = $derived(taken ? [] : medicationNames(dictionary))
  /** The name the owner settled on as typed, so the matches stay out of the way
   * until it is edited. */
  let asTyped = $state('')
  const typedName = $derived(fields.name.trim())
  const choosing = $derived(!fields.code && names.length > 0 && typedName.length > 1 && asTyped !== typedName)
  const matches = $derived(choosing ? searchMedications(names, typedName) : [])

  let nameInput = $state<HTMLInputElement | null>(null)
  let doseInput = $state<HTMLInputElement | null>(null)

  function pick(match: MedicationMatch): void {
    query = fields.name
    fields.name = match.display
    fields.code = { system: match.system, code: match.code, display: match.display }
    doseInput?.focus()
  }

  function keepTyped(): void {
    asTyped = typedName
    doseInput?.focus()
  }

  /** What was typed before a pick, to go back to. */
  let query = ''
  async function changeName(): Promise<void> {
    fields.code = null
    fields.name = query
    await tick()
    nameInput?.focus()
  }

  async function save() {
    if (plan.kind !== 'add') return
    saving = true
    error = ''
    try {
      await logEvent([plan.draft])
      if (plan.reactivate) await setStatus(plan.key, 'active')
      if (plan.regimen) await setRegimen(plan.key, plan.regimen)
      await onsaved()
      onclose()
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not save — try again.'
    } finally {
      saving = false
    }
  }
</script>

<Sheet {onclose}>
  <form
    class="add-sheet"
    data-testid="add-med-sheet"
    onsubmit={(e) => {
      e.preventDefault()
      void save()
    }}
  >
    {#if taken}
      <h2 class="add-title" data-testid="add-med-taken">Add {taken.row.label} to your list</h2>
      <p class="add-hint muted">The doses you already logged will show under it.</p>
    {:else}
      <h2 class="add-title">Add something you take</h2>
      <p class="add-hint muted">
        A medication or supplement you're on. To note a single dose you took, use the Meds log instead.
      </p>

      {#if fields.code}
        <div class="chosen">
          <strong data-testid="add-med-chosen">{fields.name}</strong>
          <button type="button" onclick={changeName} data-testid="add-med-change">Change</button>
        </div>
      {:else}
        <label class="add-field">
          <span class="add-label">Name</span>
          <input
            type="text"
            bind:this={nameInput}
            bind:value={fields.name}
            placeholder="Magnesium glycinate"
            autocomplete="off"
            data-testid="add-med-name"
          />
        </label>
        {#if names.length === 0}
          <p class="add-hint muted" data-testid="add-med-no-dictionary">
            The medication dictionary is not on this device, so this is saved as you typed it. To pick coded names,
            download it in <a href="#/settings/data">Settings, Data</a>.
          </p>
        {/if}
        <p class="visually-hidden" role="status">
          {choosing ? `${matches.length} ${matches.length === 1 ? 'name matches' : 'names match'}` : ''}
        </p>
        {#if choosing}
          <ul class="choices" aria-label="Matching names" data-testid="add-med-matches">
            {#each matches as match (match.code)}
              <li>
                <button type="button" onclick={() => pick(match)} data-testid="add-med-match">
                  <span class="match-name">{match.display}</span>
                  {#if match.also}<span class="muted small">Another name for {match.also}</span>{/if}
                </button>
              </li>
            {/each}
            <li>
              <button type="button" onclick={keepTyped} data-testid="add-med-as-typed">
                <span>Use “{typedName}” as typed</span>
                <span class="muted small">A dose you log later will not offer an amount.</span>
              </button>
            </li>
          </ul>
          <p class="add-hint muted">Names come from the dictionary on this device. Nothing is looked up online.</p>
        {/if}
      {/if}
    {/if}

    {#if plan.kind === 'existing'}
      <div class="dup" data-testid="add-med-duplicate">
        <span>{plan.row.label} is already on your list.</span>
        <button type="button" class="tonal" onclick={() => onedit(plan.row)} data-testid="add-med-edit-existing">
          Edit its details
        </button>
      </div>
    {/if}

    <label class="add-field">
      <span class="add-label">Dose (optional)</span>
      <input type="text" bind:this={doseInput} bind:value={fields.dose} placeholder="400 mg" data-testid="add-med-dose" />
    </label>

    <label class="add-field">
      <span class="add-label">Schedule (optional)</span>
      <input type="text" bind:value={fields.schedule} placeholder="Nightly" data-testid="add-med-schedule" />
    </label>

    <label class="add-field">
      <span class="add-label">Route (optional)</span>
      <select bind:value={fields.route} data-testid="add-med-route">
        <option value="">—</option>
        {#each REGIMEN_ROUTES as route (route)}
          <option value={route}>{REGIMEN_ROUTE_LABELS[route]}</option>
        {/each}
      </select>
    </label>

    <label class="check-field">
      <input type="checkbox" bind:checked={fields.as_needed} data-testid="add-med-as-needed" />
      <span class="add-label">As needed</span>
    </label>

    <label class="add-field">
      <span class="add-label">Started (optional)</span>
      <input type="date" bind:value={fields.started} max={today} data-testid="add-med-started" />
    </label>

    {#if error}
      <p class="error" data-testid="add-med-error">{error}</p>
    {/if}

    <div class="add-buttons">
      <button type="button" class="ghost" onclick={onclose} data-testid="add-med-cancel">Cancel</button>
      <button type="submit" class="primary" disabled={saving || plan.kind !== 'add'} data-testid="add-med-save">
        Add
      </button>
    </div>
  </form>
</Sheet>

<style>
  .add-sheet {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }

  .add-title {
    font-family: var(--font-display);
    font-size: var(--text-lg);
    margin: 0;
  }

  .add-hint {
    margin: 0;
    font-size: var(--text-sm);
  }

  .add-field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .add-label {
    font-size: var(--text-sm);
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .small {
    font-size: var(--text-sm);
  }

  .choices {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .choices li + li {
    border-top: 1px solid var(--border);
  }

  .choices button {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    justify-content: center;
    width: 100%;
    min-height: 48px;
    padding: var(--space-2) 0;
    border: none;
    border-radius: 0;
    background: none;
    text-align: left;
    overflow-wrap: anywhere;
  }

  /* A multivitamin's name lists everything in it, for a page or more. */
  .match-name {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    overflow: hidden;
  }

  .chosen {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    overflow-wrap: anywhere;
  }

  .chosen strong {
    min-width: 0;
    max-height: 30vh;
    overflow-y: auto;
  }

  .chosen button {
    flex: none;
  }

  .check-field {
    min-height: 44px;
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  .check-field input {
    flex: none;
    width: 20px;
    min-height: 20px;
    margin: 0;
  }

  select {
    min-height: 44px;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
  }

  .dup {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-sm);
  }

  .add-buttons {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-2);
  }
</style>
