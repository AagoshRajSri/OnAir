import { beforeEach, describe, expect, it, vi } from 'vitest'
import { generatePairingCode } from '../../src/shared/relay-crypto'

class MockSocket {
  attachment: unknown = null
  sent: string[] = []
  closed: Array<{ code?: number; reason?: string }> = []
  isClosed = false

  send(data: string): void {
    if (this.isClosed) throw new Error('Socket closed')
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.isClosed = true
    this.closed.push({ code, reason })
  }

  serializeAttachment(att: unknown): void {
    this.attachment = att
  }

  deserializeAttachment(): unknown {
    return this.attachment
  }
}

let pendingPairs: Array<[MockSocket, MockSocket]> = []

const mockAutoResponses: unknown[] = []

vi.mock('cloudflare:workers', () => {
  class MockDurableObject<TEnv = unknown> {
    ctx: unknown
    env: TEnv
    constructor(ctx: unknown, env: TEnv) {
      this.ctx = ctx
      this.env = env
    }
  }
  return { DurableObject: MockDurableObject }
})

;(globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair = class {
  0: MockSocket
  1: MockSocket
  constructor() {
    const pair = pendingPairs.shift() ?? [new MockSocket(), new MockSocket()]
    this[0] = pair[0]
    this[1] = pair[1]
  }
}

;(globalThis as unknown as { WebSocketRequestResponsePair?: unknown }).WebSocketRequestResponsePair = class {
  request: string
  response: string
  constructor(request: string, response: string) {
    this.request = request
    this.response = response
  }
}

function createMockDoState() {
  const accepted: MockSocket[] = []
  const storage = new Map<string, unknown>()
  return {
    accepted,
    storage,
    setWebSocketAutoResponse: vi.fn((pair: unknown) => {
      mockAutoResponses.push(pair)
    }),
    acceptWebSocket: vi.fn((ws: MockSocket) => {
      accepted.push(ws)
    }),
    getWebSockets: vi.fn(() => accepted.filter((s) => !s.isClosed))
  }
}

import worker, { RelayRoom } from '../src/index'

describe('Cloudflare Worker & RelayRoom Durable Object (M2)', () => {
  beforeEach(() => {
    pendingPairs = []
    mockAutoResponses.length = 0
  })

  it('exposes /health and validates /room/:roomId upgrade & routing', async () => {
    const stubFetch = vi.fn(async () => new Response('routed', { status: 200 }))
    const idFromName = vi.fn((name: string) => ({ name }))
    const env = {
      RELAY_ROOM: {
        idFromName,
        get: vi.fn(() => ({ fetch: stubFetch }))
      }
    } as never

    const healthRes = await worker.fetch(new Request('https://relay.example.workers.dev/health'), env)
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toEqual({ ok: true, service: 'onair-relay', e2ee: true })

    const badRoom = await worker.fetch(
      new Request('https://relay.example.workers.dev/room/too-short', {
        headers: { Upgrade: 'websocket' }
      }),
      env
    )
    expect(badRoom.status).toBe(404)

    const { roomId } = generatePairingCode()
    const noUpgrade = await worker.fetch(
      new Request(`https://relay.example.workers.dev/room/${roomId}?role=sender`),
      env
    )
    expect(noUpgrade.status).toBe(426)

    const validReq = new Request(`https://relay.example.workers.dev/room/${roomId}?role=receiver`, {
      headers: { Upgrade: 'websocket' }
    })
    const okRes = await worker.fetch(validReq, env)
    expect(okRes.status).toBe(200)
    expect(idFromName).toHaveBeenCalledWith(roomId)
    expect(stubFetch).toHaveBeenCalledWith(validReq)
  })

  it('forwards encrypted envelopes blindly across hibernation wake with 0 DO storage bytes', async () => {
    const state = createMockDoState()
    const roomBeforeHibernate = new RelayRoom(state as never, {} as never)

    expect(mockAutoResponses).toHaveLength(1)

    const rxServer = new MockSocket()
    const txServer = new MockSocket()
    pendingPairs.push([new MockSocket(), rxServer], [new MockSocket(), txServer])

    // Patch global Response locally only if status 101 throws in Node's undici Response
    const OrigResponse = globalThis.Response
    globalThis.Response = class extends OrigResponse {
      constructor(body?: BodyInit | null, init?: ResponseInit) {
        super(body, init?.status === 101 ? { ...init, status: 200 } : init)
      }
    } as typeof Response

    try {
      await roomBeforeHibernate.fetch(
        new Request('https://relay.example.workers.dev/room/room123?role=receiver', {
          headers: { Upgrade: 'websocket' }
        })
      )
      await roomBeforeHibernate.fetch(
        new Request('https://relay.example.workers.dev/room/room123?role=sender&sid=s1', {
          headers: { Upgrade: 'websocket' }
        })
      )
    } finally {
      globalThis.Response = OrigResponse
    }

    // Verify presence broadcast reached sender
    expect(txServer.sent.some((m) => JSON.parse(m).receiverOnline === true)).toBe(true)

    // Simulate hibernation -> brand-new RelayRoom instance reconstructed from the same ctx
    const roomAfterHibernate = new RelayRoom(state as never, {} as never)
    const encryptedFrame = JSON.stringify({
      v: 1,
      role: 'sender',
      sid: 's1',
      seq: 1,
      iv: 'AAAAAAAAAAAAAAAA',
      ct: 'Y2lwaGVydGV4dA'
    })

    await roomAfterHibernate.webSocketMessage(txServer as never, encryptedFrame)
    expect(rxServer.sent).toContain(encryptedFrame)
    // Zero DO storage used
    expect(state.storage.size).toBe(0)
  })

  it('enforces max 2 senders, replaces stale receivers, and rejects oversized or malformed frames', async () => {
    const state = createMockDoState()
    const room = new RelayRoom(state as never, {} as never)
    const OrigResponse = globalThis.Response
    globalThis.Response = class extends OrigResponse {
      constructor(body?: BodyInit | null, init?: ResponseInit) {
        super(body, init?.status === 101 ? { ...init, status: 200 } : init)
      }
    } as typeof Response

    const s1 = new MockSocket()
    const s2 = new MockSocket()
    const s3 = new MockSocket()
    const r1 = new MockSocket()
    const r2 = new MockSocket()
    pendingPairs.push(
      [new MockSocket(), r1],
      [new MockSocket(), s1],
      [new MockSocket(), s2],
      [new MockSocket(), s3],
      [new MockSocket(), r2]
    )

    try {
      await room.fetch(
        new Request('https://r.dev/room/r?role=receiver', { headers: { Upgrade: 'websocket' } })
      )
      await room.fetch(
        new Request('https://r.dev/room/r?role=sender&sid=a', { headers: { Upgrade: 'websocket' } })
      )
      await room.fetch(
        new Request('https://r.dev/room/r?role=sender&sid=b', { headers: { Upgrade: 'websocket' } })
      )
      // 3rd sender rejected with 1008 Room full
      await room.fetch(
        new Request('https://r.dev/room/r?role=sender&sid=c', { headers: { Upgrade: 'websocket' } })
      )
      expect(s3.closed[0]?.code).toBe(1008)

      // 2nd receiver replaces stale receiver cleanly
      await room.fetch(
        new Request('https://r.dev/room/r?role=receiver', { headers: { Upgrade: 'websocket' } })
      )
      expect(r1.closed[0]?.code).toBe(1008)
    } finally {
      globalThis.Response = OrigResponse
    }

    // Oversized frame rejected with 1009
    await room.webSocketMessage(s1 as never, 'x'.repeat(256 * 1024 + 10))
    expect(s1.closed[0]?.code).toBe(1009)

    // Sender cannot spoof role=receiver in envelope
    await room.webSocketMessage(
      s2 as never,
      JSON.stringify({ v: 1, role: 'receiver', sid: 'b', seq: 1, iv: 'iv', ct: 'ct' })
    )
    expect(s2.closed[0]?.code).toBe(1008)
  })
})

