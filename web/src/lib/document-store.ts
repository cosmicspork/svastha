// Loading and saving for the Documents screens. Apart from documents.ts because
// the event store needs the live session, which unit tests cannot load.
import { loadHiddenIds } from './curation'
import {
  allDescriptions,
  capturedDocuments,
  providerList,
  readDescriptionForm,
  setDescription,
  type CapturedDocument,
  type DescriptionForm,
} from './documents'
import { allEvents, type StoredEvent } from './events'
import {
  allProviderNames,
  kindOf,
  renameProvider,
  shownName,
  visitProvider,
  type ProviderInUse,
  type ProviderNames,
} from './providers'

export interface DocumentsOnRecord {
  events: StoredEvent[]
  hiddenIds: Set<string>
  documents: CapturedDocument[]
  names: ProviderNames
  providers: ProviderInUse[]
}

export async function loadDocuments(): Promise<DocumentsOnRecord> {
  const [events, descriptions, hiddenIds, names] = await Promise.all([
    allEvents(),
    allDescriptions(),
    loadHiddenIds(),
    allProviderNames(),
  ])
  const documents = capturedDocuments(events, descriptions, hiddenIds)
  return { events, hiddenIds, documents, names, providers: providerList(documents, events, hiddenIds, names) }
}

/** The names typed on documents and visits, hidden ones too: a rename has to
 * reach an entry that is un-hidden later. */
export async function typedProviders(): Promise<string[]> {
  const [events, descriptions] = await Promise.all([allEvents(), allDescriptions()])
  return [
    ...[...descriptions.values()].flatMap((d) => d.provider ?? []),
    ...events.flatMap(({ event }) => visitProvider(event) ?? []),
  ]
}

export async function saveDescriptionForm(pageIds: string[], form: DescriptionForm): Promise<void> {
  const names = await allProviderNames()
  const description = readDescriptionForm(form, names)
  await setDescription(pageIds, description ?? {})
  const shown = description?.provider && shownName(names, description.provider)
  // A kind picked before the name was changed to one that has its own is stale.
  if (shown && form.kind && !kindOf(names, shown)) {
    await renameProvider(names, [description!.provider!], shown, { name: shown, kind: form.kind })
  }
}
