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
    try {
      return await createImageBitmap(blob)
    } catch { /* fall through to <img> */ }
  }
  const url = URL.createObjectURL(blob)
  try {
    const img = new Image()
    img.decoding = 'async'
    img.src = url
    await img.decode()
    return img
  } finally {
    URL.revokeObjectURL(url)
  }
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
 * Returns a data URL ready to seal and share. Falls back to the original blob
 * when the platform can't decode or encode it.
 */
export async function downscaleToDataUrl(blob: Blob): Promise<string> {
  if (!blob.type.startsWith('image/')) throw new Error('That file is not an image. Choose a photo or screenshot instead.')
  // Normalize huge dimensions even under the byte budget: a 12MP PNG under
  // 350KB is rare, but a cheap resize saves IndexedDB quota and transfer time.
  const source = await blobToBitmap(blob)
  const { width, height } = sourceSize(source)
  const scale = Math.min(1, MAX_DIMENSION / Math.max(width || 1, height || 1))
  const targetWidth = Math.max(1, Math.round(width * scale))
  const targetHeight = Math.max(1, Math.round(height * scale))

  const canvas = document.createElement('canvas')
  canvas.width = targetWidth
  canvas.height = targetHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) return await originalToDataUrl(blob)
  ctx.drawImage(source as CanvasImageSource, 0, 0, targetWidth, targetHeight)
  if ('close' in source && typeof source.close === 'function') (source as ImageBitmap).close()

  // Prefer WebP, fall back to JPEG for screenshots with transparency loss
  // accepted in exchange for fitting the room budget.
  for (const type of ['image/webp', 'image/jpeg']) {
    for (const quality of [0.82, 0.68, 0.55, 0.42]) {
      const out = await canvasToBlob(canvas, type, quality)
      if (out && out.size <= MAX_IMAGE_BYTES) return await originalToDataUrl(out)
    }
  }
  const fallback = await canvasToBlob(canvas, 'image/jpeg', 0.35)
  if (fallback && fallback.size <= MAX_IMAGE_BYTES * 1.1) return await originalToDataUrl(fallback)
  throw new Error(`This image is still too large after compressing. Try a smaller one, or take a new photo.`)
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
    if (blob.type === 'image/png') return blob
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
    if ('close' in source && typeof source.close === 'function') (source as ImageBitmap).close()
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
