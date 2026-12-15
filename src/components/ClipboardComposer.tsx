import { useEffect, useRef, useState } from 'react'
import { blobToDataUrl } from '../lib/clipboard'
import { downscaleToDataUrl, needsImageDownscale } from '../lib/image'
import { ArrowUpRightIcon } from './icons'
import { isSafeImageDataUrl, MAX_TEXT_LENGTH } from '../types'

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

  async function attachBlob(blob: Blob): Promise<void> {
    if (!blob.type.startsWith('image/')) {
      setMessage('That file is not an image. Choose a photo or screenshot instead.')
      return
    }
    setIsProcessingImage(true)
    try {
      // Downscale camera photos so they fit the room budget, and re-encode
      // every type the other device would reject verbatim (SVG, HEIC, AVIF…):
      // sending those as-is delivers nothing while looking sent. When the
      // pipeline cannot prepare the image, say so — never fall back to the
      // original blob, which the peer drops or the seal rejects.
      const dataUrl = needsImageDownscale(blob)
        ? await downscaleToDataUrl(blob)
        : await blobToDataUrl(blob)
      if (!isSafeImageDataUrl(dataUrl)) throw new Error('This image type cannot be shared here.')
      setImage(dataUrl)
      setMessage('')
    } catch {
      setMessage('This image could not be prepared to share. Try a smaller photo or a different image.')
    } finally {
      setIsProcessingImage(false)
    }
  }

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
      // Programmatic updates bypass the textarea's maxLength.
      setText(pastedText.slice(0, MAX_TEXT_LENGTH))
      setMessage(pastedText.length > MAX_TEXT_LENGTH ? 'Pasted the first 100,000 characters.' : 'Pasted from this device.')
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
      window.setTimeout(() => syncTextFromDom(element), 0)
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
    setIsSending(true)
    setMessage('')
    try {
      await onShare(text, image || undefined)
      setText('')
      clearImage()
      setMessage('Sent to your other device.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not share this item.')
    } finally {
      setIsSending(false)
    }
  }

  const hint = notice || message || (canShare ? 'Text up to 100,000 characters, or an image (compressed to fit 350 KB).' : blockedMessage || 'Setting up the secure channel…')

  return (
    <form className="composer-wrap" onSubmit={submit}>
      <div className="composer">
        <label className="sr-only" htmlFor="clipboard-text">Share to the other device</label>
        <textarea id="clipboard-text" value={text} onChange={(event) => setText(event.target.value)} onInput={(event) => syncTextFromDom(event.currentTarget)} onBlur={(event) => syncTextFromDom(event.currentTarget)} onPaste={handlePaste} placeholder="Paste a link, note, or code…" rows={4} maxLength={MAX_TEXT_LENGTH} aria-describedby="composer-hint" />
        {image ? <div className="image-preview"><img src={image} alt="Attached preview" /><button className="text-button" type="button" onClick={clearImage}>Remove image</button></div> : null}
        <div className="composer-bar">
          <div className="composer-tools">
            <button className="icon-button" type="button" onClick={pasteFromClipboard} aria-label="Paste from clipboard" title="Paste from clipboard"><PasteIcon /></button>
            <button className="icon-button" type="button" title="Take a photo" aria-label={isProcessingImage ? 'Preparing image' : 'Camera: take a photo'} onClick={() => cameraInputRef.current?.click()} disabled={isProcessingImage}><CameraIcon /></button>
            <button className="icon-button" type="button" title="Choose an image" aria-label="Gallery: choose an image" onClick={() => galleryInputRef.current?.click()} disabled={isProcessingImage}><GalleryIcon /></button>
            <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" onChange={pickImage} hidden />
            <input ref={galleryInputRef} type="file" accept="image/*" onChange={pickImage} hidden />
          </div>
          <button className="primary-button" type="submit" disabled={(!text.trim() && !image) || isSending || isProcessingImage || !canShare}>{isSending ? 'Sharing…' : isProcessingImage ? 'Preparing…' : 'Share'} <ArrowUpRightIcon /></button>
        </div>
      </div>
      <p className="composer-hint" id="composer-hint" role="status">{hint}</p>
    </form>
  )
}
