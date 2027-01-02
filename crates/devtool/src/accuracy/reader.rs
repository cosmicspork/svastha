//! The page readers this harness compares, and the endpoint it codes their
//! output with.
//!
//! The browser reader is measured **as it ships**, not as a reimplementation:
//! the real `web/src/lib/ocr-engine.ts` runs inside a real Chromium against the
//! vendored assets in `web/public/ocr`. A harness that hand-rolled it would be
//! measuring the harness.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::Deserialize;
use ureq::http::StatusCode;
use ureq::Agent;

/// Which reader produced a transcript.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Reader {
    /// The browser's on-device reader (tesseract.js over the vendored assets),
    /// stage A as a phone runs it.
    Tesseract,
    /// The owner's vision model, transcribing only: the app's handwriting path
    /// with the owner's corrections left out.
    Transcribe,
    /// The pre-#156 single-pass vision path, recovered from git history. Not a
    /// transcriber at all — it reads and codes in one call, so it produces no
    /// transcript and nothing can check what it claims. That is the comparison.
    Vision,
}

impl Reader {
    pub fn label(&self) -> &'static str {
        match self {
            Reader::Tesseract => "tesseract.js (browser, vendored)",
            Reader::Transcribe => "vision model, transcribing",
            Reader::Vision => "vision (pre-#156, unverified)",
        }
    }
}

impl std::fmt::Display for Reader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Reader::Tesseract => "tesseract",
            Reader::Transcribe => "transcribe",
            Reader::Vision => "vision",
        })
    }
}

// ------------------------------------------------------------ tesseract

/// One page as the browser reader handed it over.
#[derive(Debug, Clone, Deserialize)]
pub struct Transcript {
    /// The rows a cited line number resolves against.
    pub lines: Vec<String>,
    /// The page as the app's prompt shows it: the column view, then the numbered
    /// lines. Rendered by the app's code, because the columns need word positions
    /// that never leave the browser and a second renderer here could drift.
    pub prompt: String,
}

/// Run the browser reader over one page by driving a real Chromium.
///
/// Shelling out to bun rather than reimplementing tesseract.js in Rust is the
/// point: `web/scripts/accuracy/read-page.ts` loads the same module the app
/// loads, from the same origin, over the same committed assets, and returns the
/// same `groupLines` output the coding step would receive in the app.
pub fn tesseract_transcript(web_dir: &Path, page: &Path) -> Result<Transcript> {
    let out = Command::new("bun")
        .arg("run")
        .arg("scripts/accuracy/read-page.ts")
        .arg(page)
        .current_dir(web_dir)
        .output()
        .context("could not run bun — is it on PATH? (the browser reader needs `bun` and a Playwright chromium)")?;

    if !out.status.success() {
        bail!(
            "the browser reader failed ({}): {}",
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }

    // The script prints progress on stderr and exactly one JSON object on stdout,
    // so bun's own noise cannot corrupt the transcript.
    let stdout = String::from_utf8(out.stdout).context("the browser reader printed non-UTF-8")?;
    serde_json::from_str(stdout.trim()).with_context(|| {
        format!(
            "the browser reader printed something that is not a transcript: {}",
            stdout.trim()
        )
    })
}

// ------------------------------------------------------------- endpoint

/// Where to send coding (and, with `--vision`, page images).
#[derive(Debug, Clone)]
pub struct Endpoint {
    pub url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub vision_model: Option<String>,
}

const ENV_ENDPOINT: &str = "SVASTHA_DEVTOOL_ENDPOINT";
const ENV_MODEL: &str = "SVASTHA_DEVTOOL_MODEL";
const ENV_VISION_MODEL: &str = "SVASTHA_DEVTOOL_VISION_MODEL";
const ENV_API_KEY: &str = "SVASTHA_DEVTOOL_API_KEY";

/// The refusal a developer sees when the harness is run bare. Spelled out
/// rather than a one-liner because the alternative to a clear refusal here is a
/// run that looks like it measured something and did not.
pub const NO_ENDPOINT: &str = "\
accuracy needs a coding endpoint, and nothing configured one.

  Set at least:
    SVASTHA_DEVTOOL_ENDPOINT   an OpenAI-compatible base URL, e.g. http://127.0.0.1:11434/v1

  Optional:
    SVASTHA_DEVTOOL_MODEL          model id for coding transcripts (default: \"default\")
    SVASTHA_DEVTOOL_VISION_MODEL   model id for --handwriting and --vision (no default; both refuse without it)
    SVASTHA_DEVTOOL_API_KEY        sent as a bearer token when set

This harness never runs in CI and has no offline mode: the scores it prints are
a property of a specific reader against a specific coding model, and a run with
either half missing would be a number with nothing behind it.";

impl Endpoint {
    /// Resolve from the environment, or explain what is missing.
    pub fn from_env() -> Result<Self> {
        let url = std::env::var(ENV_ENDPOINT)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!("{NO_ENDPOINT}"))?;

        validate_endpoint(&url).map_err(|e| anyhow!("{ENV_ENDPOINT} is not usable: {e}"))?;

        Ok(Self {
            url,
            api_key: env_opt(ENV_API_KEY),
            model: env_opt(ENV_MODEL).unwrap_or_else(|| "default".to_string()),
            vision_model: env_opt(ENV_VISION_MODEL),
        })
    }

    /// Code a transcript: the shipping prompts plus the app's own rendering of
    /// the page, so the model sees what `buildExtractionPrompt` in
    /// `web/src/lib/read-page.ts` would have sent it. Returns the model's raw
    /// answer for `parse_lines`.
    pub fn code(&self, transcript: &Transcript) -> Result<String> {
        let user = format!(
            "{}\n\n{}",
            svastha_import::extract::USER_PROMPT,
            transcript.prompt
        );
        self.chat(
            &self.model,
            serde_json::json!([
                { "role": "system", "content": svastha_import::extract::SYSTEM_PROMPT },
                { "role": "user", "content": user }
            ]),
        )
        .context("coding request failed")
    }

    /// Post one chat completion and return the first choice's text.
    fn chat(&self, model: &str, messages: serde_json::Value) -> Result<String> {
        let request = serde_json::json!({
            "model": model,
            // Deterministic, as the app's own requests are.
            "temperature": 0,
            "messages": messages,
        });
        let agent: Agent = Agent::config_builder()
            .http_status_as_error(false)
            .timeout_global(Some(REQUEST_TIMEOUT))
            .build()
            .into();
        let mut builder = agent
            .post(&chat_completions_url(&self.url))
            .header("content-type", "application/json");
        if let Some(key) = &self.api_key {
            builder = builder.header("authorization", format!("Bearer {key}"));
        }
        let mut resp = builder.send(&serde_json::to_vec(&request)?)?;
        if resp.status() != StatusCode::OK {
            bail!("the endpoint returned status {}", resp.status().as_u16());
        }
        let bytes = resp.body_mut().read_to_vec()?;
        let parsed: ChatCompletion = serde_json::from_slice(&bytes)
            .context("the response was not chat-completions shaped")?;
        parsed
            .choices
            .into_iter()
            .next()
            .map(|c| c.message.content)
            .ok_or_else(|| anyhow!("the response carried no choices"))
    }
}

/// Refuse a Batch API path, as `validateEndpoint` in `web/src/lib/inference.ts`
/// does: a batch endpoint retains its inputs server-side. The pages here are
/// synthetic, but the same variables may be pointed at real ones.
fn validate_endpoint(endpoint: &str) -> Result<(), &'static str> {
    if !(endpoint.starts_with("http://") || endpoint.starts_with("https://")) {
        return Err("must be an http(s) URL");
    }
    if endpoint.to_ascii_lowercase().contains("/batch") {
        return Err("looks like a Batch API path; use a synchronous endpoint");
    }
    Ok(())
}

fn env_opt(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

// --------------------------------------------------------------- vision

// The pre-#156 single-pass prompts, recovered verbatim from
// `git show 1f72aea^:crates/import/src/extract.rs`. They live here rather than
// back in `svastha-import` on purpose: that crate ships, and re-exporting a
// retired unverifiable path from it would put it back within reach of a caller.
// This is a measurement copy, and the only thing that reads it is this harness.

/// Pre-#156 `VISION_SYSTEM_PROMPT`.
const VISION_SYSTEM_PROMPT: &str = "\
You transcribe medical documents into structured data. Extract ONLY facts that \
are visibly written on the page — measurements, medications, immunizations, \
problems, procedures, and their dates. Never infer, diagnose, predict, or add \
anything not literally present. If the page is blank or unreadable, return an \
empty findings list. Respond with a single JSON object and nothing else.";

/// Pre-#156 `VISION_USER_PROMPT`. Note what it does not ask for: a
/// `source_line`. There is no transcript, so an answer to this cannot be
/// checked against anything — which is why the path was retired and why the
/// harness reports its findings through the unverified `parse`.
const VISION_USER_PROMPT: &str = "\
Read this medical document image and return JSON of the form:
{\"findings\": [ {
  \"kind\": one of observation|condition|medication_statement|immunization|encounter|procedure|allergy_intolerance|document|nutrition_intake,
  \"system\": a code system URI when you are confident (http://loinc.org, \
http://www.nlm.nih.gov/research/umls/rxnorm, http://snomed.info/sct, \
http://hl7.org/fhir/sid/cvx, http://hl7.org/fhir/sid/icd-10-cm) or omit it,
  \"code\": the code in that system, or omit,
  \"display\": the human label as written,
  \"value_quantity\": a measured number as a string (e.g. \"120\"), or omit,
  \"unit\": the UCUM unit (e.g. \"mm[Hg]\", \"mg\"), or omit,
  \"value_text\": free text when the fact is not a code or a number, or omit,
  \"effective_at\": the date/time on the page as ISO-8601, or omit,
  \"confidence\": your confidence from 0 to 1
} ]}
Omit a field rather than guessing. Do not invent codes. Return {\"findings\": []} \
if nothing is legible.";

/// Generous: a self-hosted model on modest hardware is slow, and this bounds one
/// wedged request, not the run.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// Send one page image with the recovered prompts and return the raw answer.
pub fn vision_answer(endpoint: &Endpoint, page: &[u8], mime: &str) -> Result<String> {
    ask_about_image(
        endpoint,
        VISION_SYSTEM_PROMPT,
        VISION_USER_PROMPT,
        page,
        mime,
    )
}

/// Transcribe one page image under the prompts the app ships, parsed and
/// rendered for coding by the code the app runs.
pub fn vision_transcript(endpoint: &Endpoint, page: &[u8], mime: &str) -> Result<Transcript> {
    use svastha_import::transcribe;
    let answer = ask_about_image(
        endpoint,
        transcribe::SYSTEM_PROMPT,
        transcribe::USER_PROMPT,
        page,
        mime,
    )?;
    let lines =
        transcribe::parse(&answer).ok_or_else(|| anyhow!("the reply was not a transcript"))?;
    Ok(Transcript {
        prompt: transcribe::render(&lines),
        lines,
    })
}

fn ask_about_image(
    endpoint: &Endpoint,
    system: &str,
    user: &str,
    page: &[u8],
    mime: &str,
) -> Result<String> {
    let model = endpoint.vision_model.as_ref().ok_or_else(|| {
        anyhow!(
            "reading a page image needs {ENV_VISION_MODEL} — not every OpenAI-compatible endpoint accepts \
             images, so this is opt-in rather than assumed"
        )
    })?;

    let data_url = format!("data:{};base64,{}", mime, BASE64.encode(page));
    endpoint
        .chat(
            model,
            serde_json::json!([
                { "role": "system", "content": system },
                { "role": "user", "content": [
                    { "type": "text", "text": user },
                    { "type": "image_url", "image_url": { "url": data_url } }
                ] }
            ]),
        )
        .context("vision request failed")
}

/// Accepts a base URL or the full path.
fn chat_completions_url(endpoint: &str) -> String {
    let trimmed = endpoint.trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/chat/completions")
    }
}

#[derive(Deserialize)]
struct ChatCompletion {
    choices: Vec<Choice>,
}

#[derive(Deserialize)]
struct Choice {
    message: Message,
}

#[derive(Deserialize)]
struct Message {
    #[serde(default)]
    content: String,
}

/// Where the repo's `web/` and `fixtures/ocr/` directories are, relative to this
/// crate. Resolved from `CARGO_MANIFEST_DIR` so the tool works from any cwd.
pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_base_url_resolves_to_chat_completions() {
        assert_eq!(
            chat_completions_url("http://127.0.0.1:11434/v1"),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        // An operator who already pointed at the full path is left alone.
        assert_eq!(
            chat_completions_url("http://h/v1/chat/completions"),
            "http://h/v1/chat/completions"
        );
    }

    #[test]
    fn a_batch_endpoint_is_refused() {
        assert!(validate_endpoint("http://127.0.0.1:11434/v1").is_ok());
        for bad in [
            "",
            "ftp://h/v1",
            "https://h/v1/batches",
            "https://h/v1/BATCH",
        ] {
            assert!(validate_endpoint(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_repo_root_holds_the_fixtures_this_harness_reads() {
        assert!(repo_root().join("fixtures/ocr").is_dir());
        assert!(repo_root().join("web/scripts/accuracy").is_dir());
    }

    /// The refusal has to name the variable that would fix it — a harness that
    /// says only "not configured" sends the reader to the source.
    #[test]
    fn the_refusal_names_the_variables() {
        assert!(NO_ENDPOINT.contains(ENV_ENDPOINT));
        assert!(NO_ENDPOINT.contains(ENV_MODEL));
        assert!(NO_ENDPOINT.contains(ENV_VISION_MODEL));
    }
}
