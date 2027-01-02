<script lang="ts">
  import { heldName } from '../../lib/held.svelte'
  import { onDestroy, onMount } from 'svelte'
  import { navigate } from '../../lib/router.svelte'
  import { dayKey, toLocalIso } from '../../lib/time'
  import { allEvents, logEvent } from '../../lib/events'
  import { allNames, allPriorities } from '../../lib/curation'
  import { isEnabled, loadDictionaryIndex } from '../../lib/dictionary'
  import { enqueue, drain } from '../../lib/sync'
  import { storeAttachment, type PendingAttachment } from '../../lib/attachments'
  import { paperRecordDrafts } from '../../lib/drafts'
  import { askedMeasure } from '../../lib/reminders'
  import {
    COMMON_TESTS,
    reportDate,
    resultDraft,
    resultTests,
    searchTests,
    valueProblem,
    type TestChoice,
    type ResultUnit,
  } from '../../lib/results'
  import { getLogTarget } from '../../lib/log-target'
  import SentSheet from './SentSheet.svelte'
  import TargetNote from './TargetNote.svelte'
  import AttachmentPicks from './AttachmentPicks.svelte'

  // Usable before the record and dictionary have loaded, and if they fail to.
  let tests = $state.raw<TestChoice[]>(COMMON_TESTS.map((t) => ({ ...t, pinned: false })))
  let hasDictionary = $state(true)
  let query = $state('')

  let test = $state.raw<TestChoice | null>(null)
  let unit = $state.raw<ResultUnit | null>(null)
  let value = $state('')
  const today = dayKey(toLocalIso(new Date()))
  let date = $state(today)
  let items = $state<PendingAttachment[]>([])
  let processing = $state(false)
  let saving = $state(false)
  let saved = $state('')
  let error = $state('')
  /** A refusal waits until the field is left, so it never argues with typing. */
  let touched = $state(false)
  let navTimer: ReturnType<typeof setTimeout> | undefined
  onDestroy(() => clearTimeout(navTimer))

  const target = getLogTarget()
  const whose = $derived(target?.name ?? heldName())
  let sent = $state(false)

  async function load(): Promise<void> {
    const [events, priorities, names, dictionary, enabled] = await Promise.all([
      target ? target.events() : allEvents(),
      allPriorities(target?.ed),
      allNames(target?.ed),
      loadDictionaryIndex(),
      isEnabled(),
    ])
    hasDictionary = enabled
    tests = resultTests({ events, priorities, names, dictionary })
  }
  onMount(async () => {
    await load()
    // Opened from a reminder, it starts on the test that was asked for.
    const asked = askedMeasure()
    const found = tests.find((t) => `${t.code.system}|${t.code.code}` === asked)
    if (found && !test && !query) choose(found)
  })

  const commonCodes = new Set(COMMON_TESTS.map((t) => t.code.code))
  const pinned = $derived(tests.filter((t) => t.pinned))
  const common = $derived(tests.filter((t) => !t.pinned && commonCodes.has(t.code.code)))
  const matches = $derived(searchTests(tests, query))

  const storedDate = $derived(reportDate(date, today))
  const problem = $derived(test && unit && value.trim() ? valueProblem(test, unit, value) : '')
  const draft = $derived(
    test && unit && value.trim() && storedDate ? resultDraft(test, unit, value, storedDate) : null,
  )

  function choose(next: TestChoice): void {
    test = next
    // The unit the last report used, or the test's first.
    unit = next.units.find((u) => u.label === next.last?.unit) ?? next.units[0]
    value = ''
    touched = false
    error = ''
  }

  function changeTest(): void {
    test = null
    unit = null
    query = ''
  }

  const lastText = (t: TestChoice): string =>
    t.last
      ? `Last result: ${t.last.value} ${t.last.unit}`.trimEnd() +
        (t.last.date ? ` on ${shortDate(dayKey(t.last.date))}` : '')
      : ''

  function shortDate(day: string): string {
    return new Date(`${day}T00:00:00`).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    })
  }

  async function save(another: boolean): Promise<void> {
    if (!draft || !storedDate || !test || saving || processing) return
    saving = true
    error = ''
    try {
      if (target && !target.direct) {
        await target.save([draft])
        sent = true
        return
      }
      // Bytes before events, so a device that pulls the event can already fetch
      // what it points at.
      const captured = []
      for (const p of items) captured.push(await storeAttachment(p.bytes, p.mime))
      if (captured.length > 0 && !target) {
        await enqueue(captured.map((c) => `att-${c.sha256}`))
        void drain()
      }
      const drafts = [draft, ...paperRecordDrafts(captured, '', storedDate)]
      if (target) await target.save(drafts, captured.map((c) => c.sha256))
      else await logEvent(drafts)
      saved = `${test.label} saved`
      if (another) {
        // The date and the report stay: the next number is usually off the same
        // page, and storing that page again is a no-op.
        changeTest()
        void load()
      } else {
        navTimer = setTimeout(() => navigate(target ? `#/person/${target.ed}/timeline` : '#/timeline'), 900)
      }
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not save — try again.'
    } finally {
      saving = false
    }
  }
</script>

{#snippet choices(list: TestChoice[], testid: string)}
  <ul class="choices" data-testid={testid}>
    {#each list as t (t.code.code)}
      <li>
        <button type="button" onclick={() => choose(t)} data-testid="result-test-{t.code.code}">
          <span>{t.label}</span>
          {#if t.last}<span class="muted small">{lastText(t)}</span>{/if}
        </button>
      </li>
    {/each}
  </ul>
{/snippet}

<div class="head">
  <span class="dot" style:background="var(--cat-clinical)"></span>
  <h1>{whose ? `Result for ${whose}` : 'Add a result'}</h1>
</div>

<TargetNote {target} />

<div class="stack form">
  {#if test && unit}
    <div class="chosen">
      <div>
        <strong data-testid="result-chosen">{test.label}</strong>
        {#if test.last}<span class="muted small">{lastText(test)}</span>{/if}
      </div>
      <button type="button" onclick={changeTest} data-testid="result-change">Change test</button>
    </div>

    <div class="pair">
      <label>
        Value
        <input
          bind:value
          inputmode="decimal"
          autocomplete="off"
          aria-invalid={touched && problem !== ''}
          aria-describedby="result-problem"
          onblur={() => (touched = value.trim() !== '')}
          data-testid="result-value"
        />
      </label>
      <label>
        Unit
        <select
          value={test.units.indexOf(unit)}
          onchange={(e) => (unit = test!.units[Number(e.currentTarget.value)])}
          data-testid="result-unit"
        >
          {#each test.units as u, i (i)}
            <option value={i}>{u.label}</option>
          {/each}
        </select>
      </label>
    </div>
    <p id="result-problem" class="error" aria-live="polite" data-testid="result-problem">
      {touched ? problem : ''}
    </p>

    <label>
      Date on the report
      <input type="date" bind:value={date} max={today} data-testid="result-date" />
    </label>
    {#if !storedDate}
      <p class="error" data-testid="result-date-problem">Choose the day on the report, today or earlier.</p>
    {/if}

    {#if !target || target.takesPages}
      <div class="report">
        <span class="muted small">Photo or PDF of the report (optional)</span>
        <AttachmentPicks bind:items bind:processing bind:error testid="result" />
        <span class="muted small">Saved with this result, under the same date.</span>
      </div>
    {/if}
  {:else}
    <label>
      Search for a test
      <input type="search" bind:value={query} autocomplete="off" data-testid="result-search" />
    </label>
    {#if !hasDictionary}
      <p class="muted small" data-testid="result-no-dictionary">
        Common tests are here. To search every test, download the code dictionary in
        <a href="#/settings/data">Settings, Data</a>.
      </p>
    {/if}

    {#if query.trim()}
      {#if matches.length > 0}
        {@render choices(matches, 'result-matches')}
      {:else}
        <p class="muted" data-testid="result-none">No test matches “{query.trim()}”. Try a shorter word.</p>
      {/if}
    {:else}
      {#if pinned.length > 0}
        <h2>Pinned</h2>
        {@render choices(pinned, 'result-pinned')}
      {/if}
      <h2>Common tests</h2>
      {@render choices(common, 'result-common')}
    {/if}
  {/if}

  {#if error}
    <p class="error" data-testid="save-error">{error}</p>
  {/if}
  <p class="muted" role="status" data-testid="result-saved">{saved}</p>
</div>

<div class="action-bar">
  <div class="action-bar-inner dock">
    <button type="button" class="ghost" onclick={() => navigate(target ? `#/person/${target.ed}` : '#/')} data-testid="log-cancel">Cancel</button>
    {#if !target}
      <button
        type="button"
        class="tonal"
        disabled={!draft || saving || processing}
        onclick={() => save(true)}
        data-testid="save-another"
      >
        Save & another
      </button>
    {/if}
    <button
      type="button"
      class="primary"
      disabled={!draft || saving || processing}
      onclick={() => save(false)}
      data-testid="save"
    >
      {target ? (target.direct ? `Save in ${target.name}'s record` : `Send to ${target.name}`) : 'Save result'}
    </button>
  </div>
</div>

{#if target && sent}
  <SentSheet
    {target}
    onanother={() => {
      sent = false
      changeTest()
    }}
  />
{/if}

<style>
  .head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin-bottom: var(--space-4);
  }

  .head h1 {
    font-size: var(--text-xl);
  }

  .dot {
    flex: none;
    width: 9px;
    height: 9px;
    border-radius: 50%;
  }

  .form {
    padding-bottom: 96px;
  }

  h2 {
    font-size: var(--text-base);
    margin: var(--space-2) 0 0;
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
    width: 100%;
    min-height: 48px;
    justify-content: center;
    padding: var(--space-2) 0;
    border: none;
    background: none;
    text-align: left;
    overflow-wrap: anywhere;
  }

  .chosen {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
  }

  .chosen > div {
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .chosen button {
    flex: none;
  }

  .pair {
    display: flex;
    align-items: flex-end;
    gap: var(--space-3);
  }

  .pair label {
    flex: 1;
    min-width: 0;
  }

  .pair input {
    font-family: var(--font-data);
    font-size: var(--text-lg);
  }

  .pair select {
    width: 100%;
    min-height: 48px;
    padding: var(--space-2);
    font: inherit;
    color: var(--text);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }

  .error:empty {
    display: none;
  }

  .report {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .action-bar {
    position: fixed;
    left: var(--rail-inset);
    right: 0;
    bottom: 0;
    background: var(--surface);
    border-top: 1px solid var(--border);
  }

  .action-bar-inner {
    max-width: 40rem;
    margin: 0 auto;
    display: flex;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4) calc(var(--space-3) + env(safe-area-inset-bottom));
  }

  .action-bar-inner .primary {
    flex: 1;
  }
</style>
