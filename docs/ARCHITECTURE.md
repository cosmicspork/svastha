# Architecture

Svastha is personal health management for yourself and the people you care for,
which also holds structured and unstructured medical records safely. It is
self-custodial, end-to-end encrypted and local-first: everything lives encrypted
on your devices, syncs through a relay that cannot read it, and is decrypted only
by keys derived from a seed phrase you alone hold.

This document is the source of truth for the design. Read it before changing the
trust contract: the crypto envelope, the event schema, or the relay protocol.

## Principles

- **Lived data.** What you record yourself comes first: vitals, symptoms,
  medications, food, and exercise, in one log, so reactions can be traced back to
  their inputs. The binding UX constraint is entry friction: logging must be fast
  enough to happen every day, or the record never contains the data that makes
  patterns findable. The matching constraint on reading is an appointment with
  only a phone in hand. A coded clinical fact from an imported export is one
  input among several, beside documents and results typed in by hand, and no
  screen should need one to be useful.
- **Self-custody.** Keys are derived from a user-held BIP39 seed. No operator,
  including a hosted Svastha, holds keys or can read records.
- **Zero-knowledge infrastructure.** The relay sees ciphertext and routing
  metadata only. It is a dumb pipe, not a trusted service. Distinguish a
  centralized *service* (the thing to avoid) from centralized *infrastructure* (a
  relay that cannot read anything, which is fine and useful).
- **Local-first.** The app works offline against on-device storage. The network
  is for backup, sync, and sharing.

## Decisions

What Svastha deliberately does not do, and why:

- **No import of ordered prescriptions.** Ordered is not taken, and importing
  orders would fabricate a medication history. A test locks the C-CDA exclusion
  (section 66149-6); FHIR `MedicationRequest` is the same claim and is skipped.
- **No CPT names in the offline dictionary.** The AMA licenses codes and
  descriptors for royalties, with no equivalent of SNOMED's Global Patient Set. A
  CPT code falls through to the earlier display layers.
- **No code-less negative statements** ("No known drug allergies"). The app says
  "None recorded", never a clinical negative the vault cannot back.
- **No cycle predictions.** Cycle tracking records and never predicts.
- **Seeds are never co-held between capable adults.** Whoever holds a seed can
  never be revoked, so shared management is a grant, not a second seed holder.

Reversed on 30 December 2026. Search by meaning is built (see "Reading and
answering"), and so are reading handwriting, with a vision model the owner chooses
(see "Paper records"), and co-managers:

- **One writer per vault.** A co-manager, set up deliberately by the owner,
  writes into the owner's vault under their own key
  ([#256](https://github.com/cosmicspork/svastha/issues/256); see "Co-managers").

## The trust contract (`crates/core`)

`core` is the single source of truth for the security-critical code: the
encryption envelope and the event schema. It compiles to native (the relay)
and to WASM (web), so this code exists in exactly one place and cannot drift
between a TypeScript client and a Rust server.

`svastha_core::CONTRACT_VERSION` versions the on-the-wire format (envelope, event
schema, relay protocol). Independently deployed and self-hosted pieces will run
different builds, so the version is negotiated and changes are backward
compatible within a major. That "within a major" is now concrete: the negotiated
`CONTRACT_VERSION` (the wire version, reported at `GET /v0/info`) is separate from
the contract *major* embedded in every HKDF / signing label. Additive changes — a
new envelope kind, a new optional field — advance the wire version within a fixed
major, so no key rotates and no stored blob is orphaned; only a key-rotating break
bumps the major. `spec/` holds the written contract and language-neutral test
vectors so an auditor or a non-Rust reimplementation can validate against the same
bytes, and `spec/README.md`'s "Versioning" section is authoritative on the split.

## Identity and keys

A BIP39 seed phrase derives two keypairs via an HKDF over the seed:

- **X25519** for encryption (wrapping vault keys).
- **Ed25519** for signing (events and the relay auth handshake).

Each device and each person is an identity (a public key). The seed is the one
secret; recovery is social (a caregiver or family member is the backup), which
matters for non-technical and aging users and for jurisdictions where
unrecoverable loss is a problem.

## Vaults and grants

- A **vault** is a collection encrypted with a symmetric data key. It is the unit
  of sharing.
- **Sharing** wraps a vault's data key to a recipient's X25519 public key
  (envelope encryption). The relay never sees an unwrapped key.
- A **grant** generalizes sharing: a filter over events, a recipient, a mode
  (point-in-time snapshot, ongoing feed, or both), and terms (duration,
  revocability, purpose). Family and caregiver access are the
  same primitive at different settings. An ongoing grant is a
  subscription to the filtered tail of the append-only log.
- **Revocation** is key rotation, done through **key epochs** rather than bulk
  re-encryption. The vault key is a *keyring*: the original key is epoch 0, and a
  rotation mints a new epoch that future blobs seal under while every earlier epoch
  stays in the ring so existing blobs keep opening (an append-only log earns an
  append-only key history). Revoking re-keys each still-trusted grantee to the new
  keyring and hands the revoked identity nothing. It cannot retract what was
  already decrypted or the old-epoch material a party already holds — the UX must
  say so — but everything sealed after the rotation is beyond the revoked party.
  The keyring, its opaque mergeable epoch ids, and the AAD epoch marker are
  specified in `spec/README.md`'s "Key epochs" section.
- **Key discovery** is out of band (in-person QR, short verification codes),
  because the sharing graph is mostly people who physically meet.

The first shipped slice of this model is deliberately narrow: **whole-vault,
ongoing, read-only sharing between two people.** Each vault
has a single writer unless the owner makes someone a co-manager (see
"Co-managers"): the owner logs, the other person reads. The relay learns only the grant edge
(routing metadata, consistent with zero-knowledge); the wrapped vault key travels
through a store-and-forward mailbox. Richer grant terms remain later work, and
revocation is still key rotation with the same
caveat: it cannot retract already-decrypted data, and the UI must say so. (The
relay's grant and mailbox endpoints are specified in the Relay section below;
the wire contract is in `spec/README.md`.)

**Roles** sit on top of that grant. For each person the owner signs a role
statement naming a role and the categories it covers, and the other person's app
reads and stores only those. The latest statement is the one in force, so a
change is a new statement, needs no new key, and reaches the owner's other
devices by ordinary sync. The roles are viewer, contributor
([#255](https://github.com/cosmicspork/svastha/issues/255)) and co-manager
([#256](https://github.com/cosmicspork/svastha/issues/256)). The app offers
co-manager only where the relay advertises `co-writes`. Sensitive
categories stay out unless the owner names them. A grant from before roles has no
statement and reads as a viewer of everything, so nothing migrates.

The categories are **not** a cryptographic limit. The vault has one key, and a
household grant hands it over, so someone determined can read outside them, and a
build from before roles shows everything. The role screen says so before the owner
confirms. Narrowing a role removes what it no longer covers from the other
person's device when their app next syncs. Per-category keys
would make it a hard limit and are not planned. The wire contract is
`spec/README.md`'s "Role statement" section.

The second shipped slice is the **doctor share**: a *scoped, point-in-time*
share for a recipient with no Svastha identity — the person across the desk at
an appointment. The owner filters the record client-side (categories and a date
range), re-seals the subset under a fresh per-share key, and uploads it as one
sealed bundle the recipient fetches with an unguessable bearer token; the
per-share key travels only in the link's URL fragment (rendered as a QR
client-side), which browsers never send to any server. The vault key never
moves, and the relay holds only opaque ciphertext either way. Shares expire (7
days by default; the relay clamps and eventually sweeps them) and can be revoked
early, with the standard caveat that revocation cannot retract what was already
opened. Grants and shares are different trust shapes on the same zero-knowledge
relay: a grant is an ongoing feed to a *keyed* identity, a share is a bounded
handoff to a *keyless* one. The wire contract is `spec/README.md`'s "Shares"
section.

A share bundle also carries the owner's per-concept **curation** — the `status:`
(current/past, active/resolved), `name:` (display overrides), `regimen:`
(how a medication is actually taken), `allergy:` (an allergy's category, reaction,
and severity), `priority:` (pinned), and `target:` (the range the owner aims
for) records for the concepts and measures its events fold into — as signed records alongside the events, so the
recipient's clinician summary shows the owner's real current-vs-past list,
display-name overrides, schedule/route/prescriber detail, allergy reactions and
severity, pinned problems leading the list, and targets beside the readings they
cover, not a flat all-active guess. A captured page's `doc:` description
crosses with its page, and a `provider:` record crosses only when its typed name
is already in the bundle, on such a description or a visit. Only those eight namespaces cross
the boundary (never tags, hides, notes, favorites, reminders, or live-link records), and only for concepts
and measures actually in the bundle. A cleared `target:` record is not carried. A `priority:` record crosses only when its value is a
pin: a concept the owner *hid* never reaches the bundle at all — the sheet drops
its events before the scope filter, alongside event-level hides — so neither it
nor any record about it can be carried. The recipient **verifies each record against the same
signer that signed the events and drops any that fail** — the point of signing
curation: a keyless recipient holds the per-share key but is not the author, so
only a signature, not the AEAD seal, can attest a record wasn't tampered with in
transit. The create side excludes past-medication events by default (a
current-only list), with an opt-in to include them; resolved problems always
ride along, since a resolved problem is informative history. That ordering is
load-bearing for `regimen:` too: the meds-scope filter runs *before* the
curation narrowing, so an excluded past medication has no concept in the bundle
and its regimen is dropped with it — the carriage cannot hint at a medication
the share left out. Logged doses follow their standing medication: a past
medication's doses are dropped with it (even when its statement fell outside
the date range, since the doses alone would name it), a dose carries its
medication's curation into the bundle, and a dose with no standing medication
rides along like any event in the date scope. A recipient treats a bundle of
statements and doses as a med list (the pharmacy view, with each medication's
usage line and the dose-only ones listed, unnumbered, after it); doses alone
take the summary view, where they read as "Taken recently". Adding a
namespace here is additive: the array is tagged by each record's own key, so a
recipient predating `regimen:` verifies those records and then ignores them,
and the bundle version does not move.

A doctor share can also be a **live link**: the same token, key and QR, with the
bundle replaced whenever something in scope changes, until it is revoked or
reaches the end date its owner chose (at most a year). The scope is kept as
choices, not as a list of entries (explicit categories, "the last N months", and
whether stopped medications are included), and every update evaluates it afresh
through the same code a snapshot uses, so a concept hidden later is gone from the
next update. Three rules were chosen together:

- **The 30-day cap stands, and updating renews it.** An update asks for the end
  date and the relay clamps it, so a link that no device updates for 30 days ends
  for good. A link forgotten is a link that dies.
- **Ended is final.** The relay refuses an upload to a revoked or expired share
  with `410`, in one step with the write, so a device that has not heard of a
  revocation cannot reopen the link. An upload used to revive one. The app makes
  live links only on a relay that says it does this (`share-final` in
  `/v0/info`).
- **Any of the owner's devices keeps it current.** The token, key and scope sync
  as a `live:` curation record (below). The exposure is small, since each of those
  devices already holds the whole record. A device updates a link only after a
  pull that reached everything on the relay. One that is behind for another reason
  can still publish older data, until the next device's update corrects it.

An update that would pass the 8 MiB cap is not sent: the last version stays up
and the app says so. The bundle says it is live and when it ends, and its
`created_at` is when it was last updated, which the doctor's page shows along with
the fact that it is not real-time. The relay learns when each update happens and
how large it is.

Identity exchange for this slice is a single self-describing code —
`svastha1:{ed25519_hex}:{x25519_hex}:{label}` — shown as a QR and as
selectable text, exchanged out of band (in person, or over a channel both
people already trust) and pasted into the other person's Share screen. Neither
key is secret; what the code saves is transcription, and a short fingerprint
(derived from the Ed25519 key) lets both sides confirm they exchanged the
right code before granting anything.

### Co-managers

A co-manager logs and edits without the owner approving each entry. The rules are in
`spec/README.md`, "Co-manager entries"; the reasons:

- **Their own area at the relay** (`co-{their key}-…`), so a co-manager can never
  replace or remove what the owner wrote, and the relay can hold them to that
  without reading anything.
- **The owner's statements decide, not dates.** A co-manager chooses the date on
  their own entry. So ending a role lists what the owner had accepted, and nothing
  written afterwards counts, whatever date, key or relay it comes with.
- **Stored first, judged after.** A device keeps every well-formed `co-` entry and
  works out which count from the statements it has, so the two can arrive in any
  order and a changed role is applied to what is already there.
- **Kept apart on the device** (the `co_entries` store), because `events` and
  `curation` are pushed as the owner's own.
- **Cutting a role back** goes in this order: the relay stops taking their writes,
  the owner's app pulls, then it signs the statement listing what counts. A blob of
  theirs that cannot be read is left out, so it cannot hold the change up.
- **Shown at once, sent when it can be.** A co-manager's entry waits on their device
  while there is no connection. If the role ends first, it is never sent, and the
  app says so and keeps it.
- **They read the overlay they edit.** Only a co-manager's grant admits `cur-`. It
  holds every curation record, so their app keeps those about the categories they
  have and drops the rest, favorites and settings included, and `provider:`, so a
  provider shows to them as it was typed. The owner's name for
  each person is one of these (`person:`), so that all the owner's devices can say
  who logged an entry.

Everywhere an entry by a co-manager shows, it says who logged it. A doctor's app
keeps only what the sharing person signed, so the owner signs those entries again
for a share, with who logged them in `proposed` and their name in the bundle's
`people`. The doctor has that on the owner's word.

## Event model

Most clinical history is immutable history. The store is an append-only log of
typed, signed, stably-identified events, plus a thin mutable curation overlay
(tags, "current medication", corrections).

- Imported facts merge by union and de-duplication. Stable, content-addressed ids
  let the same immunization reported by two providers collapse to one.
- Self-tracked lifestyle data lives in the same log: symptoms, vitals, and
  exercise are observations, food is a `nutrition_intake` event, and a
  multi-part entry (a blood pressure reading, a several-item meal) is one event
  per component sharing an `effective_at` — grouping is presentational.
- Medications are two kinds of fact. A `medication_statement` is standing ("I
  take / was on this"); a `medication_dose` is a moment ("I took this, at this
  time" — a rescue-inhaler puff), so a dose log never reads as a med list. How
  a medication is taken, as an import source states it, is a `dosage` value on
  the statement: dose, free-text sig, frequency per period, timing code, as
  needed. Core validates a dosage (a closed set of period units, integer and
  decimal strings with one spelling each) so every reader can rely on its shape.
  It is signed history, distinct from the `regimen:` curation below — the
  owner's own mutable, free-text account of how they take it. The web writes
  both from the owner's side: "Add something I take" on the Medications page
  writes one self-sourced statement whose value is the name alone (so its
  concept never moves when the dose or schedule does) plus a `regimen:` record,
  and the Meds log writes a dose. A dose links to its standing medication by
  copying the statement's identity exactly — its `code`, or for a free-text
  med its text — so the dose's concept `medication_dose|{system}|{code}` and
  the statement's `medication_statement|{system}|{code}` differ only in the
  kind (one function, `standingKeyForDose` in `web/src/lib/summary.ts`, maps
  between them; no fuzzy matching). A coded dose's amount is a `quantity`
  value; a free-text dose carries no amount, which is the regimen's dose.
- Only the small curation overlay needs conflict resolution (last-writer-wins or
  similar).
- An event may optionally attest that it began as an approved **proposal**: an
  owner-signed `proposed` field records who proposed it (the app's own page
  reader, or a future human caregiver) and from what source blob, method, and
  model. It is absent on ordinary self-authored events and excluded from the
  content id — so an approved proposal keeps the same id as the same fact logged
  directly — while the owner's signature still covers it. This is what lets a
  granted identity *suggest* events the owner reviews and signs, without ever
  forging history.

This keeps conflict handling light even with multiple concurrent writers (for
example a caregiver and the patient), so a heavyweight CRDT framework is not
required; an encrypted multi-writer event log carries the load.

### Curation overlay

The event log above is append-only by design (immutable clinical history), but
the whole point of logging lifestyle data is to look back and spot a pattern —
which needs a little bit of mutable state layered on top: tags, hides, and
notes on individual events, plus favorite quick-log templates. Unlike the
immutable event log, this overlay is mutable and merged last-writer-wins — but,
like an event, each record is now **signed** by the owner identity, so the
record type, its canonical serialization, signing, verification, and the merge
rule live in the trust contract (`crates/core`, `curation.rs`), shared by every
client through WASM. The web client (`web/src/lib/curation.ts`) still owns the
app-level conventions: which key namespaces exist, the mutable `cur-*` blob
mapping, on-device storage, and the sync scope.

A `SignedCurationRecord` is a `CurationRecord` — `{ key, value, updated_at,
author }` — plus a `signature`:

- `key` namespaces what's being curated: `tag:{event_id}` (`{ tags: string[]
  }`), `note:{event_id}` (`{ text }`), `hide:{event_id}` (`{ hidden: true }`),
  `label:{event_id}` (`{ text }`, the owner's own name for that one entry,
  cleared with an empty text; it stays on the timeline and, like a tag or a
  hide, never leaves the vault in a share),
  and `fav:{category}:{hash}` (a favorited draft template, keyed on a hash of
  its label — see below). The web client also curates folded *clinical
  concepts* (every event sharing a `{kind}|{system}|{code}`, the summary's
  grouping key): `status:{kind}|{system}|{code}` (`{ status: 'active' |
  'inactive' }` — a medication's current/past or a problem's active/resolved,
  defaulting to active) and `name:{kind}|{system}|{code}` (`{ display }` — the
  owner's display-name override, the top of the render-time name chain above
  the event's own display, the vault name index, and the dictionary; a cleared
  override is an empty display, not a delete, since the sync model has none),
  plus `regimen:{kind}|{system}|{code}` (`{ dose?, schedule?, route?,
  as_needed?, prescriber?, started?, stopped?, instructions? }` — how a
  medication is actually taken, which no imported `medication_statement`
  carries; `route` is one of `mouth | nose | eyes | skin | inhaled | injection
  | other`, the dates are ISO `YYYY-MM-DD`, everything else is the owner's own
  free text, and a cleared regimen is the all-empty value, not a delete),
  plus `allergy:{kind}|{system}|{code}` (`{ category?: 'medication' | 'food' |
  'environment' | 'other', reaction?, severity?: 'mild' | 'moderate' | 'severe' }`
  — what import drops from an allergy. The category is never guessed from the
  code system (an RxNorm substance is probably a drug, but SNOMED covers food
  and drugs alike, and a wrong guess on an allergy list is the bad failure), so
  the owner records it. `reaction` is free text, trimmed, at most 200
  characters; a cleared value is the all-empty object, not a delete),
  plus `priority:{kind}|{system}|{code}` (`{ priority: 'pinned' | 'hidden' |
  '' }` — the owner's say in what leads the summary: a pinned concept leads its
  section, a hidden one leaves the owner's summary, its printout, and every
  doctor share while its events stay on the timeline; `''` is normal, and a
  cleared priority is that empty value, not a delete). Priority is orthogonal
  to `status:` — a resolved history can be pinned — and is a presentation
  choice, not a redaction: a household grant, which never reads `cur-*`,
  still sees a hidden concept.
  Next, `target:{measure}` (`{ low?, high?, unit? }` — the range the owner is
  aiming for on one measure, which is theirs and not a lab's reference range).
  Its suffix is a **measure key**, not a concept key, because one measure folds
  several codes: a vital's key (`bp`, `glucose`, `weight`) or `{system}|{code}`
  for any other coded number, as in `measureKey` (`web/src/lib/measure.ts`).
  `#part` follows when a target covers only part of a measure:
  `target:bp#systolic` and `target:bp#diastolic` are the two blood pressure
  targets (there is no `target:bp`), and `target:glucose#fasting` and
  `target:glucose#after-meal` cover the readings whose code records that
  context. A reading taken in a context answers to that context's target when
  there is one, else to the plain `target:glucose`, which is the only one that
  covers a reading with no context. Readers build the keys they look for and
  never parse one. `low` and `high` are decimal strings and are themselves
  within the target; `unit` is a UCUM code, absent for a measure with none. At
  least one limit is present, and a cleared target is the empty object, not a
  delete. Readings are converted to the target's unit to compare, and one whose
  unit does not convert is not judged.
  `person:{ed25519_hex}` (`{ label }`) is what the owner calls someone they share
  with. The key tells the relay nothing it does not have from the grant.

  After it, `reminder:{id}` (`{ log, measure?, repeat, days?, every?, start, at,
  paused?, skipped? }` — something the owner wants to be reminded to log, and
  when). The `id` is random, because one measure can have several reminders.
  `log` is a log kind (`web/src/lib/log-kinds.ts`) and `measure` narrows it to
  one measure, as a measure key with the same `#context` a target uses. `repeat`
  is `daily`, `weekdays` (on `days`, ISO weekday numbers from 1 for Monday),
  `interval` (each `every` days, 1 to 365), `weekly` or `monthly` (on the
  weekday or the day of the month of `start`, the last day where a month is
  shorter). `start` is the first day, `YYYY-MM-DD`, and `at` is `HH:MM` by the
  clock of whichever device shows it: no time zone is stored, so 8:00 stays 8:00
  after a flight or a clock change. `skipped` is the day of the last occurrence
  the owner skipped, kept here so that a skip reaches every device; two devices
  writing one reminder at once resolve by last writer, like any record. A
  deleted reminder is the empty object, not a delete; a co-manager's deletion keeps
  `log`, which says it was theirs to delete. What is due is never
  stored: an occurrence is cleared by a matching entry dated on or after the
  start of its day, and one that is neither logged nor skipped waits until the
  next takes its place. A reminder never leaves the vault, in a doctor share or
  a grant, and the relay holds it as one more sealed `cur-*` blob.
  A captured document has `doc:{event_id}` (`{ type?, provider?, date? }` — what
  the owner says it is), one record for each page's event, written alike to every
  page of one capture. `type` is `prescription`, `lab_report`, `imaging`,
  `discharge_summary`, `bill` or `other`; `provider` is a name as typed; `date`
  is the date on the document, `YYYY-MM-DD`. A cleared description is the empty
  object. The timeline and a share's date range go by when the page was captured,
  never by `date`.
  A provider is a doctor, hospital, lab or pharmacy known only by its name, as
  typed on a document or in the text of a visit logged by hand (an uncoded
  `encounter` whose provenance source is `self`, up to the first ` — `). It is
  not a registry entry and has no identifier, so two with exactly the same name
  are one. `provider:{id}` (`{ name, display?, kind? }`) is about one typed
  `name`: `display` is what to show in its place, which is how a rename reaches a
  signed visit, and `kind` is `doctor`, `hospital`, `lab` or `pharmacy`. Names
  that show the same are one provider, and renaming it writes a record for each.
  When two records are about one name the later wins, by the merge rule below and
  then by the lesser key. The `id` is random and the name stays inside the value
  because the relay sees a plain hash of every key, and could test it against a
  list of doctors' names.
  Last, `live:{id}` (`{ token, key, relay, label, categories, months,
  past_meds, created, ends }` — a doctor link the owner's devices keep current).
  `key` is the per-share key, `months` is 3, 6, 12 or null for all dates, and
  `created` and `ends` are ISO 8601 instants. The `id` is random and is not the
  token, because a record's blob id is a hash of its key and the relay knows the
  token. Ending the link replaces `token` and `key` with `ended: 'revoked' |
  'expired'`, which wipes them from every device that syncs, and clearing it from
  the list leaves the empty object. A live link's record never leaves the vault,
  in a doctor share or a grant.
  For a medication, `status:`, `name:`, `regimen:` and `priority:` key on the
  **standing** medication only: a
  `medication_dose` reads its statement's records through
  `standingKeyForDose`, so a renamed medication's doses carry the new name,
  and marking it past or hiding it takes its doses with it. No record is ever
  keyed on a dose concept.
  Readers shape-check a regimen, allergy, document or provider value tolerantly — an unknown or
  wrong-typed field is dropped, never repaired, and an enum matches exactly
  (`'SEVERE'` is not `'severe'`) — so a value written by a newer build normalizes
  rather than crashing a render; a priority value that is not exactly
  `'pinned'` or `'hidden'` reads as normal. A target is the exception to dropping
  single fields: a malformed limit or unit, or a `low` above its `high`, voids
  the whole value, since what was left would flag readings against a target
  nobody set. A reminder is read the same way: half a schedule is a different
  schedule. So is a live link, where half a scope could be a wider one.
  `core` is namespace-agnostic — the key is an opaque string to the contract,
  so new namespaces need no contract change.

  **Concept key.** A concept is `{kind}|{system}|{code}`, with one exception:
  work history. A job is an `observation` coded LOINC `11341-5` whose text value
  is the title, and an occupational exposure is one coded `87729-0` (text, e.g.
  "asbestos"); an exposure belongs to the job sharing its `effective_at`, the
  usual one-event-per-component convention. Every job shares one code, so for
  these two codes only (system `http://loinc.org`) the key gains the value as a
  fourth field: `{kind}|{system}|{code}|text:{value as written}` for a text
  value, or `{kind}|{system}|{code}|coded:{system}|{code}` for a coded one
  (each part percent-encoded, so a `|` inside it cannot shift the split). Text
  is compared as written, exactly like a free-text medication. The rule is one
  function (`conceptKey` in `web/src/lib/summary.ts`), shared by the summary
  fold and by doctor-share curation selection, so `status:` (current or past
  job) and `name:` work per job. It is additive: it changes no existing key and
  no vault holds these codes yet. Web categories gain `work` (not sensitive, so
  a default doctor share carries it); the summary shows it as "Work &
  exposures" and hides the section when empty.
- `value` is namespace-defined and opaque to both the signature and the merge
  rule below. For signing it is reduced to canonical JSON (compact, object keys
  sorted), so the same logical value always signs identically.
- `updated_at` is a plain client clock (unix milliseconds), not a signed or
  server-attested timestamp; it is the merge ordering key.
- `author` is the writer's Ed25519 hex identity — both the key the signature
  verifies against and the merge tiebreaker.

**Merge rule: last-writer-wins.** Whichever record has the higher `updated_at`
wins; a tie breaks on the lexicographically greater `author` hex. This is
deterministic (every device that sees the same two records computes the same
winner) without a shared clock, a negotiation round trip, or CRDT machinery —
appropriate for a field this small (a tag list, a boolean, a short note). The
merge is a pure function in `core`, shared by every client, and it does **not**
verify signatures — a caller receiving records from outside its own vault
verifies-or-drops first, then merges only what verified.

**Now signed.** Every other record in this system is signed, and curation
records now are too, for two reasons the earlier single-writer design could
defer. First, curation **crosses the vault boundary**: a doctor-share
bundle optionally carries a `curation` array so a share can include the owner's
per-concept status and name overrides (see the doctor-share paragraph above),
and the recipient — who holds the per-share key but is not the author — must be
able to reject a record the bundle-builder tampered with. The AEAD seal that authenticated a `cur-*` blob inside the owner's
own vault says nothing to a recipient outside it; only a signature does.
Second, a vault can have **more than one writer** (see "Co-managers"), where two writers sharing one
vault key can no longer be told apart by `author` alone — the exact assumption
the old "deliberately unsigned" design flagged to revisit. This wave is that
revisit: signing by the same owner identity that signs events settles both,
and puts the record type, its canonical bytes, sign, verify, and merge in the
trust contract so web and any future client share one implementation.

**Adoption and migration.** The web client signs every curation write and, on
pull, **verifies-or-drops**: a record bearing a signature that fails
verification is dropped (the point of signing — a share recipient or a second
writer can no longer trust the AEAD seal alone), while a record with no
signature is **grandfathered** through the LWW merge (a device that predates
signing may still be pushing unsigned records) and re-signed on its next local
write. A one-time migration, run on first unlock after the update, re-signs
every pre-signing local record **in place**: because `sign_curation` stamps
`author` from the identity, only a record the owner already authored is
touched, and its `updated_at` and `author` are preserved exactly — content
identical, a signature added. That preservation is what makes the migration
LWW-safe: when the re-signed blob is re-pushed over its existing `cur-` id, a
concurrent device sees an exact merge tie (same `updated_at`, same `author`),
so the migration can never be read as a newer write nor override a genuinely
newer edit made elsewhere. The merge itself stays a pure function shared with
`core` (the web client keeps a TS twin rather than calling the wasm binding
per-merge, so it can also merge a still-unsigned record during the transition,
which the signature-requiring binding cannot).

**Sync.** Curation records use the `cur-{sha256_hex(key)}` blob id (see the
namespace table below) and, unlike `ev-`/`doc-` blobs, are **mutable**: a write
`PUT`s over the existing blob rather than minting a new id. Pull fetches every
`cur-*` id and LWW-merges each into the local `curation` store; if the remote
record loses the merge, the local (winning) record is re-enqueued for push so
the relay converges on the true winner instead of serving a stale value forever.
Curation is scoped at hundreds of records even for a years-long, heavily-tagged
log, so a full-listing pull is adequate for v1 (a paginated walk buys nothing at
this scale). Re-fetching every `cur-*` id's *body* on every pull is the real
cost at continuous-sync scale, though, so the relay now serves a strong `ETag`
on a `cur-` `GET` and answers a matching `If-None-Match` with a bodyless `304`;
the web client's own pull sends back the etag from its last fetch, so unchanged
curation costs a round trip, not a re-open-and-merge (see
`spec/README.md`, "Curation etags").

**Not shared with a viewer.** Shared read-only pulls fetch only `ev-*`,
`att-*`, `role-*` and `co-*` blobs (the record, the captured documents its events
point at, what the owner lets each person do, and what co-managers logged). Only a
co-manager also fetches `cur-*` (see "Co-managers"): no viewer's or contributor's
grant admits it. The owner's tags, hides, notes, reminders, and live-link records are
their own working state, not something to project onto someone reading their
shared record. The one exception is the *doctor share*, which bundles the
owner's `status:`/`name:` records for the shared concepts inside the sealed
bundle (not via a `cur-*` pull) so the clinician summary reads correctly; tags,
hides, notes, favorites, reminders, and live-link records still never leave the vault. `regimen:`,
`allergy:`, `target:`, `doc:`, `provider:` and pinned `priority:` records cross only inside a doctor-share bundle,
verify-or-drop, for the concepts, measures, pages and provider names that bundle already carries — never through a `cur-*` pull and
never to a household grant.

**Favorites migration.** Favorited quick-log templates used to live in a
single device-local `prefs` key; they now live under `fav:` curation records
so they follow the person to a second device the same way tags do. A one-time
migration copies any pre-existing favorites over the first time curation
loads; the old `prefs` key is left in place afterward (harmless dead data)
rather than deleted, since deleting it buys nothing and risks a data-loss bug
for no benefit.

## Data model and interop

FHIR and C-CDA are interface formats, used only at the boundary. They are too
heavy and nested to be the internal model for a local-first event log. Internally
Svastha keeps a lean, FHIR-informed shape and reuses the standard code systems
(LOINC, RxNorm, SNOMED, CVX).

**Code display names are resolved at render time, never written back.** A
`Code`'s `display` string is part of the signed canonical content, so touching
it on a stored event would mint a new id — and most imported codes arrive with
no display at all. The web client therefore layers name resolution entirely in
presentation: the event's own display → the same code named elsewhere in the
vault → an **optional, opt-in offline dictionary** → the raw `system code`
fallback. The dictionary is downloaded wholesale from the app's own origin and
consulted only in memory — there is never a per-code or third-party lookup,
because which codes a vault holds is itself health data. It bundles only
freely-redistributable terminologies (LOINC, RxNorm's prescribable subset,
ICD-10-CM, CVX, and SNOMED CT via the CC BY-ND Global Patient Set); CPT names
are excluded on licensing grounds and fall through to the earlier layers.

The app's own quick-log SNOMED codes carry **no** `display` for the same reason:
a name that lives only in the dictionary can never drift, and terminology text
stays under its own license instead of being embedded in signed events.

- **Import.** US EHR exports arrive as Epic C-CDA (in IHE XDM packages, one
  Continuity of Care Document plus many per-encounter Summary of Care documents)
  or as FHIR R4 bundles (e.g. FollowMyHealth). Import runs entirely client-side,
  so the previously-imagined server-side converters (Microsoft FHIR-Converter,
  `srdc/cda2fhir` — both .NET/JVM, neither runs in-browser) aren't the shape:
  instead `crates/import` maps C-CDA and FHIR directly into the internal event
  model in Rust, compiled to WASM alongside the rest of the trust contract
  (`crates/wasm`). Content-addressed event ids mean re-import and cross-org
  overlap (the same fact reported by several per-encounter documents) collapse
  by union automatically, no separate reconciliation step needed. The verbatim
  source document is still kept, as an encrypted provenance blob (`doc-*`, see
  "Sync and backup" below) — the mapping will keep improving, and the blob is
  what lets a fact be re-derived later without the original export. An
  imported entry's detail panel can open that blob in the same viewer captured
  paper records use, so the original C-CDA/FHIR document stays one tap away.

  Import is not only structured facts: the narrative sections a clinician
  actually writes (plan of care, assessment, reason for visit, physical
  findings, progress notes) map to `document` events with text values, dated to
  the visit they describe, so the prose context travels with the coded record.

  A medication's sig travels too: when the source says how it is taken, import
  writes the statement's value as a `dosage` (the dose moves inside it), and
  otherwise keeps the old shape (a dose `quantity`, the name as text, or no
  value). It is a fact from the document, so it is signed history; it never
  seeds the owner's `regimen:` curation.

  | Dosage | C-CDA Medication Activity | FHIR `MedicationStatement.dosage[0]` |
  |---|---|---|
  | frequency / period | `PIVL_TS` `period` → 1 per period; with `institutionSpecified`, a period dividing 24 h → N per 1 d | `timing.repeat` (no `frequency` → 1); else `timing.code` (`BID` → 2/1 d, `QOD` → 1/2 d, `Q6H` → 1/6 h, …) |
  | `when` | `EIVL_TS` `event` code | `timing.repeat.when[0]` |
  | `dose` | `doseQuantity` `@value`/`@unit` | `doseAndRate[0].doseQuantity` |
  | `as_needed` | a `precondition` | `asNeededBoolean`, or any `asNeededCodeableConcept` |
  | `text` | the Free Text Sig, else the activity `text`, through its narrative reference | `text` |

  A field core would refuse (an exponent, a sign, a unit outside `h`/`d`/`wk`/
  `mo`, a dose range, a timing code outside FHIR's EventTiming set) is dropped
  on its own, keeping the rest; a sig is whitespace-collapsed and capped at 500
  characters. A dose with nothing else keeps the old shape, so medications
  without a sig keep their ids. Re-importing a document whose medications do
  state a sig mints new statements beside the ones imported before; nothing
  retracts the old ones.

  Work history is imported too, from the C-CDA Social History section (LOINC
  `29762-2`) and FHIR Occupation / ODH `Observation`s. Each job becomes an
  `observation` coded `11341-5` (the value `coded` when the source codes it,
  e.g. O\*NET-SOC, else `text`), plus, sharing the job's exact `effective_at`
  (its start), an `observation` `86188-0` for the industry and one `87729-0`
  (text) per occupational hazard: the one-event-per-component convention, and
  the tie the summary reads. Entries are found by their observation code, not
  templateId (Basic Occupation 4.503, ODH Past or Present Occupation 4.217; the
  industry nested or as a sibling entry, tied by start date). The employer is
  never imported, nor is any other ODH component yet (usual work, employment
  status; reported as skipped). A job with no start date keeps none, so its
  hazards cannot attach and the importer warns; two jobs with one start date
  are warned about, not offset, because signed history reflects the source.

  `crates/import` is deliberately its own crate, not part of `core`: EHR mapping
  is churny domain logic (new section quirks, evolving code-system tables) that
  will keep changing long after the trust contract is frozen, and `core` stays
  the frozen audit surface — the canonical encoding and content-id rules never
  move to accommodate a parser fix.
- **FHIR export (not built).** The mapping out is fixed ahead of the exporter so
  it has nothing to decide: a `medication_dose` is a MedicationStatement with
  `effectiveDateTime` (MedicationAdministration is for clinician-administered
  doses), and a `dosage` is its `dosage[0]` (see `spec/README.md`, "Event
  schema").
- **Paper records.** A handed-over paper document (a specialist's notes, a
  printed med list — the common case in India) is photographed in the app and
  downscaled on-device, or a PDF the user was sent is attached raw; either is
  stored as a `document` event whose `attachment` value content-addresses the
  encrypted blob (`att-*`, see "Sync and backup" below); a caption rides as a
  sibling text event. The photo or PDF is a first-class record — synced,
  exported, viewable in-app (PDFs render via a lazy-loaded pdf.js), and
  includable in doctor shares. **The app reads pages itself** — a PDF's embedded
  text layer exactly, a photograph through an opt-in on-device recognizer — and
  proposes coded events from what it read, into an approval queue where the
  owner reviews and signs them.

  The browser was always inside the trust boundary — it holds the seed and the
  decrypted vault — so reading locally rather than on a server is the stronger
  posture: only the transcribed text goes out for coding. A page the recognizer
  is not confident about (handwriting, mostly) answers "couldn't read this page"
  and nothing is made from it.

  The owner can then send that one page's image to a vision model they name, on
  the endpoint they already chose. It is an offer on the page, never automatic,
  and needs its own consent, kept per endpoint apart from the consent for text
  and revocable in Settings → AI. Without it no image is sent. The model only
  transcribes, and marks what it cannot read as `[can't read]`. The owner checks
  the lines beside the page, or types them in with no model at all, before
  anything uses them. Coding then works from the checked lines as it does for any
  page: a fact must quote its line, and a line that still holds an unread mark is
  withheld whole, so a dose beside an illegible name yields nothing.

  The checked transcript is saved as a `document` text event dated as the page
  is, with `provenance.source_doc` and `proposed.source_blob` naming the page and
  `proposed.method` and `model` naming how it was read (`vision`, `ocr` or
  `typed`). Both are existing fields, so the contract does not change. Search
  finds it; the timeline shows it with its page. A correction writes a new event
  and hides the old one.
- **India (later).** ABDM is consent-federated rather than self-custodial; it is
  a future boundary adapter, and its consent-artifact schema is prior art for
  the grant model.

## Relay (`crates/relay`)

A zero-knowledge store-and-forward server (axum + tokio). It stores and
forwards encrypted blobs it cannot read, holds no keys, and only verifies client
auth signatures (Ed25519). It is connection-heavy — clients hold open a "new
data" push stream — which suits an async Rust server and ships as a single
static binary for trivial self-hosting. It depends on `core` only for the
signature-verify primitives, not the envelope.

**Push channel.** Pull stays the source of truth, but a long-lived
authenticated `GET /v0/events` (Server-Sent Events) lets the relay *poke* a
connected client to pull sooner. Pokes are payload-free — an event naming which
pull to run (`blobs`/`mailbox`), never a blob id, count, owner, or content — so
the channel stays zero-knowledge, and it is lossy by design: a missed poke costs
nothing because the next pull reconciles anyway. The relay pokes a mailbox
recipient on deposit, and a vault's owner and grantees on a blob write. A host
where an open response is billed time offers the same pokes over a WebSocket
instead, which can sleep while idle; a client learns this from a `426` and needs
no setting (`spec/README.md`, "Poke socket"). The
**same poke bus has a second transport, Web Push**, so a poke reaches a locked
phone whose PWA is closed: for an identity that has registered a subscription
(authed `PUT`/`DELETE /v0/push`, the standard Web Push subscription object,
multiple per identity), a poke also goes out as a VAPID-signed Web Push on the
same triggers. It stays **payload-free by construction** — the push carries only
a constant, information-free marker encrypted to the subscription's keys, so the
push services (Apple, Google, Mozilla) learn poke *timing* only, never a blob id,
count, owner, or content; the service worker shows a generic notification and
could not decrypt medical content anyway while the vault is locked. A sync burst
**collapses to one** push (debounced per identity; SSE stays real-time), an
identity holding a live SSE stream is **not** also pushed (it is foregrounded and
already poked), and a subscription the push service reports gone is pruned. Web
Push is **optional** — enabled only when the operator supplies a VAPID keypair;
absent it, the `/v0/push*` endpoints answer `503` and nothing else changes. The
subscription store is pure routing metadata, the same class as a grant edge, and
the VAPID key authenticates only the relay to the push services, holding nothing
that can read a notification. The
replay window is also hardened: an ephemeral in-memory nonce store rejects a
re-sent signature of a state-changing request within the auth freshness window
(idempotent reads are exempt; a restart clears it — a deliberate trade-off for
keeping the relay a keyless single binary). Both are runtime state only —
nothing durable, no secrets. See `spec/README.md`'s "Push channel" and "Auth
handshake" subsections.

**Grants and mailbox.** Household sharing adds two more stores alongside blobs,
both still pure routing metadata: a grant store (owner authorizes grantee to
read, queried in both directions so a device can list who it shares with and who
shares with it) and a mailbox store (a store-and-forward drop box any authed
identity may deposit into). A grant may carry two **optional, relay-enforced**
constraints — a blob-id **prefix allowlist** (the shared listing and shared
fetches return only ids matching an allowed prefix, so tags and captured
documents can be shared without curation, or vice versa) and an **expiry** (past
it the grant behaves exactly as if absent, so the two-404 non-leak rule still
holds). Both are evaluated against metadata the relay already routes on —
prefixes are the client's blob-id partition, an expiry is a plain timestamp — so
enforcing them leaks nothing new; absent, they mean today's full-read, no-expiry
grant, and legacy grants keep working unmigrated. The relay cannot scope
*within* the `cur-` namespace (a `cur-` id is a hash of its curation key, so
`status:` and `tag:` are indistinguishable by prefix), so a grantee allowed
`cur-` receives all curation; true within-namespace scoping needs per-scope data
keys and is later work. The mailbox began as the way to hand a grantee the
wrapped vault key a grant alone doesn't carry; it now carries a **typed,
versioned, end-to-end-encrypted message envelope** for proposals, with the
wrapped-key handoff folded in as one `key_handoff` kind (a bare pre-envelope
deposit is still grandfathered). The envelope is sealed to the recipient and
signed by the sender, so a recipient verifies-or-drops before decrypting; the
relay stays blind, forwarding opaque bytes. `GET /v0/shared/{owner}/blobs...`
answers `404` identically for "no such blob" and "no grant," so probing never
leaks the sharing graph. See `spec/README.md`'s "Mailbox message envelope",
"Grants", and "Mailbox" sections for the contract.

## Reading and answering (`crates/retrieval`)

AI features run in the app, which already holds the decrypted vault. There is no
server component in the key circle: the optional processing node that used to do
this was retired in [#262](https://github.com/cosmicspork/svastha/issues/262).

- **Page reading.** The app reads a page on the device and sends only its text
  for coding. The findings become **proposals**: draft events carrying
  source-blob, method, and model provenance, which enter the record only when
  the owner signs them. Every finding must quote back the numbered line it was
  read from or it is dropped.
- **Cited Q&A.** The app retrieves, prompts, and grounds an answer over the
  owner's own record through `crates/retrieval`, compiled to WASM. Every answer
  cites the event ids it drew from, and an answer that cannot be grounded is an
  honest "couldn't answer".

- **Search by meaning.** Off until the owner downloads a small sentence model,
  served from the app's own origin and checked against hashes built into the
  app. It runs in a Web Worker on the device. Each entry becomes one or more
  vectors in IndexedDB, at rest as the entry itself is. That index is derived
  data: never signed, synced, exported or sent, dropped with the record it came
  from, and rebuilt when the model changes. Ask fuses it with the keyword rank,
  over candidates the sensitive-category scope has already filtered.

That model only compares texts; the app ships none that writes. Coding and answering go to a user-supplied
OpenAI-compatible endpoint (Ollama, LM Studio, vLLM, or a cloud endpoint the
user explicitly chooses), which is how AI features stay compatible with a
zero-knowledge relay: the trust decision about who sees plaintext belongs to the
owner, explicitly, in one place (Settings → AI).

What this gives up: nothing is read or answered while the app is closed, each
device needs its own endpoint credential, and a household has no shared
answerer.

The proposal path does not depend on who proposes. A **contributor** logs through
the ordinary forms on a record shared with them, and the app seals each save to
the owner as a proposal instead of writing it. The owner's device checks the role
on arrival, not just the contributor's app on sending: a relay lets any identity
deposit into any mailbox, so the check that counts is the one the owner's own
signed statement decides. What passes waits in the same inbox as a page read on
the device, and the owner stays the only writer of the record.

Two limits follow from the mailbox. An item holds 4 KiB, so a page cannot be
suggested. And an owner's device needs the contributor's X25519 key to answer,
which only the device that made the grant holds: approving on another one still
reaches the contributor, as the entry itself, but a rejection made there does not.

The mailbox kinds only the node used still decode and are ignored, so an old message
cannot wedge a client.

## Web (`web`)

A Svelte 5 PWA (bun + Vite), local-first, with on-device storage (IndexedDB). It
consumes `core` over WASM, so the browser runs the exact same envelope code as the
servers. Plain Svelte plus a small router, not SvelteKit (no SSR: the server
cannot read the data). `vite-plugin-pwa` provides the offline shell and
installability.

**Seed custody.** The mnemonic is passphrase-wrapped at rest, not stored in the
clear: a passphrase runs through PBKDF2-SHA256 (600,000 iterations, a random
16-byte salt) to derive a 32-byte key, which seals the mnemonic as a `core`
envelope (`DataKey::seal`). The vault data key is sealed the same way, under the
same derived key, so unlocking recovers both in one KDF pass. A third sealed
record — a fixed check sentinel — lets the app tell "wrong passphrase" apart
from any other failure without touching the mnemonic or vault key. The BIP39
mnemonic passphrase itself is deliberately left empty: the unlock passphrase is
a local wrapping secret for this device's keyvault, not part of the seed →
identity derivation, so changing or forgetting it never changes the identity.
The local event store is plaintext by design — origin isolation and OS disk
encryption are the boundary for now; OS-keystore hardening (Keychain, Keystore)
arrives with the native wrapper. The mnemonic remains the sole recovery root: it
is the only material that reconstructs the identity if the passphrase and this
device are both lost.

The unlock secret is just an opaque 32 bytes, so an alternative source of those
bytes is a drop-in — this is what lets a **passkey** unlock the vault without any
change to the trust contract (the envelope, event schema, and relay protocol are
untouched; passkeys touch only local at-rest wrapping). A platform passkey
derives a stable 32-byte secret via the WebAuthn **PRF extension** (user
verification required — the PRF output is UV-scoped, so relaxing it would change
the secret), HKDF'd for domain separation. A passkey is always an *alternative*,
never a replacement: the passphrase remains a valid unlock and the mnemonic
remains the sole recovery root.

Adding a passkey needs more than a second wrapping of the vault key, because the
vault key is periodically resealed when a device adopts a relay-won key (see
"Vault-key reconciliation" below) — a second independent copy would drift stale
and could seal events under a discarded key. So a device with any passkey moves
to a **master-key (MK) indirection** (an on-disk `format` marker, `v1` → `v2`): a
random per-device MK seals one canonical copy of the mnemonic/vault-key/check
records, and every unlock method (the passphrase, each passkey) stores MK wrapped
under its own secret. Adopting a relay-won key reseals the single canonical copy,
so no method ever drifts. New vaults are born `v1`; a device migrates to `v2` the
first time it enrolls a passkey.

The migration is strictly additive until one commit point so a crash can never
brick the vault: write the MK-sealed canonicals at *new* store keys plus the
`mk:*` wraps, flip the `format` marker (the commit), then delete the `v1`
records. A crash before the flip leaves `v1` intact and re-derivable from the
passphrase; a crash after leaves a working `v2` vault plus stale `v1` records the
`v2` path ignores and clears on the next unlock. This additive-then-commit-then-
delete pattern is the required shape for any future keyvault format bump. Every
record carries its own AEAD associated data, and the passkey wraps bind the
credential id into theirs. The at-rest keyvault format lives entirely in the web
client (`web/src/lib/keyvault.ts`); it is below the wire contract, so it needs no
`spec/` or `CONTRACT_VERSION` change.

**Adding a device by QR.** An unlocked device can hand its seed phrase and relay
address to a new one, so nobody has to type 24 words. After the passphrase is
entered again it shows a QR holding both, sealed as a `core` envelope under
PBKDF2-SHA256 (600,000 iterations, a fresh salt) of a one-time code shown beside
it and typed on the new device. The code is 15 random letters, about 68 bits:
the QR can be photographed and guessed at offline with nothing to limit the
tries, and a seed cannot be changed afterwards, so the code has to carry the
strength a six-digit one could not. The envelope also names the identity's
Ed25519 key, and the new device stores nothing until the seed it opened has
derived that key. The screen closes after two minutes and when the app is left.
That limits who can see it and does not revoke a copy: whoever has both the QR
and the code has the seed. The relay is not involved, and the format
(`web/src/lib/deviceHandoff.ts`) is below the wire contract, like the keyvault.
Typing the phrase always remains possible.

**Several records on one device** ([#257](https://github.com/cosmicspork/svastha/issues/257)).
A custodian holds someone else's record outright, with its seed, beside their own.
Each record has its own IndexedDB database (`web/src/lib/records.ts`), so storage,
search and export cannot reach another's. A page opens one record for its whole
life, and opening another is a new page: work still running in the first can only
write to the first, and nothing of it is left in memory.

Adding the second record moves the unlock into a small device database: the `mk:*`
wraps go there, and the one MK seals each record's own mnemonic, vault key and
check. So the device's passphrase or passkey opens every record on it, a change of
passphrase rewraps MK alone, and whoever can unlock the device can open them all.
The move follows the pattern above, and its commit is a single transaction. The
first record's database stays where it was, and a device that never adds another
changes nothing.

| The device's | Each record's own |
|---|---|
| Unlock | Identity, seed, vault keys |
| Theme, navigation, log order | Entries, documents, search, drafts |
| Code dictionary, page-reading files | Relay connection, sync state, grants |
| | Search by meaning: the model and its index |
| | Other settings, the AI endpoint, its key and the consent to use it |

Switching reloads the page. The service worker holds the device key across it, in
memory, under a random token only that tab has, for ten seconds at most and for one
taking (`web/src/lib/handoff.ts`). It is the only key material that worker ever
has. With no worker, as in the native shell, the next page asks for the unlock.

Only the open record syncs. What a closed one has not sent waits until it is opened.
Push is the browser's one subscription for all of them, so it stays while any record
has it on, and records on two different relays cannot both have it. The notification
is the same neutral line for each.

The consent is separate because agreeing to send one person's pages says nothing
about another's. Two records on the same relay from one device share an address,
and a push endpoint if both have push on, so that relay can tell they are together.
The names of the records are readable on the device while it is locked, as a
record's own name already was.

Removing a record deletes its database, and with it the seed sealed there. The row
in the device database is marked first, so that a removal cut short is finished at
the next start and is never listed again. What the relay holds stays.

**Handing a record over** ([#257](https://github.com/cosmicspork/svastha/issues/257)).
Whoever has held a seed can never be revoked, so giving someone the seed of their
record leaves two holders. The clean way is for them to make a record of their own
and take the entries into it. They travel as a file (`web/src/lib/handover.ts`):

- The sender seals everything with a fresh key wrapped to the new identity's X25519
  key, from a sharing code whose fingerprint both compare. What a co-manager logged
  is first signed by the old owner, as for a doctor share, and names them.
- The new owner's device checks that the identity named in the file signed every
  entry and note, and signs each again. An entry's id is a hash of its content, so
  it does not change.
- Grants, roles and doctor links do not move. A `live:` record in a file is refused:
  the new owner's devices would go on sending their record to whoever made it.

The format is below the wire contract, like a backup. The relay is not involved, and
the old copy there still opens with the old seed until it is deleted.

## Sync and backup (web)

Every signed event is sealed under the vault data key and pushed to the relay,
so a second device (or a wiped one) restores the whole record from the mnemonic
plus a relay URL. The relay's wire contract (`spec/README.md`) is unchanged by
all of this: the conventions below are app-level agreements about what blob ids
mean, invisible to the relay itself.

**Blob namespaces.** Blob ids are client-chosen; the web client partitions them
by prefix:

| Blob id | Contents |
|---|---|
| `ev-{event_id_hex}` | one sealed `SignedEvent` (JSON) |
| `vault.key` | the vault **keyring** — each epoch key wrapped to the owner's own X25519 key, serialized into one blob (a legacy single wrapped key still reads as an epoch-0 keyring). See "Key epochs" in `spec/README.md`. |
| `doc-{sha256_hex}` | one imported source document's verbatim bytes (name + base64 bytes, JSON), keyed by its own content hash |
| `att-{sha256_hex}` | one captured document's bytes (mime + base64 bytes, JSON — a photographed paper record or an attached PDF), keyed by the plaintext content hash the event's `attachment` value carries |
| `co-{writer_hex}-{ev\|cur\|att}-{hash}` | what a co-manager wrote, sealed like the owner's own of that kind. Only `cur` is replaced in place. See "Co-manager entries" in `spec/README.md`. |
| `role-{id_hex}` | one sealed `SignedRoleStatement` (JSON): what the owner lets one person do. Immutable. See "Role statement" in `spec/README.md`. |
| `cur-{sha256_hex(key)}` | one sealed `SignedCurationRecord` (JSON — a tag, note, hide, favorite, a concept-level status/name/regimen/allergy/priority record, a target on a measure, or a reminder; see the Event model's "Curation overlay" subsection), keyed by the hash of its own app-level `key`. Unlike `ev-`/`doc-`/`att-`, this blob is **mutable**: a write `PUT`s over the existing id rather than minting a new one. |

**AAD = blob id (plus epoch marker).** Every blob sealed under an epoch key uses
its blob id as the AEAD associated data, so the relay — which controls the routing
ids — cannot serve blob A's ciphertext under blob B's id undetected; any such swap
fails authentication at open time. With key epochs the AAD also **binds the
epoch**: the genesis epoch uses the bare `blob_id` (byte-identical to the
pre-epoch contract, so old blobs still open), and any rotated epoch uses
`blob_id ‖ 0x1f ‖ epoch_id`. The marker is never stored — opening trial-decrypts
across the keyring's epochs until one authenticates — so the relay stays blind to
rotation cadence (see "Key epochs" in `spec/README.md`). For `ev-` blobs the
embedded event id is additionally checked against the blob-id suffix after
opening, and the event signature must verify — a malicious relay cannot inject or
substitute events.

**Contract skew.** An event this build's core cannot decode — a kind or value
shape from a newer contract version — fails `verify_event` as a decode error,
not a false. Readers differ in what that costs, which is what orders a rollout
(core, then the readers, then the web build that writes the new shape):

- The **own-vault pull** catches it per blob (`sync.ts`, both the batched walk
  and the per-id loop): the rest of the pass applies, the blob stays un-`done`
  and is re-fetched every pull, and the status line shows the decode error until
  the PWA updates.
- The **household-share pull** skips it per blob too (`shared.ts`,
  `applyOrSkip`), with a console warning, and re-fetches it every pull. Builds
  before that change did not: the failure abandoned the rest of that share's
  pass at the same place on every pull, so a writer of a new shape waits until
  household readers have had time to update past it.
- A **doctor-share recipient** drops and counts it (`verifyBundleEvents`), and the
  on-device answer path counts it as unreadable (`rank_context`).

**Self-wrapped keyring.** `vault.key` is the vault keyring — each epoch key
wrapped to the owner's own X25519 public key with the envelope's standard
`wrap_key` (the same ECIES construction used for sharing, owner as recipient),
serialized into one blob. Wrapped keys are already end-to-end protected, so the
blob is stored as-is with no extra sealing (it could not be sealed under the vault
key anyway: it *is* how a restoring device obtains those keys). A legacy
single-key `vault.key` predating epochs still reads, as a one-epoch genesis
keyring.

**No manifest.** The log is append-only and events are content-addressed, so
`GET /v0/blobs` plus a local diff converges on its own: anything remote and
unknown locally is pulled; any local event absent from the remote list is
pushed. A manifest would add nothing except a mutable thing to keep consistent
— the relay hardening reconsidered pagination and etags as
alternatives and dropped the manifest idea again for the same reason. The web
client still pulls each listing whole (its vault fits comfortably in one
response); the relay's listing endpoints additionally accept optional
`limit`/`cursor` pagination now, opt-in and byte-compatible with the plain
listing, for a client with a reason to page (see `spec/README.md`,
"Pagination").

**Push and pull triggers.** Push happens on write: logging events enqueues
their blobs in a local outbox (the IndexedDB `sync` store) and drains it
immediately, with capped exponential backoff on failure and a pause while
offline. Pull happens on unlock, every five minutes while unlocked, and when
the tab becomes visible again; each pull also runs the reconcile diff above,
which is what makes two devices restored from the same mnemonic converge after
logging on both.

**Vault-key reconciliation is first, always.** Connecting a relay runs the
`vault.key` handshake before the sync engine starts: if the relay already holds
one for this identity, the device unwraps and adopts it (re-sealing its local
keyvault record under the adopted key); if not, the device publishes its own.
Effectively first-writer-wins on the genesis epoch: whichever device publishes
first is the epoch-0 key every later device adopts. Because a `vault.key` is now a
keyring, a device that has rotated locally and finds a different keyring at the
relay **merges** the two by union (every epoch key is kept; newest is chosen
deterministically) rather than discarding either, and re-publishes the merged
ring — so an offline rotation never orphans a blob and independently-rotated
replicas converge. If two fresh devices race the initial publish, the last `PUT`
sticks (blobs are replace-on-put; there is no compare-and-swap) and the other
merges it on its next connect — acceptable because the enforced ordering (no event
push before this handshake) guarantees no events are ever sealed under a discarded
key.

**Export files.** The encrypted export is a single JSON container of the same
sealed blobs the relay stores — same namespaces, same AAD binding (blob id, plus
the epoch marker for rotated blobs) — plus the self-wrapped keyring. Importing it
therefore runs the identical open/verify/LWW path as a relay pull and dedupes by
content id automatically: `ev-`/`doc-`/`att-` blobs land as new or are skipped as
duplicates, `cur-` blobs merge by LWW. Import requires the same seed — the wrapped
keyring must unwrap, which only the owning identity can do — and blobs open under
the file's own keyring (whichever epoch sealed each), so a backup made before a
relay-won key adoption or a later rotation still restores (a differing session key
is reported, never a rejection). The plaintext export is one-way out and can
never be imported (it carries no sealed bytes). The container is app-level
packaging of bytes the wire contract already defines, sitting below it like the
`vault.key` blob does, so it needs no `spec/` or `CONTRACT_VERSION` change.

## Native shell (`src-tauri`)

The same web bundle runs in a Tauri 2 shell on iOS and Android (Tauri is Rust
and composes with `core`). It is optional: the browser PWA remains a
first-class deployment and builds without it. The shell's build of the bundle
drops the service worker (the app stores deliver updates) and is otherwise the
same Svelte app and `core` WASM; data model, signing, storage, and sync never
move into platform code. Native-only capabilities reach the app through one
module, `web/src/lib/native.ts`, which reports every capability as absent in
the browser. Planned capabilities: Bluetooth medical devices (standard SIG
profiles, parsed in shared Rust, with Kotlin/Swift only as BLE transport),
Apple HealthKit, Android Health Connect, and on-device OS OCR. The OS keystore
(Keychain, Keystore) then secures the seed in hardware. `src-tauri/README.md`
covers the WebView origins, storage separation from the PWA, and passkeys.

## Self-hosting

One thing to host, and one place plaintext goes even where nobody is hosting
anything:

- **Relay.** Keyless and dumb. Anyone can run the binary and point a client at it.
  A compromised relay leaks nothing but ciphertext and metadata. The container is
  the default. `crates/relay-worker` wraps the same request core for Cloudflare
  Workers, for someone who would rather not keep a machine up; the host then
  sees what any relay sees.
- **Inference endpoint.** Not infrastructure you run — the OpenAI-compatible
  endpoint the owner points AI features at (Settings → AI): the app reads a page
  on-device, but coding what it read and answering cited questions both delegate
  to this endpoint, sending the transcribed text and decrypted record excerpts
  straight from the browser. A page image goes there only under its own consent,
  one chosen page at a time (see "Paper records"). Point it at local Ollama/vLLM and plaintext never
  leaves your machines; point it at a cloud endpoint and that is the owner's
  explicit, revocable choice, made per device. The relay never sees any of it.

Keep these separate so the hosted relay stays truthfully zero-knowledge while
power users can run everything — including inference — locally, from the same
codebase.

## Keep in sync

When the core patterns change, update together:

- This file (`docs/ARCHITECTURE.md`).
- `spec/` (the written contract and test vectors) and
  `svastha_core::CONTRACT_VERSION`.
- The `core` types that implement the contract.
