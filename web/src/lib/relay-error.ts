/** The relay answered, and the answer was a failure. Kept apart from relay.ts
 * so the sync engine can recognise one without loading the wasm that module
 * needs. `call` names the client method for the console; it is never shown. */
export class RelayError extends Error {
  constructor(
    call: string,
    readonly status: number,
  ) {
    super(`${call}: ${status}`)
    this.name = 'RelayError'
  }
}
