// Whose record a screen is about, for the sheets and editors inside it that read
// or write its curation: undefined for this device's own, or the owner's key.
import { getContext, setContext } from 'svelte'

const KEY = Symbol('record')
export const provideRecord = (ed: string | undefined): string | undefined => setContext(KEY, ed)
export const recordHere = (): string | undefined => getContext<string | undefined>(KEY)
