// crypto.randomUUID is missing on older Safari/WebViews and insecure
// contexts; entry ids only need uniqueness, not RFC form.
let fallbackCounter = 0

export function newId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch { /* fall through */ }
  try {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  } catch {
    // No crypto global at all (exotic WebViews): uniqueness from time +
    // counter + Math.random is enough for a history entry id.
    fallbackCounter += 1
    return `id-${Date.now().toString(36)}-${fallbackCounter.toString(36)}-${Math.floor(Math.random() * 0xffffffff).toString(16)}`
  }
}
