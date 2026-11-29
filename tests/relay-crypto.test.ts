import { describe, expect, it } from 'vitest'
import {
  buildRoomWsUrl,
  bytesToBase64Url,
  base64UrlToBytes,
  decryptRelayEnvelope,
  deriveRoomAesKey,
  encryptRelayEnvelope,
  generatePairingCode,
  normalizeRelayUrl,
  parsePairingCode
} from '../src/shared/relay-crypto'

describe('Shared Remote Relay E2EE Crypto (M1)', () => {
  it('generates and parses OA1.<roomId>.<secret> pairing codes accurately', () => {
    const generated = generatePairingCode()
    expect(generated.pairingCode).toMatch(/^OA1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/)

    const parsed = parsePairingCode(`  ${generated.pairingCode}  `)
    expect(parsed).not.toBeNull()
    expect(parsed?.roomId).toBe(generated.roomId)
    expect(parsed?.secret).toBe(generated.secret)
    expect(parsed?.secretBytes.byteLength).toBe(32)

    expect(parsePairingCode('')).toBeNull()
    expect(parsePairingCode('OA2.abc.def')).toBeNull()
    expect(parsePairingCode(`OA1.${generated.roomId}.short`)).toBeNull()
    expect(parsePairingCode(`OA1.short.${generated.secret}`)).toBeNull()
    expect(parsePairingCode(`OA1.${generated.roomId}.${generated.secret}.extra`)).toBeNull()
  })

  it('validates and normalizes relay URLs (wss/https remote + loopback ws for local dev)', () => {
    expect(normalizeRelayUrl('https://onair-relay.example.workers.dev/')).toBe(
      'wss://onair-relay.example.workers.dev'
    )
    expect(normalizeRelayUrl('wss://onair-relay.example.workers.dev/sub/')).toBe(
      'wss://onair-relay.example.workers.dev/sub'
    )
    expect(normalizeRelayUrl('http://127.0.0.1:8787')).toBe('ws://127.0.0.1:8787')
    expect(normalizeRelayUrl('ws://localhost:8787/')).toBe('ws://localhost:8787')

    // Reject plaintext ws:// for non-loopback hosts
    expect(normalizeRelayUrl('ws://onair-relay.example.workers.dev')).toBeNull()
    expect(normalizeRelayUrl('ftp://example.com')).toBeNull()
    expect(normalizeRelayUrl('not-a-url')).toBeNull()

    const { roomId } = generatePairingCode()
    expect(buildRoomWsUrl('https://relay.example.workers.dev', roomId, 'receiver')).toBe(
      `wss://relay.example.workers.dev/room/${roomId}?role=receiver`
    )
  })

  it('encrypts and decrypts payloads with HKDF + AES-256-GCM and fresh random IVs', async () => {
    const pair = parsePairingCode(generatePairingCode().pairingCode)!
    const senderKey = await deriveRoomAesKey(pair.roomId, pair.secretBytes)
    const receiverKey = await deriveRoomAesKey(pair.roomId, pair.secretBytes)

    const payload = {
      type: 'content' as const,
      id: 'reply-1',
      seq: 1,
      text: 'Unicode 🚀 Café résumé — '.repeat(1500),
      final: false,
      provider: 'chatgpt' as const,
      sentAt: 123456.78
    }

    const env1 = await encryptRelayEnvelope({
      key: senderKey,
      roomId: pair.roomId,
      role: 'sender',
      sid: 'sender-session-1',
      seq: 1,
      payload
    })
    const env2 = await encryptRelayEnvelope({
      key: senderKey,
      roomId: pair.roomId,
      role: 'sender',
      sid: 'sender-session-1',
      seq: 2,
      payload
    })

    // Fresh random 96-bit IVs ensure ciphertexts differ even for identical plaintexts
    expect(env1.iv).not.toBe(env2.iv)
    expect(env1.ct).not.toBe(env2.ct)
    expect(env1.ct).not.toContain('Unicode')

    const decrypted = await decryptRelayEnvelope({
      key: receiverKey,
      roomId: pair.roomId,
      expectedRole: 'sender',
      envelope: env1
    })
    expect(decrypted).toEqual(payload)
  })

  it('rejects wrong secret keys, tampered AAD metadata, role swaps, and cross-room splicing', async () => {
    const pairA = parsePairingCode(generatePairingCode().pairingCode)!
    const pairB = parsePairingCode(generatePairingCode().pairingCode)!

    const keyA = await deriveRoomAesKey(pairA.roomId, pairA.secretBytes)
    const wrongKey = await deriveRoomAesKey(pairA.roomId, pairB.secretBytes)
    const crossRoomKey = await deriveRoomAesKey(pairB.roomId, pairA.secretBytes)

    const env = await encryptRelayEnvelope({
      key: keyA,
      roomId: pairA.roomId,
      role: 'sender',
      sid: 'sid-1',
      seq: 7,
      payload: { type: 'hello', provider: 'claude', supportsConfig: true }
    })

    // Wrong key
    await expect(
      decryptRelayEnvelope({
        key: wrongKey,
        roomId: pairA.roomId,
        expectedRole: 'sender',
        envelope: env
      })
    ).rejects.toThrow()

    // Tampered wire seq breaks AAD check
    await expect(
      decryptRelayEnvelope({
        key: keyA,
        roomId: pairA.roomId,
        expectedRole: 'sender',
        envelope: { ...env, seq: 8 }
      })
    ).rejects.toThrow()

    // Tampered sid breaks AAD check
    await expect(
      decryptRelayEnvelope({
        key: keyA,
        roomId: pairA.roomId,
        expectedRole: 'sender',
        envelope: { ...env, sid: 'sid-2' }
      })
    ).rejects.toThrow()

    // Role swap rejected
    await expect(
      decryptRelayEnvelope({
        key: keyA,
        roomId: pairA.roomId,
        expectedRole: 'receiver',
        envelope: env
      })
    ).rejects.toThrow()

    // Cross-room splice rejected
    await expect(
      decryptRelayEnvelope({
        key: crossRoomKey,
        roomId: pairB.roomId,
        expectedRole: 'sender',
        envelope: env
      })
    ).rejects.toThrow()
  })

  it('round-trips arbitrary bytes cleanly via base64url', () => {
    const raw = new Uint8Array([0, 1, 2, 62, 63, 127, 128, 254, 255])
    const encoded = bytesToBase64Url(raw)
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(Array.from(base64UrlToBytes(encoded)!)).toEqual(Array.from(raw))
    expect(base64UrlToBytes('bad+chars!')).toBeNull()
  })
})

