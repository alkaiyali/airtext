import { describe, expect, it } from 'vitest'
import {
  MAX_CONFIRM_LENGTH,
  MAX_ID_LENGTH,
  MAX_CONTROL_FRAME_LENGTH,
  MAX_PUBKEY_LENGTH,
  MAX_RESUME_LENGTH,
  MAX_SEALED_CONTROL_LENGTH,
  MAX_SEALED_LENGTH,
  MAX_TIMESTAMP,
  parseClientMessage,
} from './protocol'

// The client suite (src/types.test.ts) pins the same literals: changing a
// bound on only one side breaks one of the two suites instead of letting
// the wire protocol drift silently.
describe('protocol bounds', () => {
  it('match the client-side literals in src/types.ts', () => {
    expect(MAX_SEALED_LENGTH).toBe(900_000)
    expect(MAX_PUBKEY_LENGTH).toBe(256)
    expect(MAX_CONFIRM_LENGTH).toBe(128)
    expect(MAX_ID_LENGTH).toBe(80)
    expect(MAX_SEALED_CONTROL_LENGTH).toBe(512)
    expect(MAX_RESUME_LENGTH).toBe(64)
    expect(MAX_TIMESTAMP).toBe(8_640_000_000_000_000)
    expect(MAX_CONTROL_FRAME_LENGTH).toBe(2_048)
  })
})

describe('worker protocol', () => {
  it('accepts hello and sealed clipboard messages', () => {
    expect(parseClientMessage({ type: 'hello', version: 1, device: 'phone' })).not.toBeNull()
    expect(parseClientMessage({ type: 'clipboard-item', id: '1', sealed: 'abc.def', createdAt: 1 })).not.toBeNull()
  })

  it('rejects unsealed clipboard messages', () => {
    expect(parseClientMessage({ type: 'clipboard-item', id: '1', text: 'plaintext', createdAt: 1 })).toBeNull()
  })

  it('accepts key-exchange messages with an optional confirmation', () => {
    expect(parseClientMessage({ type: 'key-exchange', id: 'k1', publicKey: 'abc', createdAt: 1 })).not.toBeNull()
    expect(parseClientMessage({ type: 'key-exchange', id: 'k1', publicKey: 'abc', confirm: 'def', createdAt: 1 })).not.toBeNull()
  })

  it('rejects empty ids and non-finite timestamps', () => {
    expect(parseClientMessage({ type: 'clipboard-item', id: '', sealed: 'abc.def', createdAt: 1 })).toBeNull()
    expect(parseClientMessage({ type: 'key-exchange', id: '', publicKey: 'abc', createdAt: 1 })).toBeNull()
    expect(parseClientMessage({ type: 'ack', id: '' })).toBeNull()
    expect(parseClientMessage({ type: 'clipboard-item', id: '1', sealed: 'abc.def', createdAt: NaN })).toBeNull()
    expect(parseClientMessage({ type: 'clipboard-item', id: '1', sealed: 'abc.def', createdAt: Infinity })).toBeNull()
    expect(parseClientMessage({ type: 'clipboard-item', id: '1', sealed: 'abc.def', createdAt: -5 })).toBeNull()
    expect(parseClientMessage({ type: 'clipboard-item', id: '1', sealed: 'abc.def', createdAt: 1.5 })).toBeNull()
    expect(parseClientMessage({ type: 'ping', timestamp: NaN })).toBeNull()
  })

  it('rejects non-base64url keys and empty confirmations', () => {
    expect(parseClientMessage({ type: 'key-exchange', id: 'k1', publicKey: 'not valid!!!', createdAt: 1 })).toBeNull()
    expect(parseClientMessage({ type: 'key-exchange', id: 'k1', publicKey: 'abc', confirm: '', createdAt: 1 })).toBeNull()
    expect(parseClientMessage({ type: 'key-exchange', id: 'k1', publicKey: 'abc', confirm: 'bad!!!', createdAt: 1 })).toBeNull()
  })

  it('rejects malformed key-exchange messages', () => {
    expect(parseClientMessage({ type: 'key-exchange', id: 'k1', createdAt: 1 })).toBeNull()
    expect(parseClientMessage({ type: 'key-exchange', id: 'k1', publicKey: '', createdAt: 1 })).toBeNull()
    expect(parseClientMessage({ type: 'key-exchange', id: 'k1', publicKey: 'x'.repeat(257), createdAt: 1 })).toBeNull()
    expect(parseClientMessage({ type: 'key-exchange', id: 'k1', publicKey: 'abc', confirm: 'x'.repeat(129), createdAt: 1 })).toBeNull()
  })

  it('accepts hello with an optional bounded resume token', () => {
    expect(parseClientMessage({ type: 'hello', version: 1, device: 'phone', resume: 'r'.repeat(32) })).not.toBeNull()
    expect(parseClientMessage({ type: 'hello', version: 1, device: 'phone', resume: '' })).toBeNull()
    expect(parseClientMessage({ type: 'hello', version: 1, device: 'phone', resume: 'r'.repeat(65) })).toBeNull()
  })

  it('accepts only sealed clear-history and bounded ack messages', () => {
    expect(parseClientMessage({ type: 'clear-history', sealed: 'abc.def' })).not.toBeNull()
    expect(parseClientMessage({ type: 'clear-history' })).toBeNull()
    expect(parseClientMessage({ type: 'clear-history', sealed: 'x'.repeat(513) })).toBeNull()
    expect(parseClientMessage({ type: 'ack', id: 'item-1' })).not.toBeNull()
    expect(parseClientMessage({ type: 'ack', id: 'x'.repeat(81) })).toBeNull()
  })

  it('rejects unknown and oversized messages', () => {
    expect(parseClientMessage({ type: 'nope' })).toBeNull()
    expect(parseClientMessage({ type: 'clipboard-item', id: '1', sealed: 'x'.repeat(MAX_SEALED_LENGTH + 1), createdAt: 1 })).toBeNull()
  })
})
