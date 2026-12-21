import { describe, expect, it } from 'vitest'
import {
  deriveSession,
  exportPublicKey,
  generateKeyPair,
  makeAckMac,
  makeConfirm,
  open,
  seal,
  verifyAckMac,
  verifyConfirm,
} from './crypto'

async function handshake(roomCode: string) {
  const a = await generateKeyPair()
  const b = await generateKeyPair()
  const aPub = await exportPublicKey(a)
  const bPub = await exportPublicKey(b)
  const sessionA = await deriveSession(a, bPub, roomCode, 'desktop')
  const sessionB = await deriveSession(b, aPub, roomCode, 'phone')
  return { a, b, aPub, bPub, sessionA, sessionB }
}

describe('ECDH session', () => {
  it('derives identical keys and match codes on both sides', async () => {
    const { sessionA, sessionB } = await handshake('AB12CD34')
    expect(sessionA.verifyCode).toBe(sessionB.verifyCode)
    expect(sessionA.verifyCode).toMatch(/^[0-9a-f]{4}(?: [0-9a-f]{4}){5}$/)
    expect(sessionA.verifyCode.replace(/ /g, '')).toHaveLength(24)
    const sealed = await seal(sessionA.sendKey, JSON.stringify({ text: 'secret note' }), 'clipboard-item')
    expect(await open(sessionB.receiveKey, sealed, 'clipboard-item')).toBe('{"text":"secret note"}')
    const back = await seal(sessionB.sendKey, 'reply', 'clipboard-item')
    expect(await open(sessionA.receiveKey, back, 'clipboard-item')).toBe('reply')
  })

  it('uses directional keys, so a sender cannot be fed its own ciphertext', async () => {
    const { sessionA } = await handshake('AB12CD34')
    const sealed = await seal(sessionA.sendKey, 'mine', 'clear-history')
    expect(await open(sessionA.receiveKey, sealed, 'clear-history')).toBeNull()
  })

  it('binds the message kind, so one kind cannot be replayed as another', async () => {
    const { sessionA, sessionB } = await handshake('AB12CD34')
    const sealed = await seal(sessionA.sendKey, '{"type":"clear-history","id":"x"}', 'clipboard-item')
    expect(await open(sessionB.receiveKey, sealed, 'clear-history')).toBeNull()
  })

  it('rejects IVs that are not 12 bytes', async () => {
    const { sessionA, sessionB } = await handshake('AB12CD34')
    const sealed = await seal(sessionA.sendKey, 'x', 'clipboard-item')
    const body = sealed.slice(sealed.indexOf('.') + 1)
    expect(await open(sessionB.receiveKey, `AAAAAAAAAAAAAAAAAAAAAAAA.${body}`, 'clipboard-item')).toBeNull()
  })

  it('binds keys to the room: different rooms derive different match codes', async () => {
    const a = await generateKeyPair()
    const b = await generateKeyPair()
    const bPub = await exportPublicKey(b)
    const room1 = await deriveSession(a, bPub, 'ROOM0001', 'desktop')
    const room2 = await deriveSession(a, bPub, 'ROOM0002', 'desktop')
    expect(room1.verifyCode).not.toBe(room2.verifyCode)
    const sealed = await seal(room1.sendKey, 'x', 'clipboard-item')
    expect(await open(room2.sendKey, sealed, 'clipboard-item')).toBeNull()
  })

  it('confirms key agreement and rejects tampered or reflected proofs', async () => {
    const { aPub, bPub, sessionA, sessionB } = await handshake('AB12CD34')
    const confirmA = await makeConfirm(sessionA.confirmKey, aPub, bPub)
    const confirmB = await makeConfirm(sessionB.confirmKey, bPub, aPub)
    expect(await verifyConfirm(sessionB.confirmKey, bPub, aPub, confirmA)).toBe(true)
    expect(await verifyConfirm(sessionA.confirmKey, aPub, bPub, confirmB)).toBe(true)
    expect(await verifyConfirm(sessionB.confirmKey, bPub, aPub, confirmB)).toBe(false)
    expect(await verifyConfirm(sessionB.confirmKey, bPub, aPub, 'not-valid!!!')).toBe(false)
    // A's proof is bound to B, so reflecting it back to A cannot verify.
    expect(await verifyConfirm(sessionA.confirmKey, aPub, aPub, confirmA)).toBe(false)
  })

  it('gives a MITM separate sessions with (overwhelmingly likely) different codes', async () => {
    // Attacker M sits between A and B with a keypair per leg.
    const a = await generateKeyPair()
    const b = await generateKeyPair()
    const m1 = await generateKeyPair()
    const m2 = await generateKeyPair()
    const [m1Pub, m2Pub] = await Promise.all([m1, m2].map(exportPublicKey))
    const sessionAM = await deriveSession(a, m1Pub, 'AB12CD34', 'desktop')
    const sessionBM = await deriveSession(b, m2Pub, 'AB12CD34', 'phone')
    expect(sessionAM.verifyCode).not.toBe(sessionBM.verifyCode)
    // And the attacker cannot read A's messages to B's session.
    const sealed = await seal(sessionAM.sendKey, 'secret', 'clipboard-item')
    expect(await open(sessionBM.receiveKey, sealed, 'clipboard-item')).toBeNull()
  })

  it('rejects malformed peer keys', async () => {
    const a = await generateKeyPair()
    await expect(deriveSession(a, '!!!', 'AB12CD34', 'desktop')).rejects.toThrow()
    await expect(deriveSession(a, 'AAAA', 'AB12CD34', 'desktop')).rejects.toThrow()
  })

  it('keeps the ephemeral private key non-extractable', async () => {
    const pair = await generateKeyPair()
    expect(pair.privateKey.extractable).toBe(false)
    expect(pair.publicKey.extractable).toBe(true)
    await expect(crypto.subtle.exportKey('raw', pair.privateKey)).rejects.toThrow()
  })

  it('binds delivery acks to the sender role, so a reflected ack cannot verify', async () => {
    const { sessionA, sessionB } = await handshake('AB12CD34')
    // Phone's ack for an item verifies only as the phone's role.
    const ack = await makeAckMac(sessionB.confirmKey, 'item-1', 'phone')
    expect(await verifyAckMac(sessionA.confirmKey, 'item-1', ack, 'phone')).toBe(true)
    expect(await verifyAckMac(sessionA.confirmKey, 'item-1', ack, 'desktop')).toBe(false)
    // Desktop's own ack for the same id does not verify as the peer's.
    const reflected = await makeAckMac(sessionA.confirmKey, 'item-1', 'desktop')
    expect(await verifyAckMac(sessionA.confirmKey, 'item-1', reflected, 'phone')).toBe(false)
    expect(await verifyAckMac(sessionA.confirmKey, 'item-2', ack, 'phone')).toBe(false)
  })
})
