import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrivalNotice } from './components/ArrivalNotice'
import { ClipboardComposer } from './components/ClipboardComposer'
import { ClipboardHistory } from './components/ClipboardHistory'
import { ConnectionStatus } from './components/ConnectionStatus'
import { ModeChooser } from './components/ModeChooser'
import { ArrowLeftIcon, CheckIcon, LockIcon, MoonIcon, SunIcon } from './components/icons'
import { createEntry, loadHistory, saveEntry, clearHistory, deleteEntry } from './lib/historyStore'
import { preferredDevice } from './lib/device'
import { copyEntry } from './lib/clipboard'
import { imageFitsReceiveBudget } from './lib/image'
import { RoomClient, parseInvite } from './lib/roomClient'
import { newId } from './lib/ids'
import type { ClipboardEntry, DeviceKind, RoomStatus } from './types'
import { createRoomCode, isSafeImageDataUrl } from './types'

// Heavy pairing screens are code-split: desktops never download the jsQR
// scanner, phones never download the QR encoder.
const HostPairing = lazy(() => import('./components/HostPairing').then((m) => ({ default: m.HostPairing })))
const JoinScanner = lazy(() => import('./components/JoinScanner').then((m) => ({ default: m.JoinScanner })))

const AUTO_COPY_KEY = 'airtext-auto-copy'
// v2: bumped to invalidate every saved room across devices (global session
// reset) and to prevent stale sessions from resurrecting old rooms.
const ROOM_KEY = 'airtext-room-v2'
const THEME_KEY = 'airtext-theme'
const RESUME_KEY_PREFIX = 'airtext-resume:'

// Rooms close themselves after 30 minutes of inactivity on the server, so a
// saved room older than that can never be rejoined — ignore it.
const ROOM_MAX_AGE_MS = 35 * 60 * 1000

// The static document.title, set in index.html and restored whenever no room
// state is on screen.
const BASE_TITLE = 'airtext · clipboard between screens'

interface SavedRoom {
  code: string
  device: DeviceKind
  ts: number
  /** True only once a peer has actually been present in this room. Without
   * this, a host refreshing while alone would skip the QR pairing screen. */
  paired: boolean
}

function loadSavedRoom(): SavedRoom | null {
  try {
    const raw = localStorage.getItem(ROOM_KEY)
    if (!raw) return null
    const saved = JSON.parse(raw) as SavedRoom
    const code = typeof saved.code === 'string' ? saved.code.toUpperCase().replace(/[^A-Z0-9]/g, '') : ''
    // A missing/non-numeric ts made the expiry comparison NaN (never
    // expires); an implausible code stranded the pairing screen on a dead
    // Retry. Validate the whole shape or discard. A modestly future ts is
    // a skewed clock at save time, not corruption: clamp it to now so the
    // session stays recoverable instead of being silently discarded.
    if (!/^[A-Z0-9]{8}$/.test(code) || (saved.device !== 'desktop' && saved.device !== 'phone')) return null
    if (typeof saved.ts !== 'number' || !Number.isFinite(saved.ts)) return null
    const now = Date.now()
    const ts = saved.ts > now ? (saved.ts - now > 24 * 60 * 60 * 1000 ? null : now) : saved.ts
    if (ts === null) return null
    if (now - ts > ROOM_MAX_AGE_MS) {
      localStorage.removeItem(ROOM_KEY)
      return null
    }
    return { code, device: saved.device, ts, paired: saved.paired === true }
  } catch {
    return null
  }
}

function saveRoom(code: string, device: DeviceKind, paired = false): void {
  let wasPaired = paired
  if (!wasPaired) {
    // Reconnecting/saving the same saved room must not erase the fact that a
    // peer was already present earlier. Corrupt JSON must not block saving.
    try {
      const previous = JSON.parse(localStorage.getItem(ROOM_KEY) ?? 'null') as Partial<SavedRoom> | null
      if (previous && previous.code === code && previous.device === device && previous.paired === true) wasPaired = true
    } catch { /* corrupt/blocked storage: start fresh below */ }
  }
  try {
    localStorage.setItem(ROOM_KEY, JSON.stringify({ code, device, ts: Date.now(), paired: wasPaired } satisfies SavedRoom))
  } catch { /* private mode */ }
}

// Per-tab resume token (sessionStorage survives reloads, not new tabs): a
// reloaded tab may take over its own lingering socket, a second tab may not.
function resumeTokenFor(code: string, device: DeviceKind): string {
  const key = `${RESUME_KEY_PREFIX}${code}:${device}`
  try {
    const existing = sessionStorage.getItem(key)
    if (existing) return existing
    const fresh = newId()
    sessionStorage.setItem(key, fresh)
    return fresh
  } catch {
    return newId()
  }
}

function clearSavedRoom(): void {
  localStorage.removeItem(ROOM_KEY)
}

// Invites arrive as ?join=CODE (QR links). Reuse parseInvite so the URL path
// normalizes exactly like scanned/manual codes (trim, grouping, hash form).
function inviteFromLocation(): string {
  return parseInvite(window.location.href) ?? ''
}

// Titles name the state, not just the product: browser tabs, history, and the
// PWA task switcher can tell pairing from connected from left. The room code
// never appears — it is a bearer token, not a label.
function documentTitle(showWorkspace: boolean, device: DeviceKind | null, status: RoomStatus): string {
  const failed = status === 'error' || status === 'disconnected'
  if (showWorkspace) {
    if (status === 'connected') return 'Connected · airtext'
    return failed ? 'Connection issue · airtext' : 'Reconnecting · airtext'
  }
  if (device === 'desktop') return failed ? 'Connection issue · airtext' : 'Waiting for your phone · airtext'
  if (device === 'phone') return status === 'connecting' || status === 'waiting' ? 'Waiting for the computer · airtext' : 'Join a room · airtext'
  return BASE_TITLE
}

/** Scroll to and focus a history row; false when the row is not in the DOM yet. */
function revealHistoryRow(id: string): boolean {
  const element = document.getElementById(`history-${id}`)
  if (!element) return false
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  element.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' })
  element.focus({ preventScroll: true })
  return true
}

/** A failed lazy pairing-screen chunk (stale tab after a deploy, offline
 * first visit) throws through Suspense — without a boundary it blanks the
 * whole app. Offer reload / start-over instead. Keyed by device in App so
 * choosing the other path remounts it fresh. */
class PairingBoundary extends Component<{ children: ReactNode; onReset: () => void }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  render(): ReactNode {
    if (!this.state.failed) return this.props.children
    return (
      <div className="screen" role="alert">
        <h1>The pairing screen could not load</h1>
        <p className="lede">This usually fixes itself with a reload — the app may have updated while this tab was open.</p>
        <div className="option-list" style={{ padding: 16, display: 'grid', gap: 12 }}>
          <button className="primary-button" type="button" onClick={() => window.location.reload()}>Reload airtext</button>
          <button className="secondary-button" type="button" onClick={this.props.onReset}>Start over</button>
        </div>
      </div>
    )
  }
}

function App() {
  const preferred = useMemo(() => preferredDevice(), [])
  // State, not a memo: once consumed or after Leave, the invite must not
  // auto-join the same room again when the user picks "Use this phone".
  const [initialInvite, setInitialInvite] = useState(() => inviteFromLocation())
  const savedRoom = useMemo(() => loadSavedRoom(), [])
  const [device, setDevice] = useState<DeviceKind | null>(initialInvite ? 'phone' : savedRoom?.device ?? null)
  const [hostCode, setHostCode] = useState(() => (savedRoom?.device === 'desktop' ? savedRoom.code : ''))
  const [roomCode, setRoomCode] = useState('')
  const [status, setStatus] = useState<RoomStatus>('idle')
  const [statusMessage, setStatusMessage] = useState('')
  // Per-item relay feedback (throttled, too large) shown in the composer.
  const [notice, setNotice] = useState('')
  const [history, setHistory] = useState<ClipboardEntry[]>([])
  // True only after this session emptied the trail on purpose, so the empty
  // state can say "cleared" instead of "nothing ever happened here".
  const [historyCleared, setHistoryCleared] = useState(false)
  const [client, setClient] = useState<RoomClient | null>(null)
  const [secure, setSecure] = useState(false)
  const [matchCode, setMatchCode] = useState('')
  // The match code the user explicitly vouched for. A new peer (or a rekey)
  // produces a different code, which locks sharing until it is confirmed.
  const [confirmedMatchCode, setConfirmedMatchCode] = useState('')
  const [autoCopy, setAutoCopy] = useState(() => { try { return localStorage.getItem(AUTO_COPY_KEY) === '1' } catch { return false } })
  const [deliveredIds, setDeliveredIds] = useState<Set<string>>(new Set())
  const [dark, setDark] = useState(() => { try { return localStorage.getItem(THEME_KEY) === 'dark' } catch { return false } })
  // Arrival feedback: the just-received item behind the toast. The toast is the
  // live region, so screen readers announce it once; vibration and the title
  // flash cover the phone-in-pocket and background-tab cases.
  const [lastArrival, setLastArrival] = useState<ClipboardEntry | null>(null)
  const [arrivalCopied, setArrivalCopied] = useState(false)
  // Shares that landed while the tab was hidden. The title names the count,
  // never the content: tab history is shoulder-surfable.
  const [unread, setUnread] = useState(0)
  const [tabHidden, setTabHidden] = useState(() => (typeof document !== 'undefined' ? document.hidden : false))
  const [historyQuery, setHistoryQuery] = useState('')
  const [boundaryNonce, setBoundaryNonce] = useState(0)
  const arrivalTimerRef = useRef<number | undefined>(undefined)
  const arrivalCopyTimerRef = useRef<number | undefined>(undefined)
  const arrivalCopySeqRef = useRef(0)
  /** True while the user is interacting with the toast (hover/focus): its
   * auto-dismiss must not fire mid-tab-through. */
  const arrivalHoldRef = useRef(false)
  // The room code in which the other device has actually been present. Scoped
  // to the code so a fresh join cannot inherit another room's connected state;
  // a saved room (reload) is trusted to keep its workspace during reconnect,
  // while a brand-new join waits on the join screen where a wrong code is
  // visible and reversible.
  const [peerRoom, setPeerRoom] = useState(() => (savedRoom && savedRoom.paired && !initialInvite ? savedRoom.code : ''))
  const clientRef = useRef<RoomClient | null>(null)
  // A toast "View" tapped before the async history save lands: remember the
  // row to reveal as soon as history updates instead of racing a timeout.
  const pendingViewRef = useRef('')
  const workspaceHeadingRef = useRef<HTMLHeadingElement>(null)
  // Refs mirror state for the connect() idempotency check: without them the
  // callback closes over a stale render and rebuilds the socket on every
  // QR re-decode or double submit. Synced outside render (in effects or at the
  // event that changes them) per react-hooks/refs.
  const roomCodeRef = useRef(roomCode)
  const deviceRef = useRef(device)
  const autoCopyRef = useRef(autoCopy)
  const matchCodeRef = useRef(matchCode)
  const confirmedMatchCodeRef = useRef(confirmedMatchCode)
  useEffect(() => { roomCodeRef.current = roomCode }, [roomCode])
  useEffect(() => { deviceRef.current = device }, [device])
  useEffect(() => { autoCopyRef.current = autoCopy }, [autoCopy])

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    // Keep the mobile browser chrome in step with the canvas instead of
    // stranding a cream bar above a dark workspace.
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0e0f0e' : '#f5f5f3')
    try { localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light') } catch { /* private mode */ }
  }, [dark])

  useEffect(() => {
    if (!roomCode) return
    let cancelled = false
    loadHistory(roomCode).then((next) => {
      // An in-flight read for the previous room must not paint its history
      // into the new room's workspace.
      if (cancelled || roomCodeRef.current !== roomCode) return
      setHistory(next)
      setHistoryCleared(false)
    })
    return () => { cancelled = true }
  }, [roomCode])

  const armArrivalTimer = useCallback((entryId: string): void => {
    if (arrivalTimerRef.current !== undefined) window.clearTimeout(arrivalTimerRef.current)
    const fire = (): void => {
      // Never expire out from under a user who is interacting with the toast.
      if (arrivalHoldRef.current) {
        arrivalTimerRef.current = window.setTimeout(fire, 8000)
        return
      }
      setLastArrival((current) => (current?.id === entryId ? null : current))
    }
    arrivalTimerRef.current = window.setTimeout(fire, 8000)
  }, [])

  function dismissArrivalState(): void {
    if (arrivalTimerRef.current !== undefined) window.clearTimeout(arrivalTimerRef.current)
    arrivalTimerRef.current = undefined
    if (arrivalCopyTimerRef.current !== undefined) window.clearTimeout(arrivalCopyTimerRef.current)
    arrivalCopyTimerRef.current = undefined
    arrivalCopySeqRef.current += 1
    // Unhook interaction state with the toast: a stale hold would reschedule
    // every future arrival's timer forever.
    arrivalHoldRef.current = false
    pendingViewRef.current = ''
    setLastArrival(null)
    setArrivalCopied(false)
    setUnread(0)
  }

  /** True while keyboard focus sits inside the arrival toast. */
  function focusIsInToast(): boolean {
    const active = document.activeElement
    return active instanceof HTMLElement && active.closest('.arrival-toast') !== null
  }

  function holdArrival(): void {
    arrivalHoldRef.current = true
    if (arrivalTimerRef.current !== undefined) window.clearTimeout(arrivalTimerRef.current)
    arrivalTimerRef.current = undefined
  }

  function releaseArrival(): void {
    arrivalHoldRef.current = false
    if (lastArrival) armArrivalTimer(lastArrival.id)
  }

  const connect = useCallback((code: string, nextDevice: DeviceKind): void => {
    const parsed = parseInvite(code)
    if (!parsed) {
      setStatus('error')
      setStatusMessage('That code is not 8 letters and numbers — check it and try again, or scan the QR code on the computer.')
      return
    }
    // Joining the same room twice (QR re-decodes fire several times per second
    // until the scanner stops, and the manual form can be re-submitted) must
    // not tear down and rebuild the socket; that churn makes both peers flip
    // between "waiting" and "connected" on every attempt.
    if (clientRef.current && roomCodeRef.current === parsed && deviceRef.current === nextDevice && clientRef.current.isOpen()) return
    clientRef.current?.close()
    setSecure(false)
    setMatchCode('')
    setConfirmedMatchCode('')
    // Keep the refs in step immediately: the new socket can deliver a message
    // before React commits the state updates, and auto-copy must not inherit
    // the previous room's confirmation in that window.
    matchCodeRef.current = ''
    confirmedMatchCodeRef.current = ''
    setNotice('')
    setHistory([])
    setHistoryCleared(false)
    setDeliveredIds(new Set())
    // A new room never inherits the previous room's arrival toast or unread.
    if (arrivalTimerRef.current !== undefined) window.clearTimeout(arrivalTimerRef.current)
    arrivalTimerRef.current = undefined
    pendingViewRef.current = ''
    setLastArrival(null)
    setArrivalCopied(false)
    setUnread(0)
    arrivalHoldRef.current = false
    setHistoryQuery('')
    const nextClient = new RoomClient(parsed, nextDevice, undefined, resumeTokenFor(parsed, nextDevice))
    clientRef.current = nextClient
    nextClient.subscribe((event) => {
      if (event.type === 'status') {
        setStatus(event.status)
        setStatusMessage(event.message ?? '')
        if (event.status === 'connected') {
          setPeerRoom(parsed)
          setNotice('')
          saveRoom(parsed, nextDevice, true)
        }
      } else if (event.type === 'notice') {
        setNotice(event.message)
      } else if (event.type === 'decrypted') {
        const payload = event.payload
        if (!payload || typeof payload.text !== 'string') return
        const image = payload.kind === 'image' && isSafeImageDataUrl(payload.image) && imageFitsReceiveBudget(payload.image)
          ? payload.image
          : undefined
        if (payload.kind === 'image' && !image && !payload.text) return
        const entry: ClipboardEntry = {
          id: typeof payload.id === 'string' ? payload.id : newId(),
          text: payload.text,
          createdAt: typeof payload.createdAt === 'number' ? payload.createdAt : Date.now(),
          source: 'other device',
          kind: image ? 'image' : 'text',
          image,
        }
        saveEntry(entry, parsed).then((next) => {
          if (roomCodeRef.current !== parsed) return
          setHistory(next)
          setHistoryCleared(false)
        })
        // The toast is the announcement: one visible + screen-reader signal per
        // arrival, auto-dismissed so a burst does not stack. The title counts
        // while hidden; vibration covers the phone-in-pocket case.
        setLastArrival(entry)
        setArrivalCopied(false)
        // Invalidate any copy still in flight for the previous toast.
        arrivalCopySeqRef.current += 1
        if (arrivalCopyTimerRef.current !== undefined) window.clearTimeout(arrivalCopyTimerRef.current)
        armArrivalTimer(entry.id)
        // Activity keeps a saved room rejoinsble past the client-side expiry.
        saveRoom(parsed, nextDevice, true)
        try {
          const withVibrate = navigator as Navigator & { vibrate?: (pattern: number) => boolean }
          withVibrate.vibrate?.(15)
        } catch { /* haptics are best-effort */ }
        if (document.hidden) setUnread((count) => count + 1)
        // Never push a received item into the OS clipboard until this user has
        // confirmed the peer's match code; otherwise an unverified peer could
        // write to the clipboard before the pairing check.
        if (
          autoCopyRef.current &&
          roomCodeRef.current === parsed &&
          matchCodeRef.current !== '' &&
          confirmedMatchCodeRef.current === matchCodeRef.current
        ) {
          void copyEntry(entry).then((result) => {
            // Auto-copy often fails silently in background tabs (no focus /
            // activation): surface the reason instead of pretending it worked.
            if (!result.ok && roomCodeRef.current === parsed) setNotice(result.message)
          })
        }
      } else if (event.type === 'delivered') {
        setDeliveredIds((prev) => new Set(prev).add(event.id))
      } else if (event.type === 'secure') {
        setSecure(true)
        setMatchCode(event.fingerprint)
        matchCodeRef.current = event.fingerprint
        // A different fingerprint is a different peer: no inherited trust.
        // The same fingerprint re-securing keeps its confirmation.
        if (confirmedMatchCodeRef.current && confirmedMatchCodeRef.current !== event.fingerprint) {
          confirmedMatchCodeRef.current = ''
          setConfirmedMatchCode('')
        }
        saveRoom(parsed, nextDevice, true)
      } else if (event.type === 'unsecure') {
        setSecure(false)
        // Keep the displayed code for continuity, but block auto-copy while the
        // channel is not currently proven.
        matchCodeRef.current = ''
      } else if (event.type === 'cleared') {
        const hadToastFocus = focusIsInToast()
        dismissArrivalState()
        clearHistory(parsed).then((next) => {
          if (roomCodeRef.current !== parsed) return
          setHistory(next)
          setHistoryCleared(true)
        })
        if (hadToastFocus) window.requestAnimationFrame(() => document.getElementById('history-title')?.focus())
      }
    })
    setClient(nextClient)
    setRoomCode(parsed)
    roomCodeRef.current = parsed
    setDevice(nextDevice)
    deviceRef.current = nextDevice
    saveRoom(parsed, nextDevice)
    nextClient.connect()
    if (window.location.search || window.location.hash) window.history.replaceState({}, '', window.location.pathname)
  }, [armArrivalTimer])

  // Rejoin a saved room after a reload: opening the socket is external sync,
  // so a setState-in-effect here is intentional.
  useEffect(() => {
    if (savedRoom && !initialInvite) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      connect(savedRoom.code, savedRoom.device)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => () => clientRef.current?.close(), [])

  // Background-tab arrivals accumulate into the title; returning clears them.
  useEffect(() => {
    function onVisibility(): void {
      setTabHidden(document.hidden)
      if (!document.hidden) setUnread(0)
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  // The arrival toast auto-dismisses; clear its timer with the room.
  useEffect(() => () => {
    if (arrivalTimerRef.current !== undefined) window.clearTimeout(arrivalTimerRef.current)
  }, [])

  // Reveal a toast "View" target as soon as it actually exists in history
  // (its async save may land after the tap).
  useEffect(() => {
    const id = pendingViewRef.current
    if (!id) return
    if (revealHistoryRow(id)) pendingViewRef.current = ''
  }, [history, historyQuery])

  // Back/forward cache restore: the WebSocket and its reconnect timer may be
  // frozen/dead. Reconnect right away and re-sync visibility state instead of
  // waiting out the stale page.
  useEffect(() => {
    function onPageShow(event: PageTransitionEvent): void {
      setTabHidden(document.hidden)
      if (!document.hidden) setUnread(0)
      if (event.persisted && clientRef.current) clientRef.current.retry()
    }
    window.addEventListener('pageshow', onPageShow)
    return () => window.removeEventListener('pageshow', onPageShow)
  }, [])

  function toggleAutoCopy(): void {
    const next = !autoCopy
    autoCopyRef.current = next
    setAutoCopy(next)
    try { localStorage.setItem(AUTO_COPY_KEY, next ? '1' : '0') } catch { /* private mode */ }
  }

  function reset(options: { wipeHistory?: boolean } = {}): void {
    // Do not leave the room's bearer code (inside its resume token key) in
    // sessionStorage after the user explicitly leaves.
    try {
      if (roomCodeRef.current && deviceRef.current) {
        sessionStorage.removeItem(`${RESUME_KEY_PREFIX}${roomCodeRef.current}:${deviceRef.current}`)
      }
    } catch { /* storage unavailable */ }
    clientRef.current?.close()
    clientRef.current = null
    setClient(null)
    setRoomCode('')
    roomCodeRef.current = ''
    setHostCode('')
    setDevice(null)
    deviceRef.current = null
    setStatus('idle')
    setStatusMessage('')
    setNotice('')
    setHistory([])
    setHistoryCleared(false)
    setDeliveredIds(new Set())
    setSecure(false)
    setMatchCode('')
    setConfirmedMatchCode('')
    matchCodeRef.current = ''
    confirmedMatchCodeRef.current = ''
    setPeerRoom('')
    setInitialInvite('')
    if (arrivalTimerRef.current !== undefined) window.clearTimeout(arrivalTimerRef.current)
    arrivalTimerRef.current = undefined
    if (arrivalCopyTimerRef.current !== undefined) window.clearTimeout(arrivalCopyTimerRef.current)
    arrivalCopyTimerRef.current = undefined
    arrivalCopySeqRef.current += 1
    arrivalHoldRef.current = false
    setLastArrival(null)
    setArrivalCopied(false)
    setUnread(0)
    setHistoryQuery('')
    setBoundaryNonce((nonce) => nonce + 1)
    clearSavedRoom()
    if (options.wipeHistory) {
      // Explicitly leaving the workspace is the documented way to hand a
      // device over safely: wipe this browser's local history for every room
      // (including hidden older rooms). Pairing-screen navigation must not
      // destroy unrelated history.
      void clearHistory().catch(() => undefined)
    }
    if (window.location.search || window.location.hash) window.history.replaceState({}, '', window.location.pathname)
  }

  function retry(): void {
    if (clientRef.current) {
      clientRef.current.retry()
      return
    }
    // No client (e.g. a saved room that failed validation at load): rebuild
    // from storage instead of a dead button.
    const saved = loadSavedRoom()
    if (saved) connect(saved.code, saved.device)
  }

  function startHosting(): void {
    setDevice('desktop')
    setStatus('idle')
    // Generate the code here (not inside HostPairing, which can remount when
    // the status flips between pairing and workspace). A stable code keeps the
    // phone on the same room and lets connect() below stay idempotent.
    const code = hostCode || createRoomCode()
    setHostCode(code)
    connect(code, 'desktop')
  }

  async function share(text: string, image?: string): Promise<void> {
    const activeClient = clientRef.current
    if (!activeClient || status !== 'connected') throw new Error('Not connected yet. Keep this tab open while the room reconnects, then try again.')
    if (!secure) throw new Error('The secure channel is still getting ready — try again in a moment.')
    if (!matchCode || confirmedMatchCode !== matchCode) throw new Error('Compare the match code on both screens and confirm it before sharing.')
    setNotice('')
    const activeRoom = roomCodeRef.current
    const entry = createEntry(text, 'this device', image)
    // Send before persisting: sealing can still reject the item (too large
    // once sealed, channel changed under us), and a saved-but-unsent entry
    // is indistinguishable from a delivered one in history.
    await activeClient.sendClipboardItem(entry.id, entry.createdAt, { text: entry.text, image: entry.image, kind: entry.kind })
    // Guard BEFORE persisting: leaving/clearing while sealing must not
    // resurrect an unsent (or just-cleared) entry into local history.
    if (roomCodeRef.current !== activeRoom || clientRef.current !== activeClient) return
    const next = await saveEntry(entry, activeRoom)
    if (roomCodeRef.current !== activeRoom || clientRef.current !== activeClient) return
    setHistory(next)
    setHistoryCleared(false)
    if (deviceRef.current) saveRoom(activeRoom, deviceRef.current, true)
  }

  async function clearAllHistory(): Promise<void> {
    const activeRoom = roomCodeRef.current
    const next = await clearHistory(activeRoom)
    if (roomCodeRef.current !== activeRoom) return
    setHistory(next)
    setHistoryCleared(true)
    dismissArrivalState()
    // Only claim the peer was cleared when the sealed control actually went
    // out on a live secure channel.
    const sent = (await clientRef.current?.sendClearHistory()) ?? false
    if (roomCodeRef.current === activeRoom) {
      setNotice(sent ? '' : 'Cleared on this screen. The other screen could not be reached to clear its copy.')
    }
  }

  async function deleteHistoryItem(id: string): Promise<void> {
    const activeRoom = roomCodeRef.current
    const next = await deleteEntry(id, activeRoom)
    if (roomCodeRef.current !== activeRoom) return
    setHistory(next)
    if (next.length === 0) setHistoryCleared(true)
  }

  function themeButton(): React.JSX.Element {
    return <button className="theme-toggle" type="button" onClick={() => setDark((value) => !value)} aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'} title={dark ? 'Switch to light theme' : 'Switch to dark theme'}>{dark ? <SunIcon /> : <MoonIcon />}</button>
  }

  function confirmMatch(): void {
    const client = clientRef.current
    // The client rejects unless the session's current match code equals the
    // one the user compared; mirror that here instead of recording a
    // confirmation the client did not make (e.g. a rekey raced the click).
    if (!client?.isSecure() || !matchCode) return
    // Record BEFORE the client releases held items: its confirmMatch fires
    // the decrypted handler synchronously, and auto-copy must already see
    // this confirmation. Revert if the client refused (stale code).
    const previous = confirmedMatchCodeRef.current
    confirmedMatchCodeRef.current = matchCode
    setConfirmedMatchCode(matchCode)
    if (!client.confirmMatch(matchCode)) {
      confirmedMatchCodeRef.current = previous
      setConfirmedMatchCode(previous)
    }
  }

  function dismissArrival(): void {
    const hadToastFocus = focusIsInToast()
    dismissArrivalState()
    if (hadToastFocus) window.requestAnimationFrame(() => document.getElementById('history-title')?.focus())
  }

  async function copyArrival(): Promise<void> {
    if (!lastArrival) return
    const entry = lastArrival
    const seq = ++arrivalCopySeqRef.current
    const result = await copyEntry(entry)
    // A newer arrival may have replaced the toast while copying.
    if (seq !== arrivalCopySeqRef.current) return
    if (result.ok) {
      setArrivalCopied(true)
      if (arrivalCopyTimerRef.current !== undefined) window.clearTimeout(arrivalCopyTimerRef.current)
      arrivalCopyTimerRef.current = window.setTimeout(() => {
        if (seq === arrivalCopySeqRef.current) setArrivalCopied(false)
      }, 1600)
    } else {
      setNotice(result.message)
    }
  }

  function viewArrival(): void {
    if (!lastArrival) return
    setUnread(0)
    const id = lastArrival.id
    if (revealHistoryRow(id)) {
      pendingViewRef.current = ''
      return
    }
    // The row may be filtered by an active search or still be saving (async
    // IndexedDB write): clear the query and let the effect above land as soon
    // as history contains the row.
    pendingViewRef.current = id
    setHistoryQuery('')
    if (!document.querySelector('.history-search')) document.getElementById('history-title')?.focus()
  }

  function workspace(): React.JSX.Element {
    const matchConfirmed = secure && matchCode !== '' && confirmedMatchCode === matchCode
    // Sharing is unlocked only after both people compared the code and this
    // side explicitly confirmed it. A new peer produces a new code, so a
    // silently substituted device cannot inherit the old confirmation.
    const canShare = status === 'connected' && matchConfirmed
    const peerHere = status === 'connected'
    const peerName = device === 'desktop' ? 'Phone' : 'Computer'
    const peerLine = peerHere ? (secure ? `${peerName} connected` : 'Setting up secure channel…') : `${peerName} not in the room`
    return (
      <main className="workspace-shell">
        <header className="topbar">
          <span className="wordmark">airtext<span aria-hidden="true">·</span></span>
          <div className="topbar-actions">
            {/* No onReset: Leave beside it already does that, and the duplicate overflowed phone widths. */}
            <ConnectionStatus status={status} device={device ?? 'desktop'} onRetry={retry} />
            {themeButton()}
            <button className="secondary-button" type="button" onClick={() => reset({ wipeHistory: true })}>Leave</button>
          </div>
        </header>
        <div className="room-bar">
          <div>
            <h1 ref={workspaceHeadingRef} tabIndex={-1}>Clipboard, in sync.</h1>
            <p className="room-meta">
              <span>Room <code>{roomCode.slice(0, 4)} {roomCode.slice(4)}</code></span>
              <span className="sep" aria-hidden="true">·</span>
              <span>{peerLine}</span>
              {matchConfirmed ? <><span className="sep" aria-hidden="true">·</span><span className="is-verified" title={`Match code ${matchCode}`}><CheckIcon size={12} /> Verified</span></> : null}
            </p>
          </div>
          <label className="switch"><input type="checkbox" checked={autoCopy} onChange={toggleAutoCopy} /><span>Auto-copy incoming</span></label>
        </div>
        {status === 'error' || status === 'disconnected' ? (
          <p className="join-hint" role="alert">
            {statusMessage || 'This connection can\u2019t recover on its own.'} Your draft below is kept while you decide.
            <button className="text-button" type="button" onClick={() => reset({ wipeHistory: true })}>Start over with a new room</button>
          </p>
        ) : status === 'reconnecting' ? (
          <p className="join-hint" role="status">
            {statusMessage || 'Connection lost. Reconnecting\u2026'} Your draft below is kept.
          </p>
        ) : null}
        {matchCode && !matchConfirmed ? (
          <section className="verify-card" aria-labelledby="verify-title">
            <div>
              <h2 id="verify-title">Check the match code</h2>
              <p>{secure ? 'Same code on the other screen? Confirm it to unlock sharing.' : 'Compare this with the other screen once it reconnects. They should match.'}</p>
            </div>
            {secure ? <button className="primary-button" type="button" onClick={confirmMatch}><CheckIcon /> Codes match</button> : null}
            <code className="match-code">{matchCode}</code>
          </section>
        ) : null}
        <ClipboardComposer onShare={share} canShare={canShare} notice={notice} blockedMessage={secure && matchCode && !matchConfirmed ? 'Confirm the match code above to enable sharing.' : status === 'reconnecting' ? 'Reconnecting\u2026 your draft is kept.' : undefined} />
        <ClipboardHistory entries={history} cleared={historyCleared} onClear={clearAllHistory} onDelete={deleteHistoryItem} deliveredIds={deliveredIds} highlightId={lastArrival?.id ?? ''} query={historyQuery} onQueryChange={setHistoryQuery} />
        <footer className="workspace-footer"><LockIcon size={14} /><p><strong>Private by default.</strong> Each visit makes fresh encryption keys, and your history lives only in this browser. Rooms close 30 minutes after both devices leave.</p></footer>
        {lastArrival ? (
          <ArrivalNotice
            entry={lastArrival}
            peerName={peerName}
            copied={arrivalCopied}
            autoCopy={autoCopy}
            onCopy={() => void copyArrival()}
            onView={viewArrival}
            onDismiss={dismissArrival}
            onEnableAutoCopy={toggleAutoCopy}
            onHold={holdArrival}
            onRelease={releaseArrival}
          />
        ) : null}
      </main>
    )
  }

  // Both devices show the QR pairing screen until a peer has actually been
  // present (peerRoom), then stay on the workspace during reconnect attempts
  // instead of losing the room — and, on desktop, the unsent composer draft
  // with it. A fresh join/host still waits on the pairing screen where a
  // wrong code is visible and reversible.
  const showWorkspace = status === 'connected' || (peerRoom === roomCode && client !== null && status !== 'idle' && roomCode !== '')

  // Tabs, history entries, and the PWA task switcher follow the room state.
  // While hidden, the title counts unseen arrivals (never their content).
  useEffect(() => {
    if (tabHidden && unread > 0 && showWorkspace) {
      document.title = unread === 1 ? 'New share · airtext' : `${unread} new shares · airtext`
    } else {
      document.title = documentTitle(showWorkspace, device, status)
    }
  }, [showWorkspace, device, status, unread, tabHidden])

  // Arriving in the workspace is a view change: focus its heading so screen
  // readers announce the new screen instead of silently dropping to <body>.
  const wasWorkspaceRef = useRef(false)
  useEffect(() => {
    if (showWorkspace && !wasWorkspaceRef.current) workspaceHeadingRef.current?.focus()
    wasWorkspaceRef.current = showWorkspace
  }, [showWorkspace])

  if (showWorkspace) return workspace()
  // The wordmark is not a control: it used to be an <a> that silently reset the
  // room. Leaving is explicit (back button / Leave room), so the brand stays
  // inert instead of hiding a destructive action behind a navigation affordance.
  return (
    <main className="app-shell">
      <header className="app-header">
        <span className="wordmark">airtext<span aria-hidden="true">·</span></span>
        <div className="app-header-actions">{themeButton()}</div>
      </header>
      <PairingBoundary key={`${device ?? 'chooser'}-${boundaryNonce}`} onReset={() => reset()}>
        <Suspense fallback={<p className="lede screen">Loading…</p>}>
          {device === null
            ? <ModeChooser preferred={preferred} onChoose={(next) => { if (next === 'desktop') startHosting(); else setDevice(next) }} />
            : device === 'desktop'
              ? <HostPairing code={hostCode} status={status} errorMessage={statusMessage} notice={notice} onRetry={retry} onReset={() => reset()} />
              : <JoinScanner status={status} initialCode={initialInvite} errorMessage={statusMessage} notice={notice} onRetry={retry} onConnect={(code) => connect(code, 'phone')} onReset={() => reset()} />}
        </Suspense>
      </PairingBoundary>
      {device !== null && !showWorkspace ? <button className="back-button" type="button" onClick={() => reset()}><ArrowLeftIcon /> Choose another device</button> : null}
    </main>
  )
}

export default App
