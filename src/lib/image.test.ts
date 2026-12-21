import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  dataUrlToBlob,
  dataUrlToPngBlob,
  imageDimensionsFromDataUrl,
  imageFitsReceiveBudget,
  parseImageDimensions,
} from './image'

describe('dataUrlToBlob', () => {
  it('decodes base64 data URLs without fetch (blocked by the CSP)', async () => {
    const blob = dataUrlToBlob('data:image/png;base64,aGVsbG8=')
    expect(blob.type).toBe('image/png')
    expect(await blob.text()).toBe('hello')
  })

  it('rejects non-base64 data URLs', () => {
    expect(() => dataUrlToBlob('https://example.com/a.png')).toThrow()
  })
})

function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes
}

function gifHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(10)
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  bytes[6] = width & 0xff
  bytes[7] = width >> 8
  bytes[8] = height & 0xff
  bytes[9] = height >> 8
  return bytes
}

function webpVp8xHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30)
  bytes.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58])
  const w = width - 1
  const h = height - 1
  bytes[24] = w & 0xff
  bytes[25] = (w >> 8) & 0xff
  bytes[26] = (w >> 16) & 0xff
  bytes[27] = h & 0xff
  bytes[28] = (h >> 8) & 0xff
  bytes[29] = (h >> 16) & 0xff
  return bytes
}

function jpegHeader(width: number, height: number): Uint8Array {
  // SOI + APP0 (16-byte segment) + SOF0 (17-byte segment) with the dimensions.
  const bytes = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ])
  return bytes
}

function dataUrlFor(bytes: Uint8Array, type = 'image/png'): string {
  return `data:${type};base64,${Buffer.from(bytes).toString('base64')}`
}

/** JPEG with several hundred KB of APP1 metadata before SOF: the dimensions
 * are only visible after walking past the padding. */
function paddedJpeg(width: number, height: number): Uint8Array {
  const segments: number[] = [0xff, 0xd8]
  let paddingLeft = 330_000
  while (paddingLeft > 0) {
    const dataLength = Math.min(65_533, paddingLeft)
    const length = dataLength + 2
    segments.push(0xff, 0xe1, length >> 8, length & 0xff)
    for (let i = 0; i < dataLength; i++) segments.push(0)
    paddingLeft -= dataLength
  }
  segments.push(
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  )
  return new Uint8Array(segments)
}

const globals = globalThis as unknown as Record<string, unknown>
const originalBitmap = globals.createImageBitmap
afterEach(() => {
  globals.createImageBitmap = originalBitmap
})

describe('parseImageDimensions', () => {
  it('reads PNG, GIF, JPEG and WebP headers without decoding', () => {
    expect(parseImageDimensions(pngHeader(320, 240))).toEqual({ width: 320, height: 240 })
    expect(parseImageDimensions(gifHeader(640, 480))).toEqual({ width: 640, height: 480 })
    expect(parseImageDimensions(jpegHeader(1024, 768))).toEqual({ width: 1024, height: 768 })
    expect(parseImageDimensions(webpVp8xHeader(800, 600))).toEqual({ width: 800, height: 600 })
  })

  it('returns null for truncated or unrecognized headers', () => {
    expect(parseImageDimensions(new Uint8Array([1, 2, 3]))).toBeNull()
    expect(parseImageDimensions(pngHeader(10, 10).slice(0, 20))).toBeNull()
    expect(parseImageDimensions(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]))).toBeNull()
  })
})

describe('image dimension budget', () => {
  it('rejects a small data URL that declares huge pixel dimensions', () => {
    const bomb = dataUrlFor(pngHeader(30_000, 30_000))
    expect(imageDimensionsFromDataUrl(bomb)).toEqual({ width: 30_000, height: 30_000 })
    expect(imageFitsReceiveBudget(bomb)).toBe(false)
    expect(imageFitsReceiveBudget(dataUrlFor(pngHeader(1600, 1200)))).toBe(true)
  })

  it('rejects an oversized declared copy before any decode is attempted', async () => {
    const bitmap = vi.fn()
    globals.createImageBitmap = bitmap
    const bomb = dataUrlFor(pngHeader(40_000, 40_000))
    await expect(dataUrlToPngBlob(bomb)).rejects.toThrow(/too large/)
    expect(bitmap).not.toHaveBeenCalled()
  })

  it('sees past large JPEG metadata padding on both data URLs and attachments', async () => {
    const bitmap = vi.fn()
    globals.createImageBitmap = bitmap
    const padded = paddedJpeg(30_000, 30_000)
    const url = dataUrlFor(padded, 'image/jpeg')
    expect(imageDimensionsFromDataUrl(url)).toEqual({ width: 30_000, height: 30_000 })
    expect(imageFitsReceiveBudget(url)).toBe(false)
    const { downscaleToDataUrl } = await import('./image')
    await expect(downscaleToDataUrl(new Blob([padded.buffer as ArrayBuffer], { type: 'image/jpeg' }))).rejects.toThrow(/dimensions/)
    expect(bitmap).not.toHaveBeenCalled()
  })
})
