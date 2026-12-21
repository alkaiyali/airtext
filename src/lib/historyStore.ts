import { isSafeImageDataUrl, MAX_TEXT_LENGTH, type ClipboardEntry } from '../types'
import { imageFitsReceiveBudget } from './image'
import { newId } from './ids'

const DB_NAME = 'airtext'
const STORE_NAME = 'history'
const MAX_ENTRIES_PER_ROOM = 100
const MAX_ENTRIES_TOTAL = 200
const FALLBACK_KEY = 'airtext-history'
// The localStorage fallback is bounded by bytes, not just count: 200 max-size
// images are ~93 MB of base64, far past any localStorage quota. 2M chars keeps
// the snapshot comfortably inside a typical 5 MB (UTF-16) storage quota.
const FALLBACK_MAX_CHARS = 2_000_000
const FALLBACK_VERSION = 2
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
        ? isSafeImageDataUrl(entry.image) && imageFitsReceiveBudget(entry.image) &&
          (entry.text === undefined || (typeof entry.text === 'string' && entry.text.length <= MAX_TEXT_LENGTH))
        : typeof entry.text === 'string' && entry.text.trim().length > 0 && entry.text.length <= MAX_TEXT_LENGTH)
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

// Destructive changes made while IDB is failing, replayed against IDB on the
// next healthy read. Saves ride in the snapshot's entries and are merged by id
// rather than replacing the store, so a partial fallback view (a failed read
// knows nothing about the existing IDB rows) can never wipe unrelated history.
type FallbackOp =
  | { op: 'delete'; id: string; roomId: string }
  | { op: 'clear-room'; roomId: string }
  | { op: 'clear-all' }

const MAX_FALLBACK_OPS = 300

function saneOps(value: unknown): FallbackOp[] {
  if (!Array.isArray(value)) return []
  const ops: FallbackOp[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue
    const candidate = raw as Record<string, unknown>
    if (candidate.op === 'clear-all') ops.push({ op: 'clear-all' })
    else if (candidate.op === 'clear-room' && typeof candidate.roomId === 'string') {
      ops.push({ op: 'clear-room', roomId: candidate.roomId })
    } else if (candidate.op === 'delete' && typeof candidate.id === 'string' && typeof candidate.roomId === 'string') {
      ops.push({ op: 'delete', id: candidate.id, roomId: candidate.roomId })
    }
  }
  return ops
}

/** Coalesce an operation into the pending journal: clear-all supersedes
 * everything before it; a clear-room supersedes deletes in that room; a delete
 * after a clear-room is unnecessary (the snapshot already omits the entry). */
function appendOp(ops: FallbackOp[], op?: FallbackOp): FallbackOp[] {
  if (!op) return ops
  if (ops.some((existing) => existing.op === 'clear-all')) return [{ op: 'clear-all' }]
  if (op.op === 'clear-all') return [{ op: 'clear-all' }]
  if (op.op === 'clear-room') {
    return [
      ...ops.filter((existing) => !(existing.op === 'clear-room' && existing.roomId === op.roomId) && !(existing.op === 'delete' && existing.roomId === op.roomId)),
      op,
    ].slice(-MAX_FALLBACK_OPS)
  }
  if (ops.some((existing) => existing.op === 'clear-room' && existing.roomId === op.roomId)) return ops
  return [...ops.filter((existing) => !(existing.op === 'delete' && existing.id === op.id)), op].slice(-MAX_FALLBACK_OPS)
}

/** The fallback snapshot. `pending` means it was written while IndexedDB was
 * failing and must be reconciled into IDB on the next healthy read. Legacy
 * plain-array snapshots are stale snapshots from older builds: ignored while
 * IDB is healthy (see the IDB tests) and still readable when IDB is missing. */
function fallbackReadRaw(): { entries: ClipboardEntry[]; pending: boolean; legacy: boolean; ops: FallbackOp[] } {
  try {
    const value = localStorage.getItem(FALLBACK_KEY)
    if (!value) return { entries: [], pending: false, legacy: false, ops: [] }
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed)) return { entries: sane(parsed), pending: false, legacy: true, ops: [] }
    if (
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
      (parsed as { v?: unknown }).v === FALLBACK_VERSION &&
      Array.isArray((parsed as { entries?: unknown }).entries)
    ) {
      return {
        entries: sane((parsed as { entries: unknown[] }).entries),
        pending: true,
        legacy: false,
        ops: saneOps((parsed as { ops?: unknown }).ops),
      }
    }
    return { entries: [], pending: false, legacy: false, ops: [] }
  } catch {
    return { entries: [], pending: false, legacy: false, ops: [] }
  }
}

function fallbackRead(): ClipboardEntry[] {
  return fallbackReadRaw().entries
}

function removeFallback(): void {
  try { localStorage.removeItem(FALLBACK_KEY) } catch { /* storage blocked */ }
}

/** Returns false when the write did not land even after trimming (blocked
 * storage). Newest-first entries: trim oldest to fit the byte budget or quota. */
function fallbackWrite(entries: ClipboardEntry[], ops: FallbackOp[]): boolean {
  let keepCount = Math.min(entries.length, MAX_ENTRIES_TOTAL)
  for (;;) {
    const snapshot = { v: FALLBACK_VERSION, pending: true, entries: entries.slice(0, keepCount), ops }
    const serialized = JSON.stringify(snapshot)
    if (serialized.length > FALLBACK_MAX_CHARS && keepCount > 1) {
      keepCount = Math.floor(keepCount / 2)
      continue
    }
    try {
      localStorage.setItem(FALLBACK_KEY, serialized)
      return true
    } catch {
      if (keepCount > 1) {
        keepCount = Math.floor(keepCount / 2)
        continue
      }
      if (keepCount === 1) {
        keepCount = 0
        continue
      }
      return false
    }
  }
}

/** Write the fallback snapshot, appending a destructive operation to any
 * pending journal from earlier in this broken-IDB session. */
function writeFallback(entries: ClipboardEntry[], op?: FallbackOp): void {
  const raw = fallbackReadRaw()
  const ops = appendOp(raw.pending ? raw.ops : [], op)
  fallbackWrite(entries, ops)
}

// One authority rule: IndexedDB when it works, localStorage when it doesn't.
// If an IDB operation fails mid-session we latch to the fallback for the rest
// of the page session (in memory only), so a transient failure stays coherent
// until reload; a reload retries IDB and reconciles the pending fallback
// snapshot (entries merged by id, destructive ops replayed) before dropping it.
let idbBroken = false

function idbUsable(): boolean {
  return !idbBroken && typeof window !== 'undefined' && 'indexedDB' in window
}

// One connection per tab, reused: opening a fresh IDBDatabase per operation
// leaked a handle every time (none were ever closed).
let databasePromise: Promise<IDBDatabase> | null = null

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise
  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    let abandoned = false
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME, { keyPath: 'id' })
    request.onsuccess = () => {
      const db = request.result
      if (abandoned) {
        // onblocked already rejected this attempt; a late open must not leak
        // a connection or let its handlers clobber a newer databasePromise.
        db.close()
        return
      }
      // Another tab upgrading the schema: step aside and reopen next time.
      db.onversionchange = () => {
        db.close()
        if (databasePromise === promise) databasePromise = null
      }
      db.onclose = () => { if (databasePromise === promise) databasePromise = null }
      resolve(db)
    }
    request.onerror = () => reject(request.error)
    // Another connection holds the DB open for a version change: fail so
    // callers fall back instead of hanging the queue forever.
    request.onblocked = () => {
      abandoned = true
      reject(new Error('IndexedDB open blocked.'))
    }
  }).catch((error: unknown) => {
    if (databasePromise === promise) databasePromise = null
    throw error
  })
  databasePromise = promise
  return promise
}

async function readAll(): Promise<ClipboardEntry[]> {
  if (!idbUsable()) return fallbackRead()
  try {
    const db = await openDatabase()
    // new Promise, not Promise.withResolvers: that is ES2024 and missing on
    // Safari < 17.4, where it silently forced the localStorage fallback.
    const stored = await new Promise<ClipboardEntry[]>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readonly')
      const request = transaction.objectStore(STORE_NAME).getAll()
      request.onsuccess = () => resolve(sane(request.result))
      request.onerror = () => reject(request.error)
      // A transaction can abort without surfacing an error on the request;
      // without these the queue/Web Lock would hang for the rest of the session.
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB read aborted.'))
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB read failed.'))
    })
    // A pending fallback snapshot was written while IDB was failing (clears,
    // deletes, saves). Reconcile it into IDB before dropping it: replay the
    // destructive ops in order against the real store, then merge the snapshot
    // entries by id (so pre-existing unknown IDB rows survive a partial
    // fallback view, while cleared/deleted ones cannot resurrect).
    const fallback = fallbackReadRaw()
    if (!fallback.pending) {
      // A stale legacy snapshot must not linger and resurface if IDB fails
      // on a later load: IDB was just read successfully, so drop it now.
      if (fallback.legacy) removeFallback()
      return stored
    }
    const pendingEntries = sane(fallback.entries)
    let reconciled: ClipboardEntry[] = stored
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')
      const store = transaction.objectStore(STORE_NAME)
      const request = store.getAll()
      request.onsuccess = () => {
        const mergedById = new Map<string, ClipboardEntry>()
        for (const item of sane(request.result)) mergedById.set(item.id, item)
        for (const op of fallback.ops) {
          if (op.op === 'clear-all') mergedById.clear()
          else if (op.op === 'clear-room') {
            for (const [id, item] of mergedById) if (item.roomId === op.roomId) mergedById.delete(id)
          } else {
            const current = mergedById.get(op.id)
            if (current && current.roomId === op.roomId) mergedById.delete(op.id)
          }
        }
        for (const entry of pendingEntries) mergedById.set(entry.id, entry)
        reconciled = [...mergedById.values()]
          .sort((a, b) => (Number.isFinite(b.createdAt) ? b.createdAt : 0) - (Number.isFinite(a.createdAt) ? a.createdAt : 0))
          .slice(0, MAX_ENTRIES_TOTAL)
        store.clear()
        for (const entry of reconciled) store.put(entry)
      }
      request.onerror = () => reject(request.error)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    removeFallback()
    return reconciled
  } catch {
    idbBroken = true
    return fallbackRead()
  }
}

// Write only what changed. Clearing the store and re-putting every entry made
// each share rewrite up to 200 entries — every base64 image among them — so
// the phone paid serialization of hundreds of KB (or a few MB) per change.
// `merged` is the desired end state (and the cap); `put` holds the entries that
// are new or changed. Stored entries absent from `merged` are pruned.
async function writeChanges(put: ClipboardEntry[], merged: ClipboardEntry[], op?: FallbackOp): Promise<void> {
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
  if (!idbUsable()) {
    writeFallback(next, op)
    return
  }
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
        putKept.forEach((item) => store.put(item))
      }
      keys.onerror = () => reject(keys.error)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    // IDB is the authority: drop any stale fallback snapshot so it can
    // never be mistaken for current history in a later broken-IDB session.
    removeFallback()
  } catch {
    idbBroken = true
    writeFallback(next, op)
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
  await writeChanges([], kept, { op: 'delete', id, roomId })
  return visibleEntries(kept, roomId)
}

export function deleteEntry(id: string, roomId: string): Promise<ClipboardEntry[]> {
  return enqueue(() => deleteEntryImpl(id, roomId))
}

/** Clears only the given room when provided; clears everything for legacy callers. */
async function clearHistoryImpl(roomId?: string): Promise<ClipboardEntry[]> {
  if (!roomId) {
    if (!idbUsable()) {
      // Record the clear so a healthy IDB does not resurrect everything on
      // the next reload; clear-all supersedes any earlier pending journal.
      fallbackWrite([], [{ op: 'clear-all' }])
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
      removeFallback()
    } catch {
      // IDB could not be cleared: latch to the fallback, empty reads for this
      // session, and record the clear for reconciliation on the next reload.
      idbBroken = true
      fallbackWrite([], [{ op: 'clear-all' }])
    }
    return []
  }
  const all = sane(await readAll())
  const kept = all.filter((item) => item.roomId !== roomId)
  await writeChanges([], kept, { op: 'clear-room', roomId })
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
