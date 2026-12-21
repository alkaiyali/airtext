import { newId } from './ids'
import type { ClientMessage, DeviceKind, RoomStatus, ServerMessage } from '../types'
import { isSafeImageDataUrl, isServerMessage, isValidId, isValidTimestamp, MAX_SEALED_LENGTH, MAX_TEXT_LENGTH } from '../types'
import {
  deriveSession,
  exportPublicKey,
  generateKeyPair,
  makeAckMac,
  makeConfirm,
  open,
  seal,
  verifyAckMac,
  verifyConfirm,
  type SealedKind,
  type SessionKeys,
} from './crypto'

export type RoomClientEvent =
  | { type: 'status'; status: RoomStatus; message?: string }
  | { type: 'server'; message: ServerMessage }
  | { type: 'decrypted'; payload: { id: string; text: string; createdAt: number; image?: string; kind?: 'text' | 'image' } }
  | { type: 'delivered'; id: string }
  | { type: 'secure'; fingerprint: string }
  | { type: 'unsecure' }
  /** The paired peer cleared history (verified under the session key). */
  | { type: 'cleared' }
  /** A relay message about one item (throttled, too large); the link is fine. */
  | { type: 'notice'; message: string }

type ClipboardPayload = { text: string; image?: string; kind?: 'text' | 'image'; seq?: number }

const BASE_RECONNECT_DELAY_MS = 1_000
const MAX_RECONNECT_DELAY_MS = 15_000
const KEEPALIVE_MS = 15_000
// No pong for this long means the socket is half-open (suspend, roam, NAT
// expiry with no FIN): sends would "succeed" into the void forever without
// this. The horizon must clear browser timer throttling — hidden tabs clamp
// setInterval to ~1/min, so a 45s budget false-kills healthy backgrounded
// sockets (the normal state for a sync tab). 150s tolerates two throttled
// minutes; the relay's stale sweep (180s) is the backstop behind it.
const LIVENESS_TIMEOUT_MS = 150_000
// A hung upgrade (captive portal, dead network) fires neither error nor close,
// so without this the UI would sit on "Connecting" forever.
const CONNECT_TIMEOUT_MS = 10_000
// Relay error codes that are terminal (retrying cannot help until the
// network's budget refills). device_in_use and room_full are transient: a dead
// socket ages out and a busy room clears, so the client keeps retrying.
const CONNECTION_ERRORS = new Set(['room_limit'])
// Sender sequence numbers are bounded so a malformed/hostile inner value can
// never poison the replay window with astronomically large numbers.
const MAX_SEQ = 1_000_000_000
const HANDSHAKE_RETRY_BASE_MS = 800
const HANDSHAKE_RETRY_MAX = 10
const HEALTHY_RESET_MS = 15_000
// Unacknowledged items are resent after the channel re-secures (a drop can
// lose an item in flight). Spaced just over the relay's sustained 1 item/second rate.
const MAX_OUTBOX = 20
const RESEND_SPACING_MS = 1_100
// Cap replay memories so a malicious relay cannot grow them without bound.
// Generous enough that eviction-replay is impractical within a page session:
// ids are short and a human session does not share ten thousand items.
const MAX_SEEN_IDS = 10_000
// Per-sender sequence numbers ride inside the sealed payload. A replayed item
// whose sequence fell far behind the highest delivered one is dropped even
// if its id was already evicted; the window leaves room for resends that
// legitimately arrive out of order (throttled item delivered after a newer one).
const SEQ_REORDER_WINDOW = 512
// Sender clocks can be wrong, but a far-future timestamp must never pin an
// item to the top of history: clamp what the receiver stores.
const FUTURE_SKEW_MS = 5 * 60_000
// The relay accepts acks at most every 500 ms per socket; space ours to match.
const ACK_SPACING_MS = 550
// Items sealed under the previous session (a rekey raced an in-flight item)
// are accepted only briefly, and only if that session had been confirmed.
const PREV_SESSION_GRACE_MS = 10_000
// Items from a peer whose match code this user has not confirmed yet are held
// (not shown, not stored, not acked) until confirmation; bounded.
const MAX_PENDING_INCOMING = 20

type IncomingItem = { id: string; createdAt: number; text: string; image?: string; kind?: 'text' | 'image'; seq?: number }
type OpenedSealed = { plaintext: string; trusted: boolean; peerKey: string; current: boolean }

function peerRoleOf(role: DeviceKind): DeviceKind {
  return role === 'desktop' ? 'phone' : 'desktop'
}

function freshNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function rememberSeen(seen: Set<string>, id: string): void {
  if (seen.size >= MAX_SEEN_IDS) {
    const oldest = seen.values().next().value
    if (oldest !== undefined) seen.delete(oldest)
  }
  seen.add(id)
}

export type SocketFactory = (url: string) => WebSocket

export class RoomClient {
  private socket: WebSocket | null = null
  private readonly listeners = new Set<(event: RoomClientEvent) => void>()
  private pingTimer: number | undefined
  private reconnectTimer: number | undefined
  private connectTimer: number | undefined
  private reconnectAttempts = 0
  private manuallyClosed = false
  // Ephemeral identity: fresh keypair per connect(), reused across reconnects
  // of the same session so re-opens re-derive identical keys without flapping.
  private keyPair: CryptoKeyPair | null = null
  private ownPublicKey = ''
  // Resolves once keyPair/ownPublicKey are populated. Peer exchanges await
  // this instead of being dropped when they beat our own key export.
  private keyGeneration: Promise<void> | null = null
  private keyGenerationSeq = 0
  /** Socket this session already introduced itself on (one hello per socket). */
  private introducedSocket: WebSocket | null = null
  /** Socket the relay has confirmed with a reply hello. */
  private helloSocket: WebSocket | null = null
  private helloRetryTimer: number | undefined
  private handshakeRetryTimer: number | undefined
  private handshakeRetryAttempts = 0
  private healthyTimer: number | undefined
  /** Last pong (or any server message) on the current socket. */
  private lastPongAt = 0
  /** Fresh nonce per socket introduction, bound into key confirmations so a
   * captured confirmation cannot be replayed on a later connection. */
  private ownNonce = ''
  private nonceSocket: WebSocket | null = null
  /** Peer nonce this socket already answered with a reply confirmation. */
  private repliedToPeerNonce = ''
  private helloRetryAttempts = 0
  private ackPumpActive = false
  private readonly resendAttempts = new Map<string, number>()
  private resendGen = 0
  /** Bumped by sendClearHistory: shares/resends sealed before a clear must
   * not transmit (or re-join the outbox) after it. */
  private shareGen = 0
  /** Monotonic per-sender sequence for sealed payloads (see SEQ_REORDER_WINDOW). */
  private sendSeq = 0
  private highestReceivedSeq = 0
  /** Sequence numbers actually delivered in the current session's window
   * (seq -> sealed id), so a lagging retry is never acked without delivery. */
  private readonly deliveredSeqs = new Map<number, string>()
  private readonly ackQueue: string[] = []
  private ackTimer: number | undefined
  private lastAckAt = 0
  private peerPublicKey: string | null = null
  private session: SessionKeys | null = null
  private prevSession: { keys: SessionKeys; peerKey: string; expiresAt: number } | null = null
  private secure = false
  private exchangeSeq = 0
  /** The peer key this user explicitly vouched for after comparing codes. */
  private confirmedPeerKey: string | null = null
  // Each pending item is bound to the peer key it was sent to: a reconnect of
  // the same device resends it, but a different device that later takes the
  // room slot must never receive previously shared content.
  private readonly outbox = new Map<string, { createdAt: number; payload: ClipboardPayload; peerKey: string }>()
  private resendQueue: string[] = []
  private resendTimer: number | undefined
  // Replayed clear-history controls (same sealed bytes) are ignored.
  private readonly seenClears = new Set<string>()
  /** Confirm MACs already accepted: an exact replay of a previously accepted
   * confirmation must not re-arm the channel after the peer left or rekeyed. */
  private readonly seenConfirms = new Set<string>()
  /** Peer keys that were replaced by a newer peer key on this page session:
   * an old key cannot be replayed back to re-install a departed peer. */
  private readonly retiredPeerKeys = new Set<string>()
  // Relayed clipboard ids already delivered: a replayed relay message is
  // acked again (to quench sender resends) but never emitted twice.
  private readonly seenClipboardIds = new Set<string>()
  // Decrypted items from a not-yet-confirmed peer, keyed by sealed id.
  private readonly pendingIncoming = new Map<string, { item: IncomingItem; peerKey: string; trackSeq: boolean; order: number }>()
  // Clear-history controls from a not-yet-confirmed peer, applied on confirm.
  private readonly pendingClears = new Map<string, { id: string; peerKey: string; order: number }>()
  /** Wire-arrival counter captured synchronously in the socket listener, before
   * any async decrypt: pending items/clears and clear-vs-decrypt races are
   * ordered by arrival, not by which crypto operation finished first. */
  private inboundCounter = 0
  private lastTrustedClearArrival = 0
  constructor(
    private readonly code: string,
    private readonly device: DeviceKind,
    private readonly createSocket: SocketFactory = (url) => new WebSocket(url),
    /** Sent in hello: proves to the relay that a reconnect is this same client,
     * so it may replace its own still-live socket. Others must wait it out. */
    private readonly resumeToken: string = newId(),
  ) {}

  subscribe(listener: (event: RoomClientEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  connect(): void {
    // Idempotent: a second connect while a socket is live (or connecting)
    // must not leak the first socket or race two key generations. After
    // stopRetrying() manuallyClosed is set with the socket still open —
    // that state must NOT take the early return, or connect() strands the
    // instance with replies suppressed forever.
    if (!this.manuallyClosed && this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) return
    this.clearReconnect()
    // After stopRetrying() the old socket may still be live: detach and close
    // it so it is not orphaned when a fresh identity replaces it.
    if (this.socket) {
      const stale = this.socket
      this.socket = null
      try { stale.close() } catch { /* already closed */ }
    }
    this.manuallyClosed = false
    this.reconnectAttempts = 0
    this.outbox.clear()
    this.seenClears.clear()
    this.seenClipboardIds.clear()
    this.resetCrypto()
    this.startKeyGeneration()
    this.openSocket()
  }

  private startKeyGeneration(): void {
    const generation = ++this.keyGenerationSeq
    this.keyGeneration = (async () => {
      let pair: CryptoKeyPair
      let publicKey: string
      try {
        pair = await generateKeyPair()
        publicKey = await exportPublicKey(pair)
      } catch {
        // WebCrypto unavailable or blocked: say so instead of sitting on
        // "connecting" forever with pings flowing to nobody.
        if (generation === this.keyGenerationSeq && !this.manuallyClosed) {
          this.emit({ type: 'status', status: 'error', message: 'This browser could not set up encryption. Try a recent browser over HTTPS.' })
        }
        return
      }
      // Check the generation BEFORE assigning: a stale generation finishing
      // late must not overwrite the fresh identity with its own.
      if (generation !== this.keyGenerationSeq || this.manuallyClosed) return
      this.keyPair = pair
      this.ownPublicKey = publicKey
      if (!this.socket) return
      // If the socket already opened before the key was ready, introduce now.
      void this.sendIntroduction()
    })()
  }

  /** Manual retry after the link drops: resets backoff and reconnects now. */
  retry(): void {
    this.manuallyClosed = false
    this.clearReconnect()
    this.clearHelloRetry()
    this.reconnectAttempts = 0
    this.exchangeSeq += 1
    this.prevSession = null
    // A failed key generation (crypto unavailable at connect time) must be
    // retried here too, not just on a brand-new client.
    if (!this.keyPair || !this.ownPublicKey) this.startKeyGeneration()
    // The close event below is ignored (socket is nulled first), so drop the
    // secure badge explicitly; the next introduction re-establishes it.
    this.markUnsecure()
    const stale = this.socket
    this.socket = null
    try { stale?.close() } catch { /* already closed */ }
    this.openSocket()
  }

  isOpen(): boolean {
    const readyState = this.socket?.readyState
    return readyState === WebSocket.OPEN || readyState === WebSocket.CONNECTING
  }

  isSecure(): boolean {
    return this.secure
  }

  /** Called after the user compares the match codes; unlocks sending and
   * releases items the confirmed peer sent while confirmation was pending.
   * `expectedFingerprint` must match the session currently on screen, so a
   * rekey racing the click cannot confirm a key the user never compared. */
  confirmMatch(expectedFingerprint: string): boolean {
    if (!this.secure || !this.peerPublicKey || !this.session || this.session.verifyCode !== expectedFingerprint) return false
    this.confirmedPeerKey = this.peerPublicKey
    const heldItems = [...this.pendingIncoming.values()].map((pending) => ({ ...pending, kind: 'item' as const }))
    const heldClears = [...this.pendingClears.values()].map((pending) => ({ ...pending, kind: 'clear' as const }))
    this.pendingIncoming.clear()
    this.pendingClears.clear()
    const ordered = [...heldItems, ...heldClears].sort((a, b) => a.order - b.order)
    for (const pending of ordered) {
      if (pending.peerKey !== this.confirmedPeerKey) continue
      if (pending.kind === 'item') {
        if (!this.seenClipboardIds.has(pending.item.id)) this.deliverItem(pending.item, pending.trackSeq)
      } else if (!this.seenClears.has(pending.id)) {
        rememberSeen(this.seenClears, pending.id)
        this.emit({ type: 'cleared' })
      }
    }
    return true
  }

  private openSocket(): void {
    this.clearPing()
    this.clearHelloRetry()
    this.clearHandshakeRetry()
    this.clearHealthyTimer()
    this.helloRetryAttempts = 0
    this.handshakeRetryAttempts = 0
    this.helloSocket = null
    this.repliedToPeerNonce = ''
    this.emit({ type: 'status', status: 'connecting' })
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socketUrl = `${protocol}//${window.location.host}/room/${encodeURIComponent(this.code)}`
    const socket = this.createSocket(socketUrl)
    this.socket = socket
    this.clearConnectTimer()
    this.connectTimer = window.setTimeout(() => {
      if (socket !== this.socket || socket.readyState !== WebSocket.CONNECTING) return
      this.connectTimer = undefined
      // Detach before closing so this socket's close event can't schedule a
      // second reconnect, then back off like any other drop: a hung upgrade
      // is usually a dead network that comes back on its own.
      this.socket = null
      this.clearPing()
      socket.close()
      this.markUnsecure()
      this.scheduleReconnect('Could not reach the room. Retrying…')
    }, CONNECT_TIMEOUT_MS)

    socket.addEventListener('open', () => {
      if (socket !== this.socket) return
      this.clearConnectTimer()
      // Backoff is not reset here or on the hello reply: a relay that
      // accepts and immediately closes must keep growing its delay. It resets
      // after the connection stays healthy (HEALTHY_RESET_MS) or goes secure.
      this.emit({ type: 'status', status: this.device === 'desktop' ? 'waiting' : 'connecting' })
      // Ping (not hello) keeps the socket fresh: the server counts any message
      // as liveness, and hello would re-broadcast peer-joined and flap status.
      this.clearPing()
      this.lastPongAt = Date.now()
      this.pingTimer = window.setInterval(() => {
        if (this.socket !== socket) return
        if (Date.now() - this.lastPongAt > LIVENESS_TIMEOUT_MS) {
          // Half-open: the socket still reports OPEN but nothing comes back.
          // Tear it down ourselves so the reconnect path actually runs.
          this.socket = null
          this.clearPing()
          this.exchangeSeq += 1
          try { socket.close() } catch { /* already gone */ }
          this.markUnsecure()
          this.scheduleReconnect('Connection lost. Reconnecting…')
          return
        }
        this.send({ type: 'ping', timestamp: Date.now() })
      }, KEEPALIVE_MS)
      void this.sendIntroduction()
    })

    // Process frames strictly in wire order: clear-history vs a large
    // clipboard item must be applied in arrival order, not whichever async
    // decrypt finishes first.
    let inbound: Promise<void> = Promise.resolve()
    socket.addEventListener('message', (event) => {
      if (socket !== this.socket) return
      const arrival = ++this.inboundCounter
      const data = event.data as string
      inbound = inbound
        .then(() => (socket === this.socket && socket.readyState === WebSocket.OPEN ? this.onMessage(data, arrival) : undefined))
        .catch(() => undefined)
    })

    socket.addEventListener('close', () => {
      if (socket !== this.socket) return
      this.clearConnectTimer()
      this.clearPing()
      this.clearHandshakeRetry()
      this.clearHealthyTimer()
      // A deliberate close() (e.g. leaving the room or reconnecting with a new
      // socket) must not emit "disconnected": the UI would flash an error and
      // a "Start over" button while the new connection is still forming.
      if (this.manuallyClosed) return
      // Invalidate any handshake still awaiting crypto: its completion must
      // not install a "secure" ghost session on a dead socket.
      this.exchangeSeq += 1
      this.markUnsecure()
      this.emit({ type: 'status', status: 'disconnected' })
      this.scheduleReconnect()
    })

    socket.addEventListener('error', () => {
      if (socket !== this.socket) return
      if (this.manuallyClosed) return
      // A browser socket error is always followed by close (which schedules
      // the retry); report it as a transient reconnect, not a terminal error.
      this.emit({ type: 'status', status: 'reconnecting', message: 'Could not reach this room. Reconnecting…' })
    })
  }

  /** hello first (the relay gates everything on it), then our exchange offer.
   * Once the relay has accepted our hello, a retry sends only a fresh
   * key-exchange offer (no repeated hello inside the relay's hello floor). */
  private async sendIntroduction(): Promise<void> {
    if (!this.keyPair || !this.ownPublicKey) {
      await this.keyGeneration
      if (this.manuallyClosed || !this.keyPair || !this.ownPublicKey) return
    }
    const socket = this.socket
    if (!socket) return
    // At most one hello per socket until a retry releases the claim (the
    // relay rate-limits hello flaps). Once helloSocket is accepted, a
    // re-introduction only needs the key-exchange offer.
    const needsHello = this.helloSocket !== socket
    if (needsHello) {
      if (this.introducedSocket === socket) return
      this.introducedSocket = socket
    }
    // Fresh nonce per socket: confirmations bound to it cannot be replayed
    // across connections. Reuse one minted by a reply on THIS socket (a
    // reply may have raced ahead of this introduction): overwriting it would
    // orphan the peer's counter-reply transcript. Snapshot into a local —
    // the confirm and the nonce field must be the same string even if a
    // concurrent introduction runs during the await.
    if (this.nonceSocket !== socket || !this.ownNonce) {
      this.ownNonce = freshNonce()
      this.nonceSocket = socket
    }
    const nonce = this.ownNonce
    // The confirm is advisory legacy: our peer only trusts reply
    // confirmations (which bind both nonces), but harmless to keep attached.
    let confirm: string | undefined
    if (this.peerPublicKey && this.session) {
      try {
        confirm = await makeConfirm(this.session.confirmKey, this.ownPublicKey, this.peerPublicKey, `n:${nonce}`)
      } catch {
        confirm = undefined
      }
    }
    if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) {
      if (needsHello && this.introducedSocket === socket) this.introducedSocket = null
      return
    }
    if (needsHello) this.send({ type: 'hello', version: 1, device: this.device, resume: this.resumeToken })
    this.send({
      type: 'key-exchange',
      id: newId(),
      publicKey: this.ownPublicKey,
      ...(confirm ? { confirm } : {}),
      nonce,
      createdAt: Date.now(),
    })
  }

  private async onKeyExchange(message: Extract<ServerMessage, { type: 'key-exchange' }>): Promise<void> {
    if (!this.keyPair || !this.ownPublicKey) {
      // The peer's introduction can beat our own key export (both are async
      // threadpool work). Dropping it risks a permanent handshake deadlock:
      // if the peer likewise drops ours, neither side ever re-sends. Wait
      // for our key, then process the exchange normally.
      await this.keyGeneration
      if (this.manuallyClosed || !this.keyPair || !this.ownPublicKey) return
    }
    // A relay can reflect our own exchange back at us; self-ECDH would produce
    // a valid-looking (but useless) session. Only the opposite device may be
    // our peer, and its key must differ from ours.
    if (message.publicKey === this.ownPublicKey || message.source === this.device) return
    // A key that was replaced by a newer peer key on this page session must
    // not be replayed back to re-install a departed peer.
    if (this.retiredPeerKeys.has(message.publicKey)) return
    // A reply confirmation must bind both nonces; one without a nonce has no
    // transcript and would be replayable forever, so ignore it.
    if (message.reply && !message.nonce) return
    // An exact replay of a confirmation we already accepted proves nothing
    // new about the peer being present now. Ignore it completely (including
    // not answering it), or a captured reply could re-arm a dead channel.
    if (message.confirm && this.seenConfirms.has(message.confirm)) return
    if (message.publicKey === this.peerPublicKey) {
      const session = this.session
      if (!session) return
      // Same peer key: capture rather than bump exchangeSeq so an incoming
      // confirmation cannot cancel our own in-flight reply for this session.
      const seen = this.exchangeSeq
      // Only a reply confirmation binds BOTH nonces — including our fresh
      // socket nonce — so only a reply can prove the peer is live on this
      // socket. A non-reply introduction confirmation binds only the sender's
      // own (replayable) nonce and must never unlock the channel.
      let verified = false
      if (message.reply && message.confirm && message.nonce && this.ownNonce) {
        try {
          verified = await verifyConfirm(session.confirmKey, this.ownPublicKey, message.publicKey, message.confirm, this.transcriptForIncoming(message))
        } catch { /* fail closed: stay unsecure */ }
        if (verified && seen === this.exchangeSeq && !this.manuallyClosed) {
          rememberSeen(this.seenConfirms, message.confirm!)
          this.markSecure()
        }
      }
      if (seen !== this.exchangeSeq || this.manuallyClosed) return
      if (!message.reply) {
        // The reconnecting side marked itself unsecure when its socket dropped
        // and needs our reply confirmation bound to both nonces.
        await this.sendExchangeReply(session, message.publicKey, seen, message.nonce)
        this.armHandshakeRetry()
      } else if (verified && message.nonce && this.repliedToPeerNonce !== message.nonce) {
        // The peer proved it saw our nonce; answer once with proof we saw
        // theirs, so a reconnect converges mutually without ping-ponging.
        await this.sendExchangeReply(session, message.publicKey, seen, message.nonce)
        this.armHandshakeRetry()
      }
      return
    }
    const seen = ++this.exchangeSeq
    let session: SessionKeys
    try {
      session = await deriveSession(this.keyPair, message.publicKey, this.code, this.device)
    } catch {
      return // malformed or off-curve key — ignore
    }
    // Superseded by a newer exchange, a retry, or close while deriving.
    if (seen !== this.exchangeSeq || this.manuallyClosed) return
    // Keep the outgoing session briefly for in-flight items, but only if this
    // user had confirmed it: an unverified session must never be a fallback.
    const previousConfirmed = this.session !== null && this.peerPublicKey !== null && this.confirmedPeerKey === this.peerPublicKey
    this.prevSession = previousConfirmed
      ? { keys: this.session!, peerKey: this.peerPublicKey!, expiresAt: Date.now() + PREV_SESSION_GRACE_MS }
      : null
    if (this.peerPublicKey) {
      this.retiredPeerKeys.add(this.peerPublicKey)
      if (this.retiredPeerKeys.size > 16) {
        const oldest = this.retiredPeerKeys.values().next().value
        if (oldest) this.retiredPeerKeys.delete(oldest)
      }
    }
    this.session = session
    this.peerPublicKey = message.publicKey
    this.repliedToPeerNonce = ''
    // A new peer key starts a new sequence space and discards pending work
    // bound to the old peer (items, clears, queued acks).
    this.highestReceivedSeq = 0
    this.deliveredSeqs.clear()
    this.pendingIncoming.clear()
    this.pendingClears.clear()
    this.clearAckQueue()
    this.markUnsecure()
    // Answer with our own key plus proof we derived the same secret.
    if (!(await this.sendExchangeReply(session, message.publicKey, seen, message.nonce))) return
    // Only a reply confirmation proves the peer saw our fresh nonce; accept
    // it if the peer's very first message was already a reply (our intro
    // reached it while its reply beat its own introduction to us).
    if (message.reply && message.confirm && message.nonce && this.ownNonce) {
      try {
        const verified = await verifyConfirm(session.confirmKey, this.ownPublicKey, message.publicKey, message.confirm, this.transcriptForIncoming(message))
        if (verified && seen === this.exchangeSeq && !this.manuallyClosed) {
          rememberSeen(this.seenConfirms, message.confirm)
          this.markSecure()
        }
      } catch { /* fail closed */ }
    }
    if (seen === this.exchangeSeq && !this.manuallyClosed) this.armHandshakeRetry()
  }

  private ensureOwnNonce(): string {
    if (!this.ownNonce || this.nonceSocket !== this.socket) {
      this.ownNonce = freshNonce()
      this.nonceSocket = this.socket
    }
    return this.ownNonce
  }

  /** Transcript for verifying a peer confirmation. Replies bind both nonces
   * (peer first, then the replier's); introductions bind the sender's nonce
   * alone. No nonce (legacy/handcrafted peers) falls back to no transcript. */
  private transcriptForIncoming(message: { reply?: true; nonce?: string }): string {
    if (!message.nonce) return ''
    return message.reply ? `n:${this.ownNonce}:${message.nonce}` : `n:${message.nonce}`
  }

  /** Send our key plus proof of the shared secret, flagged as a reply. */
  private async sendExchangeReply(session: SessionKeys, peerPublicKey: string, seen: number, peerNonce?: string): Promise<boolean> {
    let confirm: string
    const ownNonce = this.ensureOwnNonce()
    try {
      confirm = await makeConfirm(session.confirmKey, this.ownPublicKey, peerPublicKey, peerNonce ? `n:${peerNonce}:${ownNonce}` : '')
    } catch {
      return false
    }
    if (seen !== this.exchangeSeq || this.manuallyClosed) return false
    // A dropped reply (socket closed mid-await) must fail the handshake step,
    // not let the caller proceed to mark a ghost session secure.
    if (this.socket?.readyState !== WebSocket.OPEN) return false
    const sent = this.send({
      type: 'key-exchange',
      id: newId(),
      publicKey: this.ownPublicKey,
      confirm,
      reply: true,
      nonce: ownNonce,
      createdAt: Date.now(),
    })
    if (sent && peerNonce) this.repliedToPeerNonce = peerNonce
    return sent
  }

  private markSecure(): void {
    if (this.secure || !this.session) return
    this.secure = true
    this.clearHandshakeRetry()
    this.handshakeRetryAttempts = 0
    this.clearHealthyTimer()
    this.reconnectAttempts = 0
    this.emit({ type: 'secure', fingerprint: this.session.verifyCode })
    this.queueResend()
  }

  private markUnsecure(): void {
    this.clearResend()
    if (!this.secure) return
    this.secure = false
    this.emit({ type: 'unsecure' })
  }

  /** Resend everything still unacknowledged, one item per relay rate window. */
  private queueResend(): void {
    this.clearResend()
    this.resendQueue = [...this.outbox.keys()]
    if (this.resendQueue.length > 0) this.resendTimer = window.setTimeout(() => void this.resendNext(), RESEND_SPACING_MS)
  }

  private async resendNext(): Promise<void> {
    this.resendTimer = undefined
    // Peek, don't shift: an item is only dequeued once it actually went out
    // (or is provably undeliverable to this peer). Shifting first stranded
    // items silently whenever the socket dropped mid-resend.
    const id = this.resendQueue[0]
    if (id === undefined) return
    const gen = this.resendGen
    const item = this.outbox.get(id)
    if (!item) {
      this.resendQueue.shift()
    } else if (item.peerKey !== this.peerPublicKey) {
      // Sealed for a peer that is gone: it can never be delivered here, and
      // must never be resealed for a different peer. Drop it from the queue
      // (it stays in the outbox until evicted, but resends stop) and tell the
      // user instead of leaving the item silently un-delivered.
      this.resendQueue.shift()
      this.emit({ type: 'notice', message: 'The other device reconnected before receiving an item. Re-share anything not marked Delivered.' })
    } else if (this.secure && this.session && this.socket?.readyState === WebSocket.OPEN) {
      try {
        await this.sealAndSend(id, item.createdAt, item.payload, this.session)
        // Only dequeue if this queue generation is still current and the
        // head is still this item — a rebuild mid-send must not lose the
        // new head to our stale shift.
        if (gen === this.resendGen && this.resendQueue[0] === id) this.resendQueue.shift()
        this.resendAttempts.delete(id)
      } catch {
        // Bounded retries: a permanently failing head item must not block
        // the queue behind it forever (it stays in the outbox).
        const attempts = (this.resendAttempts.get(id) ?? 0) + 1
        if (attempts >= 3) {
          this.resendAttempts.delete(id)
          if (gen === this.resendGen && this.resendQueue[0] === id) this.resendQueue.shift()
        } else {
          this.resendAttempts.set(id, attempts)
        }
      }
    }
    if (this.resendQueue.length > 0 && this.secure && this.resendTimer === undefined) {
      this.resendTimer = window.setTimeout(() => void this.resendNext(), RESEND_SPACING_MS)
    }
  }

  private clearResend(): void {
    this.resendGen += 1
    if (this.resendTimer !== undefined) window.clearTimeout(this.resendTimer)
    this.resendTimer = undefined
    this.resendQueue = []
  }

  private resetCrypto(): void {
    this.keyPair = null
    this.ownPublicKey = ''
    this.keyGeneration = null
    this.keyGenerationSeq += 1
    this.introducedSocket = null
    this.helloSocket = null
    this.helloRetryAttempts = 0
    this.ownNonce = ''
    this.nonceSocket = null
    this.repliedToPeerNonce = ''
    // Acks queued under the old identity must not be MAC'd under the next
    // session or burn its spacing window.
    this.clearAckQueue()
    this.clearHelloRetry()
    this.clearHandshakeRetry()
    this.clearHealthyTimer()
    this.handshakeRetryAttempts = 0
    this.clearResend()
    this.highestReceivedSeq = 0
    this.deliveredSeqs.clear()
    this.seenConfirms.clear()
    this.retiredPeerKeys.clear()
    this.peerPublicKey = null
    this.session = null
    this.prevSession = null
    this.secure = false
    this.confirmedPeerKey = null
    this.pendingIncoming.clear()
    this.pendingClears.clear()
    this.inboundCounter = 0
    this.lastTrustedClearArrival = 0
    this.exchangeSeq += 1
  }

  private clearAckQueue(): void {
    this.ackQueue.length = 0
    this.lastAckAt = 0
    if (this.ackTimer !== undefined) window.clearTimeout(this.ackTimer)
    this.ackTimer = undefined
  }

  private clearHealthyTimer(): void {
    if (this.healthyTimer !== undefined) window.clearTimeout(this.healthyTimer)
    this.healthyTimer = undefined
  }

  private clearHandshakeRetry(): void {
    if (this.handshakeRetryTimer !== undefined) window.clearTimeout(this.handshakeRetryTimer)
    this.handshakeRetryTimer = undefined
  }

  /** A rate-limited or lost key-exchange leaves both peers unsecure with no
   * other trigger to re-introduce; retry with bounded backoff while the
   * socket is accepted and the channel is still locked. */
  private scheduleHandshakeRetry(): void {
    if (this.handshakeRetryTimer !== undefined || this.manuallyClosed) return
    if (this.handshakeRetryAttempts >= HANDSHAKE_RETRY_MAX) return
    const delay = Math.min(HANDSHAKE_RETRY_BASE_MS * 2 ** Math.min(this.handshakeRetryAttempts, 3), 4_000)
    this.handshakeRetryAttempts += 1
    const socket = this.socket
    this.handshakeRetryTimer = window.setTimeout(() => {
      this.handshakeRetryTimer = undefined
      if (this.manuallyClosed || this.socket !== socket || socket?.readyState !== WebSocket.OPEN) return
      if (this.secure || this.helloSocket !== socket || !this.session || !this.peerPublicKey) return
      void this.sendIntroduction()
      // Keep retrying (bounded) until markSecure clears the timer; this covers
      // a peer whose reply was throttled without us ever seeing its error.
      if (!this.secure) this.scheduleHandshakeRetry()
    }, delay)
  }

  /** Arm the bounded handshake retry whenever the channel is accepted but
   * still unsecure, so a lost/throttled offer or reply on either side cannot
   * wedge the pair forever. */
  private armHandshakeRetry(): void {
    if (this.secure || !this.session || !this.peerPublicKey || this.helloSocket !== this.socket) return
    this.scheduleHandshakeRetry()
  }

  private async onMessage(raw: string, arrival: number): Promise<void> {
    // Any frame from the relay proves the socket is alive, valid or not —
    // record it even if the frame turns out unparseable below.
    this.lastPongAt = Date.now()
    // Bound the raw frame before JSON.parse: no legal server message is
    // larger than a max clipboard item plus its small envelope.
    if (typeof raw !== 'string' || raw.length > MAX_SEALED_LENGTH + 2_048) return
    try {
      const message: unknown = JSON.parse(raw)
      if (!isServerMessage(message)) {
        // One unreadable frame must not flip a healthy, secure link to
        // "Connection issue" — the next valid message would not correct it.
        return
      }
      // The relay sends a greeting hello at upgrade time (no reply flag):
      // it is not an acceptance of our hello and must not drive status. Only
      // the reply hello to our own hello confirms the socket.
      if (message.type === 'hello' && message.reply !== true) {
        this.emit({ type: 'server', message })
        return
      }
      if (message.type === 'hello') {
        this.helloSocket = this.socket
        this.helloRetryAttempts = 0
        // Only reset the reconnect backoff after the connection proves
        // healthy for a while; an accept-then-close loop must keep backing off.
        const acceptedSocket = this.socket
        if (this.healthyTimer === undefined) {
          this.healthyTimer = window.setTimeout(() => {
            this.healthyTimer = undefined
            if (this.socket === acceptedSocket && this.helloSocket === acceptedSocket) this.reconnectAttempts = 0
          }, HEALTHY_RESET_MS)
        }
      }
      if (message.type === 'hello' || message.type === 'peer-joined') {
        // >= 2, not === 2: a transient third socket (stale duplicate during
        // reconnect overlap, a socket that has not said hello yet) must not
        // drop a live pair to "waiting" — nothing later would correct it.
        if (message.peers >= 2) {
          this.emit({ type: 'status', status: 'connected' })
          // A peer re-joining while we already have a session but the channel
          // is still locked: offer our introduction so a dropped/rate-limited
          // handshake cannot wedge both sides unsecure.
          if (message.type === 'peer-joined' && !this.secure && this.session && this.peerPublicKey && this.socket?.readyState === WebSocket.OPEN) {
            void this.sendIntroduction()
          }
          this.armHandshakeRetry()
        } else {
          // Nobody else is present: invalidate in-flight handshakes and the
          // socket nonce, so a confirmation captured while the peer was here
          // cannot complete later on this socket.
          this.exchangeSeq += 1
          this.prevSession = null
          this.ownNonce = ''
          this.nonceSocket = null
          this.repliedToPeerNonce = ''
          this.markUnsecure()
          this.emit({ type: 'status', status: 'waiting' })
        }
      }
      if (message.type === 'peer-left') {
        // Count-aware: during a reconnect the old socket can be closed before
        // the new one's hello registers, so a "peer-left peers=2" arrives even
        // though both peers are still present. Only drop to "waiting" when a
        // peer actually left.
        if (message.peers >= 2) {
          this.emit({ type: 'status', status: 'connected' })
        } else {
          // The peer is gone: nothing more may arrive under its old session,
          // and no in-flight handshake from it may complete either. Rotate our
          // nonce so a replay of its earlier reply cannot match this socket.
          this.exchangeSeq += 1
          this.prevSession = null
          this.ownNonce = ''
          this.nonceSocket = null
          this.repliedToPeerNonce = ''
          this.markUnsecure()
          this.emit({ type: 'status', status: 'waiting' })
          // The bump above can strand a handshake that was mid-flight when
          // this frame landed (its introduction already consumed, neither
          // side re-sends). Re-introduce so a peer that is actually still
          // here (transient count frame) converges again instead of both
          // sides sitting unsecure forever.
          if (this.session && this.peerPublicKey && this.socket?.readyState === WebSocket.OPEN) {
            this.introducedSocket = null
            void this.sendIntroduction()
          }
        }
      }
      if (message.type === 'pong') {
        this.emit({ type: 'server', message })
        return
      }
      if (message.type === 'key-exchange') {
        await this.onKeyExchange(message)
        this.emit({ type: 'server', message })
        return
      }
      if (message.type === 'error') {
        // Only connection-level refusals change status. Everything else (a
        // throttled or oversized item) leaves the link up, so it surfaces as
        // a notice instead of a "Connection issue" with Retry/Start over.
        if (CONNECTION_ERRORS.has(message.code)) {
          this.emit({ type: 'status', status: 'error', message: message.message })
        } else {
          // Throttled items are resent below, so say that instead of "try again".
          const text = message.code === 'rate_limited' ? 'That was a bit fast. airtext will resend it in a moment.' : message.message
          this.emit({ type: 'notice', message: text })
        }
        // Only the room-creation limit is terminal: retrying cannot help until
        // the network's budget refills. device_in_use and room_full recover on
        // their own (stale sweep / peer leaving), so the normal reconnect
        // backoff handles them without stranding the user on an error screen.
        if (message.code === 'room_limit') this.stopRetrying()
        // A message we sent was throttled. If our reply confirmation was the
        // casualty, forget that we answered so the next reply is sent again.
        if (message.code === 'rate_limited') this.repliedToPeerNonce = ''
        // Our hello was dropped (relay minimum interval) before the relay
        // registered this socket: later messages get not_ready and nothing
        // retransmits hello on this socket. Re-introduce shortly — spaced
        // past the relay's 1s hello floor.
        if (
          (message.code === 'not_ready' || message.code === 'rate_limited') &&
          this.socket && this.socket.readyState === WebSocket.OPEN && this.helloSocket !== this.socket
        ) {
          this.scheduleHelloRetry()
        }
        // The hello was accepted but the channel is still unsecure: the
        // key-exchange may have been throttled. Retry it with backoff.
        if (
          message.code === 'rate_limited' && !this.secure &&
          this.socket && this.socket.readyState === WebSocket.OPEN && this.helloSocket === this.socket
        ) {
          this.scheduleHandshakeRetry()
        }
        // A throttled item never reached the peer; retry what is unacknowledged.
        if (message.code === 'rate_limited' && this.secure && this.helloSocket === this.socket && this.resendTimer === undefined) this.queueResend()
      }
      if (message.type === 'clear-history') {
        // Only a peer holding the session key — and whose match code this
        // user confirmed — can clear our history: the relay, a third party
        // with the room code, or an unverified peer cannot forge or replay it.
        const opened = await this.openSealed(message.sealed, 'clear-history')
        if (!opened) return
        let control: unknown
        try {
          control = JSON.parse(opened.plaintext)
        } catch {
          return
        }
        if (!control || typeof control !== 'object') return
        const { type, id } = control as { type?: unknown; id?: unknown }
        if (type !== 'clear-history' || !isValidId(id) || this.seenClears.has(id)) return
        if (!opened.trusted) {
          // From a peer this user has not confirmed yet: hold it (in arrival
          // order with any held items) and apply it when they confirm the
          // match code, instead of silently losing it.
          this.pendingClears.delete(id)
          this.pendingClears.set(id, { id, peerKey: opened.peerKey, order: arrival })
          if (this.pendingClears.size > MAX_PENDING_INCOMING) this.pendingClears.delete(this.pendingClears.keys().next().value!)
          return
        }
        // The peer cleared the history: drop anything we still have queued
        // to send or resend, or an in-flight/retried item would resurrect in
        // the cleared history on the next re-secure. Also remember this
        // clear's arrival so an item that arrived earlier but finishes
        // decrypting later is dropped instead of landing after the clear.
        this.lastTrustedClearArrival = Math.max(this.lastTrustedClearArrival, arrival)
        this.shareGen += 1
        this.outbox.clear()
        this.clearResend()
        this.clearAckQueue()
        this.pendingIncoming.clear()
        this.pendingClears.clear()
        rememberSeen(this.seenClears, id)
        this.emit({ type: 'cleared' })
        return
      }
      if (message.type === 'clipboard-item') {
        // isServerMessage already bounds these; keep the check as defense in
        // depth for callers that construct server events directly.
        if (!message.id || message.sealed.length > MAX_SEALED_LENGTH) return
        if (this.seenClipboardIds.has(message.id)) {
          // Never auto-ack our own outbox id: a relay replaying it back must
          // not be able to elicit a (role-bound) ack either.
          if (!this.outbox.has(message.id)) this.queueAck(message.id)
          return
        }
        const opened = await this.openSealed(message.sealed, 'clipboard-item')
        if (opened === null) return
        // A trusted clear that arrived after this item already applied while
        // the decrypt was in flight: the item predates the clear, drop it.
        if (arrival < this.lastTrustedClearArrival) return
        let inner: Record<string, unknown>
        try {
          const parsed: unknown = JSON.parse(opened.plaintext)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
          inner = parsed as Record<string, unknown>
        } catch {
          return
        }
        // The sealed metadata is authenticated; the outer envelope is not.
        // Prefer the inner values so a relay cannot replay the same ciphertext
        // under fresh ids, reorder history, or pin it to a forged timestamp.
        const id = isValidId(inner.id) ? inner.id : message.id
        const rawCreatedAt = isValidTimestamp(inner.createdAt) ? inner.createdAt : message.createdAt
        const createdAt = Math.min(rawCreatedAt, Date.now() + FUTURE_SKEW_MS)
        if (this.seenClipboardIds.has(id)) {
          if (!this.outbox.has(id)) this.queueAck(id)
          return
        }
        if (typeof inner.text !== 'string' || inner.text.length > MAX_TEXT_LENGTH) return
        const kind = inner.kind === 'image' ? 'image' : inner.kind === 'text' ? 'text' : undefined
        const image = isSafeImageDataUrl(inner.image) ? inner.image : undefined
        // A malformed image payload with no caption has nothing to show: drop
        // it instead of emitting an empty entry that gets stored and acked.
        if (kind === 'image' && !image && inner.text.trim().length === 0) return
        // Sequence numbers ride inside the sealed payload. Validate them
        // before touching the replay window; an absent seq is a legacy item.
        let seq: number | null = null
        if (inner.seq !== undefined) {
          if (typeof inner.seq !== 'number' || !Number.isInteger(inner.seq) || inner.seq <= 0 || inner.seq > MAX_SEQ) return
          seq = inner.seq
        }
        const item: IncomingItem = {
          text: inner.text,
          ...(image ? { image } : {}),
          ...(kind ? { kind } : {}),
          ...(seq !== null ? { seq } : {}),
          id,
          createdAt,
        }
        if (!opened.trusted) {
          // Decryptable, but this user has not confirmed the match code: hold
          // it until they do, so an unverified peer cannot write history,
          // toasts, or the clipboard. Seq accounting waits until delivery.
          this.pendingIncoming.delete(id)
          this.pendingIncoming.set(id, { item, peerKey: opened.peerKey, trackSeq: opened.current, order: arrival })
          if (this.pendingIncoming.size > MAX_PENDING_INCOMING) this.pendingIncoming.delete(this.pendingIncoming.keys().next().value!)
          return
        }
        // Items opened under the previous confirmed session (rekey grace)
        // belong to another sequence space and must not touch this window.
        this.deliverItem(item, opened.current)
      }
      if (message.type === 'ack') {
        // Acks are authenticated with the session confirm key AND the sender's
        // device role: a relay that dropped the item cannot fabricate its
        // receipt, nor reflect the sender's own ack back to purge the outbox.
        const session = this.session
        if (session && message.mac && (await verifyAckMac(session.confirmKey, message.id, message.mac, peerRoleOf(this.device)))) {
          if (this.outbox.delete(message.id)) this.emit({ type: 'delivered', id: message.id })
        }
      }
      this.emit({ type: 'server', message })
    } catch {
      // Unparseable frames and unexpected handler faults must not flip a
      // healthy, secure link to "Connection issue" — nothing later would
      // correct it. The link state stands; the frame is dropped.
    }
  }

  /** Emit an accepted item. `trackSeq` is false for items authenticated under
   * the previous confirmed session (their sequence numbers belong to the old
   * session, and recording them in the new window would falsely drop/ack the
   * new peer's first items). */
  private deliverItem(item: IncomingItem, trackSeq = true): void {
    if (trackSeq && item.seq !== undefined) {
      if (item.seq <= this.highestReceivedSeq - SEQ_REORDER_WINDOW) {
        // Too far behind to distinguish a lagging first delivery from a
        // replay: drop without delivery and without faking a receipt.
        return
      }
      const delivered = this.deliveredSeqs.get(item.seq)
      if (delivered !== undefined) {
        // Only re-ack when this exact id was delivered before; a different
        // id reusing the sequence number is not a delivery receipt we own.
        if (delivered === item.id && !this.outbox.has(item.id)) this.queueAck(item.id)
        return
      }
      this.deliveredSeqs.set(item.seq, item.id)
      this.highestReceivedSeq = Math.max(this.highestReceivedSeq, item.seq)
      const floor = this.highestReceivedSeq - SEQ_REORDER_WINDOW
      for (const seq of this.deliveredSeqs.keys()) {
        if (seq < floor) this.deliveredSeqs.delete(seq)
      }
    }
    rememberSeen(this.seenClipboardIds, item.id)
    this.emit({ type: 'decrypted', payload: item })
    // Acknowledge the authenticated id so the sender can clear its outbox.
    this.queueAck(item.id)
  }

  /** Acks are MAC'd and spaced to the relay's control window: a burst of
   * near-simultaneous acks (held items released on confirmation) would
   * otherwise be dropped as violations — and enough of them would get this
   * socket shed for abuse. */
  private queueAck(id: string): void {
    if (!this.ackQueue.includes(id)) this.ackQueue.push(id)
    this.pumpAck()
  }

  private pumpAck(): void {
    // Single-flight: without this flag, a synchronous burst (confirmMatch
    // releasing held items) launches one pump per item — each passes the
    // spacing check against the same stale lastAckAt while its MAC is in
    // flight — and all acks hit the relay in the same tick.
    if (this.ackPumpActive || this.ackTimer !== undefined) return
    const id = this.ackQueue[0]
    if (id === undefined) return
    const wait = ACK_SPACING_MS - (Date.now() - this.lastAckAt)
    if (wait > 0) {
      this.ackTimer = window.setTimeout(() => {
        this.ackTimer = undefined
        this.pumpAck()
      }, wait)
      return
    }
    if (this.socket?.readyState !== WebSocket.OPEN) return
    this.ackPumpActive = true
    void (async () => {
      try {
        const session = this.session
        if (!session || this.manuallyClosed) {
          // No session to MAC under (rekey/close): this ack can never be
          // valid for the next peer — drop it rather than sending it under
          // a future session.
          if (this.ackQueue[0] === id) this.ackQueue.shift()
          return
        }
        let mac: string
        try {
          mac = await makeAckMac(session.confirmKey, id, this.device)
        } catch {
          if (this.ackQueue[0] === id) this.ackQueue.shift()
          return
        }
        if (this.session !== session || this.manuallyClosed) {
          if (this.ackQueue[0] === id) this.ackQueue.shift()
          return
        }
        this.lastAckAt = Date.now()
        // Only dequeue once the ack actually went out; a failed send keeps
        // it queued for the next pump trigger (next delivery/reconnect).
        if (this.send({ type: 'ack', id, mac }) && this.ackQueue[0] === id) this.ackQueue.shift()
      } finally {
        this.ackPumpActive = false
        this.pumpAck()
      }
    })()
  }

  /** Open with the peer's current send key, then (briefly) the previous
   * confirmed session's. `trusted` means this user confirmed that peer. */
  private async openSealed(sealed: string, kind: SealedKind): Promise<OpenedSealed | null> {
    const session = this.session
    const peerKey = this.peerPublicKey
    if (session && peerKey) {
      const plaintext = await open(session.receiveKey, sealed, kind)
      if (plaintext !== null) {
        // Re-check after the await: a rekey may have replaced the session.
        const current = this.session === session && this.peerPublicKey === peerKey
        if (current) return { plaintext, trusted: this.confirmedPeerKey === peerKey, peerKey, current: true }
        // The rekey landed mid-decrypt and the session we opened with is now
        // the retained previous one (stored only when it had been confirmed):
        // the plaintext is authentic under a confirmed session — trust it
        // there instead of holding it for a peer key that no longer exists.
        const prev = this.prevSession
        if (prev && prev.keys === session && Date.now() < prev.expiresAt) {
          return { plaintext, trusted: true, peerKey: prev.peerKey, current: false }
        }
        return { plaintext, trusted: false, peerKey, current: false }
      }
    }
    const prev = this.prevSession
    if (prev && Date.now() < prev.expiresAt) {
      const plaintext = await open(prev.keys.receiveKey, sealed, kind)
      if (plaintext !== null) return { plaintext, trusted: true, peerKey: prev.peerKey, current: false }
    }
    return null
  }

  send(message: ClientMessage): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false
    try {
      this.socket.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }

  async sendClipboardItem(id: string, createdAt: number, payload: ClipboardPayload): Promise<void> {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error('The room is reconnecting — try again in a moment.')
    }
    const session = this.session
    const peerKey = this.peerPublicKey
    if (!this.secure || !session || !peerKey) {
      throw new Error('Setting up the secure channel — try again in a moment.')
    }
    if (this.confirmedPeerKey !== peerKey) {
      throw new Error('Compare the match code on both screens and confirm it before sharing.')
    }
    const sequenced: ClipboardPayload = { ...payload, seq: ++this.sendSeq }
    await this.sealAndSend(id, createdAt, sequenced, session, this.shareGen)
    // The session may have been replaced while sealing; sealAndSend already
    // refuses to transmit then, but re-check before pinning the outbox entry
    // to a peer key that is no longer current.
    if (this.session !== session || this.peerPublicKey !== peerKey) {
      throw new Error('The secure channel changed while sharing. Try again.')
    }
    // Our own ids are never accepted back from the relay as incoming items.
    rememberSeen(this.seenClipboardIds, id)
    // Held until the peer acks, so a drop mid-flight doesn't lose the item.
    // Save the key it was sealed for: a later, different peer must never
    // receive this content through the automatic resend path.
    this.outbox.set(id, { createdAt, payload: sequenced, peerKey })
    if (this.outbox.size > MAX_OUTBOX) this.outbox.delete(this.outbox.keys().next().value!)
  }

  private async sealAndSend(
    id: string,
    createdAt: number,
    payload: ClipboardPayload,
    session: SessionKeys | null = this.session,
    generation: number = this.shareGen,
  ): Promise<void> {
    if (!session) throw new Error('Setting up the secure channel — try again in a moment.')
    const sealedPayload = await seal(session.sendKey, JSON.stringify({ ...payload, id, createdAt }), 'clipboard-item')
    if (sealedPayload.length > MAX_SEALED_LENGTH) {
      throw new Error('This item is too large to share in one piece.')
    }
    // Revalidate after the await: a rekey/disconnect during sealing must
    // fail the share loudly instead of transmitting under a dead session
    // (or into a closed socket) while the caller records a phantom success.
    // A clear-history issued mid-seal bumps shareGen: this item predates the
    // clear and must not land after it.
    if (generation !== this.shareGen) {
      throw new Error('History was cleared while sharing. Try again.')
    }
    if (this.session !== session || !this.secure || this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error('The secure channel changed while sharing. Try again.')
    }
    if (!this.send({ type: 'clipboard-item', id, sealed: sealedPayload, createdAt })) {
      throw new Error('The room is reconnecting — try again in a moment.')
    }
  }

  /** Ask the peer to clear its history. Sealed so only the paired device can
   * send it; returns false when there is no secure channel to send over. */
  async sendClearHistory(): Promise<boolean> {
    const session = this.session
    if (!this.secure || !session || !this.peerPublicKey || this.confirmedPeerKey !== this.peerPublicKey) return false
    if (this.socket?.readyState !== WebSocket.OPEN) return false
    // Invalidate any share/resend still sealing: it predates this clear.
    this.shareGen += 1
    const generation = this.shareGen
    const id = newId()
    rememberSeen(this.seenClears, id)
    const sealed = await seal(session.sendKey, JSON.stringify({ type: 'clear-history', id, createdAt: Date.now() }), 'clear-history')
    if (generation !== this.shareGen || this.session !== session || !this.secure || this.socket?.readyState !== WebSocket.OPEN) return false
    if (!this.send({ type: 'clear-history', sealed })) return false
    // Cleared items must stay cleared: anything still unacknowledged would
    // otherwise be resent after the clear and resurrect on the peer.
    this.outbox.clear()
    this.clearResend()
    this.clearAckQueue()
    return true
  }

  close(): void {
    this.manuallyClosed = true
    this.clearPing()
    this.clearReconnect()
    this.clearConnectTimer()
    this.clearResend()
    this.clearHelloRetry()
    this.clearHandshakeRetry()
    this.clearHealthyTimer()
    this.outbox.clear()
    this.resetCrypto()
    const stale = this.socket
    this.socket = null
    try { stale?.close() } catch { /* already closed */ }
    // Drop subscribers so an in-flight decrypt from this room cannot mutate
    // the UI after the user has moved to another room.
    this.listeners.clear()
  }

  private scheduleReconnect(message = 'Connection lost. Reconnecting…'): void {
    if (this.manuallyClosed || this.reconnectTimer !== undefined) return
    // Exponential backoff with a cap, reconnecting indefinitely: clipboard
    // rooms are short-lived and the user may just have walked through a
    // tunnel. Only the terminal room_limit stops retries via stopRetrying();
    // leaving the room stops them via close().
    const delay = Math.min(BASE_RECONNECT_DELAY_MS * 2 ** Math.min(this.reconnectAttempts, 4), MAX_RECONNECT_DELAY_MS)
    this.reconnectAttempts += 1
    // Retryable: the workspace shows a reconnecting hint, not a terminal error.
    this.emit({ type: 'status', status: 'reconnecting', message })
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined
      if (!this.manuallyClosed) this.openSocket()
    }, delay)
  }

  private stopRetrying(): void {
    this.manuallyClosed = true
    this.clearResend()
    this.clearPing()
    this.clearReconnect()
    this.clearConnectTimer()
    this.clearHandshakeRetry()
    this.clearHealthyTimer()
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== undefined) window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== undefined) window.clearTimeout(this.connectTimer)
    this.connectTimer = undefined
  }

  private clearHelloRetry(): void {
    if (this.helloRetryTimer !== undefined) window.clearTimeout(this.helloRetryTimer)
    this.helloRetryTimer = undefined
  }

  private clearPing(): void {
    if (this.pingTimer !== undefined) window.clearInterval(this.pingTimer)
    this.pingTimer = undefined
  }

  private emit(event: RoomClientEvent): void {
    // Isolate subscribers: one throwing listener must not break ack flow,
    // abort delivery of the remaining held items, or poison a healthy
    // status through onMessage's catch.
    for (const listener of [...this.listeners]) {
      // A listener that calls close() (clearing subscribers) mid-emit must
      // stop delivery to the rest: this event belongs to the dead room.
      if (!this.listeners.has(listener)) continue
      try {
        listener(event)
      } catch { /* subscriber faults stay with the subscriber */ }
    }
  }

  private scheduleHelloRetry(): void {
    if (this.helloRetryTimer !== undefined || this.manuallyClosed) return
    // Bounded: a relay that persistently drops hellos must not be spammed
    // with a fresh introduction every second forever.
    if (this.helloRetryAttempts >= 10) return
    this.helloRetryAttempts += 1
    const socket = this.socket
    this.helloRetryTimer = window.setTimeout(() => {
      this.helloRetryTimer = undefined
      if (this.manuallyClosed || this.socket !== socket || this.helloSocket === socket) return
      this.introducedSocket = null
      void this.sendIntroduction()
    }, 1_200)
  }
}

export function parseInvite(input: string): string | null {
  const text = input.trim()
  try {
    const url = new URL(text)
    // The manual code field uppercases what is typed/pasted, so the query key
    // itself may arrive as JOIN=. Match the parameter name case-insensitively.
    let raw: string | null = null
    for (const [key, value] of url.searchParams) {
      if (key.toLowerCase() === 'join') { raw = value; break }
    }
    const fromQuery = raw?.trim().toUpperCase()
    if (fromQuery) return /^[A-Z0-9]{8}$/.test(fromQuery) ? fromQuery : null
    // Current invites carry the code in the fragment (#join=CODE).
    const fromHash = /(?:^|[#&])join=([A-Za-z0-9]{8})(?:$|&)/i.exec(url.hash)
    return fromHash ? fromHash[1].toUpperCase() : null
  } catch {
    const code = text.toUpperCase().replace(/[^A-Z0-9]/g, '')
    return /^[A-Z0-9]{8}$/.test(code) ? code : null
  }
}
