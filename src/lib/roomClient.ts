import type { ClientMessage, DeviceKind, ServerMessage } from '../types'
import { isServerMessage, isValidId, isValidTimestamp, MAX_SEALED_LENGTH } from '../types'
import {
  deriveSession,
  exportPublicKey,
  generateKeyPair,
  makeConfirm,
  open,
  seal,
  verifyConfirm,
  type SealedKind,
  type SessionKeys,
} from './crypto'

export type RoomClientEvent =
  | { type: 'status'; status: 'connecting' | 'waiting' | 'connected' | 'disconnected' | 'error'; message?: string }
  | { type: 'server'; message: ServerMessage }
  | { type: 'decrypted'; payload: { id: string; text: string; createdAt: number; image?: string; kind?: 'text' | 'image' } }
  | { type: 'delivered'; id: string }
  | { type: 'secure'; fingerprint: string }
  | { type: 'unsecure' }
  /** The paired peer cleared history (verified under the session key). */
  | { type: 'cleared' }
  /** A relay message about one item (throttled, too large); the link is fine. */
  | { type: 'notice'; message: string }

type ClipboardPayload = { text: string; image?: string; kind?: 'text' | 'image' }

const BASE_RECONNECT_DELAY_MS = 1_000
const MAX_RECONNECT_DELAY_MS = 15_000
const KEEPALIVE_MS = 15_000
// A hung upgrade (captive portal, dead network) fires neither error nor close,
// so without this the UI would sit on "Connecting" forever.
const CONNECT_TIMEOUT_MS = 10_000
// Relay error codes that mean this connection was refused, as opposed to one
// message being rejected on a link that is otherwise fine.
const CONNECTION_ERRORS = new Set(['device_in_use', 'room_limit', 'room_full'])
// Unacknowledged items are resent after the channel re-secures (a drop can
// lose an item in flight). Spaced just over the relay's sustained 1 item/second rate.
const MAX_OUTBOX = 20
const RESEND_SPACING_MS = 1_100
// Cap replay memories so a malicious relay cannot grow them without bound.
const MAX_SEEN_IDS = 200
// Items sealed under the previous session (a rekey raced an in-flight item)
// are accepted only briefly, and only if that session had been confirmed.
const PREV_SESSION_GRACE_MS = 10_000
// Items from a peer whose match code this user has not confirmed yet are held
// (not shown, not stored, not acked) until confirmation; bounded.
const MAX_PENDING_INCOMING = 20

type IncomingItem = { id: string; createdAt: number; text: string; image?: string; kind?: 'text' | 'image' }
type OpenedSealed = { plaintext: string; trusted: boolean; peerKey: string }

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
  // Relayed clipboard ids already delivered: a replayed relay message is
  // acked again (to quench sender resends) but never emitted twice.
  private readonly seenClipboardIds = new Set<string>()
  // Decrypted items from a not-yet-confirmed peer, keyed by sealed id.
  private readonly pendingIncoming = new Map<string, { item: IncomingItem; peerKey: string }>()
  constructor(
    private readonly code: string,
    private readonly device: DeviceKind,
    private readonly createSocket: SocketFactory = (url) => new WebSocket(url),
    /** Sent in hello: proves to the relay that a reconnect is this same client,
     * so it may replace its own still-live socket. Others must wait it out. */
    private readonly resumeToken: string = crypto.randomUUID(),
  ) {}

  subscribe(listener: (event: RoomClientEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  connect(): void {
    this.manuallyClosed = false
    this.reconnectAttempts = 0
    this.outbox.clear()
    this.seenClears.clear()
    this.seenClipboardIds.clear()
    this.resetCrypto()
    const generation = ++this.keyGenerationSeq
    this.keyGeneration = (async () => {
      let pair: CryptoKeyPair
      try {
        pair = await generateKeyPair()
      } catch {
        return
      }
      if (generation !== this.keyGenerationSeq || this.manuallyClosed) return
      this.keyPair = pair
      try {
        this.ownPublicKey = await exportPublicKey(pair)
      } catch {
        return
      }
      if (generation !== this.keyGenerationSeq || this.manuallyClosed || !this.socket) return
      // If the socket already opened before the key was ready, introduce now.
      void this.sendIntroduction()
    })()
    this.openSocket()
  }

  /** Manual retry after the link drops: resets backoff and reconnects now. */
  retry(): void {
    this.manuallyClosed = false
    this.clearReconnect()
    this.reconnectAttempts = 0
    this.exchangeSeq += 1
    // The close event below is ignored (socket is nulled first), so drop the
    // secure badge explicitly; the next introduction re-establishes it.
    this.markUnsecure()
    this.socket?.close()
    this.socket = null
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
   * releases items the confirmed peer sent while confirmation was pending. */
  confirmMatch(): void {
    if (!this.secure || !this.peerPublicKey) return
    this.confirmedPeerKey = this.peerPublicKey
    const held = [...this.pendingIncoming.values()]
    this.pendingIncoming.clear()
    for (const { item, peerKey } of held) {
      if (peerKey === this.confirmedPeerKey && !this.seenClipboardIds.has(item.id)) this.deliverItem(item)
    }
  }

  private openSocket(): void {
    this.clearPing()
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
      this.reconnectAttempts = 0
      this.emit({ type: 'status', status: this.device === 'desktop' ? 'waiting' : 'connecting' })
      // Ping (not hello) keeps the socket fresh: the server counts any message
      // as liveness, and hello would re-broadcast peer-joined and flap status.
      this.clearPing()
      this.pingTimer = window.setInterval(() => {
        this.send({ type: 'ping', timestamp: Date.now() })
      }, KEEPALIVE_MS)
      void this.sendIntroduction()
    })

    socket.addEventListener('message', (event) => {
      if (socket !== this.socket) return
      void this.onMessage(event.data as string)
    })

    socket.addEventListener('close', () => {
      if (socket !== this.socket) return
      this.clearConnectTimer()
      this.clearPing()
      // A deliberate close() (e.g. leaving the room or reconnecting with a new
      // socket) must not emit "disconnected": the UI would flash an error and
      // a "Start over" button while the new connection is still forming.
      if (this.manuallyClosed) return
      this.markUnsecure()
      this.emit({ type: 'status', status: 'disconnected' })
      this.scheduleReconnect()
    })

    socket.addEventListener('error', () => {
      if (socket !== this.socket) return
      if (this.manuallyClosed) return
      this.emit({ type: 'status', status: 'error', message: 'Could not reach this room. Check your connection, then try again.' })
    })
  }

  /** hello first (the relay gates everything on it), then our exchange offer. */
  private async sendIntroduction(): Promise<void> {
    if (!this.keyPair || !this.ownPublicKey) {
      await this.keyGeneration
      if (this.manuallyClosed || !this.keyPair || !this.ownPublicKey) return
    }
    const socket = this.socket
    if (!socket) return
    // One introduction per socket: the open handler, the key-ready callback,
    // and a queued peer exchange can all ask at once, and a second hello
    // inside the relay's hello window is a (noisy) violation. Claim the
    // socket before the confirm await; release if it closes under us.
    if (this.introducedSocket === socket) return
    this.introducedSocket = socket
    // On re-opens the peer may already know us: attach a confirmation so both
    // sides converge without waiting another round trip.
    let confirm: string | undefined
    if (this.peerPublicKey && this.session) {
      try {
        confirm = await makeConfirm(this.session.confirmKey, this.ownPublicKey, this.peerPublicKey)
      } catch {
        confirm = undefined
      }
    }
    if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) {
      if (this.introducedSocket === socket) this.introducedSocket = null
      return
    }
    this.send({ type: 'hello', version: 1, device: this.device, resume: this.resumeToken })
    this.send({
      type: 'key-exchange',
      id: crypto.randomUUID(),
      publicKey: this.ownPublicKey,
      ...(confirm ? { confirm } : {}),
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
    if (message.publicKey === this.peerPublicKey) {
      const session = this.session
      if (!session) return
      // Same peer key: capture rather than bump exchangeSeq so an incoming
      // confirmation cannot cancel our own in-flight reply for this session.
      const seen = this.exchangeSeq
      // Re-announcement of the known key (the peer reconnected with the same
      // keypair): verify a confirmation if offered.
      if (message.confirm && !this.secure) {
        try {
          if (await verifyConfirm(session.confirmKey, this.ownPublicKey, message.publicKey, message.confirm)) {
            if (seen === this.exchangeSeq) this.markSecure()
          }
        } catch { /* fail closed: stay unsecure */ }
      }
      // The reconnecting side marked itself unsecure when its socket dropped
      // and needs our confirmation to recover. Answer introductions (never
      // replies, so the two sides cannot ping-pong).
      if (!message.reply && seen === this.exchangeSeq && !this.manuallyClosed) {
        await this.sendExchangeReply(session, message.publicKey, seen)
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
    this.session = session
    this.peerPublicKey = message.publicKey
    this.markUnsecure()
    // Answer with our own key plus proof we derived the same secret.
    if (!(await this.sendExchangeReply(session, message.publicKey, seen))) return
    if (message.confirm) {
      try {
        if (await verifyConfirm(session.confirmKey, this.ownPublicKey, message.publicKey, message.confirm)) {
          if (seen === this.exchangeSeq) this.markSecure()
        }
      } catch { /* fail closed */ }
    }
  }

  /** Send our key plus proof of the shared secret, flagged as a reply. */
  private async sendExchangeReply(session: SessionKeys, peerPublicKey: string, seen: number): Promise<boolean> {
    let confirm: string
    try {
      confirm = await makeConfirm(session.confirmKey, this.ownPublicKey, peerPublicKey)
    } catch {
      return false
    }
    if (seen !== this.exchangeSeq || this.manuallyClosed) return false
    this.send({
      type: 'key-exchange',
      id: crypto.randomUUID(),
      publicKey: this.ownPublicKey,
      confirm,
      reply: true,
      createdAt: Date.now(),
    })
    return true
  }

  private markSecure(): void {
    if (this.secure || !this.session) return
    this.secure = true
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
    const id = this.resendQueue.shift()
    if (id === undefined) return
    const item = this.outbox.get(id)
    if (
      item &&
      item.peerKey === this.peerPublicKey &&
      this.secure &&
      this.session &&
      this.socket?.readyState === WebSocket.OPEN
    ) {
      try {
        await this.sealAndSend(id, item.createdAt, item.payload, this.session)
      } catch { /* stays in the outbox for the next re-secure */ }
    }
    if (this.resendQueue.length > 0 && this.secure && this.resendTimer === undefined) {
      this.resendTimer = window.setTimeout(() => void this.resendNext(), RESEND_SPACING_MS)
    }
  }

  private clearResend(): void {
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
    this.peerPublicKey = null
    this.session = null
    this.prevSession = null
    this.secure = false
    this.confirmedPeerKey = null
    this.pendingIncoming.clear()
    this.exchangeSeq += 1
  }

  private async onMessage(raw: string): Promise<void> {
    try {
      const message: unknown = JSON.parse(raw)
      if (!isServerMessage(message)) {
        this.emit({ type: 'status', status: 'error', message: 'The room sent an unreadable message.' })
        return
      }
      if (message.type === 'hello' || message.type === 'peer-joined') {
        // >= 2, not === 2: a transient third socket (stale duplicate during
        // reconnect overlap, a socket that has not said hello yet) must not
        // drop a live pair to "waiting" — nothing later would correct it.
        if (message.peers >= 2) this.emit({ type: 'status', status: 'connected' })
        else {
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
          // The peer is gone: nothing more may arrive under its old session.
          this.prevSession = null
          this.markUnsecure()
          this.emit({ type: 'status', status: 'waiting' })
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
        // A definitive rejection (another live socket owns this device) should
        // not be retried forever: the server keeps a cooldown anyway, and a
        // loser that keeps reconnecting would keep re-replacing the winner.
        // The room-creation limit is the same: retrying cannot help until the
        // network's budget refills, and each retry would just be refused again.
        if (message.code === 'device_in_use' || message.code === 'room_limit') this.stopRetrying()
        // A throttled item never reached the peer; retry what is unacknowledged.
        if (message.code === 'rate_limited' && this.secure && this.resendTimer === undefined) this.queueResend()
      }
      if (message.type === 'clear-history') {
        // Only a peer holding the session key — and whose match code this
        // user confirmed — can clear our history: the relay, a third party
        // with the room code, or an unverified peer cannot forge or replay it.
        const opened = await this.openSealed(message.sealed, 'clear-history')
        if (!opened || !opened.trusted) return
        const control: unknown = JSON.parse(opened.plaintext)
        if (!control || typeof control !== 'object') return
        const { type, id } = control as { type?: unknown; id?: unknown }
        if (type !== 'clear-history' || !isValidId(id) || this.seenClears.has(id)) return
        rememberSeen(this.seenClears, id)
        this.emit({ type: 'cleared' })
        return
      }
      if (message.type === 'clipboard-item') {
        // isServerMessage already bounds these; keep the check as defense in
        // depth for callers that construct server events directly.
        if (!message.id || message.sealed.length > MAX_SEALED_LENGTH) return
        if (this.seenClipboardIds.has(message.id)) {
          this.send({ type: 'ack', id: message.id })
          return
        }
        const opened = await this.openSealed(message.sealed, 'clipboard-item')
        if (opened === null) return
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
        const createdAt = isValidTimestamp(inner.createdAt) ? inner.createdAt : message.createdAt
        if (this.seenClipboardIds.has(id)) {
          this.send({ type: 'ack', id })
          return
        }
        if (typeof inner.text !== 'string') return
        const image = typeof inner.image === 'string' ? inner.image : undefined
        const kind = inner.kind === 'image' ? 'image' : inner.kind === 'text' ? 'text' : undefined
        const item: IncomingItem = { text: inner.text, ...(image ? { image } : {}), ...(kind ? { kind } : {}), id, createdAt }
        if (!opened.trusted) {
          // Decryptable, but this user has not confirmed the match code: hold
          // it until they do, so an unverified peer cannot write history,
          // toasts, or the clipboard.
          this.pendingIncoming.delete(id)
          this.pendingIncoming.set(id, { item, peerKey: opened.peerKey })
          if (this.pendingIncoming.size > MAX_PENDING_INCOMING) this.pendingIncoming.delete(this.pendingIncoming.keys().next().value!)
          return
        }
        this.deliverItem(item)
      }
      if (message.type === 'ack') {
        this.outbox.delete(message.id)
        this.emit({ type: 'delivered', id: message.id })
      }
      this.emit({ type: 'server', message })
    } catch {
      this.emit({ type: 'status', status: 'error', message: 'The room sent unreadable data.' })
    }
  }

  private deliverItem(item: IncomingItem): void {
    rememberSeen(this.seenClipboardIds, item.id)
    this.emit({ type: 'decrypted', payload: item })
    // Acknowledge the authenticated id so the sender can clear its outbox.
    this.send({ type: 'ack', id: item.id })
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
        return { plaintext, trusted: current && this.confirmedPeerKey === peerKey, peerKey }
      }
    }
    const prev = this.prevSession
    if (prev && Date.now() < prev.expiresAt) {
      const plaintext = await open(prev.keys.receiveKey, sealed, kind)
      if (plaintext !== null) return { plaintext, trusted: true, peerKey: prev.peerKey }
    }
    return null
  }

  send(message: ClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message))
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
    await this.sealAndSend(id, createdAt, payload, session)
    // Our own ids are never accepted back from the relay as incoming items.
    rememberSeen(this.seenClipboardIds, id)
    // Held until the peer acks, so a drop mid-flight doesn't lose the item.
    // Save the key it was sealed for: a later, different peer must never
    // receive this content through the automatic resend path.
    this.outbox.set(id, { createdAt, payload, peerKey })
    if (this.outbox.size > MAX_OUTBOX) this.outbox.delete(this.outbox.keys().next().value!)
  }

  private async sealAndSend(
    id: string,
    createdAt: number,
    payload: ClipboardPayload,
    session: SessionKeys | null = this.session,
  ): Promise<void> {
    if (!session) throw new Error('Setting up the secure channel — try again in a moment.')
    const sealedPayload = await seal(session.sendKey, JSON.stringify({ ...payload, id, createdAt }), 'clipboard-item')
    if (sealedPayload.length > MAX_SEALED_LENGTH) {
      throw new Error('This item is too large to share in one piece.')
    }
    this.send({ type: 'clipboard-item', id, sealed: sealedPayload, createdAt })
  }

  /** Ask the peer to clear its history. Sealed so only the paired device can
   * send it; returns false when there is no secure channel to send over. */
  async sendClearHistory(): Promise<boolean> {
    const session = this.session
    if (!this.secure || !session || !this.peerPublicKey || this.confirmedPeerKey !== this.peerPublicKey) return false
    if (this.socket?.readyState !== WebSocket.OPEN) return false
    const id = crypto.randomUUID()
    rememberSeen(this.seenClears, id)
    const sealed = await seal(session.sendKey, JSON.stringify({ type: 'clear-history', id, createdAt: Date.now() }), 'clear-history')
    this.send({ type: 'clear-history', sealed })
    return true
  }

  close(): void {
    this.manuallyClosed = true
    this.clearPing()
    this.clearReconnect()
    this.clearConnectTimer()
    this.clearResend()
    this.outbox.clear()
    this.resetCrypto()
    this.socket?.close()
    this.socket = null
    // Drop subscribers so an in-flight decrypt from this room cannot mutate
    // the UI after the user has moved to another room.
    this.listeners.clear()
  }

  private scheduleReconnect(message = 'Connection lost. Reconnecting…'): void {
    if (this.manuallyClosed || this.reconnectTimer !== undefined) return
    // Exponential backoff with a cap, reconnecting indefinitely: clipboard
    // rooms are short-lived and the user may just have walked through a
    // tunnel. device_in_use stops retries via stopRetrying(); leaving the room
    // stops them via close().
    const delay = Math.min(BASE_RECONNECT_DELAY_MS * 2 ** Math.min(this.reconnectAttempts, 4), MAX_RECONNECT_DELAY_MS)
    this.reconnectAttempts += 1
    this.emit({ type: 'status', status: 'error', message })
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
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== undefined) window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== undefined) window.clearTimeout(this.connectTimer)
    this.connectTimer = undefined
  }

  private clearPing(): void {
    if (this.pingTimer !== undefined) window.clearInterval(this.pingTimer)
    this.pingTimer = undefined
  }

  private emit(event: RoomClientEvent): void {
    this.listeners.forEach((listener) => listener(event))
  }
}

export function parseInvite(input: string): string | null {
  const text = input.trim()
  try {
    const url = new URL(text)
    const fromQuery = url.searchParams.get('join')?.trim().toUpperCase()
    if (fromQuery) return /^[A-Z0-9]{8}$/.test(fromQuery) ? fromQuery : null
    // Current invites carry the code in the fragment (#join=CODE).
    const fromHash = /(?:^|[#&])join=([A-Za-z0-9]{8})(?:$|&)/.exec(url.hash)
    return fromHash ? fromHash[1].toUpperCase() : null
  } catch {
    const code = text.toUpperCase().replace(/[^A-Z0-9]/g, '')
    return /^[A-Z0-9]{8}$/.test(code) ? code : null
  }
}
