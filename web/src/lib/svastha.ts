// The trust contract, compiled from `crates/core` to WASM (see `crates/wasm`).
// The browser runs the exact same envelope/event/identity code as the servers.
//
// The wasm module needs async instantiation; call `initSvastha()` once (it is
// idempotent) before using any export.
import init, {
  contract_version,
  contract_major,
  verify_event,
  verify_curation,
  curation_id,
  verify_message,
  verify_role,
  import_ccda,
  import_fhir,
  event_id,
  rank_context,
  index_passages,
  meaning_floor,
  build_context_prompt,
  ground_answer,
  system_prompt,
  cant_answer_text,
  extract_system_prompt,
  extract_user_prompt,
  code_from_lines,
  transcribe_system_prompt,
  transcribe_user_prompt,
  parse_transcript,
  clean_transcript,
  codable_lines,
  render_transcript,
  line_is_unread,
  WasmIdentity,
  WasmDataKey,
  WasmKeyring,
} from '../wasm/svastha'

let ready: Promise<void> | null = null

/** Instantiate the wasm module. Safe to call repeatedly; only loads once. */
export function initSvastha(): Promise<void> {
  return (ready ??= init().then(() => undefined))
}

export {
  contract_version,
  contract_major,
  verify_event,
  verify_curation,
  curation_id,
  verify_message,
  verify_role,
  import_ccda,
  import_fhir,
  event_id,
  rank_context,
  index_passages,
  meaning_floor,
  build_context_prompt,
  ground_answer,
  system_prompt,
  cant_answer_text,
  extract_system_prompt,
  extract_user_prompt,
  code_from_lines,
  transcribe_system_prompt,
  transcribe_user_prompt,
  parse_transcript,
  clean_transcript,
  codable_lines,
  render_transcript,
  line_is_unread,
  WasmIdentity,
  WasmDataKey,
  WasmKeyring,
}
