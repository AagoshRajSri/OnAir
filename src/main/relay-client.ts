import { randomUUID } from 'crypto'
import WebSocket from 'ws'
import type { BridgeMode, BridgeProvider, BridgeStatus, RemoteBridgeState } from '../shared/types'
import {
  MAX_RELAY_PAYLOAD_BYTES,
  buildRoomWsUrl,
  decryptRelayEnvelope,
  deriveRoomAesKey,
  encryptRelayEnvelope,
  isRelayWireEnvelope,
  normalizeRelayUrl,
  parsePairingCode,
  type RelayPlaintextMessage
} from '../shared/relay-crypto'
import {
  BridgeContentIngestor,
  isPlainObject,
  isValidBridgeProvider,
  rawDataToString,
  type ContentIngestorHooks
} from './bridge-ingest'

const RECONNECT_MIN_MS = 2000
const RECONNECT_MAX_MS = 15_000
const MAX_TRACKED_SIDS = 200
const MAX_INBOUND_QUEUE = 64

export interface RelayClientConfig {
  relayUrl: string
  pairingCode: string | null
  streamOnlyNew?: boolean
  handshakeTimeoutMs?: number
}

export interface RelayClientStatus {
  remoteState: RemoteBridgeState
  remoteError: string | null
  remoteRoomId: string
  remoteSendersConnected: number
}

export interface RelayClientHooks extends ContentIngestorHooks {
  onStatusChange?: (status: RelayClientStatus) => void
  onToast?: (message: string) => void
}

export class RelayClient {
  private config: {
    relayUrl: string
    pairingCode: string | null
    streamOnlyNew: boolean
    handshakeTimeoutMs: number
  }
  private readonly hooks: RelayClientHooks
  private readonly ingestor: BridgeContentIngestor
  private socket: WebSocket | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectDelayMs = RECONNECT_MIN_MS
  private stopped = true
  private startSeq = 0
  private activeKey: CryptoKey | null = null
  private activeRoomId = ''
  private receiverSid = randomUUID()
  private outgoingSeq = 0
  private lastWireSeqBySid = new Map<string, number>()
  private lastProviderBySid = new Map<string, BridgeProvider>()
  private lastMismatchToastAt = 0
  private sendQueue: Promise<void> = Promise.resolve()
  private inboundQueue: Promise<void> = Promise.resolve()
  private inboundPendingCount = 0
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private pongTimer: ReturnType<typeof setTimeout> | null = null
  private lastPongAt = 0
  private status: RelayClientStatus = {
    remoteState: 'stopped',
    remoteError: null,
    remoteRoomId: '',
    remoteSendersConnected: 0
  }

  constructor(config: RelayClientConfig, hooks: RelayClientHooks) {
    this.config = {
      relayUrl: config.relayUrl.trim(),
      pairingCode: config.pairingCode,
      streamOnlyNew: config.streamOnlyNew !== false,
      handshakeTimeoutMs:
        typeof config.handshakeTimeoutMs === 'number' && config.handshakeTimeoutMs > 0
          ? config.handshakeTimeoutMs
          : 10_000
    }
    this.hooks = hooks
    this.ingestor = new BridgeContentIngestor(hooks)
  }

  getStatus(): RelayClientStatus {
    return { ...this.status }
  }

  private emitStatus(next: RelayClientStatus): void {
    this.status = next
    this.hooks.onStatusChange?.({ ...next })
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private clearHeartbeatTimers(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer)
      this.pongTimer = null
    }
  }

  private safeDisposeSocket(ws: WebSocket, forceTerminate = false): void {
    try {
      ws.removeAllListeners()
      // Always retain a safe no-op error listener before closing or terminating:
      // `ws` emits 'error' asynchronously ("WebSocket was closed before the connection
      // was established") when a CONNECTING socket is aborted.
      ws.on('error', () => {})
      if (ws.readyState === WebSocket.OPEN) {
        if (forceTerminate) {
          ws.terminate()
        } else {
          ws.close(1000, 'Client closing')
        }
      } else if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate()
      }
    } catch {
      /* ignore */
    }
  }

  private teardownSocket(): void {
    this.clearHeartbeatTimers()
    const ws = this.socket
    this.socket = null
    if (ws) {
      this.safeDisposeSocket(ws, false)
    }
  }

  async start(): Promise<RelayClientStatus> {
    const myStartSeq = ++this.startSeq
    this.stopped = false
    this.clearReconnectTimer()
    this.teardownSocket()
    this.lastWireSeqBySid.clear()
    this.lastProviderBySid.clear()

    const normalizedUrl = normalizeRelayUrl(this.config.relayUrl)
    const parsedCode = parsePairingCode(this.config.pairingCode)

    if (!this.config.relayUrl) {
      this.activeKey = null
      this.activeRoomId = ''
      this.emitStatus({
        remoteState: 'error',
        remoteError: 'Enter Cloudflare Worker URL in Bridge settings',
        remoteRoomId: '',
        remoteSendersConnected: 0
      })
      return this.getStatus()
    }

    if (!normalizedUrl) {
      this.activeKey = null
      this.activeRoomId = ''
      this.emitStatus({
        remoteState: 'error',
        remoteError: 'Invalid Relay URL (use wss:// or https://)',
        remoteRoomId: '',
        remoteSendersConnected: 0
      })
      return this.getStatus()
    }

    if (!parsedCode) {
      this.activeKey = null
      this.activeRoomId = ''
      this.emitStatus({
        remoteState: 'error',
        remoteError: 'Generate a Remote Room pairing code first',
        remoteRoomId: '',
        remoteSendersConnected: 0
      })
      return this.getStatus()
    }

    this.activeRoomId = parsedCode.roomId
    this.activeKey = await deriveRoomAesKey(parsedCode.roomId, parsedCode.secretBytes)
    if (this.stopped || myStartSeq !== this.startSeq) return this.getStatus()

    this.connectSocket(normalizedUrl, parsedCode.roomId)
    return this.getStatus()
  }

  private connectSocket(normalizedRelayUrl: string, roomId: string): void {
    if (this.stopped) return
    this.clearReconnectTimer()
    this.teardownSocket()

    this.emitStatus({
      remoteState: 'connecting',
      remoteError: null,
      remoteRoomId: roomId,
      remoteSendersConnected: 0
    })

    const wsUrl = `${buildRoomWsUrl(normalizedRelayUrl, roomId, 'receiver')}&sid=${encodeURIComponent(this.receiverSid)}`
    const ws = new WebSocket(wsUrl, { maxPayload: MAX_RELAY_PAYLOAD_BYTES })
    this.socket = ws

    // Attach error handler immediately upon creation so async CONNECTING/handshake aborts never throw uncaught
    ws.on('error', (err) => {
      if (this.socket !== ws) return
      this.clearHeartbeatTimers()
      if (this.stopped) return
      this.emitStatus({
        ...this.status,
        remoteError: err.message || 'Relay socket error'
      })
    })

    // Handshake timeout (default 10s)
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null
      if (this.socket === ws && ws.readyState !== WebSocket.OPEN) {
        this.socket = null
        this.clearHeartbeatTimers()
        if (ws.readyState !== WebSocket.CLOSED) {
          this.safeDisposeSocket(ws, true)
        }
        if (!this.stopped) {
          const delay = this.reconnectDelayMs
          this.reconnectDelayMs = Math.min(RECONNECT_MAX_MS, this.reconnectDelayMs * 2)
          this.emitStatus({
            remoteState: 'reconnecting',
            remoteError: 'Connection timed out',
            remoteRoomId: roomId,
            remoteSendersConnected: 0
          })
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            this.connectSocket(normalizedRelayUrl, roomId)
          }, delay)
          this.reconnectTimer?.unref?.()
        }
      }
    }, this.config.handshakeTimeoutMs)
    this.handshakeTimer.unref?.()

    ws.on('open', () => {
      if (this.socket !== ws || this.stopped) return
      if (this.handshakeTimer) {
        clearTimeout(this.handshakeTimer)
        this.handshakeTimer = null
      }
      this.reconnectDelayMs = RECONNECT_MIN_MS
      this.lastPongAt = Date.now()
      this.emitStatus({
        remoteState: 'connected',
        remoteError: null,
        remoteRoomId: roomId,
        remoteSendersConnected: this.status.remoteSendersConnected
      })

      // 25s heartbeat - plain text 'ping' answered at Cloudflare edge without waking the DO
      this.heartbeatTimer = setInterval(() => {
        if (this.socket !== ws || ws.readyState !== WebSocket.OPEN) return
        if (this.lastPongAt > 0 && Date.now() - this.lastPongAt > 40_000) {
          this.clearHeartbeatTimers()
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.terminate()
            } catch {
              /* ignore */
            }
          }
          return
        }
        try {
          ws.send('ping')
        } catch {
          /* ignore */
        }
        if (this.pongTimer) clearTimeout(this.pongTimer)
        // 10s pong timeout
        this.pongTimer = setTimeout(() => {
          this.pongTimer = null
          if (this.socket === ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
            this.clearHeartbeatTimers()
            this.safeDisposeSocket(ws, true)
            this.socket = null
            if (!this.stopped) {
              const delay = this.reconnectDelayMs
              this.reconnectDelayMs = Math.min(RECONNECT_MAX_MS, this.reconnectDelayMs * 2)
              this.emitStatus({
                remoteState: 'reconnecting',
                remoteError: 'Heartbeat timed out',
                remoteRoomId: roomId,
                remoteSendersConnected: 0
              })
              this.reconnectTimer = setTimeout(() => {
                this.reconnectTimer = null
                this.connectSocket(normalizedRelayUrl, roomId)
              }, delay)
              this.reconnectTimer?.unref?.()
            }
          }
        }, 10_000)
        this.pongTimer?.unref?.()
      }, 25_000)
      this.heartbeatTimer?.unref?.()
    })

    ws.on('message', (rawData) => {
      if (this.socket !== ws || this.stopped) return
      void this.handleMessage(ws, rawDataToString(rawData)).catch(() => {})
    })

    ws.on('close', (code, reasonBuf) => {
      if (this.socket !== ws) return
      this.socket = null
      this.clearHeartbeatTimers()
      if (this.stopped) return

      const reason = reasonBuf.toString('utf8')
      if (code === 1008) {
        this.emitStatus({
          remoteState: 'error',
          remoteError: reason || 'Relay rejected connection (1008)',
          remoteRoomId: roomId,
          remoteSendersConnected: 0
        })
        return
      }

      const delay = this.reconnectDelayMs
      this.reconnectDelayMs = Math.min(RECONNECT_MAX_MS, this.reconnectDelayMs * 2)
      this.emitStatus({
        remoteState: 'reconnecting',
        remoteError: this.status.remoteError,
        remoteRoomId: roomId,
        remoteSendersConnected: 0
      })
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        this.connectSocket(normalizedRelayUrl, roomId)
      }, delay)
      this.reconnectTimer.unref?.()
    })
  }

  private sendEncrypted(payload: RelayPlaintextMessage): Promise<void> {
    const next = this.sendQueue
      .catch(() => {})
      .then(async () => {
        const ws = this.socket
        if (!ws || ws.readyState !== WebSocket.OPEN || !this.activeKey || !this.activeRoomId) {
          return
        }
        const seq = ++this.outgoingSeq
        const envelope = await encryptRelayEnvelope({
          key: this.activeKey,
          roomId: this.activeRoomId,
          role: 'receiver',
          sid: this.receiverSid,
          seq,
          payload
        })
        if (this.socket === ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(envelope))
        }
      })
    this.sendQueue = next.catch(() => {})
    return next
  }

  private async handleMessage(ws: WebSocket, rawStr: string): Promise<void> {
    if (rawStr === 'pong') {
      this.lastPongAt = Date.now()
      if (this.pongTimer) {
        clearTimeout(this.pongTimer)
        this.pongTimer = null
      }
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawStr)
    } catch {
      return
    }

    if (!isPlainObject(parsed)) return

    if (parsed.type === 'relay-peer') {
      const senderCount =
        typeof parsed.senderCount === 'number' && Number.isFinite(parsed.senderCount)
          ? Math.max(0, Math.round(parsed.senderCount))
          : 0
      this.emitStatus({
        ...this.status,
        remoteSendersConnected: senderCount
      })
      return
    }

    if (!isRelayWireEnvelope(parsed) || !this.activeKey || !this.activeRoomId) {
      return
    }
    if (this.inboundPendingCount >= MAX_INBOUND_QUEUE) {
      return
    }

    const envelope = parsed
    this.inboundPendingCount++
    this.inboundQueue = this.inboundQueue
      .catch(() => {})
      .then(async () => {
        try {
          if (this.socket !== ws || this.stopped || !this.activeKey || !this.activeRoomId) {
            return
          }
          const prevWireSeq = this.lastWireSeqBySid.get(envelope.sid) ?? -1
          if (envelope.seq <= prevWireSeq) {
            return
          }

          let plaintext: RelayPlaintextMessage
          try {
            plaintext = await decryptRelayEnvelope({
              key: this.activeKey,
              roomId: this.activeRoomId,
              expectedRole: 'sender',
              envelope
            })
          } catch {
            if (this.socket !== ws || this.stopped) return
            const now = Date.now()
            if (now - this.lastMismatchToastAt > 5000) {
              this.lastMismatchToastAt = now
              if (ws.readyState === WebSocket.OPEN) {
                try {
                  ws.send(JSON.stringify({ type: 'relay-auth-mismatch', sid: envelope.sid }))
                } catch {
                  /* ignore */
                }
              }
              this.emitStatus({
                ...this.status,
                remoteError: 'Pairing key mismatch on incoming frame'
              })
              this.hooks.onToast?.(
                'Remote Bridge: failed to decrypt frame - check pairing code on sender.'
              )
            }
            return
          }

          if (this.socket !== ws || this.stopped) return
          const latestPrevSeq = this.lastWireSeqBySid.get(envelope.sid) ?? -1
          if (envelope.seq <= latestPrevSeq) {
            return
          }

          this.lastWireSeqBySid.delete(envelope.sid)
          this.lastWireSeqBySid.set(envelope.sid, envelope.seq)
          if (this.lastWireSeqBySid.size > MAX_TRACKED_SIDS) {
            const oldestSid = this.lastWireSeqBySid.keys().next().value
            if (oldestSid !== undefined) {
              this.lastWireSeqBySid.delete(oldestSid)
              this.lastProviderBySid.delete(oldestSid)
            }
          }

          if (plaintext.type === 'hello') {
            const provider = isValidBridgeProvider(plaintext.provider) ? plaintext.provider : 'chatgpt'
            this.lastProviderBySid.set(envelope.sid, provider)
            if (this.status.remoteError) {
              this.emitStatus({ ...this.status, remoteError: null })
            }
            if (plaintext.supportsConfig) {
              await this.sendEncrypted({
                type: 'welcome',
                streamOnlyNew: this.config.streamOnlyNew
              })
            }
            return
          }

          if (plaintext.type === 'content') {
            if (this.status.remoteError) {
              this.emitStatus({ ...this.status, remoteError: null })
            }
            const fallbackProvider = this.lastProviderBySid.get(envelope.sid) ?? 'chatgpt'
            this.ingestor.ingest(plaintext as unknown as Record<string, unknown>, fallbackProvider)
          }
        } finally {
          this.inboundPendingCount = Math.max(0, this.inboundPendingCount - 1)
        }
      })
      .catch(() => {
        /* Handled per-step; keep queue settled */
      })
    return this.inboundQueue
  }

  async updateConfig(patch: Partial<RelayClientConfig>): Promise<RelayClientStatus> {
    const nextUrl = patch.relayUrl !== undefined ? patch.relayUrl.trim() : this.config.relayUrl
    const nextCode =
      patch.pairingCode !== undefined ? patch.pairingCode : this.config.pairingCode
    const prevStreamOnlyNew = this.config.streamOnlyNew
    const nextStreamOnlyNew =
      patch.streamOnlyNew !== undefined ? patch.streamOnlyNew : prevStreamOnlyNew

    const connectionChanged =
      nextUrl !== this.config.relayUrl ||
      nextCode !== this.config.pairingCode ||
      this.stopped

      this.config = {
        relayUrl: nextUrl,
        pairingCode: nextCode,
        streamOnlyNew: nextStreamOnlyNew,
        handshakeTimeoutMs: this.config.handshakeTimeoutMs
      }

    if (connectionChanged) {
      return this.start()
    }

    if (nextStreamOnlyNew !== prevStreamOnlyNew) {
      await this.sendEncrypted({ type: 'config', streamOnlyNew: nextStreamOnlyNew })
    }

    return this.getStatus()
  }

  async stop(): Promise<void> {
    this.startSeq++
    this.stopped = true
    this.clearReconnectTimer()
    this.clearHeartbeatTimers()
    this.teardownSocket()
    this.activeKey = null
    this.activeRoomId = ''
    this.lastWireSeqBySid.clear()
    this.lastProviderBySid.clear()
    this.ingestor.clear()
    this.emitStatus({
      remoteState: 'stopped',
      remoteError: null,
      remoteRoomId: '',
      remoteSendersConnected: 0
    })
  }
}

let appRelay: RelayClient | null = null

export async function startAppRelay(
  config: RelayClientConfig,
  hooks: RelayClientHooks
): Promise<RelayClientStatus> {
  if (appRelay) {
    await appRelay.stop()
  }
  appRelay = new RelayClient(config, hooks)
  return appRelay.start()
}

export async function updateAppRelayConfig(
  patch: Partial<RelayClientConfig>
): Promise<RelayClientStatus> {
  if (!appRelay) {
    return getAppRelayStatus()
  }
  return appRelay.updateConfig(patch)
}

export function getAppRelayStatus(): RelayClientStatus {
  if (!appRelay) {
    return {
      remoteState: 'stopped',
      remoteError: null,
      remoteRoomId: '',
      remoteSendersConnected: 0
    }
  }
  return appRelay.getStatus()
}

export async function stopAppRelay(): Promise<void> {
  if (!appRelay) return
  await appRelay.stop()
  appRelay = null
}

export function getCombinedBridgeStatus(
  mode: BridgeMode,
  localStatus: BridgeStatus,
  relayStatus: RelayClientStatus
): BridgeStatus {
  if (mode === 'remote') {
    return {
      ...localStatus,
      mode: 'remote',
      remoteState: relayStatus.remoteState,
      remoteError: relayStatus.remoteError,
      remoteRoomId: relayStatus.remoteRoomId,
      remoteSendersConnected: relayStatus.remoteSendersConnected
    }
  }
  return {
    ...localStatus,
    mode: 'local',
    remoteState: 'stopped',
    remoteError: null,
    remoteRoomId: '',
    remoteSendersConnected: 0
  }
}

