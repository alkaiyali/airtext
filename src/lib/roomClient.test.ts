import { afterEach, describe, expect, it, vi } from 'vitest'
import { getRoomIdFromCode, MAX_SEALED_LENGTH, MAX_TEXT_LENGTH } from '../types'
import { deriveSession, exportPublicKey, generateKeyPair, makeAckMac, makeConfirm, open } from './crypto'
import { parseInvite, RoomClient, type RoomClientEvent } from './roomClient'

describe('room invites', () => {
  it('accepts a room code with human spacing', () => {
    expect(getRoomIdFromCode('ab12 cd34')).toBe('AB12CD34')
    expect(parseInvite('AB12-CD34')).toBe('AB12CD34')
  })

  it('extracts a room code from an invite URL', () => {
    expect(parseInvite('https://airtext.example/#join=AB12CD34')).toBe('AB12CD34')
    expect(parseInvite('https://airtext.example/?join=AB12CD34')).toBe('AB12CD34')
  })

  it('rejects incomplete codes', () => {
    expect(getRoomIdFromCode('ABC')).toBeNull()
    expect(parseInvite('not a room code')).toBeNull()
    expect(parseInvite('https://airtext.example/#join=SHORT')).toBeNull()
  })
})

// Test-only globals for vitest's node environment: the stubs provide exactly
// the members the client reads (location for the socket URL, OPEN for state
// checks, timers for keepalive/reconnect). Real sockets are never opened —
// the DI factory below injects a fake.
const stubWindow = {
  location: { protocol: 'https:', host: 'airtext.example' },
  setInterval: (fn: (...args: never[]) => void, ms: number) => setInterval(fn, ms),
  clearInterval: (id: unknown) => clearInterval(id as NodeJS.Timeout),
  setTimeout: (fn: (...args: never[]) => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (id: unknown) => clearTimeout(id as NodeJS.Timeout),
} as unknown as Window & typeof globalThis
globalThis.window = stubWindow
const stubWebSocket = { OPEN: 1, CONNECTING: 0 } as unknown as typeof WebSocket
globalThis.WebSocket = stubWebSocket

interface SentMessage {
  sealed: string
}

describe('connect timeout', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reports the timeout and keeps retrying with backoff when the socket never opens', () => {
    vi.useFakeTimers()
    const events: RoomClientEvent[] = []
    const opened: Array<{ closed: boolean }> = []
    const client = new RoomClient('AB12CD34', 'desktop', () => {
      const fake = {
        readyState: 0,
        closed: false,
        send: () => undefined,
        close() { this.closed = true },
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }
      opened.push(fake)
      return fake as unknown as WebSocket
    })
    client.subscribe((event) => events.push(event))
    client.connect()
    vi.advanceTimersByTime(10_000)
    const timeout = events.find((event) => event.type === 'status' && event.status === 'error')
    expect(timeout).toMatchObject({ message: 'Could not reach the room. Retrying…' })
    expect(opened[0].closed).toBe(true)
    // A hung upgrade is usually a dead network that comes back: try again.
    vi.advanceTimersByTime(1_000)
    expect(opened).toHaveLength(2)
    client.close()
  })
})

describe('reconnect', () => {
  it('retry() opens a fresh socket after a failure', () => {
    let sockets = 0
    const fake = {
      readyState: 1,
      send: () => undefined,
      close: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }
    // The fake implements every WebSocket member RoomClient touches; the
    // factory parameter is the DI seam that lets tests inject it.
    const client = new RoomClient('AB12CD34', 'desktop', () => { sockets += 1; return fake as unknown as WebSocket })
    client.connect()
    expect(sockets).toBe(1)
    client.retry()
    expect(sockets).toBe(2)
    client.close()
  })
})

/** In-memory socket pair with a mini relay: forwards client messages to the
 * other side shaped as server messages, like the Durable Object does. */
class RelaySocket {
  readyState = 1
  private readonly handlers = new Map<string, Array<(event: { data?: string }) => void>>()

  constructor(private readonly onSend: (data: string) => void) {}

  addEventListener(type: string, fn: (event: { data?: string }) => void): void {
    const list = this.handlers.get(type) ?? []
    list.push(fn)
    this.handlers.set(type, list)
  }

  removeEventListener(): void {}

  send(data: string): void {
    this.onSend(data)
  }

  close(): void {
    this.readyState = 3
    this.fire('close', {})
  }

  open(): void {
    this.fire('open', {})
  }

  deliver(message: unknown): void {
    setTimeout(() => this.fire('message', { data: JSON.stringify(message) }), 0)
  }

  private fire(type: string, event: { data?: string }): void {
    for (const fn of this.handlers.get(type) ?? []) fn(event)
  }
}

// Comfortably below the global testTimeout in vite.config.ts; above it,
// slow CI runners starve the poll loop past Vitest's old 5s default.
async function waitFor(condition: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('secure channel', () => {
  function linkedPair(code: string) {
    const eventsA: RoomClientEvent[] = []
    const eventsB: RoomClientEvent[] = []
    // Object properties (unlike captured locals) aren't flow-narrowed, so the
    // sockets stay reachable after the factories run.
    const sockets: { a: RelaySocket | null; b: RelaySocket | null } = { a: null, b: null }
    function route(from: 'a' | 'b', sender: 'desktop' | 'phone', data: string): void {
      const message = JSON.parse(data) as { type: string }
      if (!['key-exchange', 'clipboard-item', 'ack', 'clear-history'].includes(message.type)) return
      const target = from === 'a' ? sockets.b : sockets.a
      target?.deliver({ ...message, source: sender })
    }
    const a = new RoomClient(code, 'desktop', () => {
      sockets.a = new RelaySocket((data) => route('a', 'desktop', data))
      return sockets.a as unknown as WebSocket
    })
    const b = new RoomClient(code, 'phone', () => {
      sockets.b = new RelaySocket((data) => route('b', 'phone', data))
      return sockets.b as unknown as WebSocket
    })
    a.subscribe((event) => eventsA.push(event))
    b.subscribe((event) => eventsB.push(event))
    return {
      a, b, eventsA, eventsB, sockets,
      open() {
        sockets.a?.open()
        sockets.b?.open()
        sockets.a?.deliver({ type: 'hello', version: 1, peers: 2 })
        sockets.b?.deliver({ type: 'hello', version: 1, peers: 2 })
      },
      confirm() {
        a.confirmMatch()
        b.confirmMatch()
      },
      close() {
        a.close()
        b.close()
      },
    }
  }

  function fingerprint(events: RoomClientEvent[]): string {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (event.type === 'secure') return event.fingerprint
    }
    return ''
  }

  it('establishes matching fingerprints on both sides and relays text', async () => {
    const pair = linkedPair('AB12CD34')
    pair.a.connect()
    pair.b.connect()
    pair.open()
    await waitFor(() => fingerprint(pair.eventsA) !== '' && fingerprint(pair.eventsB) !== '', 'secure channel')
    expect(fingerprint(pair.eventsA)).toBe(fingerprint(pair.eventsB))
    pair.confirm()

    await pair.a.sendClipboardItem('id-9', 123, { text: 'hello phone', kind: 'text' })
    await waitFor(() => pair.eventsB.some((event) => event.type === 'decrypted'), 'delivery')
    const decrypted = pair.eventsB.find((event) => event.type === 'decrypted')
    expect(decrypted?.payload.text).toBe('hello phone')
    expect(decrypted?.payload.id).toBe('id-9')
    pair.close()
  })

  it('clears the peer history only via a sealed, non-replayable control', async () => {
    const pair = linkedPair('AB12CD34')
    const relayedClears: unknown[] = []
    pair.a.connect()
    pair.b.connect()
    pair.open()
    await waitFor(() => fingerprint(pair.eventsA) !== '' && fingerprint(pair.eventsB) !== '', 'secure channel')
    pair.confirm()
    const sendA = pair.sockets.a!.send.bind(pair.sockets.a!)
    pair.sockets.a!.send = (data: string) => {
      if (JSON.parse(data).type === 'clear-history') relayedClears.push(JSON.parse(data))
      sendA(data)
    }
    expect(await pair.a.sendClearHistory()).toBe(true)
    await waitFor(() => pair.eventsB.some((event) => event.type === 'cleared'), 'cleared')

    // A forged control (relay or stranger without the key) and a replay are ignored.
    pair.sockets.b!.deliver({ type: 'clear-history', sealed: 'AAAAAAAAAAAAAAAA.AAAA' })
    pair.sockets.b!.deliver({ ...(relayedClears[0] as object), source: 'desktop' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(pair.eventsB.filter((event) => event.type === 'cleared')).toHaveLength(1)
    pair.close()
  })

  it('emits a replayed clipboard item once while still acking it', async () => {
    const pair = linkedPair('AB12CD34')
    pair.a.connect()
    pair.b.connect()
    pair.open()
    await waitFor(() => fingerprint(pair.eventsA) !== '' && fingerprint(pair.eventsB) !== '', 'secure channel')
    pair.confirm()
    const sentA: string[] = []
    const sendA = pair.sockets.a!.send.bind(pair.sockets.a!)
    pair.sockets.a!.send = (data: string) => {
      sentA.push(data)
      sendA(data)
    }
    await pair.a.sendClipboardItem('replay-1', 7, { text: 'say once', kind: 'text' })
    await waitFor(() => pair.eventsB.some((event) => event.type === 'decrypted'), 'delivery')

    // A malicious relay replaying the same sealed bytes is acked (to quench
    // sender resends) but never emitted twice.
    const relayed = JSON.parse(sentA.find((data) => JSON.parse(data).type === 'clipboard-item')!) as object
    pair.sockets.b!.deliver({ ...relayed, source: 'desktop' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(pair.eventsB.filter((event) => event.type === 'decrypted')).toHaveLength(1)
    pair.close()
  })

  it('trusts sealed id/createdAt over a relay-rewritten envelope', async () => {
    const pair = linkedPair('AB12CD34')
    pair.a.connect()
    pair.b.connect()
    pair.open()
    await waitFor(() => fingerprint(pair.eventsA) !== '' && fingerprint(pair.eventsB) !== '', 'secure channel')
    pair.confirm()

    const sendA = pair.sockets.a!.send.bind(pair.sockets.a!)
    const relayed: { message: Record<string, unknown> | null } = { message: null }
    pair.sockets.a!.send = (data: string) => {
      const message = JSON.parse(data) as Record<string, unknown>
      if (message.type === 'clipboard-item') {
        relayed.message = message
        return
      }
      sendA(data)
    }

    await pair.a.sendClipboardItem('sealed-id', 111, { text: 'authenticated metadata', kind: 'text' })
    expect(relayed.message).not.toBeNull()
    pair.sockets.b!.deliver({ ...relayed.message!, id: 'tampered-id', createdAt: 999_999, source: 'desktop' })
    await waitFor(() => pair.eventsB.some((event) => event.type === 'decrypted'), 'delivery')
    const decrypted = pair.eventsB.find((event) => event.type === 'decrypted')
    expect(decrypted?.payload.id).toBe('sealed-id')
    expect(decrypted?.payload.createdAt).toBe(111)
    pair.close()
  })

  it('ignores an exchange that reflects its own public key', async () => {
    const sent: string[] = []
    const events: RoomClientEvent[] = []
    const holder: { socket: RelaySocket | null } = { socket: null }
    const client = new RoomClient('AB12CD34', 'desktop', () => {
      holder.socket = new RelaySocket((data) => { sent.push(data) })
      return holder.socket as unknown as WebSocket
    })
    client.subscribe((event) => events.push(event))
    client.connect()
    holder.socket?.open()
    await waitFor(() => sent.some((data) => JSON.parse(data).type === 'key-exchange'), 'introduction')
    const intro = sent
      .map((data) => JSON.parse(data) as { type: string; publicKey?: string })
      .find((message) => message.type === 'key-exchange')
    expect(intro?.publicKey).toBeTruthy()
    const before = sent.filter((data) => JSON.parse(data).type === 'key-exchange').length
    holder.socket?.deliver({
      type: 'key-exchange',
      id: 'reflected',
      publicKey: intro!.publicKey,
      createdAt: 2,
      source: 'phone',
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sent.filter((data) => JSON.parse(data).type === 'key-exchange')).toHaveLength(before)
    expect(events.some((event) => event.type === 'secure')).toBe(false)
    client.close()
  })

  it('processes a peer exchange that arrives before our own key is ready', async () => {
    // Regression: the peer's introduction used to be dropped outright when
    // it beat our key export. If both sides dropped each other's, the
    // handshake deadlocked permanently (no re-send ever happens).
    const sent: string[] = []
    const events: RoomClientEvent[] = []
    const holder: { socket: RelaySocket | null } = { socket: null }
    const client = new RoomClient('AB12CD34', 'desktop', () => {
      holder.socket = new RelaySocket((data) => { sent.push(data) })
      return holder.socket as unknown as WebSocket
    })
    client.subscribe((event) => events.push(event))
    const peer = await generateKeyPair()
    const peerPub = await exportPublicKey(peer)
    client.connect()
    // Delivered immediately — before our generateKeyPair/export can finish.
    holder.socket?.deliver({
      type: 'key-exchange',
      id: 'early-peer',
      publicKey: peerPub,
      createdAt: 1,
      source: 'phone',
    })
    holder.socket?.open()
    await waitFor(() => sent.some((data) => JSON.parse(data).type === 'key-exchange'), 'introduction')
    const intro = JSON.parse(sent.find((data) => JSON.parse(data).type === 'key-exchange')!) as { publicKey: string }
    const session = await deriveSession(peer, intro.publicKey, 'AB12CD34', 'phone')
    holder.socket?.deliver({
      type: 'key-exchange',
      id: 'peer-confirm',
      publicKey: peerPub,
      confirm: await makeConfirm(session.confirmKey, peerPub, intro.publicKey),
      createdAt: 2,
      source: 'phone',
    })
    await waitFor(() => events.some((event) => event.type === 'secure'), 'secure channel')
    expect(events.some((event) => event.type === 'secure')).toBe(true)
    client.close()
  })

  it('identifies with its resume token in hello', async () => {
    const sent: string[] = []
    const holder: { socket: RelaySocket | null } = { socket: null }
    const client = new RoomClient('AB12CD34', 'phone', () => {
      holder.socket = new RelaySocket((data) => { sent.push(data) })
      return holder.socket as unknown as WebSocket
    }, 'tab-token')
    client.connect()
    holder.socket?.open()
    await waitFor(() => sent.some((data) => JSON.parse(data).type === 'hello'), 'hello')
    expect(JSON.parse(sent.find((data) => JSON.parse(data).type === 'hello')!)).toMatchObject({ resume: 'tab-token' })
    client.close()
  })

  it('refuses to share before the channel is secure', async () => {
    const pair = linkedPair('AB12CD34')
    pair.a.connect()
    pair.b.connect()
    pair.open()
    // Immediately: sockets open but the ECDH round trip hasn't completed.
    await expect(pair.a.sendClipboardItem('id-x', 1, { text: 'too soon', kind: 'text' })).rejects.toThrow()
    pair.close()
  })

  it('refuses to share until the match code is explicitly confirmed', async () => {
    const pair = linkedPair('AB12CD34')
    pair.a.connect()
    pair.b.connect()
    pair.open()
    await waitFor(() => fingerprint(pair.eventsA) !== '' && fingerprint(pair.eventsB) !== '', 'secure channel')

    await expect(pair.a.sendClipboardItem('id-gated', 1, { text: 'not yet', kind: 'text' })).rejects.toThrow(/confirm/)
    pair.confirm()
    await pair.a.sendClipboardItem('id-gated', 1, { text: 'confirmed', kind: 'text' })
    await waitFor(() => pair.eventsB.some((event) => event.type === 'decrypted'), 'delivery')
    pair.close()
  })

  it('holds items from a peer this user has not confirmed, then releases them on confirm', async () => {
    const pair = linkedPair('AB12CD34')
    pair.a.connect()
    pair.b.connect()
    pair.open()
    await waitFor(() => fingerprint(pair.eventsA) !== '' && fingerprint(pair.eventsB) !== '', 'secure channel')
    pair.a.confirmMatch()
    await pair.a.sendClipboardItem('held-1', 5, { text: 'wait for B', kind: 'text' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    // B has not compared codes yet: nothing reaches its history or clipboard.
    expect(pair.eventsB.some((event) => event.type === 'decrypted')).toBe(false)
    expect(pair.eventsA.some((event) => event.type === 'delivered')).toBe(false)
    pair.b.confirmMatch()
    await waitFor(() => pair.eventsB.some((event) => event.type === 'decrypted'), 'release on confirm')
    await waitFor(() => pair.eventsA.some((event) => event.type === 'delivered'), 'ack after release')
    pair.close()
  })

  it('ignores clear-history from a peer this user has not confirmed', async () => {
    const pair = linkedPair('AB12CD34')
    pair.a.connect()
    pair.b.connect()
    pair.open()
    await waitFor(() => fingerprint(pair.eventsA) !== '' && fingerprint(pair.eventsB) !== '', 'secure channel')
    // Unconfirmed on A's side too: A refuses to send at all.
    expect(await pair.a.sendClearHistory()).toBe(false)
    pair.a.confirmMatch()
    expect(await pair.a.sendClearHistory()).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(pair.eventsB.some((event) => event.type === 'cleared')).toBe(false)
    pair.close()
  })

  it('re-secures both sides when one peer reconnects with the same keys', async () => {
    // Regression: the stationary peer verified the reconnecting side's
    // confirmation but never answered, leaving that side stuck unsecure.
    const pair = linkedPair('AB12CD34')
    pair.a.connect()
    pair.b.connect()
    pair.open()
    await waitFor(() => fingerprint(pair.eventsA) !== '' && fingerprint(pair.eventsB) !== '', 'secure channel')
    pair.confirm()
    const securesB = () => pair.eventsB.filter((event) => event.type === 'secure').length
    expect(securesB()).toBe(1)
    pair.b.retry()
    pair.sockets.b!.open()
    await waitFor(() => securesB() === 2, 'phone re-secured')
    await pair.b.sendClipboardItem('after-reconnect', 9, { text: 'still works', kind: 'text' })
    await waitFor(() => pair.eventsA.some((event) => event.type === 'decrypted'), 'delivery after reconnect')
    pair.close()
  })
})

describe('sendClipboardItem size guard', () => {
  /** A client paired against a real (test-side) peer key, driven to secure. */
  async function securedClient() {
    const sent: string[] = []
    const events: RoomClientEvent[] = []
    const holder: { socket: RelaySocket | null } = { socket: null }
    const client = new RoomClient('AB12CD34', 'desktop', () => {
      holder.socket = new RelaySocket((data) => { sent.push(data) })
      return holder.socket as unknown as WebSocket
    })
    client.subscribe((event) => events.push(event))
    client.connect()
    holder.socket?.open()
    // Wait for our introduction, then answer as the peer with real crypto.
    await waitFor(() => sent.some((data) => JSON.parse(data).type === 'key-exchange'), 'introduction')
    const intro = JSON.parse(sent.find((data) => JSON.parse(data).type === 'key-exchange')!) as { publicKey: string }
    const peer = await generateKeyPair()
    const peerPub = await exportPublicKey(peer)
    const session = await deriveSession(peer, intro.publicKey, 'AB12CD34', 'phone')
    holder.socket?.deliver({
      type: 'key-exchange',
      id: 'peer-1',
      publicKey: peerPub,
      confirm: await makeConfirm(session.confirmKey, peerPub, intro.publicKey),
      createdAt: 1,
      source: 'phone',
    })
    await waitFor(() => events.some((event) => event.type === 'secure'), 'secure')
    client.confirmMatch()
    return { client, sent, events, session, holder, peerPub, ownPublicKey: intro.publicKey }
  }

  it('sends an item at the documented text limit', async () => {
    const { client, sent } = await securedClient()
    await client.sendClipboardItem('id-1', 1, { text: 'a'.repeat(MAX_TEXT_LENGTH), kind: 'text' })
    const sealed = (JSON.parse(sent[sent.length - 1]) as SentMessage).sealed
    expect(sealed.length).toBeLessThanOrEqual(MAX_SEALED_LENGTH)
    client.close()
  })

  it('seals so the paired peer key opens it', async () => {
    const { client, sent, session } = await securedClient()
    await client.sendClipboardItem('id-3', 3, { text: 'peer readable', kind: 'text' })
    const sealed = (JSON.parse(sent[sent.length - 1]) as SentMessage).sealed
    expect(await open(session.receiveKey, sealed, 'clipboard-item')).toContain('peer readable')
    client.close()
  })

  it('resends unacknowledged items after the channel re-secures', async () => {
    const { client, sent, session, holder, peerPub, ownPublicKey } = await securedClient()
    await client.sendClipboardItem('lost', 1, { text: 'dropped in flight', kind: 'text' })
    await client.sendClipboardItem('acked', 2, { text: 'made it', kind: 'text' })
    holder.socket?.deliver({ type: 'ack', id: 'acked', mac: await makeAckMac(session.confirmKey, 'acked') })
    await new Promise((resolve) => setTimeout(resolve, 20))

    // The link drops and comes back; the peer re-confirms the same session.
    client.retry()
    holder.socket?.open()
    holder.socket?.deliver({ type: 'key-exchange', id: 'peer-2', publicKey: peerPub, confirm: await makeConfirm(session.confirmKey, peerPub, ownPublicKey), createdAt: 2, source: 'phone' })
    const before = sent.length
    await waitFor(() => sent.slice(before).some((data) => JSON.parse(data).type === 'clipboard-item'), 'resend')
    const resent = sent.slice(before).map((data) => JSON.parse(data) as { type: string; id?: string }).filter((m) => m.type === 'clipboard-item')
    expect(resent.map((m) => m.id)).toEqual(['lost'])
    client.close()
  })

  it('does not resend pending items to a different peer key', async () => {
    const { client, sent, events, holder, ownPublicKey } = await securedClient()
    await client.sendClipboardItem('pending-for-old-peer', 1, { text: 'old session only', kind: 'text' })
    const before = sent.length

    const intruder = await generateKeyPair()
    const intruderPub = await exportPublicKey(intruder)
    const intruderSession = await deriveSession(intruder, ownPublicKey, 'AB12CD34', 'phone')
    holder.socket?.deliver({
      type: 'key-exchange',
      id: 'intruder',
      publicKey: intruderPub,
      confirm: await makeConfirm(intruderSession.confirmKey, intruderPub, ownPublicKey),
      createdAt: 3,
      source: 'phone',
    })
    await waitFor(() => events.filter((event) => event.type === 'secure').length >= 2, 'new secure channel')
    await expect(client.sendClipboardItem('new-peer', 4, { text: 'not confirmed', kind: 'text' })).rejects.toThrow(/confirm/)
    await new Promise((resolve) => setTimeout(resolve, 1_300))

    const resent = sent
      .slice(before)
      .map((data) => JSON.parse(data) as { type: string; id?: string })
      .filter((message) => message.type === 'clipboard-item')
    expect(resent).toHaveLength(0)
    client.close()
  })

  it('rejects max-size multi-byte text plus a max-size image (sealed size, not char count, is the budget)', async () => {
    const { client, sent } = await securedClient()
    const before = sent.length
    // 100k CJK characters are 300 KB of UTF-8, not 100 KB: with a 350 KB
    // image the sealed form is ~1.02M chars, over the 900k frame budget,
    // even though each part is within its advertised limit.
    const image = `data:image/webp;base64,${'A'.repeat(466_668)}`
    await expect(client.sendClipboardItem('id-cjk', 2, { text: '漢'.repeat(MAX_TEXT_LENGTH), image, kind: 'image' })).rejects.toThrow(/too large/)
    expect(sent).toHaveLength(before)
    client.close()
  })

  it('rejects an item whose sealed form exceeds the transfer budget', async () => {
    const { client, sent } = await securedClient()
    const before = sent.length
    const oversized = 'a'.repeat(MAX_TEXT_LENGTH) + 'A'.repeat(600_000)
    await expect(client.sendClipboardItem('id-2', 2, { text: oversized, kind: 'text' })).rejects.toThrow(/too large/)
    expect(sent).toHaveLength(before)
    client.close()
  })
})

describe('relay errors', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function scriptedClient() {
    const listeners = new Map<string, Array<(event: unknown) => void>>()
    const sockets: number[] = []
    const fake = {
      readyState: 1,
      send: () => undefined,
      close: () => undefined,
      addEventListener: (type: string, fn: (event: unknown) => void) => { listeners.set(type, [...(listeners.get(type) ?? []), fn]) },
      removeEventListener: () => undefined,
    }
    const client = new RoomClient('AB12CD34', 'desktop', () => { sockets.push(1); return fake as unknown as WebSocket })
    const events: RoomClientEvent[] = []
    client.subscribe((event) => events.push(event))
    client.connect()
    const fire = (type: string, event: unknown = {}) => listeners.get(type)?.forEach((fn) => fn(event))
    return { client, events, sockets, fire }
  }

  it('treats a transient third socket in the tally as connected, not waiting', async () => {
    const { events, fire } = scriptedClient()
    fire('message', { data: JSON.stringify({ type: 'hello', version: 1, peers: 3 }) })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const statuses = events.filter((e) => e.type === 'status').map((e) => (e.type === 'status' ? e.status : ''))
    expect(statuses[statuses.length - 1]).toBe('connected')
    expect(statuses).not.toContain('waiting')
  })

  it('reports a throttled item as a notice, not a connection issue', async () => {
    const { client, events, fire } = scriptedClient()
    fire('message', { data: JSON.stringify({ type: 'error', code: 'rate_limited', message: 'Too many messages. Slow down and try again.' }) })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(events.some((event) => event.type === 'status' && event.status === 'error')).toBe(false)
    expect(events.find((event) => event.type === 'notice')).toMatchObject({ message: expect.stringContaining('resend') })
    client.close()
  })

  it('stops reconnecting when the network has hit the room-creation limit', async () => {
    vi.useFakeTimers()
    const { client, events, sockets, fire } = scriptedClient()
    fire('message', { data: JSON.stringify({ type: 'error', code: 'room_limit', message: 'Too many new rooms from this network right now. Try again in about 2 minutes.' }) })
    await vi.advanceTimersByTimeAsync(0)
    fire('close')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sockets).toHaveLength(1)
    expect(events.find((event) => event.type === 'status' && event.status === 'error')).toMatchObject({ message: expect.stringContaining('2 minutes') })
    client.close()
  })
})
