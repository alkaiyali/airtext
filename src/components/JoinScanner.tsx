import { useEffect, useRef, useState } from 'react'
import { parseInvite } from '../lib/roomClient'
import { startQrScanning, type QrScanFailure, type QrScanFailureKind, type QrScanHandle } from '../lib/qrScanner'
import { ConnectionStatus } from './ConnectionStatus'
import { TrustSteps } from './TrustSteps'
import type { RoomStatus } from '../types'

interface JoinScannerProps {
  status: RoomStatus
  initialCode?: string
  errorMessage?: string
  /** Transient relay notice, e.g. a retried device_in_use/room_full refusal. */
  notice?: string
  onRetry: () => void
  onConnect: (code: string) => void
  onReset: () => void
}

// How long a phone waits in a room nobody else has joined before suggesting
// the code may be wrong. The connection stays open: a slow second device can
// still join after the hint appears.
const PEER_HINT_MS = 20_000

// A failed camera replaces the preview with the code form instead of stacking
// recovery below a dead viewport. Retrying only helps when the cause can
// change — permission granted, camera freed, flaky decoder load — never when
// the device has no camera or the page is not on HTTPS.
const RETRYABLE_CAMERA_FAILURES: ReadonlySet<QrScanFailureKind> = new Set(['permission', 'busy', 'decoder', 'unknown'])

/** Origin of a scanned http(s) URL when it is not this app's origin. */
function foreignOrigin(text: string): string | null {
  try {
    const url = new URL(text)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin !== window.location.origin ? url.origin : null
  } catch {
    return null
  }
}

function cameraFailureCopy(failure: QrScanFailure): string {
  switch (failure.kind) {
    case 'permission':
      return 'Camera access was blocked. Enter the code below — or allow the camera for this site and try again.'
    case 'no-camera':
      return 'No camera was found on this device. Enter the code from your computer below.'
    case 'busy':
      return 'The camera is busy or could not start. Close other camera apps and try again, or enter the code below.'
    case 'insecure':
      return 'The camera needs a secure HTTPS connection. Enter the code below instead.'
    case 'decoder':
      return 'The QR reader could not load. Enter the code below instead.'
    default:
      return `${failure.message} Enter the code below instead.`
  }
}

export function JoinScanner({ status, initialCode = '', errorMessage, notice = '', onRetry, onConnect, onReset }: JoinScannerProps) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const [code, setCode] = useState(initialCode)
  const [codeError, setCodeError] = useState('')
  const [cameraWanted, setCameraWanted] = useState(!initialCode)
  const [scanAttempt, setScanAttempt] = useState(0)
  const [cameraReady, setCameraReady] = useState(false)
  const [cameraFailure, setCameraFailure] = useState<QrScanFailure | null>(null)
  const [showManual, setShowManual] = useState(Boolean(initialCode))
  const [peerHint, setPeerHint] = useState(false)
  const [accepted, setAccepted] = useState(false)
  const [pendingJoin, setPendingJoin] = useState<{ code: string; origin: string } | null>(null)
  const onConnectRef = useRef(onConnect)
  const statusRef = useRef(status)
  const autoJoinedRef = useRef(false)
  // The last code this screen tried to join. Re-decodes of the same QR and
  // re-submits must not rebuild the socket, but correcting a typo must.
  const lastJoinedRef = useRef('')

  useEffect(() => {
    onConnectRef.current = onConnect
  }, [onConnect])

  useEffect(() => {
    statusRef.current = status
  }, [status])

  // Entering this screen is a view change: announce its heading.
  useEffect(() => {
    headingRef.current?.focus()
  }, [])

  // A scan that was accepted stopped the camera. If that join fails
  // terminally (room full, room limit, offline error), restart the scan so
  // the user can try another code instead of facing a dead preview.
  useEffect(() => {
    if (!accepted) return
    if (status !== 'error' && status !== 'disconnected' && status !== 'reconnecting') return
    // The accepted join did not stick (room limit, busy room, offline): bring
    // the camera back so the user can scan another code. lastJoinedRef stays
    // set so the same QR in view does not auto-retry the failed room in a loop
    // (the Retry control and automatic backoff handle that).
    // The connection outcome is external state; resetting the camera/scan UI
    // in response is the intended sync here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAccepted(false)
    setCameraReady(false)
    setPendingJoin(null)
    setShowManual(false)
    setCameraFailure(null)
    setCameraWanted(true)
    setScanAttempt((attempt) => attempt + 1)
  }, [accepted, status])

  // A room with only this phone in it is indistinguishable from a wrong code
  // until someone joins; after a patient wait, say so without disconnecting.
  // The flag only turns on here — it is gated by status at render time so a
  // failed connection never keeps showing a stale hint.
  useEffect(() => {
    if (status !== 'connecting' && status !== 'waiting') return
    const timer = window.setTimeout(() => setPeerHint(true), PEER_HINT_MS)
    return () => window.clearTimeout(timer)
  }, [status])

  // A scanned invite link joins on its own; the manual form acts as the visible
  // fallback while that attempt is in flight.
  useEffect(() => {
    if (!initialCode || autoJoinedRef.current) return
    autoJoinedRef.current = true
    lastJoinedRef.current = initialCode
    onConnectRef.current(initialCode)
    // StrictMode remount simulation closes the first client while this ref
    // survives; releasing it on cleanup lets the remount actually re-join.
    return () => {
      autoJoinedRef.current = false
    }
  }, [initialCode])

  useEffect(() => {
    if (!cameraWanted) return
    const video = videoRef.current
    if (!video) return
    // The decode callback fires on every frame while the code is in view;
    // returning true ends the scan, so the same room is joined once.
    const handle: QrScanHandle = startQrScanning({
      video,
      onDecode: (text) => {
        const parsed = parseInvite(text)
        if (!parsed) {
          setCodeError('That code is not an airtext room.')
          return false
        }
        setCodeError('')
        if (parsed === lastJoinedRef.current) {
          const current = statusRef.current
          if (current === 'error' || current === 'disconnected' || current === 'reconnecting' || current === 'connecting') {
            // This room is already being retried or failed; keep the camera
            // alive without auto-repeating the join request.
            return false
          }
          return true
        }
        // A scanned link from another origin (any sticker QR) must not join
        // silently: show where it wants to take this phone first.
        const foreign = foreignOrigin(text)
        if (foreign) {
          setPendingJoin({ code: parsed, origin: foreign })
          return true
        }
        lastJoinedRef.current = parsed
        setPeerHint(false)
        setAccepted(true)
        setCameraReady(false)
        onConnectRef.current(parsed)
        setCode(parsed)
        return true
      },
      onError: (failure) => setCameraFailure(failure),
      onReady: () => setCameraReady(true),
    })
    return () => handle.stop()
  }, [cameraWanted, scanAttempt])

  function submitCode(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    const parsed = parseInvite(code)
    if (!parsed) {
      setCodeError('Enter the 8-character code shown on your computer.')
      inputRef.current?.focus()
      return
    }
    setCodeError('')
    // Re-submitting the same code is a no-op while that attempt is live, but
    // must work again after it failed or dropped.
    const failed = status === 'error' || status === 'disconnected'
    if (parsed === lastJoinedRef.current && !failed) return
    lastJoinedRef.current = parsed
    setPeerHint(false)
    onConnect(parsed)
  }

  function openManual(): void {
    setShowManual(true)
    setCodeError('')
    setCameraWanted(false)
    setCameraReady(false)
    setAccepted(false)
    setPendingJoin(null)
    window.requestAnimationFrame(() => inputRef.current?.focus())
  }

  function openCamera(): void {
    setShowManual(false)
    setCodeError('')
    setCameraFailure(null)
    setCameraReady(false)
    setAccepted(false)
    setPendingJoin(null)
    setCameraWanted(true)
    setScanAttempt((attempt) => attempt + 1)
  }

  function dismissPendingJoin(): void {
    // Accepting (or declining) stopped the camera; declining must restart
    // it, or the user is stranded on a black preview being told to look
    // for a code.
    setPendingJoin(null)
    setAccepted(false)
    setCameraReady(false)
    setCameraWanted(true)
    setScanAttempt((attempt) => attempt + 1)
  }

  function confirmPendingJoin(): void {
    if (!pendingJoin) return
    lastJoinedRef.current = pendingJoin.code
    setPeerHint(false)
    setAccepted(true)
    setCameraReady(false)
    setCode(pendingJoin.code)
    setPendingJoin(null)
    onConnect(pendingJoin.code)
  }

  const manualMode = showManual || cameraFailure !== null
  const retryable = !cameraFailure || RETRYABLE_CAMERA_FAILURES.has(cameraFailure.kind)
  const panelError = codeError || notice || errorMessage || ''
  const showPeerHint = peerHint && (status === 'connecting' || status === 'waiting')

  return (
    <section className="screen join-shell" aria-labelledby="join-title">
      <ConnectionStatus status={status} device="phone" onRetry={onRetry} onReset={onReset} />
      <h1 id="join-title" ref={headingRef} tabIndex={-1}>{manualMode ? 'Enter the code from your computer' : 'Scan the code on your computer'}</h1>
      <p className="lede">Your phone joins the room your computer is hosting. Nothing is saved to an account.</p>
      {showPeerHint ? (
        <p className="join-hint" role="status">
          No computer has joined this room yet. Check that the code matches the computer&rsquo;s screen.
          <button className="text-button" type="button" onClick={onReset}>Change code</button>
        </p>
      ) : null}
      <div className="scanner-panel">
        {manualMode ? (
          <>
            {cameraFailure ? <p className="join-notice" role="alert">{cameraFailureCopy(cameraFailure)}</p> : null}
            <div className="manual-card">
              <form className="manual-code-form" onSubmit={submitCode}>
                <label htmlFor="room-code">Room code</label>
                <p className="field-hint" id="room-code-hint">8 characters, shown under the QR code on your computer.</p>
                <input
                  ref={inputRef}
                  id="room-code"
                  className="code-input"
                  value={code}
                  onChange={(event) => { setCode(event.target.value.toUpperCase()); setCodeError('') }}
                  inputMode="text"
                  autoComplete="one-time-code"
                  autoCapitalize="characters"
                  spellCheck={false}
                  maxLength={300}
                  placeholder="AB12 CD34"
                  aria-invalid={Boolean(codeError)}
                  aria-describedby={codeError ? 'room-code-error' : 'room-code-hint'}
                />
                <button className="primary-button" type="submit">Join room</button>
              </form>
            </div>
            {cameraFailure && retryable ? (
              <button className="text-button center-button" type="button" onClick={openCamera}>Try the camera again</button>
            ) : null}
            {!cameraFailure ? (
              <button className="text-button center-button" type="button" onClick={openCamera}>Use the camera instead</button>
            ) : null}
          </>
        ) : (
          <>
            <div className="scanner-window">
              <video ref={videoRef} className="scanner-video" aria-label="QR code scanner" muted autoPlay playsInline />
              <div className="scanner-corner scanner-corner--tl" aria-hidden="true" />
              <div className="scanner-corner scanner-corner--tr" aria-hidden="true" />
              <div className="scanner-corner scanner-corner--bl" aria-hidden="true" />
              <div className="scanner-corner scanner-corner--br" aria-hidden="true" />
            </div>
            {pendingJoin ? (
              <div className="manual-card" role="alert">
                <p>
                  This code comes from <strong>{pendingJoin.origin}</strong>, not this site. Join room{' '}
                  <code>{pendingJoin.code.slice(0, 4)} {pendingJoin.code.slice(4)}</code> from there?
                </p>
                <div className="heading-actions" style={{ marginTop: 12 }}>
                  <button className="primary-button" type="button" onClick={confirmPendingJoin}>Join that room</button>
                  <button className="secondary-button" type="button" onClick={dismissPendingJoin}>Not this code</button>
                </div>
              </div>
            ) : (
              <>
                <div className="scanner-message"><span className="pulse-dot" aria-hidden="true" /> {accepted ? 'Code accepted — connecting…' : cameraReady ? 'Looking for the code on your computer' : 'Starting the camera…'}</div>
                <button className="text-button center-button" type="button" onClick={openManual}>Enter a code instead</button>
              </>
            )}
          </>
        )}
        {panelError ? <p className="error-message" id="room-code-error" role="alert">{panelError}</p> : null}
      </div>
      <TrustSteps compact />
    </section>
  )
}
