import type { ClipboardEntry } from '../types'
import { newId } from './ids'

const DB_NAME = 'airtext'
const STORE_NAME = 'history'
const MAX_ENTRIES_PER_ROOM = 100
const MAX_ENTRIES_TOTAL = 200
const FALLBACK_KEY = 'airtext-history'
// The localStorage fallback is bounded by bytes, not just count: 200 max-size
// images are ~93 MB of base64, far past any localStorage quota.
const FALLBACK_META_KEY = 'airtext-history-meta'
const FALLBACK_MAX_CHARS = 4_000_000
// A far-future createdAt (buggy/mis-set peer clock) must not pin an entry to
// the top of history forever.
const FUTURE_SKEW_MS = 5 * 60_000

/** Drop anything that is not a plausible entry object. Corrupt records
 * (null elements, legacy shapes) must never throw through the store. */
function sane(entries: unknown): ClipboardEntry[] {
  if (!Array.isArray(entries)) return []
  return entries.filter(
    (entry): entry is ClipboardEntry =>
      typeof entry === 'object' && entry !== null && typeof (entry as ClipboardEntry).id === 'string',
  )
}

function normalize(entries: ClipboardEntry[]): ClipboardEntry[] {
  const seen = new Set<string>()
  const now = Date.now()
  return sane(entries)
    .filter((entry) => (
      typeof entry.id === 'string' && entry.id.length > 0 &&
      typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) &&
      (entry.kind === 'image'
        ? typeof entry.image === 'string' && entry.image.length > 0
        : typeof entry.text === 'string' && entry.text.trim().length > 0)
    ))
    // Sort/dedupe on RAW timestamps first (clamping collapses distinct
    // future stamps to one value, which would scramble both), then clamp.
    .sort((a, b) => b.createdAt - a.createdAt)
    .filter((entry) => {
      // Dedupe by stable id: the same text shared twice is two entries with
      // distinct ids and timestamps, and collapsing them loses history.
      if (seen.has(entry.id)) return false
      seen.add(entry.id)
      return true
    })
    .map((entry) => ({
      ...entry,
      text: typeof entry.text === 'string' ? entry.text : '',
      createdAt: Math.min(entry.createdAt, now + FUTURE_SKEW_MS),
    }))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_ENTRIES_PER_ROOM)
}

// Only entries belonging to the active room are visible; entries from other
// rooms stay stored but hidden until that room is rejoined.
export function visibleEntries(entries: ClipboardEntry[], roomId: string): ClipboardEntry[] {
  if (!roomId) return []
  return normalize(sane(entries).filter((entry) => entry.roomId === roomId))
}

function fallbackRead(): ClipboardEntry[] {
  try {
    const value = localStorage.getItem(FALLBACK_KEY)
    return sane(value ? JSON.parse(value) : [])
  } catch {
    return []
  }
}

function removeFallback(): void {
  try { localStorage.removeItem(FALLBACK_KEY) } catch { /* storage blocked */ }
}

/** Returns false when the write did not land (quota/blocked storage) so
 * callers never bump the authority meta for a snapshot that was not saved. */
function fallbackWrite(entries: ClipboardEntry[]): boolean {
  try {
    // Newest-first (callers sort before slicing): keep whole entries until
    // the serialized form would exceed the byte budget.
    const kept: ClipboardEntry[] = []
    let chars = 2
    for (const entry of entries.slice(0, MAX_ENTRIES_TOTAL)) {
      const size = JSON.stringify(entry).length + 1
      if (kept.length > 0 && chars + size > FALLBACK_MAX_CHARS) break
      kept.push(entry)
      chars += size
    }
    localStorage.setItem(FALLBACK_KEY, JSON.stringify(kept))
    return true
  } catch {
    return false
  }
}

// Two stores, one authority: whichever was written last wins. A failed
// IndexedDB write falls back to localStorage and marks it newer, so a later
// successful IDB read of the stale copy can never resurrect deleted entries
// or lose fresh ones (and vice versa). Timestamps strictly increase.
interface StoreMeta { fallback: number; idb: number }

function storeMeta(): StoreMeta {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(FALLBACK_META_KEY) ?? '')
    if (parsed && typeof parsed === 'object') {
      const meta = parsed as Partial<StoreMeta>
      return {
        fallback: typeof meta.fallback === 'number' && Number.isFinite(meta.fallback) ? meta.fallback : 0,
        idb: typeof meta.idb === 'number' && Number.isFinite(meta.idb) ? meta.idb : 0,
      }
    }
  } catch { /* storage blocked or absent */ }
  return { fallback: 0, idb: 0 }
}

function markStored(which: 'fallback' | 'idb'): boolean {
  try {
    const meta = storeMeta()
    const ts = Math.max(Date.now(), meta.fallback + 1, meta.idb + 1)
    localStorage.setItem(FALLBACK_META_KEY, JSON.stringify({ ...meta, [which]: ts }))
    return true
  } catch {
    return false
  }
}

function resetMeta(): void {
  try { localStorage.removeItem(FALLBACK_META_KEY) } catch { /* storage blocked */ }
}

function fallbackIsNewer(): boolean {
  const meta = storeMeta()
  return meta.fallback > meta.idb
}

// One connection per tab, reused: opening a fresh IDBDatabase per operation
// leaked a handle every time (none were ever closed).
let databasePromise: Promise<IDBDatabase> | null = null

function openDatabase(): Promise<IDBDatabase> {
  databasePromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME, { keyPath: 'id' })
    request.onsuccess = () => {
      const db = request.result
      // Another tab upgrading the schema: step aside and reopen next time.
      db.onversionchange = () => {
        db.close()
        databasePromise = null
      }
      db.onclose = () => { databasePromise = null }
      resolve(db)
    }
    request.onerror = () => reject(request.error)
    // Another connection holds the DB open for a version change: fail so
    // callers fall back instead of hanging the queue forever.
    request.onblocked = () => reject(new Error('IndexedDB open blocked.'))
  }).catch((error: unknown) => {
    databasePromise = null
    throw error
  })
  return databasePromise
}

async function readAll(): Promise<ClipboardEntry[]> {
  if (!('indexedDB' in window)) return fallbackRead()
  try {
    const db = await openDatabase()
    // new Promise, not Promise.withResolvers: that is ES2024 and missing on
    // Safari < 17.4, where it silently forced the localStorage fallback.
    const fromIdb = await new Promise<ClipboardEntry[]>((resolve, reject) => {
      const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll()
      request.onsuccess = () => resolve(sane(request.result))
      request.onerror = () => reject(request.error)
    })
    // A fallback write after the last successful IDB write is newer truth.
    return fallbackIsNewer() ? fallbackRead() : fromIdb
  } catch {
    return fallbackRead()
  }
}

// Write only what changed. Clearing the store and re-putting every entry made
// each share rewrite up to 200 entries — every base64 image among them — so
// the phone paid serialization of hundreds of KB (or a few MB) per change.
// `merged` is the desired end state (and the cap); `put` holds the entries that
// are new or changed. Stored entries absent from `merged` are pruned.
async function writeChanges(put: ClipboardEntry[], merged: ClipboardEntry[]): Promise<void> {
  // Global dedupe by id (newest copy wins, incl. cross-room duplicates) and
  // prune by recency across all rooms, not storage order.
  const byId = new Map<string, ClipboardEntry>()
  for (const item of sane(merged)) {
    const existing = byId.get(item.id)
    if (!existing || (Number.isFinite(item.createdAt) ? item.createdAt : 0) >= (Number.isFinite(existing.createdAt) ? existing.createdAt : 0)) {
      byId.set(item.id, item)
    }
  }
  const next = [...byId.values()]
    .sort((a, b) => (Number.isFinite(b.createdAt) ? b.createdAt : 0) - (Number.isFinite(a.createdAt) ? a.createdAt : 0))
    .slice(0, MAX_ENTRIES_TOTAL)
  const wanted = new Set(next.map((item) => item.id))
  // Never re-insert an entry the cap just pruned.
  const putKept = put.filter((item) => wanted.has(item.id))
  if (!('indexedDB' in window)) {
    if (fallbackWrite(next)) markStored('fallback')
    return
  }
  // Always try IDB first — even when the fallback is currently newer — so a
  // transient IDB failure recovers on the next write instead of latching
  // the user onto the small localStorage store forever. `next` was computed
  // from the authoritative read, so a successful IDB write here is a safe
  // migration back — migrating means putting every entry, not just the
  // changed one, before the fallback snapshot is dropped.
  const migrateAll = fallbackIsNewer() ? next : putKept
  try {
    const db = await openDatabase()
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')
      const store = transaction.objectStore(STORE_NAME)
      const keys = store.getAllKeys()
      keys.onsuccess = () => {
        for (const key of keys.result) {
          if (!wanted.has(String(key))) store.delete(key)
        }
        migrateAll.forEach((item) => store.put(item))
      }
      keys.onerror = () => reject(keys.error)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    // Only drop the fallback snapshot once the IDB marker actually landed;
    // otherwise the meta may still point at a snapshot we just deleted.
    if (markStored('idb')) removeFallback()
  } catch {
    if (fallbackWrite(next)) markStored('fallback')
  }
}

// Every operation is a read-modify-write over the whole store, and callers
// fire them concurrently (an incoming share saving while your own share
// saves). Without serialisation both read the same stale snapshot and the
// later write — which prunes keys absent from its merged set — silently
// deletes the earlier entry. A promise-chain queue makes each operation
// atomic with respect to the others in this tab, in call order.
let mutationQueue: Promise<void> = Promise.resolve()

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  // Same-tab queue plus a Web Lock where available: two tabs of the same
  // profile must not interleave read-modify-write either.
  const runLocked = (): Promise<T> => {
    const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined
    if (locks && typeof locks.request === 'function') {
      return locks.request('airtext-history', operation)
    }
    return operation()
  }
  const run = mutationQueue.then(runLocked, runLocked)
  mutationQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

async function loadHistoryImpl(roomId: string): Promise<ClipboardEntry[]> {
  return visibleEntries(await readAll(), roomId)
}

export function loadHistory(roomId: string): Promise<ClipboardEntry[]> {
  return enqueue(() => loadHistoryImpl(roomId))
}

async function saveEntryImpl(entry: ClipboardEntry, roomId: string): Promise<ClipboardEntry[]> {
  // Stamp the room and preserve other rooms: a new session must not inherit
  // old items visibly, but rejoining an older room still finds its trail
  // until global pruning drops it.
  const stamped: ClipboardEntry = { ...entry, roomId }
  const all = sane(await readAll())
  const others = all.filter((item) => item.roomId !== roomId)
  const mine = normalize([stamped, ...all.filter((item) => item.roomId === roomId)])
  // Only the new entry needs writing — and only if it survived normalization
  // (a blank payload would otherwise be stored but never shown), and only if
  // it is not an older replay of an id already stored with newer content.
  const existing = all.find((item) => item.id === stamped.id)
  // Put the NORMALIZED copy (future-clamped) so the IDB branch persists the
  // same data the fallback branch would — never the raw stamped entry.
  const mineCopy = mine.find((item) => item.id === stamped.id)
  const put = mineCopy && (!existing || stamped.createdAt >= (existing.createdAt ?? 0))
    ? [mineCopy]
    : []
  await writeChanges(put, [...mine, ...others])
  return mine
}

export function saveEntry(entry: ClipboardEntry, roomId: string): Promise<ClipboardEntry[]> {
  return enqueue(() => saveEntryImpl(entry, roomId))
}

async function deleteEntryImpl(id: string, roomId: string): Promise<ClipboardEntry[]> {
  const all = sane(await readAll())
  const kept = all.filter((item) => !(item.id === id && item.roomId === roomId))
  await writeChanges([], kept)
  return visibleEntries(kept, roomId)
}

export function deleteEntry(id: string, roomId: string): Promise<ClipboardEntry[]> {
  return enqueue(() => deleteEntryImpl(id, roomId))
}

/** Clears only the given room when provided; clears everything for legacy callers. */
async function clearHistoryImpl(roomId?: string): Promise<ClipboardEntry[]> {
  if (!roomId) {
    if (!('indexedDB' in window)) {
      removeFallback()
      resetMeta()
      return []
    }
    try {
      const db = await openDatabase()
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readwrite')
        transaction.objectStore(STORE_NAME).clear()
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
        transaction.onabort = () => reject(transaction.error)
      })
      // Only once IDB is actually empty: drop the fallback snapshot and
      // re-point authority at IDB. Deleting them first would resurrect the
      // IDB copy we just failed to clear (meta would say IDB is truth).
      if (markStored('idb')) removeFallback()
    } catch {
      // IDB could not be cleared: the empty fallback becomes authority so
      // reads stay empty instead of resurrecting the uncleared IDB copy.
      if (fallbackWrite([])) markStored('fallback')
    }
    return []
  }
  const all = sane(await readAll())
  const kept = all.filter((item) => item.roomId !== roomId)
  await writeChanges([], kept)
  return []
}

export function clearHistory(roomId?: string): Promise<ClipboardEntry[]> {
  return enqueue(() => clearHistoryImpl(roomId))
}

export function createEntry(text: string, source: ClipboardEntry['source'], image?: string): ClipboardEntry {
  return {
    id: newId(),
    text,
    createdAt: Date.now(),
    source,
    kind: image ? 'image' : 'text',
    image,
  }
}

export const historyLimit = MAX_ENTRIES_PER_ROOM
export { normalize as normalizeHistory }
