import { useEffect, useRef, useState } from 'react'
import { downscaleToDataUrl } from '../lib/image'
import { ArrowUpRightIcon } from './icons'
import { isSafeImageDataUrl, MAX_SEALED_LENGTH, MAX_TEXT_LENGTH } from '../types'

/** Slice without splitting a surrogate pair at the boundary. */
function sliceForLimit(text: string, limit: number): string {
  if (text.length <= limit) return text
  let cut = text.slice(0, limit)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return cut
}

interface ClipboardComposerProps {
  onShare: (text: string, image?: string) => Promise<void>
  /** False while the ECDH handshake is still running: sharing is gated. */
  canShare?: boolean
  /** Relay feedback about the last item, e.g. throttled and resending. */
  notice?: string
  /** Explains why sharing is locked when the channel is otherwise ready. */
  blockedMessage?: string
}

function CameraIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
      <circle cx="12" cy="13" r="4" />
    </svg>
  )
}

function GalleryIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
      <circle cx="8.5" cy="8.5" r="1.5" />
      <polyline points="21 15 16 10 5 21" />
    </svg>
  )
}

function PasteIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
      <rect x="8" y="2" width="8" height="4" rx="1" ry="1" />
    </svg>
  )
}

export function ClipboardComposer({ onShare, canShare = true, notice = '', blockedMessage = '' }: ClipboardComposerProps) {
  const [text, setText] = useState('')
  const [image, setImage] = useState('')
  const [message, setMessage] = useState('')
  const [isSending, setIsSending] = useState(false)
  const [isProcessingImage, setIsProcessingImage] = useState(false)
  // The file inputs stay hidden so the visible media controls can be real
  // buttons — focusable and in the tab order, unlike a hidden input.
  const cameraInputRef = useRef<HTMLInputElement>(null)
  const galleryInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const submitRef = useRef<HTMLButtonElement>(null)
  // Serializes attaches: paste button, window paste, textarea paste, file
  // pick, and drop can all race; first finisher must not clear the flag (and
  // win) while a later attach is still preparing.
  const attachBusyRef = useRef(false)
  const sentTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => () => {
    if (sentTimerRef.current !== undefined) window.clearTimeout(sentTimerRef.current)
  }, [])

  async function attachBlob(blob: Blob): Promise<void> {
    if (attachBusyRef.current) {
      setMessage('Please wait for the current image to finish preparing.')
      return
    }
    if (!blob.type.startsWith('image/')) {
      setMessage('That file is not an image. Choose a photo or screenshot instead.')
      return
    }
    attachBusyRef.current = true
    setIsProcessingImage(true)
    try {
      // Always re-encode through the downscale pipeline: it bounds pixel
      // dimensions before decode, strips EXIF/GPS metadata from photos, makes
      // every output a type the peer accepts, and keeps it under 350 KB.
      const dataUrl = await downscaleToDataUrl(blob)
      if (!isSafeImageDataUrl(dataUrl)) throw new Error('This image type cannot be shared here.')
      setImage(dataUrl)
      setMessage('')
    } catch (error) {
      setMessage(error instanceof Error && error.message
        ? error.message
        : 'This image could not be prepared to share. Try a smaller photo or a different image.')
    } finally {
      attachBusyRef.current = false
      setIsProcessingImage(false)
    }
  }

  // Dropping a FILE anywhere must never navigate the browser away from the
  // room (the default drop loads the file and loses the draft + socket).
  // Text/link drops keep their native behavior (insert into the textarea).
  useEffect(() => {
    function prevent(event: DragEvent): void {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
    }
    window.addEventListener('dragover', prevent)
    window.addEventListener('drop', prevent)
    return () => {
      window.removeEventListener('dragover', prevent)
      window.removeEventListener('drop', prevent)
    }
  }, [])

  // Catch Ctrl/⌘+V anywhere on the page, not just inside the textarea.
  useEffect(() => {
    function onWindowPaste(event: ClipboardEvent): void {
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) return
      const imageItem = Array.from(event.clipboardData?.items ?? []).find((item) => item.type.startsWith('image/'))
      if (!imageItem) return
      event.preventDefault()
      const blob = imageItem.getAsFile()
      if (blob) void attachBlob(blob)
    }
    window.addEventListener('paste', onWindowPaste)
    return () => window.removeEventListener('paste', onWindowPaste)
  }, [])

  async function pasteFromClipboard(): Promise<void> {
    if (!navigator.clipboard?.read) {
      setMessage('This browser cannot read the clipboard here. Use Ctrl/⌘+V instead.')
      return
    }
    try {
      const items = await navigator.clipboard.read()
      for (const item of items) {
        const imageType = item.types.find((type) => type.startsWith('image/'))
        if (imageType) {
          await attachBlob(await item.getType(imageType))
          return
        }
      }
      const pastedText = await navigator.clipboard.readText()
      // Programmatic updates bypass the textarea's maxLength. Insert at the
      // cursor like a native paste instead of replacing the whole draft.
      // Re-read the LIVE textarea value/selection: the user may have typed
      // while the async clipboard read was in flight, and splicing by stale
      // closure indices would corrupt the new text.
      const element = textareaRef.current
      const currentText = element?.value ?? text
      const start = element?.selectionStart ?? currentText.length
      const end = element?.selectionEnd ?? currentText.length
      const room = Math.max(0, MAX_TEXT_LENGTH - (currentText.length - (end - start)))
      const inserted = sliceForLimit(pastedText, room)
      const next = currentText.slice(0, start) + inserted + currentText.slice(end)
      setText(next)
      const truncated = inserted.length < pastedText.length
      setMessage(truncated ? 'Pasted text was truncated to the 100,000-character limit.' : 'Pasted from this device.')
      window.requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(start + inserted.length, start + inserted.length)
      })
    } catch {
      setMessage('The browser blocked clipboard access. Allow it in site settings, or use Ctrl/⌘+V.')
    }
  }

  // Some mobile browsers (long-press paste, keyboard clipboard chips, link
  // pastes) change the textarea without firing a React change event, leaving
  // Share disabled. Re-read the DOM value after the paste lands.
  function syncTextFromDom(element: HTMLTextAreaElement): void {
    setText((current) => (current === element.value ? current : element.value))
  }

  function handlePaste(event: React.ClipboardEvent<HTMLTextAreaElement>): void {
    const imageItem = Array.from(event.clipboardData.items).find((item) => item.type.startsWith('image/'))
    if (!imageItem) {
      const element = event.currentTarget
      const pastedLength = event.clipboardData.getData('text').length
      window.setTimeout(() => {
        syncTextFromDom(element)
        // Native paste is silently truncated by maxLength; say so.
        if (pastedLength > MAX_TEXT_LENGTH) setMessage('Pasted text was truncated to the 100,000-character limit.')
      }, 0)
      return
    }
    event.preventDefault()
    const blob = imageItem.getAsFile()
    if (blob) void attachBlob(blob)
  }

  function pickImage(event: React.ChangeEvent<HTMLInputElement>): void {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!file.type.startsWith('image/')) {
      setMessage('That file is not an image. Choose a photo or screenshot instead.')
      return
    }
    void attachBlob(file)
  }

  function clearImage(): void {
    setImage('')
  }

  async function submit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (isSending || !canShare) return
    const hasContent = text.trim().length > 0 || Boolean(image)
    if (!hasContent) return
    // Combined-budget precheck: max text + max image each fit their own
    // limits but can exceed the sealed frame together. Fail here with
    // guidance instead of an opaque error after the fact.
    const estimated = Math.ceil(new TextEncoder().encode(JSON.stringify({ text, image: image || undefined })).length * 4 / 3) + 260
    if (estimated > MAX_SEALED_LENGTH) {
      setMessage('That text and image together are too large to share in one piece. Send them separately, or trim the text.')
      return
    }
    const submittedText = text
    const submittedImage = image
    const hadSubmitFocus = document.activeElement === submitRef.current
    setIsSending(true)
    setMessage('')
    try {
      await onShare(submittedText, submittedImage || undefined)
      // Clear only what was sent: anything typed/attached while the share
      // was in flight is the next draft and must survive.
      setText((current) => (current === submittedText ? '' : current))
      setImage((current) => (current === submittedImage ? '' : current))
      setMessage('Sent to your other device.')
      // Expire the confirmation so a later relay notice (e.g. a resend
      // throttle) is not masked by it indefinitely.
      if (sentTimerRef.current !== undefined) window.clearTimeout(sentTimerRef.current)
      sentTimerRef.current = window.setTimeout(() => {
        setMessage((current) => (current === 'Sent to your other device.' ? '' : current))
      }, 4000)
      if (hadSubmitFocus) {
        // The focused Share button disables on empty text and would drop
        // focus to <body>; continue in the textarea instead.
        window.requestAnimationFrame(() => textareaRef.current?.focus())
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not share this item.')
      // The focused Share button unmounts/blurs while disabled; put focus
      // back so keyboard users do not restart tab order from the top.
      if (hadSubmitFocus) {
        window.requestAnimationFrame(() => {
          const button = submitRef.current
          if (button && !button.disabled) button.focus()
          else textareaRef.current?.focus()
        })
      }
    } finally {
      setIsSending(false)
    }
  }

  function hasFiles(event: React.DragEvent<HTMLFormElement>): boolean {
    return Array.from(event.dataTransfer?.types ?? []).includes('Files')
  }

  function handleDrop(event: React.DragEvent<HTMLFormElement>): void {
    // Files are handled here (and must not navigate); text/link drops fall
    // through to the browser's native insertion into the textarea.
    if (!hasFiles(event)) return
    event.preventDefault()
    const file = event.dataTransfer.files?.[0]
    if (file) void attachBlob(file)
  }

  // Local errors outrank a stale relay notice: after one throttle, the
  // notice would otherwise mask every "that file is not an image" forever.
  const hint = message || notice || (canShare ? 'Text up to 100,000 characters, or an image (compressed to fit 350 KB).' : blockedMessage || 'Setting up the secure channel…')

  return (
    <form className="composer-wrap" onSubmit={submit} onDragOver={(event) => { if (hasFiles(event)) event.preventDefault() }} onDrop={handleDrop}>
      <div className="composer">
        <label className="sr-only" htmlFor="clipboard-text">Share to the other device</label>
        <textarea ref={textareaRef} id="clipboard-text" value={text} onChange={(event) => setText(event.target.value)} onInput={(event) => syncTextFromDom(event.currentTarget)} onBlur={(event) => syncTextFromDom(event.currentTarget)} onPaste={handlePaste} placeholder="Paste a link, note, or code…" rows={4} maxLength={MAX_TEXT_LENGTH} aria-describedby="composer-hint" />
        {image ? <div className="image-preview"><img src={image} alt="Attached preview" /><button className="text-button" type="button" onClick={clearImage}>Remove image</button></div> : null}
        <div className="composer-bar">
          <div className="composer-tools">
            <button className="icon-button" type="button" onClick={pasteFromClipboard} disabled={isSending || isProcessingImage} aria-label="Paste from clipboard" title="Paste from clipboard"><PasteIcon /></button>
            <button className="icon-button" type="button" title="Take a photo" aria-label={isProcessingImage ? 'Preparing image' : 'Camera: take a photo'} onClick={() => cameraInputRef.current?.click()} disabled={isProcessingImage}><CameraIcon /></button>
            <button className="icon-button" type="button" title="Choose an image" aria-label="Gallery: choose an image" onClick={() => galleryInputRef.current?.click()} disabled={isProcessingImage}><GalleryIcon /></button>
            <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" onChange={pickImage} hidden />
            <input ref={galleryInputRef} type="file" accept="image/*" onChange={pickImage} hidden />
          </div>
          <button ref={submitRef} className="primary-button" type="submit" disabled={(!text.trim() && !image) || isSending || isProcessingImage || !canShare}>{isSending ? 'Sharing…' : isProcessingImage ? 'Preparing…' : 'Share'} <ArrowUpRightIcon /></button>
        </div>
      </div>
      <p className="composer-hint" id="composer-hint" role="status">{hint}</p>
    </form>
  )
}
