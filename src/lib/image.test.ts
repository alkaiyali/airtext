import { describe, expect, it } from 'vitest'
import { dataUrlToBlob, needsImageDownscale } from './image'
import { MAX_IMAGE_BYTES } from '../types'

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

describe('needsImageDownscale', () => {
  it('sends small webp/jpeg/gif verbatim', () => {
    expect(needsImageDownscale({ type: 'image/webp', size: 1000 })).toBe(false)
    expect(needsImageDownscale({ type: 'image/jpeg', size: 1000 })).toBe(false)
    expect(needsImageDownscale({ type: 'image/gif', size: 1000 })).toBe(false)
  })

  it('re-encodes every type the peer would reject verbatim, at any size', () => {
    // Regression: small SVG/HEIC/AVIF uploads used to be sent as-is and the
    // receiving side silently dropped them while the sender saw "sent".
    expect(needsImageDownscale({ type: 'image/png', size: 1000 })).toBe(true)
    expect(needsImageDownscale({ type: 'image/svg+xml', size: 1000 })).toBe(true)
    expect(needsImageDownscale({ type: 'image/heic', size: 1000 })).toBe(true)
    expect(needsImageDownscale({ type: 'image/avif', size: 1000 })).toBe(true)
    expect(needsImageDownscale({ type: 'image/bmp', size: 1000 })).toBe(true)
  })

  it('downscales anything over the byte budget, even a verbatim type', () => {
    expect(needsImageDownscale({ type: 'image/jpeg', size: MAX_IMAGE_BYTES + 1 })).toBe(true)
    expect(needsImageDownscale({ type: 'image/gif', size: MAX_IMAGE_BYTES + 1 })).toBe(true)
  })
})
