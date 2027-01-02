<script lang="ts">
  import { untrack } from 'svelte'
  import { recordHere } from '../lib/record'
  import { setTarget, targetChanged, type Target } from '../lib/curation'
  import { UCUM, VITALS, VITAL_CONTEXTS, unitLabel, type VitalContext } from '../lib/codes'
  import { COMMON_TESTS } from '../lib/results'
  import { substanceOf } from '../lib/measure'
  import {
    changeFormUnit,
    readTargetForm,
    startingPoint,
    targetForm,
    targetSlots,
    targetText,
    type TargetForm,
  } from '../lib/targets'
  import Sheet from './Sheet.svelte'

  let {
    measure,
    name,
    targets,
    context,
    readingUnits,
    onclose,
    onsaved,
  }: {
    measure: string
    name: string
    targets: ReadonlyMap<string, Target>
    /** The readings the page is showing, whose target the sheet opens on. */
    context: VitalContext | null
    /** UCUM codes the readings are in, the newest first; '' for no unit. */
    readingUnits: string[]
    onclose: () => void
    /** After the write; `context` is what the target saved applies to. */
    onsaved: (context: VitalContext | null) => Promise<void>
  } = $props()
  const vault = recordHere()

  // The sheet opens on the state it was given and keeps what is typed in it,
  // whatever a sync brings in behind it.
  const opened = untrack(() => {
    const slots = targetSlots(measure)
    const codes = [
      ...readingUnits,
      ...(VITALS.find((v) => v.key === measure)?.units ?? []).map((u) => u.unit.code),
      ...(COMMON_TESTS.find((t) => `${t.code.system}|${t.code.code}` === measure)?.units ?? [])
        // A unit with its own code is another measure.
        .filter((u) => !u.code)
        .map((u) => u.unit.code),
    ]
    // Readings stored with no unit are no reason to offer a target without one,
    // unless the measure has no unit at all.
    const known = codes.some(Boolean) ? codes.filter(Boolean) : codes
    const preferred = known[0] ?? ''
    const choosing = measure === 'glucose'
    // With one half of a blood pressure target set, the other was left blank
    // on purpose, and filling it in would save it with the next change.
    const fillable = slots.filter(({ key }) => !targets.has(key) && (choosing || !slots.some((s) => targets.has(s.key))))
    const forms: Record<string, TargetForm> = {}
    for (const { key } of slots) {
      const point = fillable.some((s) => s.key === key) ? startingPoint(key, preferred || undefined) : undefined
      const from = targets.get(key) ?? point?.target
      forms[key] = from ? targetForm(from) : { low: '', high: '', unit: preferred }
    }
    const first = choosing ? (context ? `glucose#${context}` : slots.find((s) => targets.has(s.key))?.key) : undefined
    return {
      slots,
      forms,
      selected: first ?? slots[0].key,
      units: [...new Set([...known, ...[...targets].flatMap(([k, t]) => (slots.some((s) => s.key === k) ? [t.unit ?? ''] : []))])],
      substance: substanceOf(measure),
      choosing,
      fillable: new Set(fillable.map((s) => s.key)),
    }
  })
  const { slots, units, substance, choosing, fillable } = opened

  let forms = $state(opened.forms)
  let selected = $state(opened.selected)
  let error = $state('')
  let saving = $state(false)

  const shown = $derived(choosing ? slots.filter((s) => s.key === selected) : slots)
  const isSet = $derived(shown.some((s) => targets.has(s.key)))
  /** The starting points the form is filled with and nobody has saved. */
  const suggested = $derived(
    shown.flatMap(({ key, label }) => {
      const point = fillable.has(key) ? startingPoint(key, forms[key].unit || undefined) : undefined
      return point ? [{ label, ...point }] : []
    }),
  )
  const label = (unit: string): string => (unit ? unitLabel({ system: UCUM, code: unit }) : 'No unit')

  async function write(next: Map<string, Target | null>): Promise<void> {
    saving = true
    error = ''
    try {
      for (const [key, target] of next) {
        if (targetChanged(targets.get(key), target ?? undefined)) await setTarget(key, target ?? {}, vault)
      }
      await onsaved(VITAL_CONTEXTS.find((c) => choosing && selected === `${measure}#${c.key}`)?.key ?? null)
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not save. Try again.'
    } finally {
      saving = false
    }
  }

  async function save(): Promise<void> {
    const next = new Map<string, Target | null>()
    for (const { key, label } of shown) {
      const read = readTargetForm(forms[key])
      if ('error' in read) {
        error = label && !choosing ? `${label}: ${read.error}` : read.error
        return
      }
      next.set(key, read.target)
    }
    if ([...next.values()].every((t) => t === null)) {
      error = isSet ? 'Enter at least one limit, or press Clear target.' : 'Enter at least one limit.'
      return
    }
    await write(next)
  }
</script>

<Sheet {onclose}>
  <form
    data-testid="target-sheet"
    novalidate
    onsubmit={(e) => {
      e.preventDefault()
      void save()
    }}
  >
    <h2>{name} target</h2>
    <p class="muted">This is your own target. It is not the range printed on a lab report.</p>

    {#if choosing}
      <label class="field">
        <span>Applies to</span>
        <select bind:value={selected} onchange={() => (error = '')} data-testid="target-applies">
          {#each slots as slot (slot.key)}
            <option value={slot.key}>{slot.label}{targets.has(slot.key) ? ' (set)' : ''}</option>
          {/each}
        </select>
      </label>
    {/if}

    {#if suggested.length > 0}
      <p class="note" data-testid="target-suggested">
        Filled in from a common starting point for {suggested[0].who}:
        {suggested.map((s) => `${s.label && !choosing ? `${s.label.toLowerCase()} ` : ''}${targetText(s.target)}`).join(', ')}.
        Change it to what you and your doctor agreed. Nothing is saved until you press Save target.
      </p>
    {/if}

    {#each shown as slot (slot.key)}
      {@const id = slot.key.split('#')[1] ?? 'all'}
      <fieldset>
        {#if slot.label && !choosing}<legend>{slot.label}</legend>{/if}
        <div class="limits">
          <label class="field">
            <span>At or above (optional)</span>
            <input type="text" inputmode="decimal" autocomplete="off" bind:value={forms[slot.key].low} data-testid="target-low-{id}" />
          </label>
          <label class="field">
            <span>At or below (optional)</span>
            <input type="text" inputmode="decimal" autocomplete="off" bind:value={forms[slot.key].high} data-testid="target-high-{id}" />
          </label>
        </div>
        {#if units.length > 1}
          <label class="field">
            <span>Unit</span>
            <select
              bind:value={
                () => forms[slot.key].unit,
                (unit) => (forms[slot.key] = changeFormUnit(slot.key, forms[slot.key], unit, substance))
              }
              data-testid="target-unit-{id}"
            >
              {#each units as unit (unit)}
                <option value={unit}>{label(unit)}</option>
              {/each}
            </select>
          </label>
        {:else if units[0]}
          <p class="muted unit">In {label(units[0])}</p>
        {/if}
      </fieldset>
    {/each}

    {#if units.length > 1}
      <p class="muted small">Readings in another unit are converted to compare them. Stored values never change.</p>
    {/if}

    {#if error}<p class="error" role="alert" data-testid="target-error">{error}</p>{/if}

    <div class="buttons">
      {#if isSet}
        <button
          type="button"
          class="ghost clear"
          disabled={saving}
          onclick={() => write(new Map(shown.map((s) => [s.key, null])))}
          data-testid="target-clear"
        >
          Clear target
        </button>
      {/if}
      <button type="button" class="ghost" onclick={onclose} data-testid="target-cancel">Cancel</button>
      <button type="submit" class="primary" disabled={saving} data-testid="target-save">Save target</button>
    </div>
  </form>
</Sheet>

<style>
  form {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }

  h2 {
    font-family: var(--font-display);
    font-size: var(--text-lg);
    margin: 0;
    overflow-wrap: anywhere;
  }

  p {
    margin: 0;
    font-size: var(--text-sm);
  }

  .note {
    padding: var(--space-3);
    border-radius: var(--radius-sm);
    background: var(--flare-muted);
  }

  fieldset {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
    margin: 0;
    padding: 0;
    border: none;
  }

  legend {
    padding: 0;
    margin-bottom: var(--space-1);
    font-weight: 600;
  }

  .limits {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--space-3);
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    min-width: 0;
    margin: 0;
    font-size: var(--text-sm);
  }

  .field input {
    min-width: 0;
  }

  .buttons {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--space-2);
  }

  .clear {
    margin-right: auto;
  }
</style>
