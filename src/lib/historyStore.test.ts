import { beforeEach, describe, expect, it } from 'vitest'
import { clearHistory, loadHistory, normalizeHistory, saveEntry, visibleEntries } from './historyStore'
import type { ClipboardEntry } from '../types'

describe('clipboard history', () => {
  it('keeps repeated text with distinct ids (each share is its own entry)', () => {
    const result = normalizeHistory([
      { id: 'old', text: 'same', createdAt: 1, source: 'this device' },
      { id: 'new', text: 'same', createdAt: 2, source: 'other device' },
    ])
    expect(result.map((entry) => entry.id)).toEqual(['new', 'old'])
  })

  it('drops exact id duplicates, keeping the newest copy', () => {
    const result = normalizeHistory([
      { id: 'dup', text: 'same', createdAt: 1, source: 'this device' },
      { id: 'dup', text: 'same', createdAt: 2, source: 'other device' },
    ])
    expect(result).toHaveLength(1)
    expect(result[0].createdAt).toBe(2)
  })

  it('drops blank items and sorts newest first', () => {
    const result = normalizeHistory([
      { id: 'blank', text: '  ', createdAt: 3, source: 'this device' },
      { id: 'old', text: 'old', createdAt: 1, source: 'this device' },
      { id: 'new', text: 'new', createdAt: 2, source: 'this device' },
    ])
    expect(result.map((entry) => entry.id)).toEqual(['new', 'old'])
  })

  it('drops an image entry whose declared pixel dimensions are implausible', () => {
    const bytes = new Uint8Array(24)
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
    const view = new DataView(bytes.buffer)
    view.setUint32(16, 30_000)
    view.setUint32(20, 30_000)
    const bomb = `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`
    const result = normalizeHistory([
      { id: 'bomb', text: '', createdAt: 2, source: 'other device', kind: 'image', image: bomb },
      { id: 'ok', text: 'safe', createdAt: 1, source: 'this device' },
    ])
    expect(result.map((entry) => entry.id)).toEqual(['ok'])
  })
})

describe('concurrent writes', () => {
  // No indexedDB in the node test env, so the store uses its localStorage
  // fallback — the same read-modify-write shape as the IndexedDB path.
  const backing = new Map<string, string>()
  const storage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value) },
    removeItem: (key: string) => { backing.delete(key) },
  }
  const entry = (id: string, text: string, createdAt: number): ClipboardEntry => ({
    id, text, createdAt, source: 'this device',
  })

  beforeEach(() => {
    backing.clear()
    const globals = globalThis as unknown as { window: unknown; localStorage: unknown }
    globals.window = globalThis
    globals.localStorage = storage
  })

  it('keeps both entries when two shares save at the same time', async () => {
    const [fromA, fromB] = await Promise.all([
      saveEntry(entry('a1', 'from A', 1000), 'ROOM1'),
      saveEntry(entry('b2', 'from B', 2000), 'ROOM1'),
    ])
    expect(fromA.map((e) => e.id)).toEqual(['a1'])
    expect(fromB.map((e) => e.id)).toEqual(['b2', 'a1'])
    expect((await loadHistory('ROOM1')).map((e) => e.id)).toEqual(['b2', 'a1'])
  })

  it('runs save/clear/save in call order when fired together', async () => {
    const pending = [
      saveEntry(entry('s1', 'before clear', 1000), 'ROOM1'),
      clearHistory('ROOM1'),
      saveEntry(entry('s2', 'after clear', 2000), 'ROOM1'),
    ]
    await Promise.all(pending)
    expect((await loadHistory('ROOM1')).map((e) => e.id)).toEqual(['s2'])
  })
})

describe('visibleEntries', () => {
  it('shows only the active room and hides leftovers from older sessions', () => {
    const result = visibleEntries([
      { id: 'stale', text: 'from old room', createdAt: 3, source: 'this device', roomId: 'OLDRM001' },
      { id: 'current', text: 'current room item', createdAt: 2, source: 'other device', roomId: 'NEWRM001' },
      { id: 'legacy', text: 'no room tag', createdAt: 1, source: 'this device' },
    ], 'NEWRM001')
    expect(result.map((entry) => entry.id)).toEqual(['current'])
  })

  it('returns nothing without an active room', () => {
    expect(visibleEntries([{ id: 'a', text: 'x', createdAt: 1, source: 'this device', roomId: 'NEWRM001' }], '')).toEqual([])
  })
})
