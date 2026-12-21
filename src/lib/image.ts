import { MAX_IMAGE_BYTES } from '../types'

const MAX_DIMENSION = 1600
// Bound the canvas a clipboard PNG conversion may allocate: a highly
// compressed image can claim absurd dimensions.
const MAX_COPY_PIXELS = 25_000_000
// Pre-decode budget for files the user attaches: a tiny solid PNG/GIF/WebP
// can declare 30,000×30,000 (multiple GB of RGBA) and crash the tab on decode.
// Real phone photos/screenshots are far below this.
const MAX_SOURCE_PIXELS = 40_000_000
const MAX_SOURCE_EDGE = 16_384
// Received images are produced by the sender's re-encode (max 1600 px edge),
// with headroom for older verbatim images still in history/transit.
const MAX_RECEIVE_PIXELS = 25_000_000

export interface ImageDimensions {
  width: number
  height: number
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = ''
  for (let i = 0; i < length && offset + i < bytes.length; i++) out += String.fromCharCode(bytes[offset + i])
  return out
}

function validDimensions(width: number, height: number): ImageDimensions | null {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 ? { width, height } : null
}

/** Read intrinsic dimensions from the image header without decoding pixels
 * (PNG, GIF, JPEG, WebP). Returns null when the header is incomplete or the
 * format is not one of these. */
export function parseImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a &&
      ascii(bytes, 12, 4) === 'IHDR') {
    return validDimensions(readU32BE(bytes, 16), readU32BE(bytes, 20))
  }
  if (bytes.length >= 10) {
    const sig = ascii(bytes, 0, 6)
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return validDimensions(bytes[6] | (bytes[7] << 8), bytes[8] | (bytes[9] << 8))
    }
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2
    let steps = 0
    while (offset + 4 <= bytes.length && steps < 200_000) {
      steps += 1
      if (bytes[offset] !== 0xff) { offset += 1; continue }
      let marker = bytes[offset + 1]
      while (marker === 0xff && offset + 2 < bytes.length) { offset += 1; marker = bytes[offset + 1] }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue }
      if (marker === 0xd9 || marker === 0xda) break
      const length = (bytes[offset + 2] << 8) | bytes[offset + 3]
      if (length < 2) break
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)
      if (isSof) {
        if (offset + 9 > bytes.length) break
        const height = (bytes[offset + 5] << 8) | bytes[offset + 6]
        const width = (bytes[offset + 7] << 8) | bytes[offset + 8]
        return validDimensions(width, height)
      }
      offset += 2 + length
    }
    return null
  }
  if (bytes.length >= 16 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    const chunk = ascii(bytes, 12, 4)
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16))
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16))
      return validDimensions(width, height)
    }
    if (chunk === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = (bytes[26] | (bytes[27] << 8)) & 0x3fff
      const height = (bytes[28] | (bytes[29] << 8)) & 0x3fff
      return validDimensions(width, height)
    }
    if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const bits = (bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24)) >>> 0
      return validDimensions(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff))
    }
  }
  return null
}

async function readBlobHead(blob: Blob, maxBytes = 262_144): Promise<Uint8Array> {
  const slice = blob.slice(0, Math.min(blob.size, maxBytes))
  return new Uint8Array(await slice.arrayBuffer())
}

function exceedsSourceBudget(dims: ImageDimensions): boolean {
  return dims.width > MAX_SOURCE_EDGE || dims.height > MAX_SOURCE_EDGE || dims.width * dims.height > MAX_SOURCE_PIXELS
}

function decodeBase64(binary: string): Uint8Array {
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** Sniff dimensions from a data URL without decoding pixels. Normal images
 * (all outputs of this app) declare their dimensions in the first few KB;
 * only when that prefix has no header (a JPEG padded with large EXIF/ICC
 * metadata) is the rest of the length-bounded payload decoded and scanned. */
export function imageDimensionsFromDataUrl(dataUrl: string): ImageDimensions | null {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  const start = comma + 1
  const payloadLength = dataUrl.length - start
  // Normal app-produced images declare dimensions in the first few dozen
  // bytes; only fall back to larger/full decodes when that tiny head has no
  // header (e.g. a JPEG padded with large EXIF/ICC metadata).
  let previous = 0
  for (const limit of [512, 131_072, payloadLength]) {
    const chars = Math.min(payloadLength, limit)
    const aligned = chars - (chars % 4)
    if (aligned <= previous) continue
    previous = aligned
    try {
      const dims = parseImageDimensions(decodeBase64(atob(dataUrl.slice(start, start + aligned))))
      if (dims) return dims
    } catch {
      return null
    }
    if (aligned >= payloadLength) return null
  }
  return null
}

/** Dimensions of a user-supplied blob before decoding it. PNG/GIF/WebP headers
 * are at the start; JPEG segments are walked by header only, so a huge EXIF
 * block before SOF cannot hide the declared dimensions. */
async function readBlobDimensions(blob: Blob): Promise<ImageDimensions | null> {
  const head = await readBlobHead(blob, 64)
  const fast = parseImageDimensions(head)
  if (fast) return fast
  if (head.length < 4 || head[0] !== 0xff || head[1] !== 0xd8) return null
  let offset = 2
  let steps = 0
  while (offset + 4 <= blob.size && steps < 2_048) {
    steps += 1
    const header = new Uint8Array(await blob.slice(offset, offset + 9).arrayBuffer())
    if (header.length < 4) return null
    if (header[0] !== 0xff) { offset += 1; continue }
    const marker = header[1]
    if (marker === 0xff) { offset += 1; continue }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue }
    if (marker === 0xd9 || marker === 0xda) return null
    const length = (header[2] << 8) | header[3]
    if (length < 2) return null
    const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)
    if (isSof) {
      if (header.length < 9) return null
      return validDimensions((header[7] << 8) | header[8], (header[5] << 8) | header[6])
    }
    offset += 2 + length
  }
  // Pathological JPEG with thousands of tiny metadata segments before SOF:
  // fail closed on attachments rather than decode without knowing dimensions.
  if (steps >= 2_048 && offset + 4 <= blob.size) {
    return { width: MAX_SOURCE_EDGE + 1, height: MAX_SOURCE_EDGE + 1 }
  }
  return null
}

/** True unless a data URL's header declares implausibly large pixel dimensions.
 * Unknown headers pass: all formats produced by this app are sniffable, and a
 * legacy image must not be dropped just because its metadata is unusual. */
export function imageFitsReceiveBudget(dataUrl: string): boolean {
  const dims = imageDimensionsFromDataUrl(dataUrl)
  if (!dims) return true
  return dims.width <= MAX_SOURCE_EDGE && dims.height <= MAX_SOURCE_EDGE && dims.width * dims.height <= MAX_RECEIVE_PIXELS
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
// Note: needsImageDownscale used to let small jpeg/webp/gif files through
// verbatim; the composer now always normalizes through downscaleToDataUrl so
// EXIF/GPS metadata is stripped and every output has bounded dimensions.

export async function downscaleToDataUrl(blob: Blob): Promise<string> {
  if (!blob.type.startsWith('image/')) throw new Error('That file is not an image. Choose a photo or screenshot instead.')
  if (blob.size > MAX_INPUT_BYTES) throw new Error('That image file is too large. Try a smaller photo or a screenshot crop.')
  // Reject absurd declared dimensions before decoding (decompression bomb).
  const declared = await readBlobDimensions(blob)
  if (declared && exceedsSourceBudget(declared)) {
    throw new Error('That image is too large in dimensions. Choose a smaller photo or a screenshot crop.')
  }
  // Normalize huge dimensions even under the byte budget: a 12MP PNG under
  // 350KB is rare, but a cheap resize saves IndexedDB quota and transfer time.
  const source = await blobToBitmap(blob)
  try {
    const { width, height } = sourceSize(source)
    if (!width || !height) throw new Error('This image could not be prepared to share.')
    if (exceedsSourceBudget({ width, height })) {
      throw new Error('That image is too large in dimensions. Choose a smaller photo or a screenshot crop.')
    }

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
  // Check declared dimensions BEFORE decoding: a small compressed bomb must
  // not be allowed to allocate gigabytes just to be rejected afterwards.
  const declared = await readBlobDimensions(blob)
  if (declared && (declared.width * declared.height > MAX_COPY_PIXELS || exceedsSourceBudget(declared))) {
    throw new Error('Image is too large to copy as a picture.')
  }
  const source = await blobToBitmap(blob)
  try {
    const { width, height } = sourceSize(source)
    if (!width || !height || width * height > MAX_COPY_PIXELS || exceedsSourceBudget({ width, height })) {
      throw new Error('Image is too large to copy as a picture.')
    }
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
