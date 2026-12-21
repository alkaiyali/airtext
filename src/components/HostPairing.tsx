import { useEffect, useRef, useState } from 'react'
import type { RoomStatus } from '../types'
import { roomInviteUrl } from '../types'
import { writeClipboard } from '../lib/clipboard'
import { ConnectionStatus } from './ConnectionStatus'
import { CheckIcon, CopyIcon } from './icons'
import { TrustSteps } from './TrustSteps'

interface HostPairingProps {
  code: string
  status: RoomStatus
  /** The relay's or client's explanation when the room could not be opened. */
  errorMessage?: string
  /** Transient relay notice, e.g. a retried device_in_use/room_full refusal. */
  notice?: string
  onRetry: () => void
  onReset: () => void
}

// The status pill already says "Waiting for phone"; this line says what comes
// next, or what went wrong.
function waitCopy(status: RoomStatus, errorMessage: string, notice: string): string {
  if (status === 'waiting') return 'Keep this tab open. Next, you’ll compare a match code on both screens.'
  if (status === 'reconnecting') return notice || errorMessage || 'Connection lost. Reconnecting…'
  if (status === 'error') return notice || errorMessage || 'Couldn’t reach the room. Check your connection, then Retry — or Start over with a new room.'
  if (status === 'disconnected') {
    return notice || errorMessage || 'Couldn’t reach the room. Check your connection, then Retry — or Start over with a new room.'
  }
  return 'Opening the room…'
}

export function HostPairing({ code, status, errorMessage = '', notice = '', onRetry, onReset }: HostPairingProps) {
  const [qrData, setQrData] = useState('')
  const [qrError, setQrError] = useState('')
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [qrAttempt, setQrAttempt] = useState(0)
  const copiedTimerRef = useRef<number | undefined>(undefined)
  const headingRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => () => {
    if (copiedTimerRef.current !== undefined) window.clearTimeout(copiedTimerRef.current)
  }, [])

  // Entering this screen is a view change: announce its heading.
  useEffect(() => {
    headingRef.current?.focus()
  }, [])

  useEffect(() => {
    let cancelled = false
    // Never present the previous room's QR (or a latched error) as current
    // while the new code generates.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setQrData('')
    setQrError('')
    // Lazy-load the QR encoder so the phone bundle never downloads it.
    import('qrcode').then(({ default: QRCode }) => {
      if (cancelled) return
      // scale + integer margin (not a fixed width): fractional module sizes and
      // the spec-minimum quiet zone make symbols unreliable for scanners.
      return QRCode.toDataURL(roomInviteUrl(code), { scale: 8, margin: 4, color: { dark: '#161716', light: '#ffffff' } })
    }).then((data) => {
      if (!cancelled && data) {
        setQrData(data)
        setQrError('')
      }
    }).catch(() => {
      if (!cancelled) setQrError('Could not draw the QR code. Type the 8-character code below instead.')
    })
    return () => { cancelled = true }
  }, [code, qrAttempt])

  async function copyCode(): Promise<void> {
    // writeClipboard reports unavailable/denied instead of silently
    // succeeding when the Clipboard API is missing.
    const result = await writeClipboard(code)
    if (result.ok) {
      setCopied(true)
      setCopyFailed(false)
      if (copiedTimerRef.current !== undefined) window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1800)
    } else {
      setCopyFailed(true)
    }
  }

  const waiting = status === 'idle' || status === 'connecting' || status === 'waiting'

  const failed = status === 'error' || status === 'disconnected'

  return (
    <section className="screen pairing-shell" aria-labelledby="host-title">
      <ConnectionStatus status={status} device="desktop" onRetry={onRetry} onReset={onReset} />
      <h1 id="host-title" ref={headingRef} tabIndex={-1}>Scan with your phone</h1>
      <p className="lede">Point your phone&rsquo;s camera at the code. It opens airtext straight into this room.</p>
      <div className="qr-card">
        <div className="qr-frame">
          {qrData ? <img src={qrData} alt="QR code that opens this room on your phone" /> : qrError ? <div className="qr-loading" role="alert">{qrError} <button className="text-button" type="button" onClick={() => setQrAttempt((attempt) => attempt + 1)}>Try drawing it again</button></div> : <div className="qr-loading">Preparing room…</div>}
        </div>
        <div className="code-block">
          <span className="label">or type this code</span>
          <div className="code-row"><code className="room-code">{code.slice(0, 4)} {code.slice(4)}</code><button className="icon-button" type="button" onClick={copyCode} aria-label={copied ? 'Room code copied' : 'Copy room code'} title="Copy room code">{copied ? <CheckIcon size={15} /> : <CopyIcon />}</button></div>
          {copyFailed ? <p className="micro-copy" role="alert">Copying was blocked by the browser — select the code and copy it yourself.</p> : null}
        </div>
      </div>
      <p className={failed ? 'pairing-wait is-error' : 'pairing-wait'} role={failed ? 'alert' : undefined}>
        {waiting && status !== 'waiting' ? <span className="pulse-dot" aria-hidden="true" /> : null}
        {waitCopy(status, errorMessage, notice)}
      </p>
      <TrustSteps compact />
      <p className="micro-copy">The room closes 30 minutes after both devices leave.</p>
    </section>
  )
}
