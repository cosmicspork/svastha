// Whose record this page has open, where it is someone else's, held for them.
import { openRecord } from './records'

const open = $state<{ name?: string }>({})

export async function loadHeld(): Promise<void> {
  const row = await openRecord()
  open.name = row?.held ? row.name : undefined
}

/** Their name, or undefined in this device's owner's own record. */
export const heldName = (): string | undefined => open.name
