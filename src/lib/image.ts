import { MAX_IMAGE_BYTES } from '../types'

const MAX_DIMENSION = 1600
// Bound the canvas a clipboard PNG conversion may allocate: a highly
// compressed verbatim image can claim absurd dimensions.
const MAX_COPY_PIXELS = 25_000_000

// Types the receiving side accepts verbatim (mirrors isSafeImageDataUrl in
// types.ts). Everything else — PNG (chunky), SVG, HEIC, AVIF, BMP… — must go
// through the downscale/re-encode pipeline, or the peer silently drops it:
// it only ever sees the re-encoded webp/jpeg output.
const VERBATIM_IMAGE_TYPES = new Set(['image/webp', 'image/jpeg', 'image/gif'])

export function needsImageDownscale(blob: { type: string; size: number }): boolean {
  return blob.size > MAX_IMAGE_BYTES || !VERBATIM_IMAGE_TYPES.has(blob.type)
}

async function blobToBitmap(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === 'function') {
    // Honor EXIF orientation where the platform supports the option, so a
    // portrait phone photo is not silently re-encoded sideways.
    try {
      return await createImageBitmap(blob, { imageOrientation: 'from-image' })
    } catch { /* fall through to plain bitmap / <img> */ }
    try {
      return await createImageBitmap(blob)
    } catch { /* fall through to <img> */ }
  }
  const url = URL.createObjectURL(blob)
  try {
    const img = new Image()
    img.decoding = 'async'
    img.style.imageOrientation = 'from-image'
    img.src = url
    await img.decode()
    return img
  } finally {
    URL.revokeObjectURL(url)
  }
}

function closeSource(source: ImageBitmap | HTMLImageElement): void {
  if ('close' in source && typeof source.close === 'function') (source as ImageBitmap).close()
}

function sourceSize(source: ImageBitmap | HTMLImageElement): { width: number; height: number } {
  // HTMLImageElement also has width/height (layout size, 0 when detached), so
  // test for the intrinsic size first.
  if ('naturalWidth' in source) return { width: source.naturalWidth, height: source.naturalHeight }
  return { width: source.width, height: source.height }
}

/** Decode a base64 data URL in-process. fetch(dataUrl) is blocked by the
 * production CSP (connect-src does not allow data:). */
export function dataUrlToBlob(dataUrl: string): Blob {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl)
  if (!match) throw new Error('Unsupported image data.')
  const binary = atob(match[2])
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: match[1] })
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), type, quality))
}

/**
 * Downscale + recompress an image so camera photos fit the 350KB room budget.
 * Returns a data URL ready to seal and share, or throws when the platform
 * cannot prepare an in-budget result — never the unbounded original.
 */
// Refuse absurd inputs before the (necessarily full) decode: no legitimate
// phone photo or screenshot approaches this, and decoding one weapons memory.
const MAX_INPUT_BYTES = 50_000_000

export async function downscaleToDataUrl(blob: Blob): Promise<string> {
  if (!blob.type.startsWith('image/')) throw new Error('That file is not an image. Choose a photo or screenshot instead.')
  if (blob.size > MAX_INPUT_BYTES) throw new Error('That image file is too large. Try a smaller photo or a screenshot crop.')
  // Normalize huge dimensions even under the byte budget: a 12MP PNG under
  // 350KB is rare, but a cheap resize saves IndexedDB quota and transfer time.
  const source = await blobToBitmap(blob)
  try {
    const { width, height } = sourceSize(source)
    if (!width || !height) throw new Error('This image could not be prepared to share.')

    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('This image could not be prepared to share.')

    // Prefer WebP, fall back to JPEG for screenshots with transparency loss
    // accepted in exchange for fitting the room budget. If the largest size
    // still overflows at every quality, shrink the canvas instead of
    // returning an oversized "compressed" file or giving up.
    const seenDimensions = new Set<string>()
    for (const maxEdge of [MAX_DIMENSION, 1200, 800, 400]) {
      const scale = Math.min(1, maxEdge / Math.max(width, height))
      const targetWidth = Math.max(1, Math.round(width * scale))
      const targetHeight = Math.max(1, Math.round(height * scale))
      // Small images hit the same dimensions at every step (scale caps at 1):
      // re-encoding identical canvases would multiply the work for nothing.
      const dimensionKey = `${targetWidth}x${targetHeight}`
      if (seenDimensions.has(dimensionKey)) continue
      seenDimensions.add(dimensionKey)
      canvas.width = targetWidth
      canvas.height = targetHeight
      for (const type of ['image/webp', 'image/jpeg']) {
        // JPEG has no transparency: matte transparent areas white instead of
        // the canvas-default black.
        if (type === 'image/jpeg') {
          ctx.fillStyle = '#ffffff'
          ctx.fillRect(0, 0, targetWidth, targetHeight)
        } else {
          ctx.clearRect(0, 0, targetWidth, targetHeight)
        }
        ctx.drawImage(source as CanvasImageSource, 0, 0, targetWidth, targetHeight)
        for (const quality of [0.82, 0.68, 0.55, 0.42]) {
          const out = await canvasToBlob(canvas, type, quality)
          if (out && out.size <= MAX_IMAGE_BYTES) return await originalToDataUrl(out)
        }
      }
    }
    throw new Error(`This image is still too large after compressing. Try a smaller one, or take a new photo.`)
  } finally {
    closeSource(source)
  }
}

/**
 * Re-encode a shared image as a PNG blob for the OS clipboard: Chromium's
 * ClipboardItem only accepts image/png, and most shared images are webp or
 * jpeg. Throws when the image cannot be decoded or is implausibly large, so
 * callers can fall back to copying the caption text. Animated images copy
 * their first frame.
 */
export async function dataUrlToPngBlob(dataUrl: string): Promise<Blob> {
  const blob = dataUrlToBlob(dataUrl)
  const source = await blobToBitmap(blob)
  try {
    const { width, height } = sourceSize(source)
    if (!width || !height || width * height > MAX_COPY_PIXELS) throw new Error('Image is too large to copy as a picture.')
    if (blob.type === 'image/png') {
      // Trust bytes, not the declared MIME: a mislabeled blob handed to the
      // OS as PNG makes the clipboard write fail outright.
      const signature = new Uint8Array(await blob.slice(0, 8).arrayBuffer())
      const isPng = signature.length === 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => signature[index] === byte)
      if (isPng) return blob
    }
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Could not prepare that image to copy.')
    ctx.drawImage(source as CanvasImageSource, 0, 0, width, height)
    const png = await canvasToBlob(canvas, 'image/png', 1)
    if (!png) throw new Error('Could not prepare that image to copy.')
    return png
  } finally {
    closeSource(source)
  }
}

async function originalToDataUrl(blob: Blob): Promise<string> {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('Could not read that image.'))
    reader.readAsDataURL(blob)
  })
}

export { MAX_DIMENSION as maxImageDimension }
