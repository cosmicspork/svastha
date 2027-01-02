# svastha-devtool

Dev-only tooling. Never published (`publish = false`, absent from
`release-please-config.json`'s `extra-files` and from the publish loop in
`.github/workflows/release.yml`), and nothing in CI runs any of it.

| Subcommand | What it does |
|---|---|
| *(no args)* | Pull this identity's relay blobs and decrypt them locally (`just decrypt`). |
| `import` | Re-derive events from the relay's stored source documents (`just import-derive`). |
| `accuracy` | Score the page readers against the fixture pages (`just accuracy`). |

The rest of this file is about `accuracy`.

## What it measures

The app's page reader has never been measured, and two decisions are waiting on
numbers that do not exist:

- whether the browser's on-device reader can be **on by default**,
- how far a **vision model** can be trusted to transcribe handwriting.

`accuracy` produces those numbers. **Its results belong in the pull request that
flips any of those defaults** — a default changed without a run pasted into the
PR is a default changed on a guess.

### It scores the pipeline, not the recognizer

A reader that transcribes a page perfectly and a reader that transcribes it into
shuffled rows both produce plausible-looking text. The difference only appears
after the text has been coded. So each reader's transcript goes through the
**real** coding path — `svastha_import::extract::parse_lines`, sent under
the shipping prompts — and the score is over the draft events that come out
of the far end. The reader is the only variable.

The model is sent the page exactly as the app sends it: a column-aligned
rendering beside the numbered lines. The browser side returns that text from the
app's own `renderPages` (`web/src/lib/ocr-layout.ts`), so nothing here renders a
page a second way.

### The readers

| Reader | What runs | Notes |
|---|---|---|
| `tesseract` | The real `web/src/lib/ocr-engine.ts` in a real Chromium, over the committed assets in `web/public/ocr` | Driven by `web/scripts/accuracy/read-page.ts`. Goes through `enableAssets()`, so the SHA-256 verification is exercised too. |
| `transcribe` | The owner's vision model, under the prompts the app ships (`svastha_import::transcribe`) | `--handwriting` only. Its lines are coded and verified as the app does it, unread lines withheld. |
| `vision` | The pre-#156 single-pass vision prompts, recovered from git history | `--vision` only. Scored through the **unverified** `extract::parse`, because it produces no transcript to cite against — which is the entire argument for the two-stage split. |

The reader is not reimplemented here. A harness that hand-rolled it would be
measuring the harness.

## Running it

```bash
export SVASTHA_DEVTOOL_ENDPOINT=http://127.0.0.1:11434/v1   # required
export SVASTHA_DEVTOOL_MODEL=qwen2.5:14b                    # optional, default "default"
just accuracy                    # or: cargo run -p svastha-devtool -- accuracy
just accuracy --json             # machine-readable
just accuracy --only tight-rows  # one fixture
just accuracy --handwriting      # add the vision model (needs _VISION_MODEL)
just accuracy --handwriting --pages private/handwriting   # your own pages
just accuracy --vision           # add the retired vision path (needs _VISION_MODEL)
```

`--only` is diagnostic: if its filter omits any committed fixture, the ship
gates report `INCONCLUSIVE` and the command exits non-zero. A partial run is
useful for investigating one page, never for clearing a default.

| Variable | |
|---|---|
| `SVASTHA_DEVTOOL_ENDPOINT` | OpenAI-compatible base URL. **Required** — without it the tool refuses and explains. |
| `SVASTHA_DEVTOOL_MODEL` | Model id for coding transcripts. Defaults to `default`. |
| `SVASTHA_DEVTOOL_VISION_MODEL` | Model id for `--handwriting` and `--vision`. No default; both refuse without it. |
| `SVASTHA_DEVTOOL_API_KEY` | Sent as a bearer token when set. |

The exit code is non-zero when any gate fails or is inconclusive, so a run cannot
be pasted into a PR as evidence without someone having read the verdict.

### Your own pages

`--pages <dir>` scores the pages in that directory in place of the fixtures. Keep
them under `private/`, which is gitignored, and never commit one. Each page is a
`.png`, `.jpg` or `.jpeg` with a key beside it, `<name>.truth.json`:

```json
{
  "page": "note.jpg",
  "lines": ["Tab Metformin 500 mg 1-0-1", "Tab [can't read] 5 mg"],
  "expected": [{ "analyte": "Metformin", "value": "500", "unit": "mg" }]
}
```

`lines` is every line on the page as you read it. Start the file's name with
`handwritten` so that the on-device reader may decline it. The images go to
`SVASTHA_DEVTOOL_ENDPOINT`, and the printed report quotes guessed lines, so read
it before pasting it anywhere public.

### The transcript score

With `--handwriting`, the `text` column is the share of characters the transcript
got right, from the edit distance to the key's `lines`, with letter case and
spacing ignored. It scores what the model wrote **before** the owner corrects it,
so it says how much checking the review screen asks for.

### Why this never runs in CI

Every scored run needs a coding model, and the score is a property of that model
as much as of the reader. A CI job would need a pinned endpoint this project does
not have and should not acquire — or it would silently measure nothing. The part
that *can* be tested without a model is: the scoring and gate logic
(`accuracy::score`, `accuracy::report`) is unit-tested against canned
transcripts, and the endpoint plumbing is covered end to end in
`tests/accuracy_endpoint.rs` against a mock HTTP server on loopback.

## The gates

Each gate is per reader, over **every** fixture including the hand-style ones.

- **`browser default-on gate`** — the browser reader must show zero cross-row
  mis-associations before on-device OCR can default to on.
- **`handwriting cross-row gate`** (`--handwriting`): the same test for the vision
  model. Proposing nothing on a handwritten page counts as inconclusive here.
- **`unread parts gate`** (`--handwriting`): fails when the model wrote something
  out where the key says `[can't read]`, and quotes it.
- **`handwriting decision`** — informational, never a verdict. It shows what the
  on-device reader makes of the handwritten pages.

Three outcomes, and the third one matters:

| | |
|---|---|
| `PASS` | Zero cross-row, and the reader actually proposed something on every typeset fixture. |
| `FAIL` | At least one cross-row mis-association, named with its fixture. |
| `INCONCLUSIVE` | The reader never ran, or ran and proposed nothing. |

`INCONCLUSIVE` exists because **zero cross-row is trivially true of a reader that
reads nothing**, and the first real run of this harness hit exactly that: a
since-retired reader transcribed a lab panel column-major, no finding could
verify against its cited line, and it proposed nothing at all. Reported as a
`PASS`, that would have read as "safe to run". Silence does not clear a safety
gate.

### Why cross-row is the gate

A missed row leaves the record incomplete, which the owner can see. A cross-row
mis-association — a real analyte from one row wearing a real value from another —
leaves it *confidently wrong*, and `Potassium 139 mmol/L` is not a value a human
reviewer reads as a typo. It survives every schema check; see
`fixtures/ocr/cmp-panel.cross-row.answer.json`. Precision and recall are reported
alongside it precisely because a reader can reach zero cross-row by declining to
read.

## The fixtures

Seven synthetic pages under `fixtures/ocr/`, each with a `.truth.json` answer key
beside it. Both halves are generated from one spec by
`web/scripts/accuracy/render.ts`, so the key cannot drift from the page.

| Fixture | Hazard |
|---|---|
| `cmp-panel` | None — the control, and the same rows as the existing `cmp-panel.lines.json`. |
| `tight-rows-panel` | Rows set solid beneath a section header several times their height. |
| `skewed-panel` | ~2° of rotation, enough to droop a row by more than its own height across the panel. |
| `handwritten-vitals`, `handwritten-meds` | **Synthetic hand-style** — a cursive face with per-glyph jitter. |
| `handwritten-prescription`, `handwritten-labs` | Handwriting faces the on-device reader declines; the prescription has one drug name scribbled over. |

The rendered PNGs are **committed, and the harness does not re-render them**:
text rasterization is not reproducible across machines, so a harness that
rendered its own inputs would score a slightly different page everywhere and
quietly stop being a comparison. `render.ts` is how they were made and how to
remake them deliberately.

A caution on the handwriting pages: a cursive typeface with jitter is a *proxy*
for handwriting, not a sample of it. A reader that fails here would certainly
fail on real handwriting; a reader that passes here has **not** been shown to
handle it. Treat a failure as informative and a pass as inconclusive.

Everything is invented — synthetic names, synthetic values. See
`fixtures/README.md`; that rule has no exceptions.
