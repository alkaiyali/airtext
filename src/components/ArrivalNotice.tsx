import { useEffect, useRef } from 'react'
import { CheckIcon, CopyIcon } from './icons'
import type { ClipboardEntry } from '../types'

interface ArrivalNoticeProps {
  entry: ClipboardEntry
  /** "Phone" or "Computer": whose screen sent this. */
  peerName: string
  copied: boolean
  autoCopy: boolean
  onCopy: () => void
  onView: () => void
  onDismiss: () => void
  onEnableAutoCopy: () => void
  /** Interaction started (hover/focus inside): pause auto-dismiss. */
  onHold?: () => void
  /** Interaction ended: resume auto-dismiss. */
  onRelease?: () => void
}

function snippetFor(entry: ClipboardEntry): string {
  if (entry.kind === 'image') {
    const caption = entry.text.trim().slice(0, 80)
    return caption ? `Image — ${caption}` : 'Image'
  }
  const text = entry.text.trim().slice(0, 120)
  return text || 'New item'
}

/**
 * The "it worked" moment: a received item announces itself instead of silently
 * appearing in history. The toast is the live region (no separate announcer),
 * copies without scrolling, and offers the auto-copy opt-in exactly once the
 * user has seen value — not before.
 */
export function ArrivalNotice({ entry, peerName, copied, autoCopy, onCopy, onView, onDismiss, onEnableAutoCopy, onHold, onRelease }: ArrivalNoticeProps) {
  // Hover and focus are tracked separately: moving the mouse off a toast
  // whose button still has keyboard focus must not resume the dismiss timer
  // and unmount the focused control under the user.
  const hoveredRef = useRef(false)
  const focusedRef = useRef(false)
  const containerRef = useRef<HTMLDivElement>(null)
  function releaseIfIdle(): void {
    // Reconcile focus against the DOM: a focused button removed by a prop
    // change (Auto-copy disappearing) fires no blur, so the ref alone would
    // hold the toast open forever.
    if (focusedRef.current && !containerRef.current?.contains(document.activeElement)) focusedRef.current = false
    if (!hoveredRef.current && !focusedRef.current) onRelease?.()
  }
  useEffect(() => {
    if (!focusedRef.current || containerRef.current?.contains(document.activeElement)) return
    focusedRef.current = false
    if (!hoveredRef.current) onRelease?.()
  }, [autoCopy, copied, onRelease])
  return (
    <div
      ref={containerRef}
      className="arrival-toast"
      role="status"
      aria-live="polite"
      onMouseEnter={() => { hoveredRef.current = true; onHold?.() }}
      onMouseLeave={() => { hoveredRef.current = false; releaseIfIdle() }}
      onFocus={() => { focusedRef.current = true; onHold?.() }}
      onBlur={(event) => {
        // Focus moving between toast buttons is still interaction.
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        focusedRef.current = false
        releaseIfIdle()
      }}
    >
      <div className="arrival-text">
        <strong>New from {peerName}</strong>
        <span className="arrival-snippet">{snippetFor(entry)}</span>
      </div>
      <div className="arrival-actions">
        <button className="toast-copy" type="button" onClick={onCopy}>
          {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
          {copied ? 'Copied' : 'Copy'}
        </button>
        <button className="toast-ghost" type="button" onClick={onView}>View</button>
        {!autoCopy ? (
          <button className="toast-ghost" type="button" onClick={onEnableAutoCopy} title="Copy new items automatically">Auto-copy</button>
        ) : null}
        <button className="toast-ghost" type="button" onClick={onDismiss} aria-label="Dismiss notification">Dismiss</button>
      </div>
    </div>
  )
}
