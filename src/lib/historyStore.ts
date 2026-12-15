import type { ClipboardEntry } from '../types'

const DB_NAME = 'airtext'
const STORE_NAME = 'history'
const MAX_ENTRIES_PER_ROOM = 100
const MAX_ENTRIES_TOTAL = 200
const FALLBACK_KEY = 'airtext-history'

function normalize(entries: ClipboardEntry[]): ClipboardEntry[] {
  const seen = new Set<string>()
  return entries
    .filter((entry) => (
      entry.kind === 'image'
        ? typeof entry.image === 'string' && entry.image.length > 0
        : typeof entry.text === 'string' && entry.text.trim().length > 0
    ))
    .sort((a, b) => b.createdAt - a.createdAt)
    .filter((entry) => {
      // Dedupe by stable id: the same text shared twice is two entries with
      // distinct ids and timestamps, and collapsing them loses history.
      if (seen.has(entry.id)) return false
      seen.add(entry.id)
      return true
    })
    .slice(0, MAX_ENTRIES_PER_ROOM)
}

// Only entries belonging to the active room are visible; entries from other
// rooms stay stored but hidden until that room is rejoined.
export function visibleEntries(entries: ClipboardEntry[], roomId: string): ClipboardEntry[] {
  if (!roomId) return []
  return normalize(entries.filter((entry) => entry.roomId === roomId))
}

function fallbackRead(): ClipboardEntry[] {
  try {
    const value = localStorage.getItem(FALLBACK_KEY)
    const parsed: unknown = value ? JSON.parse(value) : []
    return Array.isArray(parsed) ? (parsed as ClipboardEntry[]) : []
  } catch {
    return []
  }
}

function fallbackWrite(entries: ClipboardEntry[]): void {
  try {
    localStorage.setItem(FALLBACK_KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES_TOTAL)))
  } catch { /* quota exceeded: keep in-memory state */ }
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
    return await new Promise<ClipboardEntry[]>((resolve, reject) => {
      const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll()
      request.onsuccess = () => resolve(request.result as ClipboardEntry[])
      request.onerror = () => reject(request.error)
    })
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
  const next = merged.slice(0, MAX_ENTRIES_TOTAL)
  if (!('indexedDB' in window)) {
    fallbackWrite(next)
    return
  }
  try {
    const db = await openDatabase()
    const wanted = new Set(next.map((item) => item.id))
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')
      const store = transaction.objectStore(STORE_NAME)
      const keys = store.getAllKeys()
      keys.onsuccess = () => {
        for (const key of keys.result) {
          if (!wanted.has(String(key))) store.delete(key)
        }
        put.forEach((item) => store.put(item))
      }
      keys.onerror = () => reject(keys.error)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  } catch {
    fallbackWrite(next)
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
  const run = mutationQueue.then(operation, operation)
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
  const all = await readAll()
  const others = all.filter((item) => item.roomId !== roomId)
  const mine = normalize([stamped, ...all.filter((item) => item.roomId === roomId)])
  // Only the new entry needs writing — and only if it survived normalization
  // (a blank payload would otherwise be stored but never shown).
  const put = mine.some((item) => item.id === stamped.id) ? [stamped] : []
  await writeChanges(put, [...mine, ...others])
  return mine
}

export function saveEntry(entry: ClipboardEntry, roomId: string): Promise<ClipboardEntry[]> {
  return enqueue(() => saveEntryImpl(entry, roomId))
}

async function deleteEntryImpl(id: string, roomId: string): Promise<ClipboardEntry[]> {
  const all = await readAll()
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
      localStorage.removeItem(FALLBACK_KEY)
      return []
    }
    try {
      const db = await openDatabase()
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readwrite')
        transaction.objectStore(STORE_NAME).clear()
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
      })
    } catch {
      localStorage.removeItem(FALLBACK_KEY)
    }
    return []
  }
  const all = await readAll()
  const kept = all.filter((item) => item.roomId !== roomId)
  await writeChanges([], kept)
  return []
}

export function clearHistory(roomId?: string): Promise<ClipboardEntry[]> {
  return enqueue(() => clearHistoryImpl(roomId))
}

export function createEntry(text: string, source: ClipboardEntry['source'], image?: string): ClipboardEntry {
  return {
    id: crypto.randomUUID(),
    text,
    createdAt: Date.now(),
    source,
    kind: image ? 'image' : 'text',
    image,
  }
}

export const historyLimit = MAX_ENTRIES_PER_ROOM
export { normalize as normalizeHistory }
