import { createServer, type Socket } from 'net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer, WebSocket } from 'ws'
import { RelayClient, type RelayClientStatus } from '../src/main/relay-client'
import {
  MAX_RELAY_PAYLOAD_BYTES,
  decryptRelayEnvelope,
  deriveRoomAesKey,
  encryptRelayEnvelope,
  generatePairingCode,
  isRelayWireEnvelope,
  parsePairingCode
} from '../src/shared/relay-crypto'
import type { ContentIncomingPayload } from '../src/shared/types'

interface MockRelayHandle {
  url: string
  wss: WebSocketServer
  connections: WebSocket[]
  close: () => Promise<void>
}

async function startMockRelay(): Promise<MockRelayHandle> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const connections: WebSocket[] = []
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
  const addr = wss.address()
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0
  wss.on('connection', (ws) => {
    connections.push(ws)
  })
  return {
    url: `http://127.0.0.1:${port}`,
    wss,
    connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const ws of connections) {
          try {
            ws.terminate()
          } catch {
            /* ignore */
          }
        }
        wss.close(() => resolve())
      })
  }
}

function waitForCondition(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      if (check()) {
        resolve()
        return
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error('Timed out waiting for condition'))
        return
      }
      setTimeout(tick, 15)
    }
    tick()
  })
}

describe('RelayClient (M5 E2E & lifecycle)', () => {
  const clients: RelayClient[] = []
  const relays: MockRelayHandle[] = []

  afterEach(async () => {
    for (const c of clients) {
      await c.stop()
    }
    clients.length = 0
    for (const r of relays) {
      await r.close()
    }
    relays.length = 0
  })

  it('reports clear configuration errors without opening a socket', async () => {
    const statuses: RelayClientStatus[] = []
    const client = new RelayClient(
      { relayUrl: '', pairingCode: null },
      { onContent: () => {}, onStatusChange: (s) => statuses.push(s) }
    )
    clients.push(client)

    const s1 = await client.start()
    expect(s1.remoteState).toBe('error')
    expect(s1.remoteError).toMatch(/Worker URL/i)

    const s2 = await client.updateConfig({ relayUrl: 'ftp://invalid.example', pairingCode: null })
    expect(s2.remoteState).toBe('error')
    expect(s2.remoteError).toMatch(/Invalid Relay URL/i)

    const s3 = await client.updateConfig({
      relayUrl: 'https://relay.example.workers.dev',
      pairingCode: null
    })
    expect(s3.remoteState).toBe('error')
    expect(s3.remoteError).toMatch(/pairing code/i)
  })

  it('decrypts E2EE sender frames, forwards content, and replies with encrypted welcome/config', async () => {
    const relay = await startMockRelay()
    relays.push(relay)

    const { pairingCode, roomId, secret } = generatePairingCode()
    const secretBytes = Uint8Array.from(
      Buffer.from(secret.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    )
    const senderKey = await deriveRoomAesKey(roomId, secretBytes)

    const received: ContentIncomingPayload[] = []
    const statuses: RelayClientStatus[] = []
    const receiverReplyEnvelopes: unknown[] = []

    relay.wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as unknown
        if (isRelayWireEnvelope(parsed) && parsed.role === 'receiver') {
          receiverReplyEnvelopes.push(parsed)
        }
      })
    })

    const client = new RelayClient(
      { relayUrl: relay.url, pairingCode, streamOnlyNew: true },
      {
        onContent: (p) => received.push(p),
        onStatusChange: (s) => statuses.push(s)
      }
    )
    clients.push(client)
    await client.start()

    await waitForCondition(() => relay.connections.length === 1 && client.getStatus().remoteState === 'connected')
    const serverSock = relay.connections[0]

    serverSock.send(JSON.stringify({ type: 'relay-peer', receiverOnline: true, senderCount: 1 }))
    await waitForCondition(() => client.getStatus().remoteSendersConnected === 1)

    const helloEnv = await encryptRelayEnvelope({
      key: senderKey,
      roomId,
      role: 'sender',
      sid: 'sender-1',
      seq: 1,
      payload: { type: 'hello', provider: 'claude', supportsConfig: true }
    })
    serverSock.send(JSON.stringify(helloEnv))

    await waitForCondition(() => receiverReplyEnvelopes.length === 1)
    const welcomePlain = await decryptRelayEnvelope({
      key: senderKey,
      roomId,
      expectedRole: 'receiver',
      envelope: receiverReplyEnvelopes[0] as never
    })
    expect(welcomePlain).toEqual({ type: 'welcome', streamOnlyNew: true })

    const contentEnv = await encryptRelayEnvelope({
      key: senderKey,
      roomId,
      role: 'sender',
      sid: 'sender-1',
      seq: 2,
      payload: {
        type: 'content',
        id: 'resp-1',
        seq: 1,
        text: 'Hello over E2EE relay',
        final: true,
        provider: 'claude'
      }
    })
    serverSock.send(JSON.stringify(contentEnv))

    await waitForCondition(() => received.length === 1)
    expect(received[0]).toMatchObject({
      text: 'Hello over E2EE relay',
      source: 'bridge',
      bridgeId: 'resp-1',
      provider: 'claude',
      final: true
    })

    await client.updateConfig({ streamOnlyNew: false })
    await waitForCondition(() => receiverReplyEnvelopes.length === 2)
    const configPlain = await decryptRelayEnvelope({
      key: senderKey,
      roomId,
      expectedRole: 'receiver',
      envelope: receiverReplyEnvelopes[1] as never
    })
    expect(configPlain).toEqual({ type: 'config', streamOnlyNew: false })
  })

  it('emits relay-auth-mismatch and toast when incoming frame uses wrong key', async () => {
    const relay = await startMockRelay()
    relays.push(relay)

    const receiverCode = generatePairingCode()
    const wrongCode = generatePairingCode()
    const wrongBytes = Uint8Array.from(
      Buffer.from(wrongCode.secret.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    )
    const wrongKey = await deriveRoomAesKey(receiverCode.roomId, wrongBytes)

    const toasts: string[] = []
    const mismatchSignals: Array<{ type: string; sid?: string }> = []
    relay.wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as { type?: string; sid?: string }
        if (parsed.type === 'relay-auth-mismatch') {
          mismatchSignals.push({ type: parsed.type, sid: parsed.sid })
        }
      })
    })

    const client = new RelayClient(
      { relayUrl: relay.url, pairingCode: receiverCode.pairingCode },
      {
        onContent: () => {},
        onToast: (m) => toasts.push(m)
      }
    )
    clients.push(client)
    await client.start()

    await waitForCondition(() => relay.connections.length === 1 && client.getStatus().remoteState === 'connected')

    const badEnv = await encryptRelayEnvelope({
      key: wrongKey,
      roomId: receiverCode.roomId,
      role: 'sender',
      sid: 'bad-sender',
      seq: 1,
      payload: { type: 'hello', provider: 'chatgpt' }
    })
    relay.connections[0].send(JSON.stringify(badEnv))

    await waitForCondition(() => mismatchSignals.length === 1 && toasts.length === 1)
    expect(mismatchSignals[0]).toEqual({ type: 'relay-auth-mismatch', sid: 'bad-sender' })
    expect(toasts[0]).toMatch(/pairing code/i)
    expect(client.getStatus().remoteError).toMatch(/mismatch/i)
  })

  it('stops retrying on 1008 policy close', async () => {
    const relay = await startMockRelay()
    relays.push(relay)
    const { pairingCode } = generatePairingCode()

    const client = new RelayClient(
      { relayUrl: relay.url, pairingCode },
      { onContent: () => {} }
    )
    clients.push(client)
    await client.start()

    await waitForCondition(() => relay.connections.length === 1 && client.getStatus().remoteState === 'connected')
    relay.connections[0].close(1008, 'Room full')

    await waitForCondition(() => client.getStatus().remoteState === 'error')
    expect(client.getStatus().remoteError).toBe('Room full')
  })

  it('terminates a CONNECTING socket on handshake timeout without throwing uncaught exceptions', async () => {
    const tcpSockets: Socket[] = []
    const blackHole = createServer((sock) => {
      tcpSockets.push(sock)
    })
    await new Promise<void>((resolve) => blackHole.listen(0, '127.0.0.1', resolve))
    const addr = blackHole.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0

    const uncaught: Error[] = []
    const onUncaught = (err: Error): void => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)

    try {
      const { pairingCode } = generatePairingCode()
      const client = new RelayClient(
        {
          relayUrl: `http://127.0.0.1:${port}`,
          pairingCode,
          handshakeTimeoutMs: 60
        },
        { onContent: () => {} }
      )
      clients.push(client)
      await client.start()

      await waitForCondition(() => client.getStatus().remoteState === 'reconnecting')
      expect(client.getStatus().remoteError).toBe('Connection timed out')

      // Allow any async socket error/close events from ws.terminate() to flush
      await new Promise((r) => setTimeout(r, 80))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
      for (const s of tcpSockets) {
        s.destroy()
      }
      await new Promise<void>((resolve) => blackHole.close(() => resolve()))
    }
  })

  it('enforces MAX_RELAY_PAYLOAD_BYTES limit and safely drops decrypt errors without unhandled rejections', async () => {
    const { pairingCode: code1, roomId } = generatePairingCode()
    const parsed1 = parsePairingCode(code1)
    expect(parsed1).not.toBeNull()
    const key = await deriveRoomAesKey(roomId, parsed1 ? parsed1.secretBytes : new Uint8Array(32))

    await expect(
      encryptRelayEnvelope({
        key,
        roomId,
        role: 'sender',
        sid: 'sid-limit',
        seq: 1,
        payload: {
          type: 'content',
          id: 'huge',
          seq: 1,
          text: 'x'.repeat(MAX_RELAY_PAYLOAD_BYTES + 1),
          final: true,
          provider: 'chatgpt'
        }
      })
    ).rejects.toThrow('maximum size')

    // Verify wrong-key frame returns relay-auth-mismatch without raising unhandledRejection
    const relay = await startMockRelay()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const { pairingCode, roomId: clientRoomId } = generatePairingCode()
      const client = new RelayClient({ relayUrl: relay.url, pairingCode }, { onContent: () => {} })
      clients.push(client)
      await client.start()
      await waitForCondition(() => relay.connections.length === 1)

      const otherParsed = parsePairingCode(generatePairingCode().pairingCode)
      expect(otherParsed).not.toBeNull()
      const otherKey = await deriveRoomAesKey(
        clientRoomId,
        otherParsed ? otherParsed.secretBytes : new Uint8Array(32)
      )
      const bogus = await encryptRelayEnvelope({
        key: otherKey,
        roomId: clientRoomId,
        role: 'sender',
        sid: 'rogue',
        seq: 1,
        payload: { type: 'hello', provider: 'chatgpt' }
      })
      relay.connections[0].send(JSON.stringify(bogus))

      await waitForCondition(() => client.getStatus().remoteError === 'Pairing key mismatch on incoming frame')
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await relay.close()
    }
  })
})

