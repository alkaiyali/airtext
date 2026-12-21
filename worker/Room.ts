import { encode, LIMIT_KEY_HEADER, MAX_CONTROL_FRAME_LENGTH, MAX_SEALED_LENGTH, parseClientMessage, type DeviceKind } from './protocol'

interface Env {
  ROOMS: DurableObjectNamespace
  LIMITER?: DurableObjectNamespace
}

interface Attachment {
  device: DeviceKind | null
  /** Per-session secret from hello: lets a client replace its own live socket. */
  resume?: string
  /** Normalized network key from the Worker (never client-supplied): keys the
   * anti-churn device bucket without trusting the rotatable resume token. */
  networkKey?: string
  connectedAt: number
  lastMessageAt: number
  lastContentAt: number
  contentTokens: number
  lastKeyExchangeAt: number
  keyExchangeTokens: number
  /** Global per-socket flood budget covering every message kind. */
  messageTokens: number
  lastRefillAt: number
  lastHelloAt: number
  lastPingAt: number
  lastControlAt: number
  lastAckAt?: number
  lastClearAt?: number
  /** Garbage/rate-limit strikes; the socket is shed past the cap. */
  violations: number
  /** Tombstone persisted by forget(): a socket that was removed must stay
   * retired even if the Durable Object hibernates while its close completes. */
  retired?: boolean
}

/** Per-device budgets that survive socket churn: without them, reconnecting
 * restores full bursts and zeroes violations, making every per-socket limit
 * a reconnect away from reset. In-memory (a hibernation eviction resets
 * them, like every other in-memory relay state). */
interface DeviceBucket {
  contentTokens: number
  lastContentAt: number
  keyExchangeTokens: number
  lastKeyExchangeAt: number
  violations: number
  lastViolationAt: number
}

const ROOM_TTL_MS = 30 * 60 * 1000
const RATE_WINDOW_MS = 1_000
// Clipboard items: a short burst (pasting two or three things in a row) then
// one per second sustained. Each item makes the peer burn an AES-GCM decrypt.
const CONTENT_BURST = 3
const CONTENT_REFILL_PER_SECOND = 1
// The handshake sends two key-exchanges back-to-back (the offer, then the
// confirmation one round-trip later), so a flat interval drops the confirm on
// low-latency networks. Allow a small burst instead, refilling slowly: each
// message can make the peer burn an ECDH derive, so sustained traffic must
// stay capped.
const KEY_EXCHANGE_BURST = 3
const KEY_EXCHANGE_REFILL_PER_SECOND = 2
// Cap total sockets so unauthenticated connections can't exhaust memory during
// the brief overlap when a device replaces a stale socket.
const MAX_SOCKETS = 4
// Sockets that never identify themselves are closed after this long.
const HELLO_TIMEOUT_MS = 10_000
// A socket is stale if it has not sent anything for this long. Clients send a
// lightweight ping every 15s, but browsers throttle hidden-tab timers to
// ~1/min (Safari suspends them outright), so the horizon must tolerate
// several throttled minutes of a live-but-backgrounded tab. The client's own
// liveness deadline is shorter (it reconnects itself first, resume token in
// hand) — this sweep is the backstop for tabs that died without a close.
const STALE_SOCKET_MS = 180_000
// Global flood budget: normal clients send hello + 2 key-exchanges + a ping
// every 15s + ≤1 content item/s, far below this. A sustained flood above the
// refill rate is abusive parse/CPU burn regardless of message kind.
const MESSAGE_BURST = 20
const MESSAGE_REFILL_PER_SECOND = 5
// Hello/ping/ack/clear-history each have a floor interval so one socket cannot
// flap peer-joined status, reflect pongs, or spam the peer with receipts.
const HELLO_MIN_INTERVAL_MS = 1_000
const PING_MIN_INTERVAL_MS = 1_000
const CONTROL_WINDOW_MS = 500
// Past this many garbage/rate-limit strikes the socket is closed instead of
// warned: keeps one abusive connection from burning CPU forever.
const MAX_VIOLATIONS = 10
// Recently relayed clipboard ids, so a retry after a lost ack is recognised
// and re-forwarded; the receiving client dedupes by the sealed id and re-acks.
const MAX_SEEN_IDS = 200
// Joins/reconnects stay free of the creation meter, but a code-holder
// churning upgrades would still burn DO invocations and storage alarms.
const JOIN_BURST = 20
const JOIN_REFILL_PER_SECOND = 1
// Bound the per-network maps so attacker-chosen networks cannot grow them forever.
const MAX_NETWORK_BUCKETS = 64
const NETWORK_BUCKET_IDLE_MS = 60_000

function blankAttachment(now = Date.now()): Attachment {
  return {
    device: null,
    connectedAt: now,
    lastMessageAt: now,
    lastContentAt: 0,
    contentTokens: CONTENT_BURST,
    lastKeyExchangeAt: 0,
    keyExchangeTokens: KEY_EXCHANGE_BURST,
    messageTokens: MESSAGE_BURST,
    lastRefillAt: now,
    lastHelloAt: 0,
    lastPingAt: 0,
    lastControlAt: 0,
    violations: 0,
  }
}

/** Pure helper, unit-tested: same-origin (scheme, host and port) or missing
 * origin passes. */
export function isOriginAllowed(origin: string | null, requestUrl: string): boolean {
  if (!origin) return true
  try {
    return new URL(origin).origin === new URL(requestUrl).origin
  } catch {
    return false
  }
}

/** Pure helper, unit-tested: only announce when a device newly registers. */
export function shouldAnnounceJoin(previousDevice: DeviceKind | null, nextDevice: DeviceKind): boolean {
  return previousDevice !== nextDevice
}

/** Pure helper, unit-tested: copy for a refused room creation. */
export function roomLimitMessage(retryAfterSeconds: number): string {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60))
  return `Too many new rooms from this network right now. Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`
}

export class Room {
  private readonly peers = new Map<WebSocket, Attachment>()
  private readonly joinBuckets = new Map<string, { tokens: number; last: number }>()
  private readonly deviceBuckets = new Map<string, DeviceBucket>()
  /** Sockets removed by us (replaced, shed, swept, dead). Frames already in
   * flight on a closing socket must never resurrect a peer entry. */
  private readonly retiredSockets = new WeakSet<WebSocket>()
  // Memory-only dedupe: persisting this set cost a storage write per
  // clipboard item (the tightest free-tier meter) to save one wasted decrypt
  // + re-ack after an eviction — the receiver dedupes by sealed id anyway.
  private readonly seenClipboardIds = new Set<string>()
  /** Set once this room has been counted against its creator's network. */
  private created = false
  private creation: Promise<number> | null = null

  constructor(private readonly state: DurableObjectState, private readonly env: Env) {
    // Restore peer state after hibernation so connections survive the DO
    // being evicted from memory (WebSocket Hibernation API).
    let droppedRestored = false
    for (const socket of this.state.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as Attachment | null
      // getWebSockets() can include sockets that are closing or were retired
      // by us (tombstoned) before eviction: restoring one would resurrect a
      // dead peer. Explicitly retire it for this instance too.
      const notOpen = typeof socket.readyState === 'number' && socket.readyState !== 1
      if (notOpen || attachment?.retired) {
        this.retiredSockets.add(socket)
        if (attachment?.device) droppedRestored = true
        try { socket.close(1011, 'gone') } catch { /* already closed */ }
        continue
      }
      if (!attachment) {
        // Accepted but evicted before its first message: start the hello
        // clock now instead of at epoch (which sweeps it instantly).
        this.peers.set(socket, blankAttachment())
        continue
      }
      // Older persisted formats may lack timestamps (or carry the epoch
      // sentinel): without positive values the sweeps below compute NaN or
      // fire instantly, neither of which is right for a live socket.
      if (!(attachment.connectedAt > 0)) attachment.connectedAt = Date.now()
      if (!(attachment.lastMessageAt > 0)) attachment.lastMessageAt = attachment.connectedAt
      this.peers.set(socket, attachment)
    }
    if (this.peers.size > 0) this.created = true
    if (droppedRestored && this.peers.size > 0) {
      this.broadcast({ type: 'peer-left', peers: this.identifiedPeerCount() })
      void this.scheduleNextAlarm()
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required', { status: 426 })
    }

    if (!isOriginAllowed(request.headers.get('Origin'), request.url)) {
      return new Response('Origin rejected', { status: 403 })
    }
    const limitKey = request.headers.get(LIMIT_KEY_HEADER) ?? ''
    if (!this.allowJoin(limitKey)) {
      return refuse(4429, 'rate_limited', 'Too many connection attempts. Wait a moment and try again.')
    }
    if (this.peers.size >= MAX_SOCKETS && !this.evictStaleHelloLess()) {
      // Transient during reconnect overlap: the client shows this and retries.
      return refuse(1013, 'room_full', 'This room is busy. Close any other airtext tabs and try again.')
    }
    const retryAfter = await this.admit(limitKey)
    if (retryAfter > 0) return refuse(4429, 'room_limit', roomLimitMessage(retryAfter))
    // admit() may await the Limiter (an outbound fetch opens the input gate),
    // so parallel upgrades can interleave here: check the cap again.
    if (this.peers.size >= MAX_SOCKETS && !this.evictStaleHelloLess()) {
      return refuse(1013, 'room_full', 'This room is busy. Close any other airtext tabs and try again.')
    }
    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket]
    // Hibernation API: registers the socket with the runtime so the Durable
    // Object can be evicted while keeping the connection alive. Do NOT call
    // server.accept() or addEventListener here.
    this.state.acceptWebSocket(server)
    // Count identified devices before adding this socket so the new client
    // never sees an inflated count while a stale socket from the same device
    // (or a socket that has not said hello yet) is still registered; the
    // hello handler corrects the count once the client identifies itself.
    const peerCount = this.identifiedPeerCount()
    const attachment = blankAttachment()
    attachment.networkKey = limitKey.slice(0, 80)
    this.peers.set(server, attachment)
    // Persist immediately: an eviction before the first message must not
    // resurrect this socket with epoch timestamps (instantly "stale").
    this.persist(server, attachment)
    // An upgrade's hello-timeout alarm must not postpone an alarm already due
    // sooner (stale sweep / idle reap).
    await this.scheduleAlarm(HELLO_TIMEOUT_MS, true)

    try {
      // Greeting only: the reply:true answer to the client's own hello is
      // what confirms the socket (and resets its reconnect backoff).
      server.send(encode({ type: 'hello', version: 1, peers: peerCount }))
    } catch {
      // Client vanished mid-upgrade: free the slot instead of leaving a
      // phantom peer until the hello sweep.
      this.forget(server)
      try { server.close(1011, 'gone') } catch { /* already closed */ }
      // Re-point the just-scheduled hello alarm at room reaping: with no
      // peers left it must not fire in 10s and wipe the creation marker.
      await this.scheduleNextAlarm()
      return new Response('Could not open the room. Try again in a moment.', { status: 500 })
    }

    return new Response(null, { status: 101, webSocket: client })
  }

  /** The first upgrade into a room creates it and is counted against the
   * caller's network; joins and reconnects to an existing room are free.
   * Returns 0 when admitted, else seconds until the network may create again. */
  async admit(limitKey: string): Promise<number> {
    if (this.created) return 0
    // Memoized so parallel first upgrades share one claim instead of each
    // consuming a token.
    this.creation ??= this.claimCreation(limitKey)
    const retryAfter = await this.creation
    if (retryAfter > 0) this.creation = null
    return retryAfter
  }

  private async claimCreation(limitKey: string): Promise<number> {
    const existing = await this.state.storage.get<boolean>('created').catch(() => undefined)
    if (!existing) {
      const retryAfter = await this.consumeCreation(limitKey)
      if (retryAfter > 0) return retryAfter
      await this.state.storage.put('created', true).catch(() => undefined)
    }
    this.created = true
    return 0
  }

  private async consumeCreation(limitKey: string): Promise<number> {
    if (!this.env.LIMITER) return 0
    // A malformed/absent key must land in a bounded fallback bucket, not
    // skip limiting entirely: only genuine Limiter outages fail open.
    const keys = [...new Set([limitKey, 'unknown'].filter(Boolean))]
    for (const key of keys) {
      try {
        const limiter = this.env.LIMITER.get(this.env.LIMITER.idFromName(key))
        const response = await limiter.fetch('https://limiter/consume', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ip: key }),
        })
        if (response.status === 429) {
          return Math.max(1, Number(response.headers.get('Retry-After')) || 60)
        }
        if (response.status === 400 && key !== 'unknown') continue
        return 0
      } catch {
        return 0 // never block the room on a limiter failure
      }
    }
    return 0
  }

  async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let attachment = this.peers.get(socket)
    if (!attachment) {
      // A frame already in flight on a socket we closed/replaced/shed must
      // not resurrect it as a peer. (Sockets created outside fetch(), e.g.
      // direct unit-test injection, still get a fresh timestamped slot.)
      if (this.retiredSockets.has(socket)) return
      attachment = blankAttachment()
      this.peers.set(socket, attachment)
    }
    const now = Date.now()
    // Every message counts as liveness, so the hello handler can tell a live
    // socket apart from a stale one.
    attachment.lastMessageAt = now
    // Global flood budget first, before JSON.parse burns CPU: refill then
    // consume one token per message. Restored/hibernated attachments without a
    // budget are treated as full.
    const refilled = Math.min(
      MESSAGE_BURST,
      (attachment.messageTokens ?? MESSAGE_BURST) +
        ((now - (attachment.lastRefillAt ?? now)) / RATE_WINDOW_MS) * MESSAGE_REFILL_PER_SECOND,
    )
    if (refilled < 1) {
      this.noteViolation(socket, attachment, 'rate_limited', 'Too many messages. Slow down and try again.')
      return
    }
    attachment.messageTokens = refilled - 1
    attachment.lastRefillAt = now
    this.persist(socket, attachment)
    if (typeof raw !== 'string' || raw.length > MAX_SEALED_LENGTH + 512) {
      this.noteViolation(socket, attachment, 'payload_too_large', 'This clipboard item is too large.')
      return
    }
    // Oversized non-clipboard frames are rejected before JSON.parse: a 900 KB
    // padded control frame otherwise costs a full parse+validate before the
    // 2 KB cap applies. Our clients serialize "type" first, so a clipboard
    // frame is recognizable in the first bytes; anything else over the cap
    // is control traffic and goes no further.
    if (raw.length > MAX_CONTROL_FRAME_LENGTH && !/"type"\s*:\s*"clipboard-item"/.test(raw.slice(0, 1024))) {
      this.noteViolation(socket, attachment, 'payload_too_large', 'That message is too large.')
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.noteViolation(socket, attachment, 'invalid_json', 'The room could not read that data. Try sharing again.')
      return
    }
    const message = parseClientMessage(parsed)
    if (!message) {
      this.noteViolation(socket, attachment, 'invalid_message', 'The room did not understand that message. Try sharing again.')
      return
    }
    if (message.type !== 'clipboard-item' && raw.length > MAX_CONTROL_FRAME_LENGTH) {
      this.noteViolation(socket, attachment, 'payload_too_large', 'That message is too large.')
      return
    }
    if (message.type === 'hello') {
      if (now - (attachment.lastHelloAt ?? 0) < HELLO_MIN_INTERVAL_MS) {
        this.noteViolation(socket, attachment, 'rate_limited', 'Too many messages. Slow down and try again.')
        return
      }
      attachment.lastHelloAt = now
      this.persist(socket, attachment)
      const previousDevice = attachment.device
      // A live socket for this device may only be replaced by the same client
      // reconnecting (matching resume token). Anyone else holding the room
      // code — a second tab, or an attacker — must wait for it to go stale,
      // so knowing the code is not enough to kick a connected device out.
      const sameDevice = [...this.peers].filter(([other, existing]) => other !== socket && existing.device === message.device)
      const blocked = sameDevice.some(([, existing]) => {
        const stale = now - existing.lastMessageAt > STALE_SOCKET_MS
        const sameClient = message.resume !== undefined && existing.resume === message.resume
        return !stale && !sameClient
      })
      if (blocked) {
        this.sendError(socket, 'device_in_use', 'This room already has this device connected. If no other tab is open, wait a moment for the old connection to time out.')
        this.forget(socket)
        try { socket.close(1011, 'device_in_use') } catch { /* already closed */ }
        // A re-helloing identified socket was counted in the peer tally; tell
        // the survivor the corrected count instead of going silent, since its
        // close event will not announce (the socket is already deleted).
        if (previousDevice) this.broadcast({ type: 'peer-left', peers: this.identifiedPeerCount() })
        void this.scheduleNextAlarm()
        return
      }
      for (const [other] of sameDevice) {
        this.forget(other)
        try { other.close(1011, 'replaced') } catch { /* already closed */ }
      }
      attachment.device = message.device
      attachment.resume = message.resume
      this.persist(socket, attachment)
      // reply:true marks this as acceptance of the client's hello (the
      // upgrade-time greeting has no flag).
      if (!this.safeSend(socket, encode({ type: 'hello', version: 1, peers: this.identifiedPeerCount(), reply: true }))) return
      // Re-hellos from the same socket (e.g. after a DO restart re-register)
      // must not flap the peer: only announce genuinely new joins.
      if (shouldAnnounceJoin(previousDevice, message.device)) {
        this.broadcast({ type: 'peer-joined', peers: this.identifiedPeerCount() }, socket)
      }
      return
    }
    if (message.type === 'ping') {
      if (now - (attachment.lastPingAt ?? 0) < PING_MIN_INTERVAL_MS) {
        this.noteViolation(socket, attachment, 'rate_limited', 'Too many messages. Slow down and try again.')
        return
      }
      attachment.lastPingAt = now
      // No second persist here: the handler-top persist already serialized
      // this attachment for this message; lastPingAt rides the next one.
      // After a hibernation restore it is one ping stale, which the 1s ping
      // floor tolerates trivially.
      this.safeSend(socket, encode({ type: 'pong', timestamp: message.timestamp }))
      return
    }
    if (message.type === 'clipboard-item') {
      // Token bucket like key-exchange; older attachments count as full.
      const contentTokens = Math.min(
        CONTENT_BURST,
        (attachment.contentTokens ?? CONTENT_BURST) + ((now - (attachment.lastContentAt ?? 0)) / RATE_WINDOW_MS) * CONTENT_REFILL_PER_SECOND,
      )
      // Per-device budget too: reconnecting must not restore the burst.
      const bucket = attachment.device ? this.bucketFor(attachment, now) : null
      const bucketTokens = bucket
        ? Math.min(CONTENT_BURST, bucket.contentTokens + ((now - (bucket.lastContentAt || now)) / RATE_WINDOW_MS) * CONTENT_REFILL_PER_SECOND)
        : CONTENT_BURST
      if (contentTokens < 1 || bucketTokens < 1) {
        this.noteViolation(socket, attachment, 'rate_limited', 'Too many messages. Slow down and try again.')
        return
      }
      attachment.contentTokens = contentTokens - 1
      attachment.lastContentAt = now
      if (bucket) {
        bucket.contentTokens = bucketTokens - 1
        bucket.lastContentAt = now
      }
      this.persist(socket, attachment)
      if (!attachment.device) {
        this.sendError(socket, 'not_ready', 'Identify this device before sharing text.')
        return
      }
      if (this.seenClipboardIds.has(message.id)) {
        // A sender may be retrying because its ack was lost. Re-forward
        // instead of treating the retry as abuse: the receiver dedupes by the
        // sealed id and re-acks, so a legitimate item can still be recovered.
        // (The client only retries items bound to this same peer key.)
        this.broadcast({ ...message, type: 'clipboard-item', source: attachment.device }, socket)
        return
      }
      this.rememberClipboardId(message.id)
      this.broadcast({ ...message, type: 'clipboard-item', source: attachment.device }, socket)
    }
    if (message.type === 'key-exchange') {
      // Token bucket: restores keyExchangeTokens per second, never above the
      // burst capacity. Attachments restored from an older format have no
      // token count, so treat them as full.
      const tokens = Math.min(
        KEY_EXCHANGE_BURST,
        (attachment.keyExchangeTokens ?? KEY_EXCHANGE_BURST) + ((now - (attachment.lastKeyExchangeAt ?? 0)) / RATE_WINDOW_MS) * KEY_EXCHANGE_REFILL_PER_SECOND,
      )
      const kxBucket = attachment.device ? this.bucketFor(attachment, now) : null
      const bucketTokens = kxBucket
        ? Math.min(KEY_EXCHANGE_BURST, kxBucket.keyExchangeTokens + ((now - (kxBucket.lastKeyExchangeAt || now)) / RATE_WINDOW_MS) * KEY_EXCHANGE_REFILL_PER_SECOND)
        : KEY_EXCHANGE_BURST
      if (tokens < 1 || bucketTokens < 1) {
        this.noteViolation(socket, attachment, 'rate_limited', 'Too many messages. Slow down and try again.')
        return
      }
      attachment.keyExchangeTokens = tokens - 1
      attachment.lastKeyExchangeAt = now
      if (kxBucket) {
        kxBucket.keyExchangeTokens = bucketTokens - 1
        kxBucket.lastKeyExchangeAt = now
      }
      this.persist(socket, attachment)
      // Gate on hello like clipboard items: unauthenticated sockets must not
      // be able to make the peer burn ECDH derives.
      if (!attachment.device) {
        this.sendError(socket, 'not_ready', 'Identify this device before exchanging keys.')
        return
      }
      this.broadcast({ ...message, type: 'key-exchange', source: attachment.device }, socket)
    }
    // Everything below is peer-to-peer traffic: unidentified sockets must not
    // be able to forge delivery receipts or wipe the other side's history.
    if ((message.type === 'ack' || message.type === 'clear-history') && !attachment.device) {
      this.sendError(socket, 'not_ready', 'Identify this device before sending messages.')
      return
    }
    if (message.type === 'ack' || message.type === 'clear-history') {
      // Separate windows per kind: an ack immediately followed by a user
      // clear (or vice versa) is legitimate traffic, not a violation.
      const lastAt = message.type === 'ack' ? (attachment.lastAckAt ?? 0) : (attachment.lastClearAt ?? 0)
      if (now - lastAt < CONTROL_WINDOW_MS) {
        this.noteViolation(socket, attachment, 'rate_limited', 'Too many messages. Slow down and try again.')
        return
      }
      if (message.type === 'ack') attachment.lastAckAt = now
      else attachment.lastClearAt = now
      attachment.lastControlAt = now
      this.persist(socket, attachment)
    }
    if (message.type === 'ack') {
      this.broadcast({ type: 'ack', id: message.id, ...(message.mac ? { mac: message.mac } : {}) }, socket)
    }
    if (message.type === 'clear-history') {
      this.broadcast({ type: 'clear-history', sealed: message.sealed }, socket)
    }
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    // With web_socket_auto_reply_to_close the runtime already completed the
    // close handshake; close() is not required. Only announce departures of
    // peers that were actually connected: a stale socket removed by the hello
    // replacement logic (or dropped by broadcast) was already accounted for,
    // and announcing it again would make the other peer flip back to "waiting"
    // on every reconnect.
    const attachment = this.peers.get(socket)
    if (!attachment) return
    this.forget(socket)
    // Only identified devices were ever counted, so only their departure is
    // news. Announcing a hello-less socket's close would re-send the current
    // count as a "left" the survivors never needed.
    if (attachment.device) this.broadcast({ type: 'peer-left', peers: this.identifiedPeerCount() })
    await this.scheduleNextAlarm()
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    await this.webSocketClose(socket)
  }

  /** Storage alarm survives eviction (unlike setTimeout): sweeps hello-less
   * sockets and reaps idle rooms. */
  async alarm(): Promise<void> {
    const now = Date.now()
    const hadPeers = this.peers.size > 0
    let droppedIdentified = false
    for (const [socket, attachment] of this.peers) {
      if (!attachment.device && now - attachment.connectedAt > HELLO_TIMEOUT_MS) {
        // No peer-left announcement: a hello-less socket was never counted
        // in identifiedPeerCount, so survivors' tallies stay correct.
        this.forget(socket)
        try { socket.close(1011, 'hello_timeout') } catch { /* already closed */ }
      } else if (attachment.device && now - (attachment.lastMessageAt || attachment.connectedAt) > STALE_SOCKET_MS) {
        // Identified but silent past the stale horizon (crashed tab, dead
        // laptop, half-open connection the client has not noticed yet):
        // reap it so the slot and the peer tally cannot wedge forever.
        this.forget(socket)
        droppedIdentified = true
        try { socket.close(1011, 'stale') } catch { /* already closed */ }
      }
    }
    if (droppedIdentified && this.peers.size > 0) {
      this.broadcast({ type: 'peer-left', peers: this.identifiedPeerCount() })
    }
    if (this.peers.size === 0) {
      // This alarm emptied the room by sweeping hello-less sockets: it has
      // only just become empty, so give it the full idle window instead of
      // reaping now (a stray connection would otherwise end a room that was
      // idling toward its 30-minute TTL after only 10 seconds).
      if (hadPeers) {
        await this.scheduleAlarm(ROOM_TTL_MS)
        return
      }
      // The room is gone: a later upgrade with this code creates (and is
      // counted as) a new room. In-memory relay state goes with it, or a
      // reused code would inherit the previous room's buckets and seen ids.
      this.created = false
      this.creation = null
      this.seenClipboardIds.clear()
      this.deviceBuckets.clear()
      this.joinBuckets.clear()
      await this.state.storage.deleteAll()
      return
    }
    await this.scheduleNextAlarm()
  }

  /** Wake only when there is work: reap an empty room, sweep hello-less
   * sockets, or reap identified sockets that go stale. Fully identified
   * rooms wake at their earliest stale deadline; pings keep pushing it out,
   * so a live room wakes roughly once per stale horizon at worst. */
  private async scheduleNextAlarm(): Promise<void> {
    if (this.peers.size === 0) {
      await this.scheduleAlarm(ROOM_TTL_MS)
      return
    }
    const now = Date.now()
    let nextDelay: number | null = null
    for (const attachment of this.peers.values()) {
      const deadline = attachment.device
        ? (attachment.lastMessageAt || attachment.connectedAt) + STALE_SOCKET_MS
        : attachment.connectedAt + HELLO_TIMEOUT_MS
      const delay = Math.max(1_000, deadline - now)
      if (nextDelay === null || delay < nextDelay) nextDelay = delay
    }
    if (nextDelay !== null) await this.scheduleAlarm(nextDelay)
  }

  private persist(socket: WebSocket, attachment: Attachment): void {
    socket.serializeAttachment(attachment)
  }

  /** When the room is full of sockets that never said hello, the oldest of
   * them is displaced for the new upgrade instead of locking the room out
   * until the hello sweep — repeatedly, by whoever reconnects replacements
   * fastest. The grace is nearly the full hello timeout: a legitimate hello
   * can take seconds on a cold, slow device (key generation and confirm
   * derivation precede it), and displacing that socket defeats the point. */
  private evictStaleHelloLess(): boolean {
    const now = Date.now()
    let oldestSocket: WebSocket | null = null
    let oldestAt = Infinity
    for (const [socket, attachment] of this.peers) {
      if (!attachment.device && attachment.connectedAt > 0 && now - attachment.connectedAt > 8_000 && attachment.connectedAt < oldestAt) {
        oldestSocket = socket
        oldestAt = attachment.connectedAt
      }
    }
    if (!oldestSocket) return false
    this.forget(oldestSocket)
    try { oldestSocket.close(1011, 'hello_timeout') } catch { /* already closed */ }
    return true
  }

  /** Remove a socket permanently and remember it so trailing frames cannot
   * resurrect it, persisting a tombstone so hibernation cannot either. */
  private forget(socket: WebSocket): void {
    const attachment = this.peers.get(socket)
    if (attachment) {
      try { socket.serializeAttachment({ ...attachment, retired: true }) } catch { /* already gone */ }
    }
    this.peers.delete(socket)
    this.retiredSockets.add(socket)
  }

  /** Per-network join/reconnect token bucket. Burst 20, then 1/s: normal
   * reconnects (bounded backoff) never hit it; rapid upgrade churn does. */
  private allowJoin(networkKey: string): boolean {
    const now = Date.now()
    const key = networkKey.slice(0, 80) || 'unknown'
    let bucket = this.joinBuckets.get(key)
    if (!bucket) {
      if (this.joinBuckets.size >= MAX_NETWORK_BUCKETS) this.pruneJoinBuckets(now)
      bucket = { tokens: JOIN_BURST, last: now }
      this.joinBuckets.set(key, bucket)
    }
    const tokens = Math.min(JOIN_BURST, bucket.tokens + ((now - bucket.last) / 1000) * JOIN_REFILL_PER_SECOND)
    if (tokens < 1) {
      bucket.tokens = tokens
      bucket.last = now
      return false
    }
    bucket.tokens = tokens - 1
    bucket.last = now
    return true
  }

  private pruneJoinBuckets(now: number): void {
    for (const [key, bucket] of this.joinBuckets) {
      if (now - bucket.last > NETWORK_BUCKET_IDLE_MS) this.joinBuckets.delete(key)
    }
    while (this.joinBuckets.size >= MAX_NETWORK_BUCKETS) {
      let oldestKey: string | null = null
      let oldestAt = Infinity
      for (const [key, bucket] of this.joinBuckets) {
        if (bucket.last < oldestAt) { oldestAt = bucket.last; oldestKey = key }
      }
      if (oldestKey === null) break
      this.joinBuckets.delete(oldestKey)
    }
  }

  /** Buckets are keyed by device AND the Worker-supplied network key. Never by
   * the client-chosen resume token: that string is rotatable, so keying on it
   * let a code-holder reset its burst and grow the map without bound. The
   * network key also keeps a code-holder on another network from poisoning
   * the real device's budget. */
  private bucketFor(attachment: Attachment, now: number): DeviceBucket {
    const key = `${attachment.device ?? 'unknown'}:${attachment.networkKey ?? ''}`
    let bucket = this.deviceBuckets.get(key)
    if (!bucket) {
      if (this.deviceBuckets.size >= MAX_NETWORK_BUCKETS) this.pruneDeviceBuckets(now)
      bucket = {
        contentTokens: CONTENT_BURST,
        lastContentAt: 0,
        keyExchangeTokens: KEY_EXCHANGE_BURST,
        lastKeyExchangeAt: 0,
        violations: 0,
        lastViolationAt: 0,
      }
      this.deviceBuckets.set(key, bucket)
      return bucket
    }
    // Strikes decay on their own clock: a legitimately active device must
    // not carry near-shed violations forever just because it keeps sharing.
    if (bucket.lastViolationAt > 0 && now - bucket.lastViolationAt > 60_000) {
      bucket.violations = 0
      bucket.lastViolationAt = 0
    }
    // A full minute without any bucketed activity resets the token slate.
    const lastActivity = Math.max(bucket.lastContentAt, bucket.lastKeyExchangeAt, bucket.lastViolationAt)
    if (lastActivity > 0 && now - lastActivity > 60_000) {
      bucket.contentTokens = CONTENT_BURST
      bucket.lastContentAt = 0
      bucket.keyExchangeTokens = KEY_EXCHANGE_BURST
      bucket.lastKeyExchangeAt = 0
      bucket.violations = 0
      bucket.lastViolationAt = 0
    }
    return bucket
  }

  private pruneDeviceBuckets(now: number): void {
    const lastActivity = (bucket: DeviceBucket) => Math.max(bucket.lastContentAt, bucket.lastKeyExchangeAt, bucket.lastViolationAt)
    for (const [key, bucket] of this.deviceBuckets) {
      if (now - lastActivity(bucket) > NETWORK_BUCKET_IDLE_MS) this.deviceBuckets.delete(key)
    }
    while (this.deviceBuckets.size >= MAX_NETWORK_BUCKETS) {
      let oldestKey: string | null = null
      let oldestAt = Infinity
      for (const [key, bucket] of this.deviceBuckets) {
        const at = lastActivity(bucket)
        if (at < oldestAt) { oldestAt = at; oldestKey = key }
      }
      if (oldestKey === null) break
      this.deviceBuckets.delete(oldestKey)
    }
  }

  /** Send on a socket that must not throw into the handler: a dead socket is
   * dropped (and its departure announced) instead of propagating. */
  private safeSend(socket: WebSocket, data: string): boolean {
    try {
      socket.send(data)
      return true
    } catch {
      const attachment = this.peers.get(socket)
      if (attachment) {
        this.forget(socket)
        try { socket.close(1011, 'gone') } catch { /* already closed */ }
        if (attachment.device) this.broadcast({ type: 'peer-left', peers: this.identifiedPeerCount() })
        void this.scheduleNextAlarm()
      }
      return false
    }
  }

  private rememberClipboardId(id: string): void {
    if (this.seenClipboardIds.size >= MAX_SEEN_IDS) {
      const oldest = this.seenClipboardIds.values().next().value
      if (oldest !== undefined) this.seenClipboardIds.delete(oldest)
    }
    this.seenClipboardIds.add(id)
  }

  /** Warn then shed: garbage/flood strikes accumulate per socket so one abusive
   * connection cannot burn relay CPU forever. not_ready/device_in_use are
   * legitimate races and never count here. */
  private noteViolation(socket: WebSocket, attachment: Attachment, code: string, message: string): void {
    this.sendError(socket, code, message)
    attachment.violations = (attachment.violations ?? 0) + 1
    this.persist(socket, attachment)
    // Strikes follow the device across reconnects, not just the socket.
    let bucketViolations = 0
    if (attachment.device) {
      const bucket = this.bucketFor(attachment, Date.now())
      bucket.violations += 1
      bucket.lastViolationAt = Date.now()
      bucketViolations = bucket.violations
    }
    if (attachment.violations >= MAX_VIOLATIONS || bucketViolations >= MAX_VIOLATIONS) {
      const wasIdentified = attachment.device !== null
      this.forget(socket)
      try { socket.close(1011, 'abuse') } catch { /* already closed */ }
      // The socket is already out of the map, so its close event will not
      // announce the departure; the survivor must hear the corrected count.
      if (wasIdentified) this.broadcast({ type: 'peer-left', peers: this.identifiedPeerCount() })
      // Its close event will not run the cleanup either: make sure an empty
      // room still gets its reaping alarm.
      void this.scheduleNextAlarm()
    }
  }

  /** Distinct identified devices — the tally clients key their status on.
   * Unidentified sockets (mid-upgrade, hello-less, being reaped) and stale
   * duplicates of a device already present never inflate it. */
  private identifiedPeerCount(): number {
    const devices = new Set<DeviceKind>()
    for (const attachment of this.peers.values()) {
      if (attachment.device) devices.add(attachment.device)
    }
    return devices.size
  }

  private broadcast(message: Parameters<typeof encode>[0], except?: WebSocket): void {
    const data = encode(message)
    let droppedIdentified = false
    for (const [key, attachment] of [...this.peers]) {
      // Sockets that have not said hello get nothing relayed to them.
      if (key === except || !attachment.device) continue
      try {
        key.send(data)
      } catch {
        // Dead socket: drop it so it can't poison future broadcasts — and
        // say so, or the survivor keeps a phantom peer forever.
        this.forget(key)
        try { key.close(1011, 'gone') } catch { /* already closed */ }
        droppedIdentified = true
      }
    }
    if (droppedIdentified) {
      this.broadcast({ type: 'peer-left', peers: this.identifiedPeerCount() })
      void this.scheduleNextAlarm()
    }
  }

  private sendError(socket: WebSocket, code: string, message: string): void {
    try {
      socket.send(encode({ type: 'error', code, message }))
    } catch { /* socket already gone */ }
  }

  private async scheduleAlarm(inMs: number, onlyEarlier = false): Promise<void> {
    try {
      const desired = Date.now() + inMs
      // For upgrades: never postpone an alarm that is already due sooner.
      // Full rescheduling (scheduleNextAlarm / idle TTL) intentionally
      // replaces the previous alarm, e.g. pushing the stale horizon out as
      // pings arrive or moving to the 30-minute TTL once the room empties.
      if (onlyEarlier && typeof this.state.storage.getAlarm === 'function') {
        const existing = await this.state.storage.getAlarm()
        if (existing !== null && existing <= desired) return
      }
      await this.state.storage.setAlarm(desired)
    } catch { /* alarms unavailable in tests */ }
  }
}

/** Accept just long enough to explain why, then close: browsers hide the HTTP
 * status of a failed upgrade, so a plain 429 reads as "can't connect". */
function refuse(closeCode: number, code: string, message: string): Response {
  const pair = new WebSocketPair()
  const [client, server] = Object.values(pair) as [WebSocket, WebSocket]
  server.accept()
  try { server.send(encode({ type: 'error', code, message })) } catch { /* already gone */ }
  server.close(closeCode, code)
  return new Response(null, { status: 101, webSocket: client })
}

export default Room
