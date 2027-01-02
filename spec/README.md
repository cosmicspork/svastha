# Trust contract (spec)

The formal, versioned contract every component agrees on, independent of
language:

- the encryption envelope (key wrapping, payload sealing),
- the event schema,
- the relay wire protocol (auth handshake, blob endpoints).

`crates/core` is the executable contract for the Rust spine and its WASM build.
This directory holds the written spec and language-neutral test vectors, so a
non-Rust reimplementation or an auditor can validate against the same bytes.

Status: key derivation, the encryption envelope, the vault-key keyring (key
epochs), the event schema, the curation record, the role statement, the typed mailbox message
envelope, and the relay wire protocol (auth handshake, blob endpoints, grants,
mailbox, and shares) are specified below.

## Versioning

Two numbers, deliberately separate:

- **`svastha_core::CONTRACT_VERSION`** — the negotiated **wire** version, reported
  at `GET /v0/info`. Clients and relays read it to negotiate capabilities so
  independently deployed and self-hosted pieces can coexist. It advances
  **additively within a major**: a new envelope kind, a new optional field. It is
  **`3`**: `1` added the typed mailbox envelope and the optional event provenance
  field, `2` added key epochs (the vault-key keyring), and `3` added the
  `medication_dose` event kind and the `dosage` event value; it was `0` through
  the first release.
- **The contract *major*** — the cryptographic era embedded in every HKDF /
  domain-separation label (`svastha/v{MAJOR}/…`, currently `0`). It bumps **only**
  on a key-rotating break that re-derives every identity and re-wraps every vault
  key.

Holding the major fixed while `CONTRACT_VERSION` advances is the whole point: an
additive wire change must never orphan a vault. Every derived key, wrapped vault
key, and signature made under major `0` stays valid across every version bump —
the concrete meaning of "backward compatible within a major." A change that
*would* invalidate stored material is not additive and belongs to a future major,
not a version bump. (This refines the earlier framing, when the two numbers were
one: the label embeds the **major**, not the wire version.)

Key epochs (version `2`) are the sharpest test of this discipline: rotation adds
new epoch keys, never touching the old ones, and the keyring's byte format is
new — but no *derived* value moves. A legacy single-key `vault.key` still reads
(as epoch 0), every pre-epoch blob still opens under its unchanged genesis key,
and the epoch marker rides in AEAD associated data, not in any signed or derived
preimage. So the pre-existing test vectors are byte-identical across the `1 → 2`
bump except for the `contract_version` field itself.

The `2 → 3` bump is the same shape at the event layer: a new kind and a new value
variant (tag `0x04`) appear only in new events, so every pre-existing event
canonicalizes to the bytes it always did, keeps its id, and keeps its signature;
no derived key moves. Its vectors are appended to `vectors/event.json`, and the
entries before them are byte-identical except for `contract_version`. A build
older than `3` cannot decode an event carrying either new shape, which sets a
rollout order — see "Event schema", below.

## Key derivation

An identity is two keypairs derived from one BIP39 seed: **X25519** for
encryption (wrapping vault keys to recipients) and **Ed25519** for signing
(events and the relay auth handshake).

1. **Mnemonic → seed.** Standard BIP39: the mnemonic plus an optional passphrase
   produce a 64-byte seed (PBKDF2-HMAC-SHA512, 2048 rounds, salt
   `"mnemonic" + passphrase`). An empty passphrase is the default.
2. **Seed → keys.** HKDF-SHA256 over the seed (IKM = the 64-byte seed, no salt)
   with a distinct `info` label per key expands to 32 bytes of key material:

   | Key | `info` label | Use |
   |---|---|---|
   | X25519 secret | `svastha/v{VERSION}/x25519` | encryption / key wrapping |
   | Ed25519 secret | `svastha/v{VERSION}/ed25519` | signing / auth |

   `{VERSION}` is the contract **major** (currently `0`, so `svastha/v0/x25519`
   and `svastha/v0/ed25519`) — see "Versioning" above. The label embeds the major
   so a *major* break deliberately changes the derived keys, while an additive
   `CONTRACT_VERSION` bump leaves them untouched. The 32-byte X25519 material is used as
   an `x25519-dalek` `StaticSecret` (clamping happens at DH time); the 32-byte
   Ed25519 material is the `SigningKey` seed.

Test vectors: [`vectors/key-derivation.json`](vectors/key-derivation.json). Each
entry pins `mnemonic` + `passphrase` → `seed_hex` → the two public keys (hex).
The seeds are the canonical BIP39 reference seeds. Regenerate with
`cargo run -p svastha-core --example derive_vectors` (only on a deliberate,
version-bumped contract change).

## Encryption envelope

A vault is encrypted under a symmetric **data key** (256-bit). Two operations,
both using the same AEAD — **XChaCha20-Poly1305** (192-bit nonce, 128-bit tag):

### Payload sealing

Seal a payload under the data key with a random 24-byte nonce. Associated data
(`aad`) is authenticated but not encrypted, so callers can bind context (e.g. an
event id) without revealing it.

```
seal(data_key, plaintext, aad) -> nonce(24) ‖ ciphertext+tag
```

The wire form is the nonce followed by the AEAD ciphertext (the Poly1305 tag is
the last 16 bytes). `open` reverses it and rejects any nonce/key/aad mismatch or
tampering.

### Key wrapping

Wrap the data key to a recipient's X25519 public key (ECIES / sealed-box), so it
can be shared without the relay ever seeing it unwrapped:

1. The sender generates an **ephemeral X25519 keypair** `(e_sk, e_pk)`.
2. `shared = X25519(e_sk, recipient_pk)`.
3. `wrap_key = HKDF-SHA256(ikm = shared, salt = e_pk ‖ recipient_pk,
   info = "svastha/v{VERSION}/wrap")[..32]`. Both public keys are bound into the
   salt so the wrapping is pinned to this exchange; the `info` label embeds the
   contract **major** (currently `0` → `svastha/v0/wrap`, see "Versioning") so a
   *major* break invalidates old wrappings while an additive version bump does
   not — which is exactly what keeps an old wrapped vault key openable across the
   `0 → 1` version bump.
4. Seal the 32-byte data key under `wrap_key` (sealing, above, with empty `aad`).

```
wrap(recipient_pk, data_key) -> e_pk(32) ‖ nonce(24) ‖ ciphertext+tag(48)
```

Unwrap is the mirror: the recipient computes `shared = X25519(recipient_sk, e_pk)`,
re-derives `wrap_key` (it knows its own `recipient_pk`), and opens the sealed key.

Test vectors: [`vectors/envelope.json`](vectors/envelope.json). `sealing` entries
pin `key` + `nonce` + `aad` + `plaintext` → `sealed`; `wrapping` entries pin a
recipient `seed`, `ephemeral_secret`, `nonce`, and `data_key` → `wrapped` (the
recipient seed lets a reimplementation exercise unwrap end-to-end). All bytes are
hex. Regenerate with `cargo run -p svastha-core --example envelope_vectors` (only
on a deliberate, version-bumped contract change).

## Key epochs (the vault keyring)

Revocation is key rotation, and rotation must be real without ever bulk
re-encrypting an append-only log. So the vault key becomes a **keyring** of epoch
keys: the original data key is **epoch 0** (the *genesis* epoch); a rotation mints
a fresh epoch key; new blobs seal under the newest epoch, and existing blobs are
never re-sealed — their epoch key stays in the ring so they keep opening. An
append-only log earns an append-only key history. This was `CONTRACT_VERSION`
`2`; it changes no derived value (see "Versioning").

### Keyring wire format

`vault.key` was a bare `WrappedKey`; it becomes a serialized keyring — every epoch
key wrapped to the owner (the same self-wrapped ECIES construction), concatenated
into one blob, still stored as-is (it is how a restoring device obtains the keys,
so it cannot itself be sealed under them). The container is:

```
"svkr" ‖ format(1) ‖ count(u32)
      ‖ [ epoch_id(16) ‖ created_at(i64) ‖ len(u32) ‖ wrapped_key ]…
```

Integers are big-endian; `wrapped_key` is `WrappedKey` wire bytes. Entries
serialize in canonical order (ascending `(created_at, epoch_id)`), so the same set
of epochs always yields identical `vault.key` bytes. `format` is `1` and revises
only if the *framing* changes, independent of `CONTRACT_VERSION`.

**Grandfathering.** A legacy single-key `vault.key` is a bare `WrappedKey`, which
has no `svkr` prefix. It is read as a one-epoch **genesis** keyring — the same
posture as the mailbox's grandfathered bare wrapped-key deposit. A reader tries the
container first and falls back to the bare-wrapped parse, so nothing an owner
already stored becomes unreadable within the major.

### Opaque, mergeable epoch ids

An epoch id is **opaque** — random for a rotation, a fixed all-zero sentinel for
genesis — never a sequence counter. Ordering lives in the keyring structure
(`created_at`, tie-broken by id), not in the id. Two replicas that rotate
independently therefore mint *distinct* ids instead of colliding on the same
integer, and the fixed genesis id lets two devices that each wrote their own
genesis dedupe to one epoch instead of forking the un-rotated vault.

**Newest selection.** The current epoch (what new blobs seal under) is the maximum
by `(created_at, id)` — deterministic across any replicas holding the same epochs,
so a merged keyring agrees on the current epoch with no shared clock.

**Merge** is the **union of epochs**, keyed on the id. Because no id ever names two
different keys, the union keeps every distinct epoch key and loses none — the
property that lets keyrings from independent sources (or a relay-held `vault.key`
against a local one) reconcile. It is commutative and deterministic: where both
rings carry an id, the entry with the lexicographically greater wrapped bytes wins
(such entries wrap the same key, so the choice affects only the exact bytes).

### Epoch marker in the AAD (backward-compatible)

A sealed blob binds its epoch to the ciphertext through the AEAD **associated
data**, so the relay never sees a rotation marker — it stays as blind to rotation
cadence as to everything else — yet a blob cannot be replayed under the wrong
epoch. The scheme is deliberately backward compatible:

- **Genesis epoch** (id all-zero): `aad = blob_id` — byte-identical to the
  pre-epoch contract (see "Sync and backup" in `docs/ARCHITECTURE.md`), so every
  blob sealed before epochs existed still opens.
- **Any rotated epoch**: `aad = blob_id ‖ 0x1f ‖ epoch_id`. The `0x1f` (ASCII unit
  separator) is outside the relay's blob-id charset `[A-Za-z0-9._-]`, so it can
  never occur inside a blob id — a marked AAD can never collide with the bare AAD
  of some other blob.

The marker is **not stored anywhere**: opening tries each epoch's `(key, aad)`
pair until the AEAD authenticates. Because each epoch has a distinct key, only the
correct pair opens, so trial decryption cannot cross epochs and nothing new
reaches the relay.

### Re-keying grantees

On rotation, each still-trusted grantee is handed the keyring **re-wrapped to
them** (every epoch key unwrapped from the owner and re-wrapped to the grantee's
X25519 key, preserving ids and clocks) through a `key_handoff` message (below).
It can then open every past and current epoch. A revoked identity is simply never
handed the new ring, and its grant edge is deleted. As ever, this cannot retract
what the revoked party already decrypted or the old-epoch material it already
holds — the honest-revocation caveat — but everything sealed *after* the rotation
is beyond it.

Test vectors: [`vectors/keyring.json`](vectors/keyring.json). `genesis_legacy`
pins that a bare single-key `vault.key` parses as genesis and unwraps;
`multi_epoch` pins a genesis-plus-two-rotations keyring's bytes and newest
selection; `rotated_blob` pins a blob sealed under a non-zero epoch with its marked
AAD; `pre_epoch_blob` pins that a bare-AAD blob still opens under genesis; `merge`
pins a union of two independently-rotated replicas and its newest. Regenerate with
`cargo run -p svastha-core --example keyring_vectors` (only on a deliberate,
version-bumped contract change).

## Event schema

The store is an append-only log of typed, immutable, signed facts. An event is
content-addressed (so the same fact from two providers collapses on union) and
signed (so its author and integrity are verifiable). Both rest on one explicit
canonical byte encoding.

An event has a `kind` (one of `observation`, `condition`, `medication_statement`,
`immunization`, `encounter`, `procedure`, `allergy_intolerance`, `document`,
`nutrition_intake`, `medication_dose`), an optional `code` (a terminology `Code`: `system`, `code`,
optional `display`), an optional ISO-8601 `effective_at`, an optional `value`,
a `provenance` (`source`, optional `source_doc`), and an optional `proposed`
(see "Proposal provenance" below).

`medication_statement` and `medication_dose` are deliberately separate facts:
a statement is standing ("I take / was on this medication"), a dose is a moment
("I took this, at this time" — one rescue-inhaler puff), dated by its
`effective_at`. The kind is part of the canonical content, so a dose never
collapses with a statement that shares its code, time, and value.

A `value` is one of:

- `quantity` — a decimal-string `value` and an optional UCUM `unit` (`Code`).
  Numbers are strings, never floats, so the bytes are exact and reproducible.
- `coded` — a `Code`.
- `text` — a string.
- `attachment` — a captured document (e.g. a photographed paper record): a
  `sha256` (lowercase hex of the SHA-256 of the *plaintext* bytes — the content
  address, derivable before encryption so it matches across devices), a `mime`
  string, and an integer byte `size`. The bytes themselves live out of band as a
  content-addressed, vault-sealed blob (the client's `att-{sha256}` namespace —
  an app-level convention documented in `docs/ARCHITECTURE.md`, invisible to the
  relay). Any caption the user typed is **not** a field here: it rides as a
  sibling `text`-valued `document` event sharing the attachment's `effective_at`
  (the multi-part convention below), so it lives where a note's text lives and
  the image event's id stays a pure function of the bytes.
- `dosage` — how a medication is taken, as a source states it (FHIR `Dosage`, a
  C-CDA sig). Every field is optional; numbers are strings, never floats:
  - `dose` — a quantity: `value` and an optional UCUM `unit` (`Code`), the same
    two fields the `quantity` variant carries;
  - `text` — the free-text sig (FHIR `dosage.text`);
  - `frequency` — administrations per period (FHIR `timing.repeat.frequency`);
  - `period` — the period's length (FHIR `timing.repeat.period`);
  - `period_unit` — one of `h`, `d`, `wk`, `mo` (a UCUM subset; FHIR
    `timing.repeat.periodUnit`);
  - `when` — an event-timing code, e.g. `AC`, `HS` (FHIR `timing.repeat.when`);
  - `as_needed` — a boolean (FHIR `asNeededBoolean`); absent means the source did
    not say, `false` means scheduled.

  A `dosage` is **validated**, on construction and on decode, so an invalid one
  cannot be hashed, signed, or read. An implementation must refuse:
  - an empty dosage (every field absent) — it says nothing — and a blank
    (empty or whitespace-only) `text` or `when`, which would otherwise smuggle one
    past that rule;
  - a `frequency` that is not a positive integer in ASCII digits with no leading
    zero (`[1-9][0-9]*`): `1.5`, `-1`, ` 2`, `0`, `01`, and non-ASCII digits such
    as `٣` are refused;
  - a `period` or `dose.value` that is not an unsigned ASCII decimal,
    `(0|[1-9][0-9]*)(\.[0-9]+)?`: no sign, exponent, leading zero, bare or
    trailing point, or surrounding space. (The `quantity` variant's `value`
    predates this rule and is not validated. The rule gives one amount one
    spelling, and lets any reader parse it without a float.)
  - a `period_unit` outside the four names (`min`, `H`, and the empty string are
    refused);
  - a `period` without a `period_unit`, or a `period_unit` without a `period`.

  The contract does not pair values with kinds — a `dosage` decodes on any kind,
  as an `attachment` does. Which kinds carry one is a writer convention: import
  writes it on `medication_statement`.

### Canonical encoding

Fields are encoded into a deterministic byte string:

- **string** → 4-byte big-endian length ‖ UTF-8 bytes.
- **option** → `0x00` if absent, else `0x01` ‖ the value's encoding.
- **`Code`** → `system` ‖ `code` ‖ `display?`.
- **`kind`** → its wire name (the `snake_case` string above), length-prefixed, so
  reordering the enum cannot silently change ids.
- **`value`** → a 1-byte variant tag (`0x00` quantity, `0x01` coded, `0x02` text,
  `0x03` attachment, `0x04` dosage) followed by its fields in the order listed
  above. An `attachment` is `sha256` (string) ‖ `mime` (string) ‖ `size`, where
  `size` is a **u64 as 8 big-endian bytes** — the same fixed-width integer
  encoding the relay-auth preimage already uses for its timestamp.
- **`dosage`** → `dose? ‖ text? ‖ frequency? ‖ period? ‖ period_unit? ‖ when? ‖
  as_needed?`, every field an option (`0x00`, or `0x01` ‖ its encoding):
  - `dose` → `value` (string) ‖ `unit?` (option of `Code`) — exactly the
    `quantity` variant's fields, without its variant tag;
  - `text`, `frequency`, `period`, `when` → strings;
  - `period_unit` → its name (`h`, `d`, `wk`, `mo`) as a string;
  - `as_needed` → **one byte**, `0x00` false or `0x01` true.

  So the same `500 mg` written as a `quantity` value and as a `dosage` with only a
  `dose` are different bytes (tag `0x00` versus `0x04` and six absent-field
  bytes) and different ids. That is intended: they are different facts.

The **canonical content** is `kind ‖ code? ‖ effective_at? ‖ value?`. It excludes
`id`, `provenance`, and `proposed`, so a fact reported by two sources — or the same
fact approved from a proposal versus logged directly — canonicalizes identically.

A multi-part fact (a blood pressure reading, a several-item meal, a paper record's
photo plus its caption, a multi-page capture's N photos) is written as one event
per component sharing an `effective_at`; there are no panel or grouping events.
This is an informative convention — ids do not depend on it.

**Versioning.** Adding the `attachment` variant is an *additive* value shape: it
does not change key derivation, the encryption envelope, the signing preimage
structure, or the relay protocol, and every pre-existing event canonicalizes to
byte-identical output (the new tag appears only in new events). The content-id
domain tag is version-independent by design, so ids are stable regardless. It
therefore needs no *major* bump (which would rotate every derived identity and
HKDF label and orphan every existing vault). New vectors are pinned under the
current major; see "Versioning" at the top.

The `medication_dose` kind and the `dosage` variant (contract version `3`) follow
the same reasoning: additive, no major bump, and every pre-existing event's bytes,
id, and signature unchanged.

**Rollout.** A reader on a build older than `3` cannot decode an event of either
shape, so no writer should emit one until the readers that matter run the new
build: core first, then the web build that writes doses or imports dosages. How
each older reader skips such an event, and what that costs it, is a property of
that reader; `docs/ARCHITECTURE.md` records the current ones.

**Interop (informative).** On FHIR export, a `medication_dose` is a
MedicationStatement with `effectiveDateTime` (not a MedicationAdministration,
which is for clinician-administered doses), and a `dosage` maps to `dosage[0]`:
`text`, `timing.repeat.frequency`/`period`/`periodUnit`/`when`,
`asNeededBoolean`, and `doseAndRate[0].doseQuantity`.

### Proposal provenance

An event carries an **optional** `proposed` object attesting it began as a
proposal — a draft an owner reviewed and signed (see the typed mailbox envelope
below and `docs/ARCHITECTURE.md`, "Reading and answering"):

- `by` — the proposer's Ed25519 identity (hex), e.g. a contributor's. It **may
  be the owner's own identity**: a page read by the owner's own app is proposed
  and approved by the same key. Like the rest of `proposed`, this is data the
  owner vouches for by signing, not a key verified here.
- `source_blob` — the `att-`/`doc-` blob the extraction drew from (optional).
- `method` — the extraction method, e.g. `"ocr"` (optional). `"co_manager"` is not
  an extraction: in a doctor share, `by` logged the entry and the owner signed it
  again so the recipient can check it.
- `model` — the inference model id (optional).

It is **absent on every pre-existing and ordinary self-authored event** and, like
`provenance`, is **excluded from the content id** — so an approved proposal keeps
the same id as the same fact logged directly. Its place in the signing preimage
is the subtle part, specified next.

### Content-addressed id

```
id = SHA-256( "svastha/event-id\0" ‖ canonical_content )
```

The 32-byte hash, lowercase hex. The domain tag is **version-independent** (unlike
the key-derivation and envelope HKDF labels, which embed `CONTRACT_VERSION` to
invalidate on a bump): a fact should keep its identity across a contract bump so
the union/de-dup property survives upgrades.

### Signing

The author signs, with Ed25519:

```
sign( "svastha/v{VERSION}/event" ‖ id ‖ source ‖ source_doc?
      ‖ [ by ‖ source_blob? ‖ method? ‖ model? ]   // ONLY when proposed present
)
```

where `id` is the 32 raw content-id bytes, `source`/`source_doc?` are the
canonical provenance, and `{VERSION}` is the contract **major**. Because `id` is a
collision-resistant commitment to all content, signing `id ‖ provenance` covers
the whole record. A `SignedEvent` carries the `event`, the `author` (Ed25519
public key), and the `signature`, both as hex.

**The `proposed` bracket is appended only when the field is present.** This is a
load-bearing canonicalization invariant: an *absent* `proposed` appends **zero
bytes** — not the `0x00` presence byte an in-struct option uses — so every event
authored before this field existed produces the exact preimage it did before, and
its signature stays valid with no *major* bump. When present, the four fields are
appended (each with the standard length-prefix / option encoding) so the owner's
signature attests to the proposal provenance. Absence and presence are
unambiguous, since a verifier reconstructs the preimage from the event's own
`proposed` field; stripping or forging the field flips the recomputed preimage and
fails verification.

Test vectors: [`vectors/event.json`](vectors/event.json). Each entry pins a
structured `event` → its `canon` bytes and `id`; signed entries add a
`signer_seed`, the `author`, and the (deterministic, RFC 8032) `signature`. Two
entries differ only in provenance to pin the cross-source id collision. Entries
are only ever appended; version `3` added a `medication_dose`, a `dosage` with
every field present, and a `dosage` with most fields absent (pinning the `0x00`
presence bytes). The
existing (proposal-free) signed vectors are themselves the guard that an absent
`proposed` changes nothing: they still reproduce byte-for-byte. Regenerate with
`cargo run -p svastha-core --example event_vectors` (only on a deliberate,
version-bumped contract change).

## Curation record

The event log above is immutable; a thin **curation overlay** carries the mutable
state layered on top (tags, hides, notes, favorite quick-log templates, and
concept-level status/name/regimen/allergy/priority records, and targets on a
measure). Each entry is a small, namespace-defined value under an app-level key,
merged last-writer-wins. `core` is namespace-
agnostic: `key` and `value` are opaque to the contract. The overlay's app-level
conventions (which key namespaces exist, the mutable `cur-*` blob mapping, and its
sync scope) live in `docs/ARCHITECTURE.md`, "Curation overlay".

A curation record is **signed** — Ed25519, by the same owner identity that signs
events. A record has:

- `key` — the app-level curation key (a UTF-8 string), e.g. `tag:{event_id}`.
- `value` — the namespace-defined payload, an arbitrary JSON value.
- `updated_at` — a plain client clock in **Unix milliseconds** (an `i64`), not a
  signed or server-attested timestamp. It is only the merge ordering key.
- `author` — the writer's 32-byte Ed25519 public key (hex).

### Canonical encoding and signing

The value is first reduced to **canonical JSON**: compact (no incidental
whitespace) with object keys sorted lexicographically, so the same logical value
always encodes to the same bytes regardless of the input key order. The author
then signs, with Ed25519, over this preimage:

```
sign( "svastha/v{VERSION}/curation"    // domain label; VERSION = CONTRACT_VERSION
  ‖ len(key)             ‖ key          // len is u32 big-endian, value UTF-8
  ‖ len(canon(value))    ‖ canon(value) // canonical JSON, length-prefixed
  ‖ updated_at )                        // i64 big-endian (8 bytes)
```

The field encoding (u32-big-endian-length-prefixed strings/bytes, big-endian
fixed-width integers) is exactly the event and relay-auth scheme. `author` is
**not** in the preimage — it is the verification key, the same way a `SignedEvent`
treats its own `author`, so substituting a different `author` still fails
verification (the signature was made by a different key). The `…/curation` domain
label separates these signatures from the `…/event` and `…/relay-auth` ones. A
`SignedCurationRecord` carries all four fields plus the `signature` (hex), in one
**flat** JSON object: `{ key, value, updated_at, author, signature }`.

**Merge (last-writer-wins).** For two records under the same key, the higher
`updated_at` wins; a tie breaks toward the lexicographically greater `author`.
Comparing the raw `author` bytes is identical to comparing their lowercase-hex
form (fixed-width hex is order-preserving). The merge is a pure, deterministic,
commutative tiebreak and does **not** verify signatures: a caller receiving a
record from outside its own vault (a doctor-share bundle) **verifies-or-drops
first**, then merges only what verified.

**Versioning.** Signing a curation record is *additive*: it does not touch key
derivation, the encryption envelope, the signing-preimage structure of events, or
the relay protocol, and no pre-existing wire value changes shape. Like the
`attachment` value shape before it, it therefore needs no *major* bump (which
would rotate every derived identity and HKDF label and orphan every existing
vault). New vectors are pinned under the current major.

Test vectors: [`vectors/curation.json`](vectors/curation.json). One valid record
pins its canonical preimage, its record id (see "Co-manager entries") and
deterministic (RFC 8032) signature; three tamper
cases (a mutated `value`, a mutated `key`, and a signature re-attributed to a
wrong `author`) each pin `valid: false`, the outcome a correct verifier must
produce. Regenerate with `cargo run -p svastha-core --example curation_vectors`
(only on a deliberate, version-bumped contract change).

## Role statement

A grant tells the relay who may fetch ciphertext. A **role statement** tells
every reader what that person may do with it: the owner signs "this key has this
role, for these categories". It is stored, sealed like any other blob, under
`role-{id}`, and is never replaced.

- `grantee`: the person's 32-byte Ed25519 public key (hex).
- `role`: a UTF-8 string, one of `viewer`, `contributor`, `co_manager`.
- `categories`: the category names the role covers, sorted bytewise and unique.
  A category that is not listed is not covered.
- `open`: false when the statement ends the role.
- `accepted`: entry ids (hex), sorted and unique, omitted when empty. When a
  statement narrows or ends a role that could write, these are the entries by
  that person the owner had accepted: an event by its `id`, a curation record by
  its record id (see "Co-manager entries").
- `issued_at`: the owner's clock in Unix milliseconds (`i64`).
- `id`, `author` (the owner's Ed25519 key) and `signature`, all hex.

```
canon = grantee                          // 32 bytes
  ‖ len(role) ‖ role                     // len is u32 big-endian
  ‖ count(categories) ‖ ( len(c) ‖ c )*  // count is u32 big-endian
  ‖ open                                 // 0x01 or 0x00
  ‖ count(accepted) ‖ ( id )*            // 32 bytes each
  ‖ issued_at                            // i64 big-endian
id   = SHA-256( "svastha/role-id\0" ‖ author ‖ canon )
sign( "svastha/v{MAJOR}/role" ‖ id )
```

A verifier recomputes the id, checks the signature against `author`, and then
checks that `author` **is the owner** of the record the statement was found in.
The last check is the caller's: everyone a record is shared with holds its key
and could seal a statement of their own.

**Which one is in force.** Of the owner's statements about one person, the one
with the highest `issued_at`, then the greatest `id`. A writer makes a new
statement later than the one it replaces, whatever its clock says. No statement
at all means a grant from before roles: a viewer of every category.

**Readers.** One that does not know the `role` treats it as `viewer`, in the
stated categories, and never falls back to an earlier statement. One that sees a
statement listed but cannot fetch or decode it stops there, rather than read on
under the previous one.

**What this does not do.** The record has one key, so a person given any role
can technically open all of it. Categories are kept by the reading app, not by
the encryption, and a build from before roles does not know to keep them. The
relay cannot check them either. Statements can be read by everyone the record is
shared with.

This adds a blob and a signing label and changes no existing bytes, and the relay
takes no part in it, so `CONTRACT_VERSION` does not move. Test vectors:
[`vectors/role.json`](vectors/role.json), two valid statements and three
tampered ones. Regenerate with
`cargo run -p svastha-core --example role_vectors`.

## Co-manager entries

A person with the role `co_manager` writes events and curation into the owner's
record. Each is signed with their own key and never with the owner's, and sits in
the owner's namespace at the relay, sealed under the owner's vault key with the
blob id as AAD like everything else there, under:

```
co-{writer}-ev-{h}     a SignedEvent;            h from its event id
co-{writer}-cur-{h}    a SignedCurationRecord;   h from SHA-256(key)
co-{writer}-att-{h}    { mime, bytes }, a page;  h from SHA-256(the page's bytes)
```

`writer` is their Ed25519 key in lowercase hex. `h` is the 32-byte hash in
base64url without padding. Hex would take the id past the 128 characters a relay
id may have, and an app from before this section stops a whole pull at a longer one.

**Checks on each blob.** Its signature verifies, its author is the `writer` in the
id, and its content hashes to `h`. A blob that fails is dropped.

**Which entries count.** All of these come from the owner's role statements, and
none from the date on the entry, which its writer chose:

1. Its id is in the `accepted` list of any statement by the owner about `writer`; or
2. the statement in force about `writer` is open, its role is `co_manager`, and
   every category the entry touches is one it covers.

With no statement, nothing by that person counts. An entry whose category cannot be
told is outside every role. Curation takes the category of what it is about: an
event, the events a concept or a measure folds from, or what a reminder asks for,
where a reminder being replaced counts too. Any other curation key is the owner's
own setting and never counts from anyone else.

**Ending or narrowing a role.** The owner's app pulls first, then signs a statement
whose `accepted` lists the entries by that person which count at that moment.
Anything else they wrote, or write later with an old key and a relay that helps
them, is dropped however it is dated. The cost: an entry made offline and not yet
synced is dropped too. Making the same person a co-manager again admits whatever of
theirs is still at the relay, in the categories they get.

A curation record's id, for that list:

```
id = SHA-256( "svastha/curation-id\0" ‖ author ‖ signing preimage )
```

**Curation** stays last-writer-wins across the owner's record and each
co-manager's that counts, with one guard: a record by someone else dated more than
five minutes ahead of the reader's clock is left out until then. The owner's own
`cur-` blobs are never replaced by a co-manager's.

**What this does not do.** The relay cannot read a blob, so it checks the writer and
not the category. The record has one key, so a co-manager can technically read all
of it, whatever categories they may write to.

An `ev-` blob in the owner's own namespace, or a signed `cur-` one, whose author is
not the owner is dropped: everyone the record is shared with could seal one.

This adds blob ids and changes no existing bytes, so `CONTRACT_VERSION` does not
move. An app from before it has no codec for `co-` and skips these ids.

## Mailbox message envelope

Everything new on the store-and-forward mailbox — proposals and the vault-key
handoff that used to be the mailbox's only, implicit payload — rides one typed,
versioned, end-to-end-encrypted **message envelope**. The relay is blind to it: the body is sealed, and the
envelope is opaque bytes the relay stores and forwards like any other mailbox
item.

A `MailboxMessage` is a flat JSON object, all byte fields lowercase hex:

```
{ v, kind, from, sent_at, id, body, signature }
```

- `v` — the **envelope version**, a single byte (currently `1`). Distinct from
  `CONTRACT_VERSION`: the envelope shape can revise on its own cadence. It rides in
  the signed bytes, so tampering with it fails verification.
- `kind` — one of `proposal`, `proposal_result`, `admin_cmd`, `admin_reply`,
  `chat_msg`, `key_handoff`. Selects how a recipient interprets the opened body.
- `from` — the sender's 32-byte Ed25519 public key; the envelope is signed by it.
- `sent_at` — the sender's clock in **Unix milliseconds** (an `i64`),
  informational and never trusted for ordering.
- `id` — the 32-byte message id (below), carried so a relay can de-duplicate a
  message it sees more than once (and so cross-relay dedupe is trivial later).
- `body` — the kind-specific plaintext **sealed to the recipient's X25519 key** (a
  sealed box, below).
- `signature` — the 64-byte Ed25519 signature over the signing preimage.

### Sealing the body

The body is sealed to the recipient with the **same ECIES construction as key
wrapping**, generalized from a fixed 32-byte data key to an arbitrary-length
payload — a **sealed box**:

1. The sender generates an ephemeral X25519 keypair `(e_sk, e_pk)`.
2. `shared = X25519(e_sk, recipient_pk)`.
3. `box_key = HKDF-SHA256(ikm = shared, salt = e_pk ‖ recipient_pk,
   info = "svastha/v{MAJOR}/mailbox-box")[..32]`. The label is **domain-separated
   from key wrapping** (`…/wrap`) so a message-seal can never be opened as a
   key-wrap or vice versa, and embeds the contract major like every other label.
4. Seal the plaintext under `box_key` (payload sealing, with empty `aad`).

```
seal_box(recipient_pk, plaintext) -> e_pk(32) ‖ nonce(24) ‖ ciphertext+tag
```

The `body` field is these bytes. Empty `aad` is deliberate: the envelope signature
(below) binds the body to its envelope, so no separate AEAD binding is needed.

### Message id and signing (sealed, then signed)

The **canonical bytes** of the envelope are `v ‖ kind ‖ from ‖ sent_at ‖ body`,
using the contract's standard encoding — a single byte for `v`, length-prefixed
strings/bytes (u32 big-endian length), big-endian fixed-width integers, and `from`
as its 32 raw bytes. `kind` is encoded as its wire name (the `snake_case` string),
length-prefixed, so reordering the enum cannot change ids. `from` **is** included
(a message from a different sender is a different message; there is no
cross-source collapse to preserve, unlike an event's content id).

```
id = SHA-256( "svastha/mailbox-msg-id\0" ‖ canonical_bytes )
```

The id domain tag is **version-independent** (like the event-id tag): a message's
dedupe identity is stable regardless of the build that produced it. The author
then signs, with Ed25519:

```
sign( "svastha/v{MAJOR}/mailbox" ‖ id )
```

Because `id` commits to every field, signing it covers the whole envelope — the
same shape as an event signing its content id. The `…/mailbox` label
domain-separates these from event, curation, and relay-auth signatures.

**Sealed then signed → verify-or-drop before decrypting.** The body is sealed
first; the signature then covers the id, which commits to the sealed body. A
recipient therefore **verifies first and drops on failure**, without the decrypt
path ever running — the same posture as a curation record from a doctor-share
bundle. `verify` recomputes the id from the fields (rejecting a mismatched stored
`id`) and checks the signature against `from`; any tampering with `v`, `kind`,
`from`, `sent_at`, or the sealed `body` changes the recomputed id and fails, and a
wrong `from` is the wrong verification key.

### Body schemas

The sealed plaintext each `kind` carries is defined in `crates/core` (so every
client shares one shape) but is **minimal and additively extensible**: optional
fields default, unknown fields are ignored, so a newer sender can add fields
without breaking an older reader. None of it is signed or hashed by the envelope
— it is opaque sealed bytes to the crypto above.

- `key_handoff` — `{ from_ed, from_x25519, label, wrapped_hex }`. `wrapped_hex` is
  a **wrapped keyring** (the keyring container bytes from "Key epochs" above,
  wrapped to the recipient), or — grandfathered — a bare wrapped vault key, which a
  keyring reader accepts as a one-epoch genesis keyring. This is the typed
  successor to the bare wrapped-key deposit (see grandfathering below).
- `proposal` — `{ proposals: [ { event, source_blob?, method?, model? } … ] }`,
  each `event` an **unsigned but schema-valid** draft the owner signs on approval
  (stamping `proposed`, with `by` = the envelope `from`). The proposer is the
  envelope `from`, not repeated per draft. An owner files only what the sender's
  role statement in force lets them suggest: role `contributor`, open, and the
  entry's category among its `categories`. It drops every other draft unanswered,
  including one still waiting when the role changes, and one whose `id` is not its
  content id. An **empty** `proposals` list deposited under the mailbox item id of
  an earlier proposal, by the same `from`, withdraws that proposal.
- `proposal_result` — `{ proposal_id, accepted: [id…], rejected: [id…] }`: the
  owner's decision echoed to the proposer (event content ids). The proposer acts
  on one only when its `from` is the owner the proposal went to.
- `admin_cmd` — `{ command }`, `admin_reply` — `{ in_reply_to, ok, detail? }`,
  and `chat_msg` — `{ role, text, citations: [event_id…] }`: **retired.** They
  carried administration and questions for the processing node, which no longer exists
  ([#262](https://github.com/cosmicspork/svastha/issues/262)). Nothing sends them.
  The kinds and body shapes stay in `crates/core`, because an envelope left in a
  mailbox must still decode: a client recognizes one, does nothing with it, and
  moves on. Do not reuse these names for something else.

### Grandfathering the bare wrapped-key deposit

Before this envelope, the mailbox carried one implicit payload: a small unsigned
JSON blob with a `wrapped_hex` field (`{ v, from_ed, from_x25519, label,
wrapped_hex }`). That format **still parses within the current major** — a reader
tries the typed envelope first, then falls back to the legacy deposit; the two are
unambiguous (a typed envelope requires `kind`/`from`/`id`/`body`/`signature`, a
legacy one requires `from_ed`/`from_x25519`/`wrapped_hex`, and neither parses as
the other). The wrapped key inside stays openable precisely because the major is
held fixed across the version bump. New senders send a `key_handoff` envelope.

Test vectors: [`vectors/mailbox.json`](vectors/mailbox.json). Two valid,
freshly-sealed vectors (a `key_handoff` and a `proposal`) pin the canonical bytes,
message id, signing bytes, signature, and full envelope, and carry the seeds and
nonces to reproduce every byte and to open the body end-to-end; two tamper cases
(a flipped signature, and a mutated `sent_at` whose stored id no longer matches)
pin `valid: false`; one legacy vector pins that a bare wrapped-key deposit still
parses and unwraps. Regenerate with
`cargo run -p svastha-core --example mailbox_vectors` (only on a deliberate,
version-bumped contract change).

## Relay wire protocol

The relay is a zero-knowledge store-and-forward server: it holds no keys, stores
only ciphertext and routing metadata, and authenticates every request by an
Ed25519 signature. Authentication is **per-request** — no sessions and no server
secrets — which keeps the relay a dumb, keyless single binary anyone can
self-host. The only server-side auth state is an **ephemeral replay guard** (a
nonce store, see the Auth handshake below): it holds no secret and is cleared by
a restart, so it does not compromise that keyless, self-hostable posture.

### Auth handshake

A request is described by its `method`, its `path` (including the query string),
the SHA-256 of its (possibly empty) body, and a Unix-seconds `timestamp`. The
client signs this canonical preimage:

```
"svastha/v{VERSION}/relay-auth"     // domain label; VERSION = CONTRACT_VERSION
  ‖ len(method)  ‖ method           // len is u32 big-endian, value UTF-8
  ‖ len(path)    ‖ path
  ‖ sha256(body)                    // 32 bytes
  ‖ timestamp                       // u64 big-endian
```

Binding the method, path, and body hash means a captured signature cannot be
replayed against a different verb, route, or payload. The `relay-auth` domain
label (distinct from the event signature's `…/event` label) prevents a signature
made for one purpose from being accepted for another. The signature is Ed25519
over these bytes.

Transport: the client sends three hex headers alongside the request —

- `Svastha-Public-Key` — the 32-byte Ed25519 public key (the caller's identity),
- `Svastha-Timestamp` — the same Unix-seconds value bound above,
- `Svastha-Signature` — the 64-byte signature.

The relay recomputes the preimage from the actual request and verifies the
signature against `Svastha-Public-Key`. The signed `timestamp` bounds replay: the
relay rejects requests outside a small freshness window (a server policy).

**Replay guard (nonce store).** Within that freshness window, the relay also
remembers the `Svastha-Signature` of each **state-changing** request (any method
other than `GET`/`HEAD`) and rejects a second request bearing the same signature
as a replay (`401`). Because the preimage binds the method, path, body hash, and
timestamp, and Ed25519 (RFC 8032) is deterministic, a captured request replays
byte-for-byte with the *identical* signature — so the signature itself is the
nonce, and no nonce field is added to the wire format. The signed bytes are
unchanged; this is a server-side policy like the freshness window.

Idempotent reads (`GET`/`HEAD`) are deliberately **not** guarded: replaying one
has no effect — it returns data the caller already holds and reveals nothing new
— and because the signed timestamp is only second-granular, guarding reads would
falsely reject a client that legitimately repeats a listing within the same
second (e.g. two pulls racing on unlock and tab-focus). The guarded surface is
exactly the requests where a replay could ever matter.

A signature is remembered only until its `timestamp` ages out of the window
(after which the freshness check rejects it anyway), so the store holds at most
one window of traffic. It is **in-memory only**: a restart clears it, briefly
reopening replay for still-fresh signatures — accepted deliberately to keep the
relay a keyless single binary with no durable auth state, since the residual
exposure requires replaying a captured live request across the exact moment of a
restart. A client always re-signs each attempt with the current time, so a
genuine retry carries a fresh timestamp (and signature) and is never mistaken for
a replay.

Test vectors: [`vectors/relay-auth.json`](vectors/relay-auth.json). Each entry
pins a `method` + `path` + `body` + `timestamp` + `signer_seed` → the `canon`
preimage, the `public_key`, and the (deterministic, RFC 8032) `signature`; a GET
(empty body) and a PUT (non-empty body) are included. All bytes are hex.
Regenerate with `cargo run -p svastha-core --example relay_auth_vectors` (only on
a deliberate, version-bumped contract change).

### Blob endpoints

All bytes the relay stores are opaque ciphertext; it sees only the owner public
key (from the auth headers) as routing metadata. Storage is scoped per owner, so
one identity can never read another's blobs. Two endpoints are open; the rest
require the auth handshake above.

| Method & path | Auth | Body | Success | Notes |
|---|---|---|---|---|
| `GET /health` | — | — | `200 ok` | liveness |
| `GET /v0/info` | — | — | `200 {"contract_version":N,"features":[...]}` | version negotiation; see "Features" below, and an older relay omits them |
| `PUT /v0/blobs/{id}` | yes | ciphertext | `204` | store (or replace) a blob |
| `GET /v0/blobs/{id}` | yes | — | `200` octets / `304` / `404` | fetch the caller's blob; a `cur-` id honors `If-None-Match` (see "Curation etags" below) |
| `GET /v0/blobs` | yes | — | `200 {"ids":[...]}` | list the caller's blob ids; optional `limit`/`cursor` pagination and optional `include=body` batched fetch (both below) |
| `DELETE /v0/blobs/{id}` | yes | — | `204` / `404` | delete the caller's blob |

`{id}` is a client-chosen token, `[A-Za-z0-9._-]`, 1–128 chars, and never `.` or
`..` (→ `400`); the request body is capped at 16 MiB (→ `413`). A failed or
missing signature, or a timestamp outside the relay's freshness window, is `401`;
a storage failure is `500`.

**Features.** `features` names optional behavior this relay has beyond
the contract version, so that a client can offer a feature only where it works
without either side refusing the other over a version number. A client ignores a
name it does not know, and reads a missing list as an empty one. So far there are
`share-final` (see "Shares") and `co-writes`: write-scoped grants (see "Grants"
below).

Client blob-layout conventions (which ids hold what, and how their contents are
sealed) are app-level and documented in `docs/ARCHITECTURE.md` ("Sync and
backup"); the wire contract here is unchanged by them.

#### Pagination (optional)

Both listing endpoints — `GET /v0/blobs` above and `GET /v0/shared/{owner}/blobs`
(see "Grants" below) — accept two **optional** query parameters:

```
GET /v0/blobs?limit=200&cursor=ev-3f9a...
```

- **`limit`** — the page size. Clamped to `[1, 1000]`, not rejected (a `limit=0`
  or an oversized `limit` is silently corrected rather than answering `400`,
  matching the share-expiry clamp's posture elsewhere in this contract). When
  `cursor` is present without `limit`, the page size defaults to `200`.
- **`cursor`** — an **opaque** token: the caller passes back the previous
  page's own `next` value to continue. Capped at 256 bytes (→ `400` past it);
  otherwise unvalidated — a cursor is never parsed, only compared as a sort
  boundary (see "Ordering" below), so a syntactically-valid but
  no-longer-meaningful cursor (e.g. from a walk over a store that has since
  changed) is simply a boundary that may yield fewer or different ids, never an
  error.

**Both absent is unpaginated and byte-compatible.** With neither `limit` nor
`cursor`, the response is exactly `{"ids":[...]}` — the same shape and the same
(store-defined, unspecified) order as before pagination existed. This is the
request shape every pre-existing client sends, so it is untouched.

**Either present pages the listing.** The response gains an optional `next`:

```
{"ids": [...], "next": "ev-3f9a..."}
```

`next` is present only when more ids remain past this page; its absence (not
`null` — the field is omitted) means the walk is complete. A client walks the
full listing by looping: request with the last page's `next` as the new
`cursor`, stop when a response carries no `next`.

**Ordering.** Paginating sorts the (post-scope-filter) ids **lexicographically**
and treats `cursor` as the last-seen id: a page holds the smallest `limit` ids
strictly greater than `cursor` (or from the start, if `cursor` is absent), and
its own `next` is the page's last id — so resuming with it continues right
after. This differs from the unpaginated listing's order, which is deliberately
left as the store's own (unspecified) order rather than forced to match, so
existing behavior is untouched byte-for-byte.

**Stability under concurrent writes.** Blob ids are content-addressed (a hash,
or — for `cur-` — a hash of the curation key), so the lexicographic ordering
above is stable in the sense a diffing sync client needs: a page never repeats
or skips an id that existed at the moment it was read. A write landing
lexicographically *behind* a cursor a walk has already passed by is not
included in *that* walk — there is no transactional snapshot across pages — but
it is picked up by the very next full pull, which starts a fresh walk from the
empty cursor. This is not a new weakness pagination introduces: an unpaginated
`GET` racing a concurrent write already has no stronger guarantee, since the
store itself has no transactional listing. What pagination adds is purely
mechanical (no duplicates, no gaps *within* one page-to-page walk over an
otherwise-static store); it does not change the sync engine's existing
eventual-convergence contract (`docs/ARCHITECTURE.md`, "No manifest").

**Composes with grant scoping and the two-404 rule.** On
`GET /v0/shared/{owner}/blobs`, pagination runs over the grant's admitted ids
only — a scoped grantee's cursor walks *its own scope*, never learning an
excluded id exists or where it would have sorted. The live-grant check runs
*before* pagination is even considered, so a missing or expired grant answers
the ordinary `404` regardless of what `limit`/`cursor` the caller sends: a
bogus cursor can never turn into a distinguishing `400` from cursor validation
that a caller without a grant was never entitled to reach. See "Grants" below.

This is additive relay behavior — no stored byte format changes — so it does
not move `CONTRACT_VERSION`, the same posture as the A1 push channel and A2's
scoped grants.

#### Batched fetch (`include=body`, optional)

Both listing endpoints accept one more **optional** query parameter, which asks
for the blobs' *bodies* inline rather than a list of ids to fetch one by one:

```
GET /v0/blobs?include=body&limit=200&cursor=ev-3f9a...
```

Only the value `body` is meaningful. An absent — or unrecognized — `include` is
exactly the JSON listing described above, byte for byte (clamp-don't-reject,
matching `limit`), so a client that never sends it, or sends something a future
relay understands and this one does not, always gets a usable answer. A client
detects support by the response's `Content-Type`: `application/octet-stream` is
a framed page, `application/json` is a relay that ignored the parameter, and
the id-at-a-time path still works everywhere.

**Framing.** The response body is a concatenation of frames, no header and no
trailer:

```
id_len   u16 big-endian   length of the id in bytes
id       id_len bytes     the blob id, UTF-8
blob_len u32 big-endian   length of the blob in bytes
blob     blob_len bytes   the sealed bytes
```

The ids are the same ids the JSON listing would return, in the same order, and
each `blob` is byte-for-byte what `GET /v0/blobs/{id}` would serve — the same
opaque ciphertext, unwrapped in no way. An id listed but deleted between the
listing and the read is simply absent from the frames, so a client must not
assume every id it expected yields a frame.

**Always paginated.** There is no unpaginated framed form: an absent `limit`
takes the same `200` default a cursor-only request takes, and the walk is the
same lexicographic order over the same last-seen-id cursor. Only the carriage
of that cursor changes — a bare sequence of frames has no room for a JSON
sibling field, so the token the JSON listing returns as `next` travels in a
response header instead:

```
svastha-next: ev-3f9a...
```

One mechanism, two carriages: the tokens are the same opaque strings and are
interchangeable across request styles (a walk may switch between framed and
JSON pages mid-flight), and the header's *absence* means what a missing `next`
means — the walk is complete. Byte-compatibility constrains only the JSON
listing's shape, which is why forcing pagination here is free.

**`limit` bounds count, the byte budget bounds bytes.** A framed page is also
capped at **8 MiB** of accumulated body, and ends at whichever bound binds
first. So a page may be far shorter than `limit` asked for, and a client must
walk by the cursor rather than by counting ids. A single blob larger than the
whole budget is returned alone rather than skipped, so a large attachment can
never stall the walk.

**No conditionals on this path.** A framed page carries no `ETag`, honors no
`If-None-Match`, and has no per-frame validators — there is nowhere in the
framing to put them, and the batched fetch exists for the cold case (a device
that holds none of these blobs) where a validator would have nothing to
compare. `cur-` revalidation stays on the single-blob `GET` (see "Curation
etags" below), which is the warm-path request this does not replace.

**Composes with grant scoping and the two-404 rule.** On
`GET /v0/shared/{owner}/blobs`, `include=body` is evaluated *after* the
live-grant check and *after* the prefix filter, so frames only ever carry ids
the grant admits, and a missing or expired grant answers the ordinary bare
`404` whether or not `include=body` was sent — the parameter cannot be used to
tell the "no grant" and "nothing there" cases apart.

**Zero-knowledge posture unchanged.** The relay reads no blob it was not
already serving and learns nothing it did not already route on: it lists every
id and serves every body today, one request at a time. Batching changes only
how many HTTP transactions that costs — a cold restore of a vault drops from
roughly two round trips per blob (a signed request is preflighted) to a handful
of pages.

Like pagination, this is additive relay behavior — no stored byte format
changes, no new required client behavior — so it does not move
`CONTRACT_VERSION`. The compatibility argument runs both ways: an older client
never sends `include`, so it receives byte-identical responses from a new
relay; a newer client sending `include=body` to an older relay gets the JSON
listing, detects that by `Content-Type`, and degrades to the per-id path it
already implements. Neither side needs to know the other's version, which is
exactly what a version bump would otherwise be for.

#### Curation etags

`cur-` is the one blob namespace that is **mutable** (`docs/ARCHITECTURE.md`,
"Curation overlay") — a `PUT` replaces the existing blob's bytes rather than
minting a new id — and it is the one namespace a client re-fetches on every
pull regardless of whether it changed. A `GET` of a `cur-` id — on either
`GET /v0/blobs/{id}` or `GET /v0/shared/{owner}/blobs/{id}` — therefore carries
a strong validator, free to compute (the relay already holds the exact sealed
bytes it is about to serve; it decrypts nothing to produce this):

```
ETag: "<sha256_hex_of_the_sealed_bytes>"
```

A request carrying `If-None-Match` with that same value (or `*`) gets:

```
304 Not Modified
ETag: "<same value>"
```

with **no body** — the payoff: an unchanged curation record costs the caller a
request round trip, not a body download plus the open/verify/merge work the
body would otherwise trigger. `If-None-Match` may carry a comma-separated list
per RFC 7232; every value this relay issues is a *strong* validator, so a weak
one (`W/"..."`) never matches. Any content change (a later `PUT`, even one that
re-writes byte-identical plaintext to a different sealed form, since sealing is
randomized) changes the etag, so a stale cached value never causes a wrongly-skipped
update — an `If-None-Match` mismatch simply serves the current bytes with the
current etag, exactly as an unconditional `GET` would.

**Scoped to `cur-`.** Every other namespace (`ev-`, `att-`, `doc-`) is
content-addressed and immutable, so a client that already has an id never
re-fetches it — there is no re-fetch for an etag to make cheaper there, only the
cost of computing and transmitting one on every response. `cur-` is where the
cost is real (a client re-lists every curation record on every pull) and the
namespace this hardening targets.

**Not surfaced in the listing.** The listing response (`{"ids":[...]}` or, with
pagination, `{"ids":[...],"next":...}`) does not carry a validator alongside
each id. Doing so would mean changing `ids` from an array of strings to an
array of objects — which breaks the unpaginated response's byte-compatible
shape (see "Pagination" above) for every existing caller, to buy a saving only
the paginated, `cur-`-scoped case could use. The per-blob `GET`'s conditional
path above already captures the payoff at negligible cost; the listing shape
stays exactly `ids: string[]` either way.

Like pagination, this is additive relay behavior — no stored byte format
changes, no new required client behavior (an `If-None-Match`-less `GET` behaves
exactly as before) — so it does not move `CONTRACT_VERSION`.

### Grants

A grant is pure routing metadata: it tells the relay "grantee may list and read
owner's blobs," nothing more. The relay still never decrypts anything — a grant
without the wrapped vault key (which travels through the mailbox, below) is
ciphertext-only access. Keys are Ed25519 identities, the same ones the auth
handshake authenticates. All auth-required rows use the same handshake as the
blob endpoints above; there is no separate auth scheme for sharing.

| Method & path | Auth | Body | Success | Notes |
|---|---|---|---|---|
| `PUT /v0/grants/{grantee}` | yes | optional scope JSON | `204` | authorize `{grantee}` to read the caller's shared blobs; idempotent upsert |
| `DELETE /v0/grants/{grantee}` | yes | — | `204` / `404` | revoke |
| `GET /v0/grants` | yes | — | `200 {"grantees":[hex...]}` | who the caller has granted |
| `GET /v0/shared` | yes | — | `200 {"owners":[hex...]}` | who has granted the caller |
| `GET /v0/shared/{owner}/blobs` | yes | — | `200 {"ids":[...]}` / `404` | list `{owner}`'s blob ids the grant admits, gated on a live grant; supports the same optional `limit`/`cursor` pagination and `include=body` batched fetch as `GET /v0/blobs` |
| `PUT /v0/shared/{owner}/blobs/{id}` | yes | ciphertext | `204` / `403` / `404` | store (or replace) a blob in `{owner}`'s vault under the caller's own prefix, with a grant that allows writing (see "Writing" below) |
| `GET /v0/shared/{owner}/blobs/{id}` | yes | — | `200` octets / `304` / `404` | fetch one of `{owner}`'s blobs, gated on a live grant that admits the id; a `cur-` id honors `If-None-Match` (see "Curation etags" above) |

`{grantee}`/`{owner}` are 64 lowercase hex chars (an Ed25519 public key) or
`400`. **A missing grant and a missing blob both answer `404`.** If they
answered differently, a caller could probe an arbitrary public key and learn
from the status code alone whether it grants them access — leaking the sharing
graph, which the relay is otherwise blind to. One status code for "not shared
with you" and "nothing there" keeps that graph unobservable. The one
write under `/v0/shared/*` is the `PUT` above; there is no `DELETE` (`405`).
Revocation stops future reads only — it cannot retract anything the grantee
already synced to their device; the client is responsible for saying so.

**Grant scope (optional).** The `PUT` body may carry a small JSON object
setting its terms; every field is optional, and an **absent body** (the
legacy request shape) is an unscoped, no-expiry grant — full read, forever,
exactly as before. So a client that never sends a body and one that does coexist
with no version bump, and no stored grant migrates. Because the auth preimage
binds the body hash, the scope is covered by the caller's signature like any
other body.

```
{ "prefixes": ["ev-", "att-"],   // blob-id prefix allowlist (optional)
  "expires_at": 1798761600,      // Unix seconds (optional)
  "write": true }                // may also write (optional, default false)
```

- **`prefixes`** — a blob-id prefix allowlist. When present and non-empty, the
  grantee's shared **listing** returns only ids matching one of these prefixes,
  and a shared **fetch** of an id outside them answers `404` — the same code as a
  missing blob, so an excluded namespace is indistinguishable from an empty one.
  Absent or empty means no restriction. Blob-id prefixes are already the relay's
  routing partition of client-chosen ids (`ev-`, `att-`, `doc-`, `cur-`; see
  `docs/ARCHITECTURE.md`, "Sync and backup"), so filtering on them exposes
  nothing the relay was not already routing on. The relay caps the allowlist at
  16 prefixes of ≤ 128 chars each (a malformed or oversized body is `400`); this
  only bounds the stored metadata and is not a security boundary.
- **`expires_at`** — an optional expiry in Unix seconds, **unclamped** (unlike a
  share's bearer-token expiry — a grantee is a keyed identity re-authenticating
  every request, so there is no bearer secret whose lifetime needs bounding). At
  or past it (`now >= expires_at`), the grant behaves **exactly as if it did not
  exist**: listing, fetch, and the push-channel poke all follow the "no grant"
  path, so the two-404 non-leak rule keeps holding — a probing caller cannot tell
  an expired grant from a revoked one or one that never existed. Absent means the
  grant lives until revoked; there is no default expiry.
- **`write`** — whether the grantee may also store blobs. Absent means no, whatever
  the rest of the grant says. A relay from before this field ignores it, so a
  client checks for the `co-writes` feature before relying on it.

**Writing.** A grantee with `write` may `PUT` only ids that begin with
`co-{their own key}-` (64 lowercase hex chars). Every owner blob and every other
writer's blob is outside that prefix, so none can be replaced or removed this way;
such an id is `403`, as is any write under a grant without the flag. Without a live
grant it is the usual `404`. Revoking or expiring a grant ends writing with
reading, and leaves what was written. The relay stores sealed bytes, so this is all
it can check: whether the author held the role, and whether the entry is in a
category they were given, is for each reading app to decide.

Since `PUT` is an idempotent **upsert**, re-issuing a grant for an existing
grantee replaces its scope in place — the mechanism for re-scoping a live grant.

**A within-`cur-` scoping limit.** A `cur-` blob id is a hash of its curation
key (`cur-{sha256_hex(key)}`), so the relay cannot distinguish a `status:` record
from a `tag:` one by prefix — the namespace is inside the hash. A grantee allowed
`cur-` therefore receives **all** curation, not a chosen subset; enforcing
status/name-only sharing stays a client-side convention, not a relay guarantee.
True within-namespace scoping needs per-scope data keys (relay-blind), deferred
to later work. `prefixes` scopes *across* the `ev-`/`att-`/`doc-`/`cur-`
partition, never within one.

This additive endpoint change does **not** move `CONTRACT_VERSION`: like the A1
push channel and nonce guard, it adds optional relay behavior without changing
any signed byte format (see "Versioning" — bumps within this wave are reserved
for the B chain's contract changes). The scope semantics are pinned by the
relay's integration tests, not by test vectors, since none of it alters the
signed bytes.

### Mailbox

A store-and-forward drop box. Deposits are opaque to the relay: a depositor
seals the payload to the recipient's X25519 key before depositing, so the relay
only ever sees ciphertext. Every new deposit is a typed **mailbox message
envelope** (see "Mailbox message envelope" above) — proposals and the
`key_handoff` that carries a wrapped vault key; a bare wrapped-key deposit
(today's pre-envelope format) is still accepted and grandfathered client-side. The
relay treats all of these identically: opaque bytes it routes by recipient. Any
authed identity may deposit into any recipient's mailbox — there is nothing to
protect at deposit time, since the payload is opaque and the recipient
verifies-or-drops and decides whether to trust it (see the client-side accept flow
in `docs/ARCHITECTURE.md`). Reading, listing, and deleting are scoped to the
caller's own mailbox.

| Method & path | Auth | Body | Success | Notes |
|---|---|---|---|---|
| `PUT /v0/mailbox/{recipient}/{id}` | yes | ≤ 4 KiB | `204` / `413` | deposit an item for `{recipient}` |
| `GET /v0/mailbox` | yes | — | `200 {"items":[{"id":...,"from":hex}...]}` | list the caller's items |
| `GET /v0/mailbox/{id}` | yes | — | `200` octets / `404` | fetch one, with a `svastha-from: {hex}` response header |
| `DELETE /v0/mailbox/{id}` | yes | — | `204` / `404` | delete one |

`{recipient}` is 64 lowercase hex chars or `400`; `{id}` reuses the blob `{id}`
rule above. The 4 KiB cap is deliberately small: a mailbox item carries a typed
envelope whose sealed body is a wrapped key, a small proposal batch, or a chat
turn, never anything larger, so the cap bounds the spam surface without
constraining legitimate use. The
`svastha-from` header is the relay's attestation of the depositor's
already-verified auth identity — not a claim the client makes about itself —
which the receiving client then binds to whatever identity the payload itself
claims to be from, so a mismatch is detectable.

### Push channel

The pull endpoints above (blob list, mailbox list) are the single source of
truth for what a client holds. On top of them, one long-lived endpoint lets the
relay **poke** a connected client to pull sooner, instead of waiting for its
poll timer:

| Method & path | Auth | Body | Success | Notes |
|---|---|---|---|---|
| `GET /v0/events` | yes | — | `200` `text/event-stream` / `426` | long-lived stream of payload-free pokes for the authed caller; `426` where the relay offers only the WebSocket form below |

The stream carries **payload-free pokes only** — Server-Sent Events whose
`event:` field names *which* pull to run (`blobs` or `mailbox`), with a single
non-informative `data:` byte. A poke never carries a blob id, count, owner, or
any content, so the push channel reveals nothing the relay does not already
route, and stays as zero-knowledge as every other endpoint. Authentication is
the ordinary handshake above; because native `EventSource` cannot set request
headers, a client opens the stream with fetch-streaming (a normal `GET` whose
body it reads incrementally), so nothing endpoint-specific is added.

The channel is **lossy by design and carries no delivery guarantee.** The pull
path remains authoritative, so a dropped poke costs nothing — the client
discovers the change on its next pull regardless (on unlock, on a timer, on tab
focus). The relay buffers nothing for a disconnected client and never replays
missed pokes; a poke reaches only a stream connected at the instant it fires.
A client that has fallen behind may receive a generic `sync` poke (pull
everything) in place of the specific ones it missed.

The relay pokes an identity when something it can pull changes: a **`mailbox`**
poke to a recipient when an item is deposited for it, and a **`blobs`** poke to a
blob owner's own other streams *and* to every identity holding a live grant on
that vault when a blob is written or deleted. Which identities can read a vault
is grant metadata the relay already holds, so poking them leaks nothing new.

A **heartbeat** comment (`:`), sent roughly every 30 seconds, keeps the idle
connection alive across intermediaries that close a quiet stream (commonly after
~60 seconds); it is a payload-free SSE comment, never content. An operator
terminating TLS or load-balancing in front of the relay must set the proxy
read/idle timeout above the heartbeat interval so the stream is not severed
mid-life.

#### Poke socket

An open event stream keeps its host awake for as long as it lasts. On a
serverless host that is billed time, while an idle WebSocket can sleep. Such a
relay carries the same pokes over a **WebSocket instead of the event stream**. A
relay offers one or the other, never both, and which one is not a contract
version: the pokes, their triggers and their lossy contract are identical.

**Discovery.** A client asks for the event stream as above. A relay that offers
only sockets authenticates the request and answers **`426 Upgrade Required`**
with `Upgrade: websocket`. A client that predates sockets treats that as any
failed stream and relies on its poll timer.

**Handshake.** The client then opens a WebSocket to the same path,
`GET /v0/events`. A browser lets a page set no header on a handshake except the
subprotocol list, so the client offers two subprotocols:

- `svastha.v0`, which the relay selects in its answer;
- `svastha-auth.{public key}.{timestamp}.{signature}`, the three values of the
  auth handshake in their usual hex and decimal forms. They sign the same
  descriptor as every request: method `GET`, path `/v0/events`, empty body.

The relay **never echoes the second one**, and answers `401` unless it holds
exactly one well-formed, fresh, valid set of credentials beside `svastha.v0`. The
credentials are not in the URL because URLs end up in access logs. As with every
other `GET`, the handshake is not replay-guarded: someone who captured one could,
within the freshness window, learn poke timing and nothing else.

**Messages.** Each text message from the relay is a bare poke name: `blobs`,
`mailbox` or `sync`. A client ignores any other. The client keeps the connection
alive by sending `ping` about every 30 seconds, which the relay answers with
`pong`; the client asks, rather than the relay, so that the relay can sleep. A
relay ignores anything else a client sends.

#### Web Push

The SSE stream reaches a client only while a stream is open — no help to a phone
whose PWA is closed. So the **same poke bus** has a second transport: for an
identity that has registered a Web Push subscription, a poke also goes out as a
VAPID-signed **Web Push** (RFC 8030 / 8291), waking a locked phone's service
worker to show a generic "something is waiting" notification. It rides the SSE
pokes' triggers exactly — a mailbox deposit, or a blob write visible under the
identity's grant scope — and inherits their lossy-by-design contract: a dropped
push costs nothing, since the next pull reconciles.

Web Push is **optional relay behavior**, enabled only when the operator supplies
a VAPID keypair. With none, the endpoints below answer `503` and every other
endpoint is unaffected. Like the SSE channel and the nonce guard, it changes no
signed byte format, so it does **not** move `CONTRACT_VERSION`.

| Method & path | Auth | Body | Success | Notes |
|---|---|---|---|---|
| `GET /v0/push/key` | yes | — | `200 {"vapid_public_key":"<base64url>"}` / `503` | the VAPID public key the client subscribes with (`applicationServerKey`) |
| `PUT /v0/push` | yes | subscription JSON | `204` / `503` | register (or replace) a subscription for the caller |
| `DELETE /v0/push` | yes | subscription or empty | `204` / `503` | unregister one subscription, or **all** on an empty body |

The `PUT`/`DELETE` body is the standard Web Push subscription object the browser
produces:

```
{ "endpoint": "https://<push-service>/…",
  "keys": { "p256dh": "<base64url>", "auth": "<base64url>" } }
```

- **Multiple per identity.** One identity may register several subscriptions,
  one per device/browser; each is keyed on a hash of its `endpoint`, so
  re-registering the same device replaces its entry rather than duplicating it.
- **`DELETE` semantics.** A body naming a single `{ "endpoint": … }` removes just
  that device; an **empty-body `DELETE` clears every subscription for the
  identity** (a global "turn notifications off"). `DELETE` is idempotent — `204`
  whether or not anything matched. Registration `PUT`/`DELETE` bodies are capped
  at 4 KiB (`413` past it), a subscription being a tiny JSON object.
- **Payload-free by construction.** The push carries **no content** — never a
  blob id, count, kind, or owner — only a constant, information-free marker,
  encrypted (aes128gcm) to the subscription's own keys. The push services
  (Apple, Google, Mozilla) therefore learn only that a poke happened *and when*
  — the same timing metadata a watcher of the SSE connection already sees — and
  never anything the relay itself cannot read. The service worker shows a
  generic notification and, by design, could not decrypt medical content even if
  the push carried it (svastha seals its keys at rest while the vault is locked).
- **Collapse window.** A sync burst is **one** push, not a dozen: the relay
  debounces per identity (a few seconds), so a run of blob writes for one logical
  change wakes the phone once. The **SSE** stream is unaffected — it stays
  real-time; only Web Push, which costs a lock-screen interruption, is debounced.
- **Foregrounded suppression.** An identity that currently holds a live SSE
  stream or poke socket is already poked in real time there, so the relay **skips** the
  redundant Web Push to it. Best-effort — a stream dropping in the same instant
  just means a missed push, which the next pull corrects.
- **Pruning.** A subscription the push service reports permanently gone (`404`)
  or invalid (`410`) is **removed** from the store, so the relay stops trying.
  Transient failures are left in place and retried on the next poke. Sends are
  spawned **off the write's hot path**, so a slow or unreachable push service
  never blocks the blob/mailbox write that triggered the poke.

**What the push services learn.** The subscription endpoint and its transport
keys (needed to encrypt to the service) plus poke *timing* — never a blob id,
count, owner, the record's content, or which vault changed. The subscription
store is pure routing metadata, the same class as a grant edge; the relay holds
no key that can read a notification. Server-side semantics here are pinned by the
relay's integration tests, since none of it alters the signed bytes.

### Shares

A **share** lets a record owner hand a subset of their history to a doctor (or
anyone) who has no Svastha identity. The owner builds the subset client-side,
re-encrypts it under a fresh per-share key, and uploads the result as one sealed
**bundle**; the recipient opens a link and fetches the bundle by an unguessable
bearer **token**. The relay stays zero-knowledge: the bundle is opaque
ciphertext like every other byte it holds, and the per-share key that decrypts
it travels only in the link's URL *fragment* (`#…`), which browsers never send
to the server — so it never reaches the relay.

The bundle's internal structure is app-level (opaque to the relay, documented in
`docs/ARCHITECTURE.md`). Every event is signed by the sharing person: one a
co-manager logged is signed again by the owner, with `proposed` naming who logged
it, and an optional `people` object gives the owner's name for each such key. A bundle **MAY** carry an optional `curation` array of
`SignedCurationRecord`s (see "Curation record" above) alongside its `events`, so
a share can include the owner's per-concept **status** (current/past,
active/resolved), **name** overrides, **regimen** (how a medication is
actually taken), **allergy** (an allergy's category, reaction, and severity),
**priority** (which concepts the owner pinned), and **target** (the range the
owner aims for on a measure):

- Only the `status:`, `name:`, `regimen:`, `allergy:`, `priority:`, and
  `target:` namespaces cross the vault boundary — never
  `tag:`/`hide:`/`note:`/`fav:`/`reminder:`/`live:` (the owner's private working state) — and only
  for a concept (for `target:`, a measure) some event in the same bundle folds
  into. A record for an excluded concept is never carried, so the array cannot
  leak the shape of what the scope left out.
- A `priority:` value is `{ priority: 'pinned' | 'hidden' | '' }`, and only a
  pin is ever carried. A concept the owner hid is excluded from the bundle's
  events outright, like an event-level hide, so no record about it can ride
  along. A recipient **MUST** read any value other than exactly `'pinned'` or
  `'hidden'` as normal.
- A `regimen:` value is `{ dose?, schedule?, route?, as_needed?, prescriber?,
  started?, stopped?, instructions? }` — `route` one of `mouth | nose | eyes |
  skin | inhaled | injection | other`, `started`/`stopped` ISO `YYYY-MM-DD`,
  `as_needed` a boolean, everything else free text. A verified record is only
  *authentic*, not *well-formed*: the value rides opaque to the signature, so a
  recipient **MUST** shape-check it tolerantly on read — drop an unknown or
  wrong-typed field rather than repair it, and never let one crash a render.
- An `allergy:` value is `{ category?, reaction?, severity? }` — `category` one
  of `medication | food | environment | other`, `severity` one of `mild |
  moderate | severe`, `reaction` free text. A recipient **MUST** shape-check it
  tolerantly on read like `regimen:`, matching the enums exactly.
- A `target:` key ends in a measure key, with `#part` when it covers only part
  of the measure: `target:bp#systolic`, `target:bp#diastolic`,
  `target:glucose#fasting`, `target:glucose#after-meal`, else `target:glucose`,
  `target:weight`, or `target:{system}|{code}`. Its value is `{ low?, high?,
  unit? }` — limits as decimal strings, themselves within the target, and a UCUM
  `unit`, with at least one limit; `{}` is cleared and is not carried. A
  recipient **MUST** shape-check it on read and, unlike `regimen:`, treat the
  whole value as cleared when a limit or unit is malformed or `low` is above
  `high`. Unknown fields are ignored. A reading whose unit does not convert to
  the target's **MUST NOT** be judged against it.
- The recipient **verifies each record's signature against the bundle's declared
  `signer`** — the same signer every event's `author` is pinned to — and **drops
  (and counts) any that fail**, exactly as it does a tampered or spliced event.
  A record whose `author` is not the signer, or that carries no signature, is
  dropped; a share recipient outside the vault cannot grandfather an unsigned
  record the way a device merging its own vault can.

The field is optional and additive, in both directions and per namespace: a
bundle from before it existed omits it and opens identically, a recipient that
predates it ignores the unknown field, and a recipient predating one of the
namespaces verifies those records and then skips them when reducing by prefix.
Adding a namespace to the list therefore does not move the bundle version.
This is the reason the curation record is signed and its verification lives in
the trust contract.

| Method & path | Auth | Body | Success | Notes |
|---|---|---|---|---|
| `PUT /v0/share/{token}` | yes | sealed bundle | `204` / `410` / `413` | create, or replace a live one; expiry via the `Svastha-Share-Expires` header, clamped; `410` once the share has ended |
| `GET /v0/share/{token}` | — | — | `200` octets / `410` / `404` | **unauthenticated** fetch by bearer token |
| `DELETE /v0/share/{token}` | yes | — | `204` / `404` | revoke; the caller must be the stored owner |
| `GET /v0/shares` | yes | — | `200 {"shares":[{"token":...,"created_at":...,"expires_at":...}...]}` | the caller's own **live** shares only; `created_at` is the last `PUT` |

`{token}` reuses the blob `{id}` charset rule (`[A-Za-z0-9._-]`, never `.` or
`..`) and must **additionally be ≥ 22 chars** — about 128 bits of entropy over
that 64-symbol alphabet when the client fills it from a CSPRNG — because the read
path is unauthenticated, so the token *is* the credential. A shorter or
malformed token is `400`.

**Expiry.** The owner's desired expiry rides the `Svastha-Share-Expires` request
header (Unix seconds). The relay **clamps** it to at most **30 days** from now,
and defaults to that ceiling if the header is absent or unparseable. (The client
picks a shorter default — 7 days — which is a client concern.) The header is
advisory metadata, not part of the signed request preimage; the clamp is what
bounds how long an unauthenticated bearer link can keep working.

**Size cap.** The bundle is capped at **8 MiB** (→ `413`), distinct from and
below the 16 MiB blob `MAX_BODY`: a share is a re-encrypted subset built for one
recipient, not a whole vault, so it gets its own, tighter ceiling.

**Status codes.** `GET` answers `200` for a valid share; `410 Gone` for an
expired share (lazily detected on access — the relay deletes the bundle bytes
and leaves a tombstone) or a revoked one; and `404` for a token that never
existed. **This `410`/`404` distinction deliberately diverges from the grants'
two-404 non-leak rule: a share token is an unguessable ≥128-bit bearer secret,
so only someone handed the link can probe it, and the distinction materially
improves the recipient's error message** ("this share ended" versus "no such
link"). `DELETE` is owner-only: a caller who is not the stored owner receives the
same `404` as a token that never existed, the non-leak posture the `/v0/shared/*`
routes use for unauthorized access. A token, once used, is **bound to its
creating owner** — live or tombstoned — so a `PUT` by any other authenticated
identity also answers `404` rather than replacing (or squatting on) the share.

**Ended is final.** Once a share is revoked, or its expiry passes, a `PUT` by its
owner answers `410 Gone` and stores nothing. The relay **MUST** make that check
and the write one step, so an update racing a revocation cannot undo it. A relay
that does this lists `share-final` in `GET /v0/info`'s `features`; an older one
let the owner's `PUT` revive an ended token, so a client **MUST NOT** keep a link
current (below) on a relay that does not list it.

Revoke and expiry both drop the bundle bytes and leave a small **tombstone**
(token, owner, reason — `expired` or `revoked` — and timestamp) so the `410`/`404`
split survives after the content is gone; tombstones older than 90 days are
swept. The relay has no periodic-task machinery, so expiry is caught lazily on
`GET` and a sweep also runs on startup. Both expiry and revocation stop *future*
fetches only — neither can recall a bundle a recipient already pulled, and the
client is responsible for saying so.

**What the relay learns.** For a share it sees that the token exists, the owner's
identity (from the authenticated `PUT`/`DELETE`), the bundle's byte size, its
timestamps (created, expiry, and any revocation), and fetch traffic (that some
bearer hit the link, and when). It never learns the bundle's content, its scope
(which events the owner chose to include), or the recipient's identity — the
recipient authenticates with nothing, and the decryption key never reaches the
relay.

#### Live links

A **live link** is a share whose owner replaces the bundle while the token and
the per-share key stay the same, so the recipient sees newer data by reloading.
To the relay it is an ordinary share, updated more often.

- Each update asks for the link's end date as its expiry, and the 30-day clamp
  applies to it. Updating is therefore also what renews the link: one that no
  device updates for 30 days ends for good.
- The plaintext bundle carries `live: { ends }`, `ends` being the ISO 8601
  instant the owner chose. A recipient shows from it that the bundle may change,
  when it was last updated (`created_at`), and that it is not real-time. The
  field is additive: a recipient predating it shows a snapshot.
- The scope is evaluated afresh for every update, so what the owner hides is
  gone from the next one. What was already opened cannot be recalled.
- The token, key and scope sync between the owner's devices as a sealed, signed
  `live:` curation record (see `docs/ARCHITECTURE.md`). It **MUST NOT** enter a
  bundle or a grant. Ending the link removes the token and the key from it.
- Besides what it learns from any share, the relay sees when each update happens
  and how large it is.

Nothing signed changes, so this does not move `CONTRACT_VERSION`.

#### Cross-device listing

`GET /v0/shares` answers `200 {"shares":[{"token":...,"created_at":...,
"expires_at":...}...]}` with the caller's own **live** shares — never a
tombstoned or lazily-expired one, and never the bundle bytes or anything
content-derived. This is the same routing metadata the relay already holds
because every `PUT /v0/share/{token}` is itself owner-authenticated (it must
be, to make `DELETE`'s ownership check possible at all) — so the owner has
always been stored per token, and this endpoint exposes nothing new, only a
new way to ask for it. It is what lets a share made on one device be seen and
revoked from another, **without syncing a snapshot's record through the vault**:
a share token's routing metadata (who owns it, when it was made, when it lapses)
is operational state, not a medical fact, and does not belong in an append-only
clinical log. Only a live link syncs a record, because any device that keeps it
current needs its key and scope, which the relay does not know.

This is additive relay behavior — no stored byte format changes, and every
share ever created already carried its owner — so it does **not** move
`CONTRACT_VERSION`, the same posture as the A-chain relay hardening above.

The relay is keyless and holds no durable server state beyond the blobs, grants,
mailbox items, shares, and Web Push subscriptions themselves: it never decrypts,
holds no *user* keys (the VAPID keypair authenticates only the relay to the push
services and reads nothing), and ships as a single static binary for self-hosting
(the auth replay guard, the SSE poke hub, and the per-identity collapse clock are
ephemeral in-memory state, not secrets, cleared by a restart). All of the above —
blobs, grants, mailbox, shares, the event stream, and push registration — reuse
the one auth handshake, except the share *read*, the system's only
unauthenticated endpoint (its bearer token stands in for auth). Server-side
semantics (the two-404 non-leak rule and the share read's deliberate `410`/`404`
exception to it, the mailbox and share caps, the expiry clamp, the replay-guard
rejection, the payload-free/lossy push channel, method routing) are pinned by the
relay's integration tests rather than by test vectors, since none of it changes
the signed bytes.
