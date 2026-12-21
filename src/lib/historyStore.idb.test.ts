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
    // IDB is the authority while it works, regardless of fallback contents.
    storage.setItem('airtext-history', JSON.stringify([
      { id: 'gone', text: 'delete me', createdAt: 2000, source: 'this device', roomId: 'ROOM0001' },
    ]))
    vi.resetModules()
    const fresh = await import('./historyStore')
    expect((await fresh.loadHistory('ROOM0001')).map((e) => e.id)).toEqual(['keep'])
  })

  it('ignores a stale fallback snapshot while IDB is healthy, and drops it on write', async () => {
    await saveEntry(entry('idb1', 'from idb', 1000), 'ROOM0001')
    // A leftover fallback snapshot from some older broken-IDB session is
    // not authoritative: IDB wins, and the next successful write removes it.
    storage.setItem('airtext-history', JSON.stringify([
      { id: 'fb1', text: 'from fallback', createdAt: 3000, source: 'this device', roomId: 'ROOM0001' },
    ]))
    expect((await loadHistory('ROOM0001')).map((e) => e.id)).toEqual(['idb1'])
    await saveEntry(entry('idb2', 'also idb', 4000), 'ROOM0001')
    expect((await loadHistory('ROOM0001')).map((e) => e.id)).toEqual(['idb2', 'idb1'])
    expect(storage.getItem('airtext-history')).toBeNull()
  })

  it('a corrupted fallback snapshot does not affect the IDB store', async () => {
    await saveEntry(entry('ok1', 'fine', 1000), 'ROOM0001')
    storage.setItem('airtext-history', JSON.stringify([
      null,
      { id: 'ok2', text: 'also fine', createdAt: 2000, source: 'this device', roomId: 'ROOM0001' },
      'garbage',
    ]))
    await expect(loadHistory('ROOM0001')).resolves.toMatchObject([{ id: 'ok1' }])
    await expect(saveEntry(entry('ok3', 'still works', 3000), 'ROOM0001')).resolves.toMatchObject([
      { id: 'ok3' }, { id: 'ok1' },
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
