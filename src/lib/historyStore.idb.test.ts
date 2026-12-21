import { beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { clearHistory, loadHistory, saveEntry, deleteEntry } from './historyStore'
import type { ClipboardEntry } from '../types'

// The node test env has no IndexedDB, so the main suite only exercises the
// localStorage fallback. These tests run the real IDB branch (transactions,
// pruning deletes) against fake-indexeddb, including the IDB/fallback
// authority handoff.
const backing = new Map<string, string>()
const storage = {
  getItem: (key: string) => backing.get(key) ?? null,
  setItem: (key: string, value: string) => { backing.set(key, value) },
  removeItem: (key: string) => { backing.delete(key) },
}

const entry = (id: string, text: string, createdAt: number): ClipboardEntry => ({
  id, text, createdAt, source: 'this device',
})

beforeEach(async () => {
  backing.clear()
  const globals = globalThis as unknown as { window: unknown; localStorage: unknown }
  globals.window = globalThis
  globals.localStorage = storage
  await clearHistory()
})

describe('history store on IndexedDB', () => {
  it('round-trips entries and keeps rooms scoped', async () => {
    await saveEntry(entry('a1', 'one', 1000), 'ROOM0001')
    await saveEntry(entry('b2', 'two', 2000), 'ROOM0002')
    expect((await loadHistory('ROOM0001')).map((e) => e.id)).toEqual(['a1'])
    expect((await loadHistory('ROOM0002')).map((e) => e.id)).toEqual(['b2'])
  })

  it('deletes persist through a fresh module load (no fallback resurrection)', async () => {
    await saveEntry(entry('keep', 'keep me', 1000), 'ROOM0001')
    await saveEntry(entry('gone', 'delete me', 2000), 'ROOM0001')
    await deleteEntry('gone', 'ROOM0001')
    // A stale fallback snapshot containing the deleted entry must not win:
    // successful IDB writes remove it, and its meta stays older.
    storage.setItem('airtext-history', JSON.stringify([
      { id: 'gone', text: 'delete me', createdAt: 2000, source: 'this device', roomId: 'ROOM0001' },
    ]))
    storage.setItem('airtext-history-meta', JSON.stringify({ fallback: 1, idb: 2 }))
    vi.resetModules()
    const fresh = await import('./historyStore')
    expect((await fresh.loadHistory('ROOM0001')).map((e) => e.id)).toEqual(['keep'])
  })

  it('honours a newer fallback snapshot as authoritative after an IDB failure', async () => {
    await saveEntry(entry('idb1', 'from idb', 1000), 'ROOM0001')
    // Simulate: an IDB write failed, the fallback was written instead, and
    // its meta is newer. Reads must see the fallback state.
    storage.setItem('airtext-history', JSON.stringify([
      { id: 'fb1', text: 'from fallback', createdAt: 3000, source: 'this device', roomId: 'ROOM0001' },
    ]))
    storage.setItem('airtext-history-meta', JSON.stringify({ fallback: 9_999_999_999_999, idb: 1 }))
    expect((await loadHistory('ROOM0001')).map((e) => e.id)).toEqual(['fb1'])
    // A save now lands in the fallback too and stays readable.
    await saveEntry(entry('fb2', 'also fallback', 4000), 'ROOM0001')
    expect((await loadHistory('ROOM0001')).map((e) => e.id)).toEqual(['fb2', 'fb1'])
  })

  it('survives a corrupted fallback record mixed with valid entries', async () => {
    await saveEntry(entry('ok1', 'fine', 1000), 'ROOM0001')
    storage.setItem('airtext-history', JSON.stringify([
      null,
      { id: 'ok2', text: 'also fine', createdAt: 2000, source: 'this device', roomId: 'ROOM0001' },
      'garbage',
    ]))
    storage.setItem('airtext-history-meta', JSON.stringify({ fallback: 9_999_999_999_999, idb: 1 }))
    await expect(loadHistory('ROOM0001')).resolves.toMatchObject([{ id: 'ok2' }])
    await expect(saveEntry(entry('ok3', 'still works', 3000), 'ROOM0001')).resolves.toMatchObject([
      { id: 'ok3' }, { id: 'ok2' },
    ])
  })

  it('clearing a room leaves other rooms intact', async () => {
    await saveEntry(entry('a1', 'one', 1000), 'ROOM0001')
    await saveEntry(entry('b2', 'two', 2000), 'ROOM0002')
    await clearHistory('ROOM0001')
    expect(await loadHistory('ROOM0001')).toEqual([])
    expect((await loadHistory('ROOM0002')).map((e) => e.id)).toEqual(['b2'])
  })
})
