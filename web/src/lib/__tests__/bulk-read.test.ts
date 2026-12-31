import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('../session.svelte', () => ({
  session: { identity: null },
}))
import { deleteDb, put } from '../db'
import { buildProposalRecord } from '../proposals'
import { UnreadableAnswerError, UnreadablePageError, type ReadResult } from '../read-page'
import { describeSummary, runBulkRead, unreadAttachmentPages, type BulkPage } from '../bulk-read'

const PAGES: BulkPage[] = [
  { sha256: 'page-a', mime: 'application/pdf', label: 'Synthetic report' },
  { sha256: 'page-b', mime: 'application/pdf', label: 'Synthetic report' },
  { sha256: 'page-c', mime: 'application/pdf', label: 'Synthetic report' },
]

function result(proposed: number, dropped = 0): ReadResult {
  return { proposed, dropped, updated: false, fromPage: 1, toPage: 1, totalPages: 1 }
}

beforeEach(deleteDb)

describe('runBulkRead', () => {
  it('stops after the in-flight page settles and retains its result', async () => {
    const read: string[] = []
    let stop = false
    const progress: number[] = []

    const summary = await runBulkRead(
      PAGES,
      async (page) => {
        read.push(page.sha256)
        return result(1)
      },
      {
        shouldStop: () => stop,
        onProgress: (next) => {
          progress.push(next.completed)
          if (next.current?.sha256 === 'page-a') stop = true
        },
      },
    )

    expect(read).toEqual(['page-a'])
    expect(summary).toEqual({ read: 1, nothingFound: 0, unreadable: 0, unusableReply: 0, completed: 1, total: 3, stopped: true })
    expect(progress).toEqual([0, 1])
  })

  it('keeps the reader sequential and distinguishes unusable replies from nothing found', async () => {
    const read: string[] = []
    let active = 0
    let maximumActive = 0

    const summary = await runBulkRead(PAGES, async (page) => {
      read.push(page.sha256)
      active++
      maximumActive = Math.max(maximumActive, active)
      await Promise.resolve()
      active--
      if (page.sha256 === 'page-b') throw new UnreadableAnswerError('synthetic malformed answer')
      return result(page.sha256 === 'page-a' ? 1 : 0)
    })

    expect(read).toEqual(['page-a', 'page-b', 'page-c'])
    expect(maximumActive).toBe(1)
    expect(summary).toEqual({ read: 1, nothingFound: 1, unreadable: 0, unusableReply: 1, completed: 3, total: 3, stopped: false })
  })

  it('reports a page it could not read apart from a reply it could not use', async () => {
    const summary = await runBulkRead(PAGES, async (page) => {
      if (page.sha256 === 'page-a') throw new UnreadablePageError('synthetic blank page')
      // Findings came back and none survived: a verdict on the reply, so the
      // page must not be counted as empty.
      return result(0, page.sha256 === 'page-b' ? 3 : 0)
    })

    expect(summary).toMatchObject({ read: 0, nothingFound: 1, unreadable: 1, unusableReply: 1 })
  })
})

describe('describeSummary', () => {
  const base = { read: 0, nothingFound: 0, unreadable: 0, unusableReply: 0, completed: 0, total: 4, stopped: false }

  it('says something different for every outcome', () => {
    const said = (['read', 'nothingFound', 'unreadable', 'unusableReply'] as const).map((key) =>
      describeSummary({ ...base, [key]: 1 }),
    )
    expect(new Set([...said, describeSummary(base)]).size).toBe(5)
  })

  it('names only what happened', () => {
    expect(describeSummary({ ...base, read: 2, unusableReply: 1 })).toBe(
      "Drafted entries from 2 pages. Couldn't use the model's reply for 1 page.",
    )
  })
})

describe('unreadAttachmentPages', () => {
  it('uses attachment events and blobs, skips sources with proposals, and keeps the capture label', async () => {
    await put('attachments', { sha256: 'unread', mime: 'image/jpeg', size: 1, bytes: new Uint8Array([1]) })
    await put('attachments', { sha256: 'proposed', mime: 'image/jpeg', size: 1, bytes: new Uint8Array([2]) })
    await put('attachments', { sha256: 'missing', mime: 'image/jpeg', size: 1, bytes: new Uint8Array([3]) })

    const at = '2026-01-02T03:04:05.000Z'
    for (const [id, sha256] of [
      ['unread-event', 'unread'],
      ['proposed-event', 'proposed'],
      ['missing-event', 'not-stored'],
    ]) {
      await put('events', {
        event: {
          id,
          kind: 'document',
          code: null,
          effective_at: at,
          value: { attachment: { sha256, mime: 'image/jpeg', size: 1 } },
          provenance: { source: 'self', source_doc: null },
        },
        author: 'synthetic',
        signature: 'synthetic',
      })
    }
    await put('events', {
      event: {
        id: 'caption',
        kind: 'document',
        code: null,
        effective_at: at,
        value: { text: 'Synthetic report' },
        provenance: { source: 'self', source_doc: null },
      },
      author: 'synthetic',
      signature: 'synthetic',
    })
    await put(
      'proposals',
      buildProposalRecord({
        id: 'local-proposed',
        fromEd: 'synthetic',
        mailboxItemId: '',
        sentAt: 0,
        local: true,
        drafts: [
          {
            event: {
              id: 'draft',
              kind: 'document',
              code: null,
              effective_at: at,
              value: null,
              provenance: { source: 'ocr', source_doc: 'proposed' },
            },
            source_blob: 'proposed',
          },
        ],
      }),
    )

    await expect(unreadAttachmentPages()).resolves.toEqual([
      { sha256: 'unread', mime: 'image/jpeg', label: 'Synthetic report' },
    ])
  })
})
