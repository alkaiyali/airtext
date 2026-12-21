import { afterEach, describe, expect, it } from 'vitest'
import { copyEntry } from './clipboard'
import type { ClipboardEntry } from '../types'

class FakeClipboardItem {
  static supports(): boolean { return true }
  constructor(readonly data: Record<string, Blob>) {}
}

interface StubClipboard {
  written: FakeClipboardItem[]
  texts: string[]
}

const globals = globalThis as unknown as Record<string, unknown>
const originals = {
  navigator: globals.navigator,
  fetch: globals.fetch,
  ClipboardItem: globals.ClipboardItem,
  createImageBitmap: globals.createImageBitmap,
}

function setNavigator(value: unknown): void {
  // Node's navigator global is getter-only; defineProperty replaces it.
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true })
}

function stubClipboard(behavior: { writeFails?: boolean } = {}): StubClipboard {
  const stub: StubClipboard = { written: [], texts: [] }
  globals.ClipboardItem = FakeClipboardItem
  setNavigator({
    clipboard: {
      write: async (items: FakeClipboardItem[]) => {
        if (behavior.writeFails) throw new Error('blocked')
        stub.written.push(...items)
      },
      writeText: async (text: string) => { stub.texts.push(text) },
    },
  })
  // The production CSP blocks fetch(data:), so the copy path must never use it.
  globals.fetch = async () => { throw new Error('fetch must not be used for data URLs') }
  globals.createImageBitmap = async () => ({ width: 1, height: 1, close: () => undefined })
  return stub
}

afterEach(() => {
  setNavigator(originals.navigator)
  globals.fetch = originals.fetch
  globals.ClipboardItem = originals.ClipboardItem
  globals.createImageBitmap = originals.createImageBitmap
})

const imageEntry: ClipboardEntry = {
  id: 'img-1',
  text: '',
  createdAt: 1,
  source: 'other device',
  kind: 'image',
  image: 'data:image/png;base64,iVBORw0KGgo=',
}

describe('copyEntry', () => {
  it('writes the image as an image/png ClipboardItem', async () => {
    const stub = stubClipboard()
    const result = await copyEntry(imageEntry)
    expect(result.ok).toBe(true)
    expect(Object.keys(stub.written[0].data)).toEqual(['image/png'])
  })

  it('falls back to the caption text when the clipboard write is blocked', async () => {
    const stub = stubClipboard({ writeFails: true })
    const result = await copyEntry({ ...imageEntry, text: 'a caption' })
    expect(result.ok).toBe(true)
    expect(stub.texts).toEqual(['a caption'])
  })

  it('reports an image-copy failure for an image-only entry instead of "Nothing to copy."', async () => {
    stubClipboard({ writeFails: true })
    const result = await copyEntry(imageEntry)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.message).not.toBe('Nothing to copy.')
      expect(result.message).toMatch(/image/i)
    }
  })

  it('reports unavailable image copying when the browser has no image clipboard write', async () => {
    globals.ClipboardItem = FakeClipboardItem
    setNavigator({ clipboard: {} })
    const result = await copyEntry(imageEntry)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toMatch(/image/i)
  })
})
