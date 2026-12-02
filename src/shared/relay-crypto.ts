import type { BridgeProvider } from './types'

export const PAIRING_CODE_PREFIX = 'OA1' as const
export const ROOM_ID_BYTES = 16
export const SECRET_BYTES = 32
export const IV_BYTES = 12
export const MAX_RELAY_PAYLOAD_BYTES = 256 * 1024

export type RelayRole = 'sender' | 'receiver'

export interface RelayWireEnvelope {
  v: 1
  role: RelayRole
  sid: string
  seq: number
  iv: string
  ct: string
}

export type RelayPlaintextMessage =
  | {
      type: 'hello'
      provider: BridgeProvider
      supportsConfig?: boolean
    }
  | {
      type: 'content'
      id: string
      seq: number
      text: string
      final: boolean
      provider: BridgeProvider
      sentAt?: number
    }
  | {
      type: 'welcome'
      streamOnlyNew: boolean
    }
  | {
      type: 'config'
      streamOnlyNew: boolean
    }

export interface ParsedPairingCode {
  pairingCode: string
  roomId: string
  secret: string
  secretBytes: Uint8Array<ArrayBuffer>
}

export type RelayControlMessage =
  | {
      type: 'relay-peer'
      receiverOnline: boolean
      senderCount: number
    }
  | {
      type: 'relay-auth-mismatch'
      sid?: string
    }

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/
const ROOM_ID_RE = /^[A-Za-z0-9_-]{22}$/
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function getWebCrypto(): Crypto {
  const c = globalThis.crypto
  if (!c?.subtle || typeof c.getRandomValues !== 'function') {
    throw new Error('Web Crypto API (crypto.subtle) is unavailable in this environment')
  }
  return c
}

function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  const encoded = textEncoder.encode(text)
  const copy = new Uint8Array(encoded.byteLength)
  copy.set(encoded)
  return copy
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> | null {
  if (!input || !BASE64URL_RE.test(input)) return null
  const padLen = (4 - (input.length % 4)) % 4
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen)
  let binary: string
  try {
    binary = atob(padded)
  } catch {
    return null
  }
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export function isValidRoomId(roomId: unknown): roomId is string {
  return typeof roomId === 'string' && ROOM_ID_RE.test(roomId)
}

export function generatePairingCode(): { pairingCode: string; roomId: string; secret: string } {
  const webCrypto = getWebCrypto()
  const roomBytes = webCrypto.getRandomValues(new Uint8Array(ROOM_ID_BYTES))
  const secretBytes = webCrypto.getRandomValues(new Uint8Array(SECRET_BYTES))
  const roomId = bytesToBase64Url(roomBytes)
  const secret = bytesToBase64Url(secretBytes)
  return {
    pairingCode: `${PAIRING_CODE_PREFIX}.${roomId}.${secret}`,
    roomId,
    secret
  }
}

export function parsePairingCode(raw: unknown): ParsedPairingCode | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const parts = trimmed.split('.')
  if (parts.length !== 3) return null
  const [prefix, roomId, secret] = parts
  if (prefix !== PAIRING_CODE_PREFIX) return null
  if (!isValidRoomId(roomId)) return null
  const roomBytes = base64UrlToBytes(roomId)
  const secretBytes = base64UrlToBytes(secret)
  if (!roomBytes || roomBytes.length !== ROOM_ID_BYTES) return null
  if (!secretBytes || secretBytes.length !== SECRET_BYTES) return null
  return {
    pairingCode: `${prefix}.${roomId}.${secret}`,
    roomId,
    secret,
    secretBytes
  }
}

export function normalizeRelayUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  let protocol = parsed.protocol.toLowerCase()
  if (protocol === 'https:') protocol = 'wss:'
  else if (protocol === 'http:') protocol = 'ws:'

  const host = parsed.hostname.toLowerCase()
  const isLoopback =
    host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  if (protocol !== 'wss:' && !(protocol === 'ws:' && isLoopback)) {
    return null
  }

  const cleanPath = parsed.pathname.replace(/\/+$/g, '')
  return `${protocol}//${parsed.host}${cleanPath}`
}

export function buildRoomWsUrl(relayUrl: string, roomId: string, role: RelayRole): string {
  const normalized = normalizeRelayUrl(relayUrl)
  if (!normalized) {
    throw new Error('Invalid relay URL (must be wss:// or https://)')
  }
  if (!isValidRoomId(roomId)) {
    throw new Error('Invalid room ID')
  }
  return `${normalized}/room/${roomId}?role=${role}`
}

export async function deriveRoomAesKey(
  roomId: string,
  secretBytes: Uint8Array
): Promise<CryptoKey> {
  if (!isValidRoomId(roomId)) {
    throw new Error('Invalid room ID')
  }
  if (secretBytes.length !== SECRET_BYTES) {
    throw new Error('Invalid room secret length')
  }
  const webCrypto = getWebCrypto()
  const baseKey = await webCrypto.subtle.importKey(
    'raw',
    toArrayBufferView(secretBytes),
    'HKDF',
    false,
    ['deriveKey']
  )
  return webCrypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encodeUtf8(roomId),
      info: encodeUtf8('onair-relay-e2ee-v1')
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

export function buildEnvelopeAad(
  roomId: string,
  role: RelayRole,
  sid: string,
  seq: number
): Uint8Array<ArrayBuffer> {
  return encodeUtf8(`${PAIRING_CODE_PREFIX}|${roomId}|${role}|${sid}|${seq}`)
}

export async function encryptRelayEnvelope(opts: {
  key: CryptoKey
  roomId: string
  role: RelayRole
  sid: string
  seq: number
  payload: RelayPlaintextMessage
}): Promise<RelayWireEnvelope> {
  const { key, roomId, role, sid, seq, payload } = opts
  if (!isValidRoomId(roomId)) throw new Error('Invalid room ID')
  if (!sid || sid.length > 64) throw new Error('Invalid sender session ID')
  if (!Number.isInteger(seq) || seq < 0) throw new Error('Invalid envelope sequence')

  const webCrypto = getWebCrypto()
  const iv = webCrypto.getRandomValues(new Uint8Array(IV_BYTES))
  const plaintext = encodeUtf8(JSON.stringify(payload))
  if (plaintext.byteLength > MAX_RELAY_PAYLOAD_BYTES) {
    throw new Error('Relay payload exceeds maximum size')
  }
  const aad = buildEnvelopeAad(roomId, role, sid, seq)

  const ctBuffer = await webCrypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: aad
    },
    key,
    plaintext
  )

  return {
    v: 1,
    role,
    sid,
    seq,
    iv: bytesToBase64Url(iv),
    ct: bytesToBase64Url(new Uint8Array(ctBuffer))
  }
}

export function isRelayWireEnvelope(value: unknown): value is RelayWireEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  return (
    obj.v === 1 &&
    (obj.role === 'sender' || obj.role === 'receiver') &&
    typeof obj.sid === 'string' &&
    obj.sid.length > 0 &&
    obj.sid.length <= 64 &&
    typeof obj.seq === 'number' &&
    Number.isInteger(obj.seq) &&
    obj.seq >= 0 &&
    typeof obj.iv === 'string' &&
    typeof obj.ct === 'string'
  )
}

export async function decryptRelayEnvelope(opts: {
  key: CryptoKey
  roomId: string
  expectedRole: RelayRole
  envelope: unknown
}): Promise<RelayPlaintextMessage> {
  const { key, roomId, expectedRole, envelope } = opts
  if (!isValidRoomId(roomId)) throw new Error('Invalid room ID')
  if (!isRelayWireEnvelope(envelope)) {
    throw new Error('Malformed relay envelope')
  }
  if (envelope.role !== expectedRole) {
    throw new Error(`Unexpected relay role: ${envelope.role}`)
  }

  const iv = base64UrlToBytes(envelope.iv)
  const ct = base64UrlToBytes(envelope.ct)
  if (!iv || iv.length !== IV_BYTES || !ct || ct.length < 16 || ct.length > MAX_RELAY_PAYLOAD_BYTES + 128) {
    throw new Error('Invalid ciphertext or IV encoding')
  }

  const webCrypto = getWebCrypto()
  const aad = buildEnvelopeAad(roomId, envelope.role, envelope.sid, envelope.seq)
  const plainBuf = await webCrypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: aad
    },
    key,
    ct
  )

  const parsed = JSON.parse(textDecoder.decode(plainBuf)) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid decrypted payload')
  }
  const msg = parsed as Record<string, unknown>
  if (msg.type === 'hello') {
    const provider = msg.provider === 'claude' ? 'claude' : 'chatgpt'
    return {
      type: 'hello',
      provider,
      supportsConfig: typeof msg.supportsConfig === 'boolean' ? msg.supportsConfig : undefined
    }
  }
  if (msg.type === 'content') {
    if (
      typeof msg.id !== 'string' ||
      typeof msg.seq !== 'number' ||
      typeof msg.text !== 'string' ||
      typeof msg.final !== 'boolean'
    ) {
      throw new Error('Invalid decrypted content message')
    }
    const provider =
      msg.provider === 'claude' || msg.provider === 'selection' ? msg.provider : 'chatgpt'
    return {
      type: 'content',
      id: msg.id,
      seq: msg.seq,
      text: msg.text,
      final: msg.final,
      provider,
      ...(typeof msg.sentAt === 'number' && Number.isFinite(msg.sentAt)
        ? { sentAt: msg.sentAt }
        : {})
    }
  }
  if (msg.type === 'welcome') {
    if (typeof msg.streamOnlyNew !== 'boolean') {
      throw new Error('Invalid decrypted welcome message')
    }
    return { type: 'welcome', streamOnlyNew: msg.streamOnlyNew }
  }
  if (msg.type === 'config') {
    if (typeof msg.streamOnlyNew !== 'boolean') {
      throw new Error('Invalid decrypted config message')
    }
    return { type: 'config', streamOnlyNew: msg.streamOnlyNew }
  }
  throw new Error('Unsupported decrypted message type')
}

