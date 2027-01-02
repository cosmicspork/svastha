<script lang="ts">
  import { onMount } from 'svelte'
  import { provideNamesOf } from '../lib/logged-by'
  import { renderSVG } from 'uqr'
  import { toLocalIso } from '../lib/time'
  import Sheet from './Sheet.svelte'
  import ClinicianSummary from './ClinicianSummary.svelte'
  import PharmacyMedList from './PharmacyMedList.svelte'
  import WatchedMeasures from './WatchedMeasures.svelte'
  import type { RelayClient } from '../lib/relay'
  import { normalizeRelayUrl } from '../lib/relay'
  import { session } from '../lib/session.svelte'
  import { isMedicationOnlyBundle } from '../lib/shareRecipient'
  import { CATEGORIES, CATEGORY_META, isMedicationEvent, type Category } from '../lib/category'
  import {
    LIVE_MONTHS,
    statusMapFrom,
    nameMapFrom,
    regimenMapFrom,
    allergyMapFrom,
    priorityMapFrom,
    targetMapFrom,
    type LiveMonths,
  } from '../lib/curation'
  import {
    createDoctorShare,
    describeCategories,
    loadShareSource,
    resolveShareScope,
    selectForShare,
    shareLink,
    referencedAttachmentShas,
    referencedDocumentShas,
    EXPIRY_CHOICES,
    DEFAULT_EXPIRY_DAYS,
    type ShareScope,
    type ShareSource,
  } from '../lib/doctorShare'
  import { createLiveLink, liveReach, liveScope, LIVE_MAX_DAYS, RELAY_TOO_OLD } from '../lib/liveShare'
  import { createFileShare, recordFileShare, type FileShareExport } from '../lib/fileShare'
  import { downloadBlob } from '../lib/export'
  import { buildSummary, curationKey } from '../lib/summary'

  // Management (the list of existing links, revoke, re-show) lives on the
  // Doctor screen now — this sheet is creation only. `oncreated` lets that
  // screen refresh its list the moment a new link is minted.
  // `relay` is null when no relay is connected: the link path needs one, but a
  // file share does not (that is the whole point), so the sheet still opens and
  // locks itself to file delivery.
  let {
    relay,
    relayUrl,
    onclose,
    oncreated,
    presetCategories,
    presetIncludePastMeds = false,
    lockScope = false,
  }: {
    relay: RelayClient | null
    relayUrl: string
    onclose: () => void
    oncreated?: () => void
    /** The categories this share is for, when the sheet is opened from a screen
     * that already knows: the pharmacy page shares medications. Absent means
     * the ordinary sheet, which opens on every non-sensitive category. */
    presetCategories?: Category[]
    presetIncludePastMeds?: boolean
    /** Fix the scope to `presetCategories` and all dates. The category and date
     * controls are replaced by a line naming the scope; the past-meds switch
     * stays live, because including a stopped med narrows nothing. The lock is
     * enforced in `resolveShareScope`, not by hiding the controls — see its
     * note. */
    lockScope?: boolean
  } = $props()

  // Verbatim on every screen that mints or manages a link: revocation and
  // expiry are honest about what they can and can't take back.
  const HONEST_COPY =
    "Revoking stops anyone from opening this link again. It can't take back what " +
    "they've already seen, saved, or printed. For anything highly sensitive, share " +
    'it in person.'

  // A file share is unrevocable and never expires by construction — there is no
  // relay to withdraw it from. Say so plainly wherever a file is offered.
  const FILE_HONEST_COPY =
    'A share file never expires and cannot be revoked — once you hand it over it is a copy, ' +
    'like a paper folder. Only save one for someone you trust to hold it.'

  provideNamesOf()

  const relayOrigin = normalizeRelayUrl(relayUrl)
  const appOrigin = window.location.origin

  let source = $state.raw<ShareSource>({ events: [], curation: [] })

  // --- scope ---
  // The chip row is the ordinary (non-sensitive) categories; the opt-in group
  // below it is the sensitive ones (cycle, mind). Split once so both the UI and
  // the description read from the same source of truth.
  const nonSensitiveCategories = CATEGORIES.filter((c) => !CATEGORY_META[c].sensitive)
  const sensitiveCategories = CATEGORIES.filter((c) => CATEGORY_META[c].sensitive)

  let fromDate = $state('')
  let toDate = $state('')
  // Everything non-sensitive starts included: the sheet defaults to sharing the
  // ordinary record, and the visual (active chips) matches the semantics —
  // deselect to narrow, rather than an empty row that reads as "nothing".
  // Read once, at construction: the sheet is mounted fresh each time it opens,
  // so a preset is initial state, not a live input.
  const initialCategories = [...(presetCategories ?? nonSensitiveCategories)]
  let selected = $state<Set<Category>>(new Set(initialCategories))
  // Opt-in categories, off by default — a share never carries cycle or mood
  // data unless the owner turns it on here.
  let sensitiveOn = $state<Set<Category>>(
    new Set(initialCategories.filter((c) => CATEGORY_META[c].sensitive)),
  )
  // Past (inactive) medications are excluded by default — the default share is
  // a current-only med list. Turning this on includes their events and rides
  // their status records along so the recipient groups them as Stopped.
  const initialIncludePastMeds = presetIncludePastMeds === true
  let includePastMeds = $state(initialIncludePastMeds)
  let expiryDays = $state<number>(DEFAULT_EXPIRY_DAYS)
  let showPreview = $state(false)

  // 'link' goes through the relay; 'file' is handed over without one.
  let delivery = $state<'link' | 'file'>(relay ? 'link' : 'file')

  // --- a live link: one that the owner's devices keep current ---
  let keepCurrent = $state(false)
  // null until the relay has said whether it can; see RelayClient.endsForGood.
  let relayCan = $state<boolean | null>(null)
  let label = $state('')
  let months = $state<LiveMonths>(null)
  const dayFromNow = (days: number): string => {
    const d = new Date()
    return toLocalIso(new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, 12)).slice(0, 10)
  }
  const [firstEnd, lastEnd] = [dayFromNow(1), dayFromNow(LIVE_MAX_DAYS)]
  let endsOn = $state(dayFromNow(90))
  const endsOnValid = $derived(endsOn >= firstEnd && endsOn <= lastEnd)
  const live = $derived(delivery === 'link' && keepCurrent)

  function toggle(cat: Category) {
    const next = new Set(selected)
    if (next.has(cat)) next.delete(cat)
    else next.add(cat)
    selected = next
    showPreview = false
  }

  function toggleSensitive(cat: Category) {
    const next = new Set(sensitiveOn)
    if (next.has(cat)) next.delete(cat)
    else next.add(cat)
    sensitiveOn = next
    showPreview = false
  }

  /** The scope this create will use: the controls, or — when locked — the
   * preset alone, so nothing behind the lock can widen it. */
  const snapshotScope = $derived<ShareScope>(
    resolveShareScope({
      locked: lockScope,
      preset: presetCategories ?? null,
      selected,
      sensitiveOn,
      fromDate,
      toDate,
    }),
  )
  const liveMonths = $derived(lockScope ? null : months)
  const scope = $derived(
    live && snapshotScope.categories
      ? liveScope({ categories: snapshotScope.categories, months: liveMonths }, new Date())
      : snapshotScope,
  )
  const categories = $derived(scope.categories)
  // Nothing chosen — not "everything". The create button disables and says so
  // rather than falling through to a share that carries the whole record.
  const nothingSelected = $derived(categories === null)

  // Short-circuit the empty selection to nothing (rather than leaning on
  // filterEventsForScope's null = all-non-sensitive fallback) so the count and
  // preview never imply data a disabled create couldn't send.
  const selection = $derived(
    nothingSelected ? { events: [], curation: [] } : selectForShare(source, scope, includePastMeds),
  )
  // The same subset and overlay reach the count, the preview and every way of
  // sending it. Hidden things are in none of them, which e2e/doctor-share.spec.ts
  // holds ("a hidden entry never reaches the bundle", "a hidden problem never
  // reaches the bundle").
  const scopedEvents = $derived(selection.events)
  const carriedCuration = $derived(selection.curation)
  // The preview shows exactly the overlay the recipient will get.
  const previewStatus = $derived(statusMapFrom(carriedCuration))
  const previewNames = $derived(nameMapFrom(carriedCuration))
  const previewRegimen = $derived(regimenMapFrom(carriedCuration))
  const previewAllergy = $derived(allergyMapFrom(carriedCuration))
  const previewPriority = $derived(priorityMapFrom(carriedCuration))
  const previewTargets = $derived(targetMapFrom(carriedCuration))
  // Folded from the same scoped events and carried curation the bundle ships,
  // for the pharmacy branch of the preview below.
  const previewSummary = $derived(
    buildSummary(scopedEvents, {
      status: previewStatus,
      names: previewNames,
      regimen: previewRegimen,
      allergy: previewAllergy,
      priority: previewPriority,
    }),
  )
  // Whether the meds-scope toggle is relevant: only when there is at least one
  // past med in the selection to include or exclude.
  const hasPastMeds = $derived.by(() => {
    if (nothingSelected) return false
    const statuses = statusMapFrom(source.curation)
    return selectForShare(source, scope, true).events.some(
      (se) => isMedicationEvent(se.event) && statuses.get(curationKey(se.event)) === 'inactive',
    )
  })
  // Paper records and imported source documents both travel inside the share
  // bundle (their bytes are inlined), so surface both counts honestly — they're
  // what can push a share toward the relay's size cap.
  const pageCount = $derived(referencedAttachmentShas(scopedEvents).length)
  const documentCount = $derived(referencedDocumentShas(scopedEvents).length)

  // Reads the RESOLVED categories, never the raw controls: under a lock the two
  // differ, and a description sourced from the controls would name data the
  // share does not carry.
  const scopeDescription = $derived.by(() => {
    let dates = 'all dates'
    if (live) dates = liveReach(liveMonths)
    else if (scope.fromIso && scope.toIso) dates = `${fromDate} to ${toDate}`
    else if (scope.fromIso) dates = `from ${fromDate}`
    else if (scope.toIso) dates = `through ${toDate}`
    return `${describeCategories(categories ?? [])}; ${dates}`
  })

  const endDay = (day: string): string =>
    new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })

  function optinSubcopy(cat: Category): string {
    const prefix = cat === 'mind' ? 'Mood and gratitude. ' : ''
    return prefix + (sensitiveOn.has(cat) ? 'Included in this share.' : 'Left out unless you turn it on.')
  }

  // --- delivery: a relay link (the shipped path) or a handed-over file ---
  // The passphrase toggle is ON by default (the owner's decision): a
  // file at rest stays ciphertext unless the owner deliberately embeds the key.
  let usePassphrase = $state(true)

  // --- create / result ---
  let busy = $state(false)
  let error = $state('')
  let result = $state<{ link: string; description: string; live: boolean } | null>(null)
  let copied = $state(false)

  // File-share result: the exported file plus its once-shown passphrase.
  let fileResult = $state<FileShareExport | null>(null)
  let passphraseCopied = $state(false)

  async function createFile() {
    if (!session.identity) return
    busy = true
    error = ''
    try {
      const exported = await createFileShare({
        identity: session.identity,
        events: scopedEvents,
        curation: carriedCuration,
        mode: usePassphrase ? 'passphrase' : 'embedded',
      })
      // Hand the file to the browser's download flow (no relay, no network).
      downloadBlob(
        exported.filename,
        new Blob([exported.bytes as BlobPart], { type: 'application/octet-stream' }),
      )
      // History only — no key material, no passphrase (see recordFileShare).
      await recordFileShare({
        mode: exported.mode,
        scopeDescription,
        createdAt: new Date().toISOString(),
      })
      fileResult = exported
      oncreated?.()
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not create the share file.'
    } finally {
      busy = false
    }
  }

  async function copyPassphrase(phrase: string) {
    await navigator.clipboard.writeText(phrase)
    passphraseCopied = true
    setTimeout(() => (passphraseCopied = false), 2000)
  }

  async function create() {
    if (!session.identity || !relay) return
    busy = true
    error = ''
    try {
      if (live) {
        const { link } = await createLiveLink({
          relay,
          identity: session.identity,
          relayOrigin,
          label,
          categories: categories ?? [],
          months: liveMonths,
          pastMeds: includePastMeds,
          // Through the end of that day, here.
          ends: new Date(`${endsOn}T23:59:59`).toISOString(),
        })
        result = { link: shareLink(link, appOrigin), description: scopeDescription, live }
      } else {
        const { record, link } = await createDoctorShare({
          relay,
          identity: session.identity,
          events: scopedEvents,
          curation: carriedCuration,
          scopeDescription,
          expiryDays,
          appOrigin,
          relayOrigin,
        })
        result = { link, description: record.scopeDescription, live }
      }
      oncreated?.()
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not create the share.'
    } finally {
      busy = false
    }
  }

  async function copy(link: string) {
    await navigator.clipboard.writeText(link)
    copied = true
    setTimeout(() => (copied = false), 2000)
  }

  function reset() {
    result = null
    fileResult = null
    showPreview = false
    error = ''
  }

  onMount(async () => {
    source = await loadShareSource()
  })
  onMount(async () => {
    relayCan = (await relay?.endsForGood().catch(() => null)) ?? null
  })
</script>

<Sheet {onclose}>
  {#if result}
    <h2>{result.live ? 'Live link ready' : 'Share ready'}</h2>
    <p class="muted">{result.description}</p>
    {#if result.live}
      <p class="muted" data-testid="share-live-ready">
        The same link and QR show newer entries as your devices update it, until {endDay(endsOn)}.
      </p>
    {/if}

    <!-- App-generated link, never user input; the string is a URL this app just
         built, so there is nothing here for a hostile value to exploit. -->
    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
    <div class="qr" data-testid="share-qr">{@html renderSVG(result.link, { border: 2 })}</div>

    <p class="data link" data-testid="share-link">{result.link}</p>
    <div class="row">
      <button class="primary" onclick={() => copy(result!.link)} data-testid="copy-share-link">
        {copied ? 'Copied' : 'Copy link'}
      </button>
    </div>

    <p class="honest" data-testid="share-honest">{HONEST_COPY}</p>

    <div class="row">
      <button class="ghost" onclick={reset} data-testid="share-another">Share something else</button>
      <button onclick={onclose} data-testid="share-done">Done</button>
    </div>
  {:else if fileResult}
    <!-- File-share result: the file has downloaded; if it is passphrase-
         protected, show the phrase ONCE for the owner to convey separately. -->
    <h2>File saved</h2>
    <p class="muted">{scopeDescription}</p>
    <p class="filename data" data-testid="file-share-name">{fileResult.filename}</p>

    {#if fileResult.large}
      <p class="hint warn" data-testid="file-share-large">
        This file is large ({Math.round(fileResult.sizeBytes / (1024 * 1024))} MB) — some channels
        may balk. It still saved fine.
      </p>
    {/if}

    {#if fileResult.passphrase}
      <div class="passphrase-box" data-testid="file-share-passphrase-box">
        <p class="passphrase-label">Passphrase — shown once</p>
        <p class="passphrase data" data-testid="file-share-passphrase">{fileResult.passphrase}</p>
        <button
          class="primary"
          onclick={() => copyPassphrase(fileResult!.passphrase!)}
          data-testid="copy-file-passphrase"
        >
          {passphraseCopied ? 'Copied' : 'Copy passphrase'}
        </button>
      </div>
      <p class="honest" data-testid="file-passphrase-instructions">
        Give this passphrase to the recipient separately — say it aloud, or send it through a
        different channel than the file. It is shown once and never saved; the file stays scrambled
        without it.
      </p>
    {:else}
      <p class="honest" data-testid="file-embedded-note">
        This file carries its own key — anyone who receives it can open it, like handing over an
        unlocked folder. No passphrase to convey.
      </p>
    {/if}

    <p class="honest" data-testid="file-open-instructions">
      The recipient opens it at <span class="data">{appOrigin}/#/s</span> and chooses the file — no
      account needed.
    </p>
    <p class="honest" data-testid="file-share-honest">{FILE_HONEST_COPY}</p>

    <div class="row">
      <button class="ghost" onclick={reset} data-testid="share-another">Share something else</button>
      <button onclick={onclose} data-testid="share-done">Done</button>
    </div>
  {:else}
    <h2>Share with a doctor</h2>
    <p class="muted">
      Package part of your record under a fresh key. Send a link (or QR) through the relay, or save
      a file to hand over yourself — either way it only opens what you picked, no account needed on
      their end.
    </p>

    <section class="stack">
      <h3>How to share</h3>
      <div class="seg" style:max-width="22rem">
        <button
          type="button"
          aria-pressed={delivery === 'link'}
          disabled={!relay}
          onclick={() => relay && (delivery = 'link')}
          data-testid="delivery-link"
        >
          Share link
        </button>
        <button
          type="button"
          aria-pressed={delivery === 'file'}
          onclick={() => (delivery = 'file')}
          data-testid="delivery-file"
        >
          Save as file
        </button>
      </div>
      <p class="hint muted">
        {#if delivery === 'link'}
          Uploaded to your relay under a one-off key; expires on its own and can be revoked.
        {:else}
          A file you hand over out of band (AirDrop, a USB stick, a portal upload). No relay, no
          expiry, and it cannot be revoked once handed over.
        {/if}
      </p>

      {#if delivery === 'link'}
        <div class="optin">
          <button
            type="button"
            role="switch"
            class="optin-row"
            aria-checked={keepCurrent}
            disabled={relayCan !== true}
            onclick={() => {
              keepCurrent = !keepCurrent
              showPreview = false
            }}
            data-testid="share-keep-current"
          >
            <span class="optin-text">
              <span class="optin-name">Keep this link current</span>
              <span class="optin-sub muted" data-testid="share-keep-current-note">
                {#if relayCan === false}
                  {RELAY_TOO_OLD}
                {:else if relayCan === null}
                  Your relay has not answered, so this is not available yet.
                {:else}
                  The same link and QR show newer entries until you revoke it or it ends.
                {/if}
              </span>
            </span>
            <span class="switch" aria-hidden="true"><span class="knob"></span></span>
          </button>
        </div>
        {#if live}
          <p class="hint muted">
            It updates while one of your devices is open and syncing, so it is not real-time, and the page tells the
            doctor when it was last updated. If none of them is opened for 30 days, the link ends. What you hide later
            is gone from the next update.
          </p>
          <label class="field">
            Who is it for?
            <input type="text" maxlength="80" placeholder="Dr. Rao" bind:value={label} data-testid="share-live-label" />
          </label>
          <p class="hint muted">Only for your own list. The doctor does not see it.</p>
        {/if}
      {/if}
    </section>

    <section class="stack">
      <h3>What to include</h3>
      {#if lockScope}
        <!-- Opened to share one thing, so there is nothing to choose. The line
             states the scope rather than showing disabled controls, which would
             read as something the reader could still change. -->
        <p class="locked-scope" data-testid="share-scope-locked">{scopeDescription}</p>
      {:else}
        {#if live}
          <div class="seg" role="group" aria-label="How far back">
            {#each LIVE_MONTHS as choice (choice)}
              <button
                type="button"
                aria-pressed={months === choice}
                onclick={() => {
                  months = choice
                  showPreview = false
                }}
                data-testid="share-months-{choice ?? 'all'}"
              >
                {choice === null ? 'All dates' : `${choice} months`}
              </button>
            {/each}
          </div>
          <p class="hint muted">
            {#if months === null}
              Everything in the categories below, whenever it is from.
            {:else}
              The last {months} months, moving with the calendar. A medication or problem first recorded before then, or
              with no date, is left out.
            {/if}
          </p>
        {:else}
        <div class="dates">
        <label>
          From
          <input
            type="date"
            bind:value={fromDate}
            onchange={() => (showPreview = false)}
            data-testid="share-from"
          />
        </label>
        <label>
          To
          <input
            type="date"
            bind:value={toDate}
            onchange={() => (showPreview = false)}
            data-testid="share-to"
          />
        </label>
      </div>
      <p class="hint muted">Leave dates empty for your whole history.</p>
        {/if}

      <div class="chips" role="group" aria-label="Categories">
        {#each nonSensitiveCategories as cat (cat)}
          <button
            type="button"
            class="chip {CATEGORY_META[cat].hueClass}"
            aria-pressed={selected.has(cat)}
            onclick={() => toggle(cat)}
            data-testid="share-cat-{cat}"
          >
            <span class="glyph">{CATEGORY_META[cat].glyph}</span>
            {CATEGORY_META[cat].label}
          </button>
        {/each}
      </div>
      <p class="hint muted">
        Everything above starts included — deselect what you don't want to share. Cycle and Mind are
        opt-in below.
      </p>
        {#if nothingSelected}
          <p class="hint warn" data-testid="share-nothing-selected">
            Nothing selected — choose at least one category.
          </p>
        {/if}

        <div class="optin" role="group" aria-label="Opt-in">
        <p class="optin-label">Opt-in</p>
        {#each sensitiveCategories as cat (cat)}
          <button
            type="button"
            role="switch"
            class="optin-row {CATEGORY_META[cat].hueClass}"
            aria-checked={sensitiveOn.has(cat)}
            onclick={() => toggleSensitive(cat)}
            data-testid="optin-{cat}"
          >
            <span class="optin-text">
              <span class="optin-name">
                <span class="glyph">{CATEGORY_META[cat].glyph}</span>
                {CATEGORY_META[cat].label}
              </span>
              <span class="optin-sub muted">{optinSubcopy(cat)}</span>
            </span>
            <span class="switch" aria-hidden="true"><span class="knob"></span></span>
          </button>
          {/each}
        </div>
      {/if}

      {#if hasPastMeds}
        <div class="optin" role="group" aria-label="Medications">
          <button
            type="button"
            role="switch"
            class="optin-row cat-med"
            aria-checked={includePastMeds}
            onclick={() => {
              includePastMeds = !includePastMeds
              showPreview = false
            }}
            data-testid="share-include-past-meds"
          >
            <span class="optin-text">
              <span class="optin-name">
                <span class="glyph">{CATEGORY_META.med.glyph}</span>
                Include stopped medications
              </span>
              <span class="optin-sub muted"
                >{includePastMeds
                  ? 'Stopped medications are grouped separately for the reader.'
                  : 'Only current medications are shared.'}</span
              >
            </span>
            <span class="switch" aria-hidden="true"><span class="knob"></span></span>
          </button>
        </div>
      {/if}
    </section>

    {#if live}
      <section class="stack">
        <h3>Link ends</h3>
        <input
          type="date"
          aria-label="Link ends on"
          min={firstEnd}
          max={lastEnd}
          bind:value={endsOn}
          data-testid="share-live-ends"
        />
        {#if !endsOnValid}
          <p class="hint warn" data-testid="share-live-ends-invalid">Choose a day within the next year.</p>
        {/if}
      </section>
    {:else if delivery === 'link'}
      <section class="stack">
        <h3>Link expires</h3>
        <div class="seg" style:max-width="18rem">
          {#each EXPIRY_CHOICES as choice (choice.days)}
            <button
              type="button"
              aria-pressed={expiryDays === choice.days}
              onclick={() => (expiryDays = choice.days)}
              data-testid="share-expiry-{choice.days}"
            >
              {choice.label}
            </button>
          {/each}
        </div>
      </section>
    {:else}
      <section class="stack">
        <h3>Protection</h3>
        <div class="optin" role="group" aria-label="Passphrase">
          <button
            type="button"
            role="switch"
            class="optin-row"
            aria-checked={usePassphrase}
            onclick={() => (usePassphrase = !usePassphrase)}
            data-testid="file-passphrase-toggle"
          >
            <span class="optin-text">
              <span class="optin-name">Protect with a passphrase</span>
              <span class="optin-sub muted">
                {#if usePassphrase}
                  The file stays scrambled. We generate a short passphrase, shown once — you convey
                  it to the recipient separately.
                {:else}
                  The key travels inside the file: anyone who gets the file can open it, like handing
                  over an unlocked folder.
                {/if}
              </span>
            </span>
            <span class="switch" aria-hidden="true"><span class="knob"></span></span>
          </button>
        </div>
      </section>
    {/if}

    <section class="stack">
      <p class="count" data-testid="share-count">
        {scopedEvents.length} entr{scopedEvents.length === 1 ? 'y' : 'ies'} selected
        {#if pageCount > 0}
          <span class="muted" data-testid="share-pages"
            >· includes 📷 {pageCount} photo {pageCount === 1 ? 'page' : 'pages'}</span
          >
        {/if}
        {#if documentCount > 0}
          <span class="muted" data-testid="share-documents"
            >· 📄 {documentCount} {documentCount === 1 ? 'document' : 'documents'}</span
          >
        {/if}
      </p>
      <button
        class="ghost"
        onclick={() => (showPreview = !showPreview)}
        data-testid="share-preview-toggle"
      >
        {showPreview ? 'Hide preview' : 'Preview what they see'}
      </button>
      {#if showPreview}
        <div class="preview" data-testid="share-preview">
          {#key scopedEvents}
            {#if live}<WatchedMeasures events={scopedEvents} priority={previewPriority} targets={previewTargets} />{/if}
            {#if isMedicationOnlyBundle(scopedEvents)}
              <!-- Same branch the recipient takes (ShareView), so "Preview what
                   they see" stays literally true for a meds-only share. -->
              <PharmacyMedList
                medications={previewSummary.medications}
                takenRecently={previewSummary.takenRecently}
                allergies={null}
                createdAt={new Date().toISOString()}
                showSizeControl={false}
              />
            {:else}
              <ClinicianSummary
                events={scopedEvents}
                readonly
                medicationsFirst={live}
                status={previewStatus}
                names={previewNames}
                regimen={previewRegimen}
                allergy={previewAllergy}
                priority={previewPriority}
                targets={previewTargets}
              />
            {/if}
          {/key}
        </div>
      {/if}
    </section>

    {#if error}
      <p class="error" data-testid="share-error">{error}</p>
    {/if}

    <div class="row">
      {#if delivery === 'link'}
        <button
          class="primary"
          disabled={busy || scopedEvents.length === 0 || (live && !endsOnValid)}
          onclick={create}
          data-testid="share-create"
        >
          {live ? 'Create live link' : 'Create share'}
        </button>
      {:else}
        <button
          class="primary"
          disabled={busy || scopedEvents.length === 0}
          onclick={createFile}
          data-testid="share-save-file"
        >
          Save file
        </button>
      {/if}
      <button class="ghost" onclick={onclose}>Cancel</button>
    </div>
    <p class="honest" data-testid="share-honest-create">
      {delivery === 'link' ? HONEST_COPY : FILE_HONEST_COPY}
    </p>
  {/if}
</Sheet>

<style>
  h2 {
    margin: 0 0 var(--space-2);
  }

  h3 {
    font-size: var(--text-sm);
    color: var(--muted);
    margin: 0 0 var(--space-2);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  section {
    margin-top: var(--space-5);
  }

  .stack {
    display: block;
  }

  /* Stacked, not side by side: a native date input has a wide, barely
     compressible intrinsic width, so two in a row overflow the sheet on a
     narrow screen. One per line sidesteps that entirely. */
  .dates {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }

  .dates label {
    display: block;
    min-width: 0;
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .dates input {
    width: 100%;
    max-width: 100%;
  }

  .field {
    display: block;
    margin-top: var(--space-3);
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .field input {
    width: 100%;
  }

  .optin-row:disabled {
    opacity: 1;
    cursor: default;
  }

  .hint {
    font-size: var(--text-xs);
    margin: var(--space-1) 0 0;
  }

  .locked-scope {
    margin: 0;
    font-size: var(--text-sm);
    color: var(--muted);
  }

  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-top: var(--space-3);
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    min-height: 36px;
    padding: 0 var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-full);
    background: var(--surface);
    color: var(--muted);
    font-size: var(--text-sm);
  }

  .chip[aria-pressed='true'] {
    background: var(--action-muted);
    color: var(--text);
    box-shadow: inset 0 0 0 1px var(--action);
  }

  .chip .glyph {
    /* Inherit the category hue class's color for just the glyph. */
    color: currentColor;
  }

  .hint.warn {
    color: var(--danger);
  }

  /* The opt-in group: a bordered surface box that visually separates the
     sensitive (cycle, mind) toggles from the ordinary category chips, so their
     "off unless you say so" nature reads at a glance. */
  .optin {
    margin-top: var(--space-4);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    padding: var(--space-2) var(--space-3);
  }

  .optin-label {
    font-size: var(--text-xs);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    margin: var(--space-1) 0;
  }

  .optin-row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    padding: var(--space-2) 0;
    background: none;
    border: none;
    border-top: 1px solid var(--border);
    text-align: left;
    color: var(--text);
  }

  .optin-text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .optin-name {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--text-sm);
  }

  .optin-name .glyph {
    /* The hue class colors just the glyph, as the chips do. */
    color: currentColor;
  }

  .optin-sub {
    font-size: var(--text-xs);
    color: var(--muted);
  }

  /* A checkbox-based switch built from the button's aria-checked state — no
     dependency on a shared switch component (the app has none yet). The track
     and knob are theme-token driven so it reads in light and dark. */
  .switch {
    flex: none;
    position: relative;
    width: 40px;
    height: 24px;
    border-radius: var(--radius-full);
    background: var(--border);
    transition: background 0.15s ease;
  }

  .knob {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: var(--surface);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 0.15s ease;
  }

  .optin-row[aria-checked='true'] .switch {
    background: var(--action);
  }

  .optin-row[aria-checked='true'] .knob {
    transform: translateX(16px);
  }

  .count {
    font-size: var(--text-sm);
    margin: 0 0 var(--space-2);
  }

  .preview {
    margin-top: var(--space-3);
    max-height: 24rem;
    overflow-y: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: var(--space-3);
  }

  .qr :global(svg) {
    display: block;
    width: 100%;
    max-width: 16rem;
    height: auto;
    margin: var(--space-4) auto;
    background: #fff;
    padding: var(--space-2);
    border-radius: var(--radius-sm);
  }

  .link {
    word-break: break-all;
    font-size: var(--text-xs);
    background: var(--surface);
    padding: var(--space-2);
    border-radius: var(--radius-sm);
  }

  .honest {
    font-size: var(--text-xs);
    line-height: 1.5;
    color: var(--muted);
    margin: var(--space-4) 0 0;
  }

  .filename {
    font-size: var(--text-sm);
    background: var(--surface);
    padding: var(--space-2);
    border-radius: var(--radius-sm);
    overflow-wrap: anywhere;
  }

  /* The once-shown passphrase gets a bordered, prominent box — it is the one
     piece of state the owner must capture before leaving this screen. */
  .passphrase-box {
    margin-top: var(--space-4);
    border: 1px solid var(--action);
    border-radius: var(--radius-sm);
    padding: var(--space-3);
    text-align: center;
  }

  .passphrase-label {
    font-size: var(--text-xs);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    margin: 0 0 var(--space-2);
  }

  .passphrase {
    font-size: var(--text-lg);
    line-height: 1.5;
    overflow-wrap: anywhere;
    margin: 0 0 var(--space-3);
  }

  .row {
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
    margin-top: var(--space-3);
  }
</style>
