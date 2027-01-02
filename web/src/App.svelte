<script lang="ts">
  import { onMount } from 'svelte'
  import { initSvastha } from './lib/svastha'
  import { hasVault, unlockWithKey } from './lib/keyvault'
  import { collectKey } from './lib/handoff'
  import { finishRemovals } from './lib/records'
  import { loadHeld } from './lib/held.svelte'
  import { locked, session, setSession } from './lib/session.svelte'
  import { get } from './lib/db'
  import { RelayClient } from './lib/relay'
  import { connectRelay } from './lib/vault'
  import { syncTeardown, noteSyncFailure } from './lib/sync'
  import { ensureCurationSigned } from './lib/curation'
  import { again, route } from './lib/router.svelte'
  import { loadTheme, applyTheme } from './lib/theme'
  import { isWide } from './lib/page-width'
  import { refreshDictionaryStatus } from './lib/dictionary'
  import Onboard from './routes/Onboard.svelte'
  import Unlock from './routes/Unlock.svelte'
  import Today from './routes/Today.svelte'
  import RecordView from './routes/RecordView.svelte'
  import Search from './routes/Search.svelte'
  import Log from './routes/Log.svelte'
  import PersonLog from './routes/PersonLog.svelte'
  import PersonSuggestions from './routes/PersonSuggestions.svelte'
  import Settings from './routes/Settings.svelte'
  import SettingsReminders from './routes/settings/Reminders.svelte'
  import SettingsAppearance from './routes/settings/Appearance.svelte'
  import SettingsSecurity from './routes/settings/Security.svelte'
  import SettingsSync from './routes/settings/Sync.svelte'
  import SettingsNotifications from './routes/settings/Notifications.svelte'
  import SettingsAI from './routes/settings/AI.svelte'
  import SettingsData from './routes/settings/Data.svelte'
  import SettingsAbout from './routes/settings/About.svelte'
  import Share from './routes/Share.svelte'
  import SharePeople from './routes/share/People.svelte'
  import ShareDoctor from './routes/share/Doctor.svelte'
  import Proposals from './routes/Proposals.svelte'
  import Medications from './routes/Medications.svelte'
  import MedicationsPharmacy from './routes/MedicationsPharmacy.svelte'
  import Documents from './routes/Documents.svelte'
  import DescribeDocuments from './routes/DescribeDocuments.svelte'
  import DocumentList from './routes/DocumentList.svelte'
  import DocumentPage from './routes/DocumentPage.svelte'
  import Symptoms from './routes/Symptoms.svelte'
  import Import from './routes/Import.svelte'
  import Correlate from './routes/Correlate.svelte'
  import Measure from './routes/Measure.svelte'
  import AddRecord from './routes/AddRecord.svelte'
  import RemoveRecord from './routes/RemoveRecord.svelte'
  import HandOver from './routes/HandOver.svelte'
  import AppNav from './components/AppNav.svelte'
  import ShareView from './components/ShareView.svelte'
  import AppHeader from './components/AppHeader.svelte'
  import { loadNotifications } from './lib/notifications'
  import {
    startInviteNotifications,
    startProposalNotifications,
    scanForNotifications,
  } from './lib/notification-sources'

  let ready = $state(false)
  let vaultExists = $state(false)

  // A share link (`#/s/…`) or a file-open entry (`#/s`) is a cold, account-less
  // entry point: it must NOT touch the vault at all — no `hasVault` read, no
  // onboarding, no unlock, no sync — so the normal boot is gated behind this.
  // ShareView keeps everything in memory for the tab's life. Read once at mount:
  // a share is a fresh tab.
  const isShare = route.path === '/s/:frag' || route.path === '/s'

  /** Carry on unlocked after switching records. Anything amiss leaves the lock. */
  async function resume(): Promise<void> {
    const key = await collectKey()
    if (!key || !vaultExists) return
    try {
      const { identity, vaultKey, wrapKey } = await unlockWithKey(key)
      setSession(identity, vaultKey, wrapKey)
    } catch (err) {
      console.warn('resuming after a switch:', err)
    }
  }

  onMount(async () => {
    applyTheme(await loadTheme())
    await initSvastha()
    if (!isShare) {
      vaultExists = await hasVault()
      await resume()
      void loadHeld()
      void finishRemovals()
    }
    ready = true
    // Hydrate the dictionary status store from disk once per session. It backs
    // more than the Settings screen it was written for: the summary's unnamed-
    // row hint reads `enabled` to decide between "the dictionary may name it
    // after an update" and "download the code dictionary in Settings". Left
    // unhydrated it defaults to disabled, so a vault with the dictionary
    // installed and current was still telling its owner to go and download it.
    // Not awaited above `ready`: nothing on first paint depends on it.
    void refreshDictionaryStatus()
  })

  // Re-check after onboarding completes (initVault runs, then navigates here).
  $effect(() => {
    if (ready && route.path === '/' && !vaultExists) {
      hasVault().then((v) => (vaultExists = v))
    }
  })

  // Bring sync up whenever a session unlocks with a relay already configured
  // (Onboard's restore-with-relay flow starts it itself), and tear it down on
  // lock/logout — reads `locked()` reactively, so this reruns on exactly
  // those transitions.
  $effect(() => {
    if (isShare) return
    if (!ready || locked()) {
      syncTeardown()
      return
    }
    const identity = session.identity
    // One-time on first unlock after this version: re-sign any pre-signing
    // curation records in place (see curation.ts's `migrateCurationToSigned`).
    // Idempotent and relay-independent, so it runs here regardless of whether a
    // relay is configured; a configured relay picks up the re-pushed blobs on
    // the next drain.
    void ensureCurationSigned()
    get<string>('prefs', 'relayUrl').then((url) => {
      if (url && identity) {
        // Caught, not floating: a rejection here (keyring reconcile failed, relay
        // unreachable at unlock) means `syncInit` never ran, so the engine holds
        // no relay client and every later "Sync now" returns at `pullAll`'s guard
        // — silently, and with the relay panel still showing a URL as if
        // connected. Surface it instead.
        connectRelay(new RelayClient(url, identity)).catch(noteSyncFailure)
      }
    })
  })

  // Local notification inbox: hydrate it and light up its client-local sources
  // once a session is unlocked, tearing the invite subscription down on lock.
  // Same gating as the sync effect above (never during the cold share path).
  let inviteUnsub: (() => void) | null = null
  let proposalUnsub: (() => void) | null = null
  $effect(() => {
    if (isShare || !ready || locked() || !vaultExists) {
      inviteUnsub?.()
      inviteUnsub = null
      proposalUnsub?.()
      proposalUnsub = null
      return
    }
    loadNotifications()
    inviteUnsub ??= startInviteNotifications()
    proposalUnsub ??= startProposalNotifications()
    scanForNotifications()
  })

  const inApp = $derived(!isShare && ready && vaultExists && !locked())
</script>

<div class="app" class:railed={inApp}>
{#if inApp}<AppNav />{/if}
<main class:wide={isShare || inApp}>
  {#if isShare}
    {#if ready}
      <ShareView />
    {:else}
      <p class="muted" data-testid="loading">Loading…</p>
    {/if}
  {:else if !ready}
    <p class="muted" data-testid="loading">Loading…</p>
  {:else if !vaultExists}
    <Onboard onCreated={() => (vaultExists = true)} />
  {:else if locked()}
    <Unlock />
  {:else}
    {#if route.path !== '/log/:kind' && route.path !== '/person/:ed/log/:kind'}
      <AppHeader showBack={route.path !== '/'} />
    {/if}

    <div class="page" class:read={!isWide(route.path)}>
    {#if route.path === '/log/:kind'}
      {#key again.count}<Log kind={route.params.kind} />{/key}
    {:else if route.path === '/person/:ed/log/:kind'}
      {#key again.count}<PersonLog ed={route.params.ed} kind={route.params.kind} />{/key}
    {:else if route.path === '/person/:ed/suggestions'}
      <PersonSuggestions ed={route.params.ed} />
    {:else if route.path === '/person/:ed/reminders'}
      {#key route.params.ed}<SettingsReminders ed={route.params.ed} />{/key}
    {:else if route.path === '/person/:ed/measure/:key'}
      {#key `${route.params.ed}/${route.params.key}`}<Measure ed={route.params.ed} key={route.params.key} />{/key}
    {:else if route.path === '/timeline'}
      <RecordView view="timeline" />
    {:else if route.path === '/summary'}
      <RecordView view="summary" />
    {:else if route.path === '/search'}
      <Search />
    {:else if route.path === '/settings'}
      <Settings />
    {:else if route.path === '/settings/reminders'}
      <SettingsReminders />
    {:else if route.path === '/settings/appearance'}
      <SettingsAppearance />
    {:else if route.path === '/settings/security'}
      <SettingsSecurity />
    {:else if route.path === '/settings/sync'}
      <SettingsSync />
    {:else if route.path === '/settings/notifications'}
      <SettingsNotifications />
    {:else if route.path === '/settings/ai'}
      <SettingsAI />
    {:else if route.path === '/settings/data'}
      <SettingsData />
    {:else if route.path === '/settings/about'}
      <SettingsAbout />
    {:else if route.path === '/share'}
      <Share />
    {:else if route.path === '/share/people'}
      <SharePeople />
    {:else if route.path === '/share/doctor'}
      <ShareDoctor />
    {:else if route.path === '/proposals'}
      <Proposals />
    {:else if route.path === '/person/:ed'}
      {#key route.params.ed}<Today ed={route.params.ed} />{/key}
    {:else if route.path === '/person/:ed/timeline'}
      <RecordView ed={route.params.ed} view="timeline" />
    {:else if route.path === '/person/:ed/summary'}
      <RecordView ed={route.params.ed} view="summary" />
    {:else if route.path === '/import'}
      <Import />
    {:else if route.path === '/records/add'}
      <AddRecord />
    {:else if route.path === '/records/remove'}
      <RemoveRecord />
    {:else if route.path === '/records/handover'}
      <HandOver />
    {:else if route.path === '/correlate'}
      <Correlate />
    {:else if route.path === '/measure/:key'}
      {#key route.params.key}<Measure key={route.params.key} />{/key}
    {:else if route.path === '/medications'}
      <Medications />
    {:else if route.path === '/symptoms'}
      <Symptoms />
    {:else if route.path === '/documents'}
      <Documents />
    {:else if route.path === '/documents/all'}
      <DocumentList />
    {:else if route.path === '/documents/from/:provider'}
      {#key route.params.provider}<DocumentList provider={route.params.provider} />{/key}
    {:else if route.path === '/documents/describe'}
      <DescribeDocuments />
    {:else if route.path === '/documents/:id'}
      {#key route.params.id}<DocumentPage id={route.params.id} />{/key}
    {:else if route.path === '/medications/pharmacy'}
      <MedicationsPharmacy />
    {:else}
      <Today />
    {/if}
    </div>
  {/if}
</main>
</div>

<style>
  /* The rail (and its breakpoints) is the shared package's; this is the room
     the rest of the page leaves for it. */
  @media screen and (min-width: 720px) {
    .railed {
      --rail-inset: var(--rail-compact);
      display: flex;
    }
  }
  @media screen and (min-width: 1100px) {
    .railed {
      --rail-inset: var(--rail-wide);
    }
  }

  main {
    width: 100%;
    min-width: 0;
    max-width: 40rem;
    margin: 0 auto;
    /* Offset the top for the status bar/notch (viewport-fit=cover extends
       content under it in standalone PWA mode; the inset is 0 in Safari, so
       this is harmless there). Horizontal insets guard the landscape notch;
       the bottom already reserved its inset. */
    padding-top: calc(var(--space-5) + env(safe-area-inset-top));
    padding-bottom: calc(var(--space-7) + env(safe-area-inset-bottom));
    padding-left: max(var(--space-4), env(safe-area-inset-left));
    padding-right: max(var(--space-4), env(safe-area-inset-right));
    /* dvh tracks the visible viewport; 100vh on iOS Safari is the taller
       URL-bar-hidden height, which rendered the page taller than the screen and
       let it stick scrolled to the bottom (cutting off the top). vh is the
       fallback for browsers without dvh. */
    min-height: 100vh;
    min-height: 100dvh;
  }

  /* One width for every page, so the header stays put between them; a page that
     is a form or a list of settings holds its content to a reading width. */
  @media screen and (min-width: 720px) {
    main.wide {
      max-width: var(--page);
      padding-left: var(--space-5);
      padding-right: var(--space-5);
    }
    .railed main {
      margin: 0;
    }
    .page.read {
      max-width: var(--read);
    }
  }
  @media screen and (min-width: 1100px) {
    main.wide {
      padding-left: var(--space-6);
      padding-right: var(--space-6);
    }
  }

  /* The mark floats over the corner of every screen; without this the last
     control on a page would end up under it, with nothing left to scroll. */
  @media screen and (max-width: 719.98px) {
    .railed main {
      padding-bottom: calc(96px + env(safe-area-inset-bottom));
    }
  }

</style>
