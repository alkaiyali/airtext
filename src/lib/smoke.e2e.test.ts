import { describe, expect, it } from 'vitest'
import { RoomClient, type RoomClientEvent } from './roomClient'

// Live two-client smoke test against a local `wrangler dev` (real Durable
// Objects, real WebSockets). Skipped unless AIRTEXT_SMOKE_URL is set, e.g.
//   AIRTEXT_SMOKE_URL=ws://localhost:8787 npm test -- src/lib/smoke.e2e.test.ts
// The URL's host/port drive the socket URL the clients dial.
const SMOKE_URL = process.env.AIRTEXT_SMOKE_URL ?? ''
const smokeHost = (() => {
  try {
    return new URL(SMOKE_URL).host
  } catch {
    return 'localhost:8787'
  }
})()

const stubWindow = {
  location: { protocol: 'http:', host: smokeHost },
  setInterval: (fn: (...args: never[]) => void, ms: number) => setInterval(fn, ms),
  clearInterval: (id: unknown) => clearInterval(id as NodeJS.Timeout),
  setTimeout: (fn: (...args: never[]) => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (id: unknown) => clearTimeout(id as NodeJS.Timeout),
} as unknown as Window & typeof globalThis
globalThis.window = stubWindow

async function waitFor(condition: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function fingerprint(events: RoomClientEvent[]): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type === 'secure') return event.fingerprint
  }
  return ''
}

describe.skipIf(!SMOKE_URL)('live smoke against wrangler dev', () => {
  it('pairs two clients, shares text and image, acks, and clears', async () => {
    const code = 'SMOKE001'
    const eventsA: RoomClientEvent[] = []
    const eventsB: RoomClientEvent[] = []
    const a = new RoomClient(code, 'desktop')
    const b = new RoomClient(code, 'phone')
    a.subscribe((event) => eventsA.push(event))
    b.subscribe((event) => eventsB.push(event))
    try {
      a.connect()
      b.connect()
      await waitFor(() => fingerprint(eventsA) !== '' && fingerprint(eventsB) !== '', 'secure channel')
      expect(fingerprint(eventsA)).toBe(fingerprint(eventsB))
      expect(a.confirmMatch(fingerprint(eventsA))).toBe(true)
      expect(b.confirmMatch(fingerprint(eventsB))).toBe(true)

      await a.sendClipboardItem('smoke-text-1', Date.now(), { text: 'smoke hello', kind: 'text' })
      await waitFor(() => eventsB.some((event) => event.type === 'decrypted'), 'text delivery')
      const textEvent = eventsB.find((event) => event.type === 'decrypted')
      expect(textEvent?.type === 'decrypted' ? textEvent.payload.text : '').toBe('smoke hello')
      // The MAC'd ack must come back through the real relay.
      await waitFor(() => eventsA.some((event) => event.type === 'delivered' && event.id === 'smoke-text-1'), 'ack delivery')

      const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII='
      await b.sendClipboardItem('smoke-img-1', Date.now(), { text: 'a pixel', image: png, kind: 'image' })
      await waitFor(() => eventsA.some((event) => event.type === 'decrypted'), 'image delivery')
      const imageEvent = eventsA.find((event) => event.type === 'decrypted')
      expect(imageEvent?.type === 'decrypted' ? imageEvent.payload.kind : '').toBe('image')
      expect(imageEvent?.type === 'decrypted' ? imageEvent.payload.image : '').toBe(png)

      expect(await a.sendClearHistory()).toBe(true)
      await waitFor(() => eventsB.some((event) => event.type === 'cleared'), 'clear-history delivery')
    } finally {
      a.close()
      b.close()
    }
  }, 30_000)
})
