import { DurableObject } from 'cloudflare:workers'

export interface Env {
  RELAY_ROOM: DurableObjectNamespace<RelayRoom>
}

export type RelayRole = 'sender' | 'receiver'

interface SocketAttachment {
  role: RelayRole
  sid: string
}

const ROOM_ID_RE = /^[A-Za-z0-9_-]{22}$/
const ROOM_PATH_RE = /^\/room\/([A-Za-z0-9_-]{22})$/
const MAX_SENDERS_PER_ROOM = 2
const MAX_FRAME_BYTES = 256 * 1024
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function isValidRole(value: string | null): value is RelayRole {
  return value === 'sender' || value === 'receiver'
}

function isEncryptedEnvelopeShape(value: unknown): value is {
  v: 1
  role: RelayRole
  sid: string
  seq: number
  iv: string
  ct: string
} {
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

function safeSend(ws: WebSocket, payload: string): boolean {
  try {
    ws.send(payload)
    return true
  } catch {
    return false
  }
}

function readAttachment(ws: WebSocket): SocketAttachment | null {
  try {
    const raw = ws.deserializeAttachment() as Partial<SocketAttachment> | null
    if (!raw || (raw.role !== 'sender' && raw.role !== 'receiver') || typeof raw.sid !== 'string') {
      return null
    }
    return { role: raw.role, sid: raw.sid }
  } catch {
    return null
  }
}

export class RelayRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // Reply to MV3 heartbeat pings at Cloudflare's edge without waking a hibernating DO isolate
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  private getPeers(exclude?: WebSocket): Array<{ ws: WebSocket; attachment: SocketAttachment }> {
    const out: Array<{ ws: WebSocket; attachment: SocketAttachment }> = []
    for (const ws of this.ctx.getWebSockets()) {
      if (exclude && ws === exclude) continue
      const attachment = readAttachment(ws)
      if (attachment) out.push({ ws, attachment })
    }
    return out
  }

  private broadcastPresence(exclude?: WebSocket): void {
    const peers = this.getPeers(exclude)
    const receiverOnline = peers.some((p) => p.attachment.role === 'receiver')
    const senderCount = peers.filter((p) => p.attachment.role === 'sender').length
    const frame = JSON.stringify({ type: 'relay-peer', receiverOnline, senderCount })
    for (const peer of peers) {
      safeSend(peer.ws, frame)
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 })
    }

    const url = new URL(request.url)
    const roleParam = url.searchParams.get('role')
    if (!isValidRole(roleParam)) {
      return new Response('Invalid role (expected sender or receiver)', { status: 400 })
    }

    const rawSid = url.searchParams.get('sid')?.trim()
    const sid = rawSid && rawSid.length > 0 && rawSid.length <= 64 ? rawSid : crypto.randomUUID()

    const existing = this.getPeers()

    if (roleParam === 'sender') {
      const senderCount = existing.filter((p) => p.attachment.role === 'sender').length
      if (senderCount >= MAX_SENDERS_PER_ROOM) {
        const pair = new WebSocketPair()
        const [client, server] = Object.values(pair)
        this.ctx.acceptWebSocket(server)
        server.close(1008, 'Room full')
        return new Response(null, { status: 101, webSocket: client })
      }
    } else {
      // Allow a reconnecting receiver to replace any stale half-open receiver socket seamlessly
      for (const peer of existing) {
        if (peer.attachment.role === 'receiver') {
          try {
            peer.ws.close(1008, 'Replaced by newer receiver')
          } catch {
            /* ignore */
          }
        }
      }
    }

    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)

    this.ctx.acceptWebSocket(server, [roleParam])
    server.serializeAttachment({ role: roleParam, sid } satisfies SocketAttachment)

    this.broadcastPresence()

    return new Response(null, {
      status: 101,
      webSocket: client
    })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const rawStr = typeof message === 'string' ? message : textDecoder.decode(message)
    const byteLen =
      typeof message === 'string' ? textEncoder.encode(message).byteLength : message.byteLength

    if (byteLen > MAX_FRAME_BYTES) {
      ws.close(1009, 'Payload too large')
      return
    }

    const attachment = readAttachment(ws)
    if (!attachment) {
      ws.close(1008, 'Unauthorized socket')
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawStr)
    } catch {
      ws.close(1008, 'Malformed JSON frame')
      return
    }

    // Allow receiver to notify a sender immediately on AES-GCM key mismatch (contains zero secrets)
    if (
      attachment.role === 'receiver' &&
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).type === 'relay-auth-mismatch'
    ) {
      const targetSid =
        typeof (parsed as Record<string, unknown>).sid === 'string'
          ? ((parsed as Record<string, unknown>).sid as string)
          : undefined
      const frame = JSON.stringify({ type: 'relay-auth-mismatch', sid: targetSid })
      for (const peer of this.getPeers(ws)) {
        if (peer.attachment.role !== 'sender') continue
        if (!targetSid || peer.attachment.sid === targetSid) {
          safeSend(peer.ws, frame)
        }
      }
      return
    }

    if (!isEncryptedEnvelopeShape(parsed) || parsed.role !== attachment.role) {
      ws.close(1008, 'Invalid encrypted envelope')
      return
    }

    const targetRole: RelayRole = attachment.role === 'sender' ? 'receiver' : 'sender'
    for (const peer of this.getPeers(ws)) {
      if (peer.attachment.role === targetRole) {
        safeSend(peer.ws, rawStr)
      }
    }
  }

  async webSocketClose(
    ws: WebSocket,
    _code: number,
    _reason: string,
    _wasClean: boolean
  ): Promise<void> {
    this.broadcastPresence(ws)
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.broadcastPresence(ws)
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === '/health') {
      return Response.json({ ok: true, service: 'onair-relay', e2ee: true })
    }

    const match = ROOM_PATH_RE.exec(url.pathname)
    if (!match) {
      return new Response('Not found (expected /room/<roomId>)', { status: 404 })
    }

    const roomId = match[1]
    if (!ROOM_ID_RE.test(roomId)) {
      return new Response('Invalid room ID', { status: 400 })
    }

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 })
    }

    const id = env.RELAY_ROOM.idFromName(roomId)
    return env.RELAY_ROOM.get(id).fetch(request)
  }
}

