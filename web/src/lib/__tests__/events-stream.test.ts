import { describe, expect, it, vi } from 'vitest'
import { SseParser, readSocket, runEventStream, type Poke } from '../events-stream'

describe('SseParser', () => {
  it('parses a single named poke terminated by a blank line', () => {
    const p = new SseParser()
    expect(p.push('event: mailbox\ndata: x\n\n')).toEqual(['mailbox'])
  })

  it('ignores heartbeat comment lines', () => {
    const p = new SseParser()
    // A ~30s heartbeat is a bare `:` comment; it must yield no poke.
    expect(p.push(':\n')).toEqual([])
    expect(p.push(': keep-alive\n')).toEqual([])
    expect(p.push('event: blobs\ndata: 1\n\n')).toEqual(['blobs'])
  })

  it('reassembles an event split across chunk boundaries', () => {
    const p = new SseParser()
    expect(p.push('event: mail')).toEqual([])
    expect(p.push('box\nda')).toEqual([])
    expect(p.push('ta: x\n')).toEqual([])
    expect(p.push('\n')).toEqual(['mailbox'])
  })

  it('emits several pokes from one chunk', () => {
    const p = new SseParser()
    expect(p.push('event: blobs\ndata: 1\n\nevent: mailbox\ndata: 1\n\n')).toEqual([
      'blobs',
      'mailbox',
    ])
  })

  it('parses CRLF line endings identically to LF', () => {
    const p = new SseParser()
    expect(p.push('event: sync\r\ndata: 1\r\n\r\n')).toEqual(['sync'])
  })

  it('ignores an unrecognized event name (never coerced to sync)', () => {
    const p = new SseParser()
    expect(p.push('event: gossip\ndata: 1\n\n')).toEqual([])
  })

  it('dispatches nothing for an event that names no poke', () => {
    const p = new SseParser()
    expect(p.push('data: 1\n\n')).toEqual([])
  })
})

/** A one-shot streaming `Response` over the given string chunks. Only the fields
 * runEventStream reads (`ok`, `status`, `body.getReader`) are provided. */
function streamOf(chunks: string[], ok = true, status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder()
      for (const c of chunks) controller.enqueue(enc.encode(c))
      controller.close()
    },
  })
  return { ok, status, body } as unknown as Response
}

describe('runEventStream', () => {
  it('dispatches pokes and reconnects after the stream drops', async () => {
    const pokes: Poke[] = []
    const delays: number[] = []
    const controller = new AbortController()
    let opens = 0

    await runEventStream({
      openStream: async () => {
        opens++
        return streamOf(['event: mailbox\ndata: x\n\n'])
      },
      onPoke: (p) => {
        pokes.push(p)
        // Stop after the reconnect has proven itself (second connection).
        if (pokes.length >= 2) controller.abort()
      },
      signal: controller.signal,
      backoffMs: [10, 20, 30],
      sleep: async (ms) => void delays.push(ms),
    })

    expect(opens).toBe(2)
    expect(pokes).toEqual(['mailbox', 'mailbox'])
    // A successful connection resets the backoff, so each drop waits backoff[0].
    expect(delays).toEqual([10])
  })

  it('escalates the backoff while connections keep failing', async () => {
    const delays: number[] = []
    const controller = new AbortController()
    let opens = 0

    await runEventStream({
      openStream: async () => {
        opens++
        throw new Error('relay down')
      },
      onPoke: () => {},
      signal: controller.signal,
      backoffMs: [10, 20, 30],
      sleep: async (ms) => {
        delays.push(ms)
        if (delays.length >= 4) controller.abort()
      },
    })

    expect(opens).toBe(4)
    // 1s, 5s, 30s schedule shape: climb then hold at the ceiling.
    expect(delays).toEqual([10, 20, 30, 30])
  })

  it('treats a non-ok response as a failed connection and retries', async () => {
    const delays: number[] = []
    const controller = new AbortController()
    let opens = 0

    await runEventStream({
      openStream: async () => {
        opens++
        return streamOf([], false, 503)
      },
      onPoke: () => {},
      signal: controller.signal,
      backoffMs: [5],
      sleep: async () => {
        delays.push(1)
        if (delays.length >= 2) controller.abort()
      },
    })

    expect(opens).toBe(2)
  })

  it('does nothing when already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    let opens = 0

    await runEventStream({
      openStream: async () => {
        opens++
        return streamOf([])
      },
      onPoke: () => {},
      signal: controller.signal,
      sleep: async () => {},
    })

    expect(opens).toBe(0)
  })

  it('reports connection state transitions', async () => {
    const states: boolean[] = []
    const controller = new AbortController()

    await runEventStream({
      openStream: async () => streamOf(['event: blobs\ndata: 1\n\n']),
      onPoke: () => {},
      onConnected: (c) => {
        states.push(c)
        if (!c) controller.abort()
      },
      signal: controller.signal,
      backoffMs: [1],
      sleep: async () => {},
    })

    expect(states).toEqual([true, false])
  })
})

/** A browser socket that a test drives by hand. */
class FakeSocket {
  onopen: (() => void) | null = null
  onmessage: ((message: { data: unknown }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  closed = false
  send(text: string) {
    this.sent.push(text)
  }
  close() {
    this.closed = true
  }
}
const asSocket = (fake: FakeSocket) => fake as unknown as WebSocket

describe('readSocket', () => {
  it('turns each message into a poke and ignores the ones it does not know', async () => {
    const socket = new FakeSocket()
    const pokes: Poke[] = []
    const read = readSocket(asSocket(socket), {
      onPoke: (p) => pokes.push(p),
      signal: new AbortController().signal,
    })
    socket.onopen?.()
    for (const data of ['blobs', 'pong', 'later-kind', new Blob(), 'mailbox', 'sync']) {
      socket.onmessage?.({ data })
    }
    socket.onclose?.()
    expect(await read).toBe(true)
    expect(pokes).toEqual(['blobs', 'mailbox', 'sync'])
  })

  it('reports a handshake that was refused', async () => {
    const socket = new FakeSocket()
    const states: boolean[] = []
    const read = readSocket(asSocket(socket), {
      onPoke: () => {},
      onConnected: (c) => states.push(c),
      signal: new AbortController().signal,
    })
    socket.onerror?.()
    expect(await read).toBe(false)
    expect(states).toEqual([])
  })

  it('closes when the vault locks, before or after it opens', async () => {
    for (const lockedFirst of [true, false]) {
      const socket = new FakeSocket()
      const controller = new AbortController()
      if (lockedFirst) controller.abort()
      const read = readSocket(asSocket(socket), { onPoke: () => {}, signal: controller.signal })
      if (!lockedFirst) {
        socket.onopen?.()
        controller.abort()
      }
      await read
      expect(socket.closed).toBe(true)
    }
  })

  it('gives up on a connection that stopped answering', async () => {
    vi.useFakeTimers()
    try {
      const socket = new FakeSocket()
      let open = true
      const read = readSocket(
        asSocket(socket),
        { onPoke: () => {}, signal: new AbortController().signal },
        1000,
      ).then(() => (open = false))
      socket.onopen?.()
      await vi.advanceTimersByTimeAsync(1000)
      socket.onmessage?.({ data: 'pong' })
      await vi.advanceTimersByTimeAsync(1000)
      expect(socket.sent).toEqual(['ping', 'ping'])
      expect(open).toBe(true)

      await vi.advanceTimersByTimeAsync(1000)
      await read
      expect(socket.closed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('runEventStream on a relay that only offers sockets', () => {
  /** Run against scripted sockets, each opened or refused in turn, and record
   * the order of attempts. */
  async function run(sockets: ('opens' | 'refused')[]) {
    const controller = new AbortController()
    const log: string[] = []
    await runEventStream({
      openStream: async () => {
        log.push('stream')
        return streamOf([], false, 426)
      },
      openSocket: () => {
        const next = sockets.shift()
        log.push(`socket ${next}`)
        const socket = new FakeSocket()
        queueMicrotask(() => {
          if (next === 'opens') socket.onopen?.()
          socket.onclose?.()
        })
        return asSocket(socket)
      },
      onPoke: () => {},
      signal: controller.signal,
      backoffMs: [10, 20, 30],
      sleep: async (ms) => {
        log.push(`wait ${ms}`)
        if (sockets.length === 0) controller.abort()
      },
    })
    return log
  }

  it('moves to a socket at once and stays there while it works', async () => {
    expect(await run(['opens', 'opens'])).toEqual([
      'stream',
      'socket opens',
      'wait 10',
      'socket opens',
      'wait 10',
    ])
  })

  it('asks again after a refused socket, waiting longer each time', async () => {
    expect(await run(['refused', 'refused'])).toEqual([
      'stream',
      'socket refused',
      'wait 10',
      'stream',
      'socket refused',
      'wait 20',
    ])
  })
})
