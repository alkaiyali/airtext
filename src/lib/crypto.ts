// Ephemeral ECDH (P-256) + HKDF-SHA256 + AES-GCM.
//
// Each connection generates a fresh keypair; the room code is only the
// rendezvous name and HKDF context — never the encryption key. A passive
// observer (or log reader) learns nothing, old sessions stay sealed after
// both sides leave (forward secrecy), and the 96-bit match code lets the two
// humans detect an active relay MITM by comparing screens.

const IV_BYTES = 12
// 96-bit match code. An active relay has to find two independent ephemeral
// secrets whose codes collide; at 96 bits that offline birthday search costs
// ~2^48 ECDH operations rather than the ~2^24 a 48-bit code allowed.
const VERIFY_BYTES = 12

export type DeviceRole = 'desktop' | 'phone'

export interface SessionKeys {
  /** Encrypts what this device sends. Directional: the peer's send key is a
   * different key, so a relay cannot reflect our own ciphertext back at us. */
  sendKey: CryptoKey
  /** Decrypts what the peer sends (the peer's sendKey). */
  receiveKey: CryptoKey
  confirmKey: CryptoKey
  /** 12 hex chars grouped as "a3f9 22c1 9b04" — identical on both sides. */
  verifyCode: string
}

function enc(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text)
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return a.length - b.length
}

function bytesToBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let binary = ''
  for (let i = 0; i < view.length; i++) binary += String.fromCharCode(view[i])
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('Invalid key encoding.')
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  // atob ignores the unused low bits of the final char, so several strings
  // decode to the same key. Peers are identified by their key *string*, so
  // only the canonical encoding may pass — a variant must not mint a second
  // identity for the same point.
  if (bytesToBase64Url(bytes) !== text) throw new Error('Invalid key encoding.')
  return bytes
}

export async function generateKeyPair(): Promise<CryptoKeyPair> {
  // The private half is non-extractable: only the public point is exported.
  // WebCrypto keeps the public key extractable when the pair is generated this way.
  return await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
}

/** Export the public half as base64url of the 65-byte uncompressed point. */
export async function exportPublicKey(pair: CryptoKeyPair): Promise<string> {
  const raw = await crypto.subtle.exportKey('raw', pair.publicKey)
  return bytesToBase64Url(raw)
}

/** Import a peer's public key; throws on malformed points or off-curve keys. */
export async function importPeerKey(publicKey: string): Promise<CryptoKey> {
  const raw = base64UrlToBytes(publicKey)
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Error('Invalid public key.')
  const jwk: JsonWebKey = {
    kty: 'EC',
    crv: 'P-256',
    x: bytesToBase64Url(raw.slice(1, 33)),
    y: bytesToBase64Url(raw.slice(33, 65)),
    ext: true,
  }
  return await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
}

/**
 * Derive the session from our keypair and the peer's public key. Deterministic:
 * both sides compute identical keys regardless of who sent first. The room
 * code binds the keys to this room (domain separation), not secrecy.
 */
export async function deriveSession(
  ownPair: CryptoKeyPair,
  peerPublicKey: string,
  roomCode: string,
  ownRole: DeviceRole,
): Promise<SessionKeys> {
  const peerRole: DeviceRole = ownRole === 'desktop' ? 'phone' : 'desktop'
  const peerKey = await importPeerKey(peerPublicKey)
  const secret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: peerKey }, ownPair.privateKey, 256),
  )
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey', 'deriveBits'])
  // Bind the FULL public points (not just the ECDH x-coordinate deriveBits
  // returns — x(Q) === x(−Q), so a negated peer point would otherwise derive
  // identical keys and the same match code) plus the room into the salt.
  // Both sides hash the same sorted concatenation, so derivation agrees
  // regardless of role.
  const ownRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ownPair.publicKey))
  const peerRaw = base64UrlToBytes(peerPublicKey)
  const [first, second] = compareBytes(ownRaw, peerRaw) <= 0 ? [ownRaw, peerRaw] : [peerRaw, ownRaw]
  const prefix = enc('airtext-e2e-v1:')
  const roomBytes = enc(`:${roomCode}`)
  const transcript = new Uint8Array(prefix.length + first.length + second.length + roomBytes.length)
  transcript.set(prefix, 0)
  transcript.set(first, prefix.length)
  transcript.set(second, prefix.length + first.length)
  transcript.set(roomBytes, prefix.length + first.length + second.length)
  const salt = await crypto.subtle.digest('SHA-256', transcript)
  const messageKeyFor = (role: DeviceRole, usages: KeyUsage[]) =>
    crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: enc(`airtext-msg-v2:${role}`) },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      usages,
    )
  // Directional usages enforced by the platform: a send key cannot decrypt
  // and a receive key cannot encrypt, so a swapped caller fails closed.
  const sendKey = await messageKeyFor(ownRole, ['encrypt'])
  const receiveKey = await messageKeyFor(peerRole, ['decrypt'])
  const confirmKey = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc('airtext-confirm-v1') },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify'],
  )
  const verifyBits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc('airtext-verify-v1') }, base, VERIFY_BYTES * 8),
  )
  // Raw secret material has done its work once the HKDF base key exists.
  secret.fill(0)
  const hex = Array.from(verifyBits, (b) => b.toString(16).padStart(2, '0')).join('')
  verifyBits.fill(0)
  // Grouped in fours so a long code is still easy to compare by eye.
  const verifyCode = (hex.match(/.{4}/g) ?? [hex]).join(' ')
  return { sendKey, receiveKey, confirmKey, verifyCode }
}

/**
 * Prove knowledge of the shared secret, bound to both ends of the transcript.
 * `transcript` carries the per-socket handshake nonces when present: a fresh
 * nonce per socket makes a replayed confirmation from a previous connection
 * fail, instead of proving a peer that is no longer there.
 */
export async function makeConfirm(
  confirmKey: CryptoKey,
  ownPublicKey: string,
  peerPublicKey: string,
  transcript = '',
): Promise<string> {
  const mac = await crypto.subtle.sign('HMAC', confirmKey, enc(confirmMessage(ownPublicKey, peerPublicKey, transcript)))
  return bytesToBase64Url(mac)
}

/** Check the peer's proof; false means mismatched keys — fail closed. */
export async function verifyConfirm(
  confirmKey: CryptoKey,
  ownPublicKey: string,
  peerPublicKey: string,
  confirm: string,
  transcript = '',
): Promise<boolean> {
  try {
    const mac = base64UrlToBytes(confirm)
    // The sender signed "sender:sender's peer"; from our side that is
    // "peer:us". Binding both keys means a reflected proof cannot validate.
    return await crypto.subtle.verify('HMAC', confirmKey, mac, enc(confirmMessage(peerPublicKey, ownPublicKey, transcript)))
  } catch {
    return false
  }
}

function confirmMessage(senderPublicKey: string, peerPublicKey: string, transcript: string): string {
  return `airtext-confirm:${senderPublicKey}:${peerPublicKey}${transcript ? `:${transcript}` : ''}`
}

/** Authenticate a delivery ack: only a holder of the session confirm key can
 * produce one, so a relay that drops an item cannot forge its receipt. The
 * sender's device role is bound into the MAC: both peers share confirmKey, so
 * without it a relay could reflect a sender's own ack (produced when the item
 * id is played back to it) and mark a dropped item delivered. */
export async function makeAckMac(confirmKey: CryptoKey, id: string, senderRole: DeviceRole): Promise<string> {
  const mac = await crypto.subtle.sign('HMAC', confirmKey, enc(`airtext-ack-v2:${senderRole}:${id}`))
  return bytesToBase64Url(mac)
}

export async function verifyAckMac(confirmKey: CryptoKey, id: string, mac: string, senderRole: DeviceRole): Promise<boolean> {
  try {
    return await crypto.subtle.verify(
      'HMAC',
      confirmKey,
      mac.length ? base64UrlToBytes(mac) : new Uint8Array(0),
      enc(`airtext-ack-v2:${senderRole}:${id}`),
    )
  } catch {
    return false
  }
}

// Encode/Decode binary data as base64 for transport, and wrap a ciphertext+iv pair.
function bytesToBase64(bytes: ArrayBuffer): string {
  let binary = ''
  const view = new Uint8Array(bytes)
  for (let i = 0; i < view.length; i++) binary += String.fromCharCode(view[i])
  return btoa(binary)
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function ivToBase64(iv: Uint8Array): string {
  return bytesToBase64(iv.slice().buffer as ArrayBuffer)
}

/** Message kinds bound into the AES-GCM additional data, so a ciphertext
 * sealed as one kind can never be accepted as another. */
export type SealedKind = 'clipboard-item' | 'clear-history'

function aadFor(kind: SealedKind): Uint8Array<ArrayBuffer> {
  return enc(`airtext-aad-v2:${kind}`)
}

export async function seal(messageKey: CryptoKey, plaintext: string, kind: SealedKind): Promise<string> {
  const iv = new Uint8Array(crypto.getRandomValues(new Uint8Array(IV_BYTES)))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aadFor(kind) },
    messageKey,
    new TextEncoder().encode(plaintext),
  )
  return `${ivToBase64(iv)}.${bytesToBase64(ciphertext)}`
}

export async function open(messageKey: CryptoKey, sealed: string, kind: SealedKind): Promise<string | null> {
  if (typeof sealed !== 'string' || !sealed.includes('.')) return null
  const dot = sealed.indexOf('.')
  if (dot <= 0 || dot >= sealed.length - 1) return null
  try {
    const iv = base64ToBytes(sealed.slice(0, dot))
    if (iv.byteLength !== IV_BYTES) return null
    const ciphertext = base64ToBytes(sealed.slice(dot + 1))
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aadFor(kind) },
      messageKey,
      ciphertext.buffer,
    )
    return new TextDecoder().decode(plaintext)
  } catch {
    return null
  }
}
