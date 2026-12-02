import { randomBytes, timingSafeEqual } from 'crypto'
import type { IncomingMessage } from 'http'
import { WebSocketServer, WebSocket } from 'ws'
import type { BridgeProvider, BridgeStatus, ContentIncomingPayload } from '../shared/types'
import { BridgeContentIngestor, isPlainObject, isValidBridgeProvider, rawDataToString } from './bridge-ingest'

export const BRIDGE_HOST = '127.0.0.1' as const
export const BRIDGE_CLOSE_POLICY_VIOLATION = 1008
const HANDSHAKE_TIMEOUT_MS = 5000
const MAX_PAYLOAD_BYTES = 10 * 1024 * 1024
const MAX_BRIDGE_CONNECTIONS = 16

export interface BridgeConfig {
  port: number
  token: string
  extensionId: string
  streamOnlyNew?: boolean
}

export interface BridgeHooks {
  onContent: (payload: ContentIncomingPayload) => void
  onStatusChange?: (status: BridgeStatus) => void
  metricsEnabled?: boolean
}

export function generateBridgeToken(): string {
  return randomBytes(32).toString('hex')
}

export function isOriginAllowed(originHeader: string | undefined, extensionId: string): boolean {
  const trimmedId = extensionId.trim()
  if (!trimmedId || !originHeader) return false
  return originHeader === `chrome-extension://${trimmedId}`
}

export function constantTimeTokenEqual(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string' || !expected) return false
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export class BridgeServer {
  private wss: WebSocketServer | null = null
  private pendingServer: WebSocketServer | null = null
  private config: BridgeConfig
  private hooks: BridgeHooks
  private authenticatedSockets = new Set<WebSocket>()
  private configSubscribedSockets = new Set<WebSocket>()
  private allSockets = new Set<WebSocket>()
  private readonly ingestor: BridgeContentIngestor
  private status: BridgeStatus

  constructor(config: BridgeConfig, hooks: BridgeHooks) {
    this.config = {
      port: config.port,
      token: config.token,
      extensionId: config.extensionId.trim(),
      streamOnlyNew: config.streamOnlyNew !== false
    }
    this.hooks = hooks
    this.ingestor = new BridgeContentIngestor({
      onContent: hooks.onContent,
      metricsEnabled: hooks.metricsEnabled
    })
    this.status = {
      state: 'stopped',
      port: this.config.port,
      error: null,
      connectedClients: 0,
      pairedExtensionId: this.config.extensionId
    }
  }

  getStatus(): BridgeStatus {
    return { ...this.status }
  }

  private emitStatus(next: BridgeStatus): void {
    this.status = next
    this.hooks.onStatusChange?.({ ...next })
  }

  async start(): Promise<BridgeStatus> {
    await this.stop()

    const requestedPort = this.config.port
    const pairedId = this.config.extensionId.trim()

    return new Promise((resolve) => {
      const server = new WebSocketServer({
        host: BRIDGE_HOST,
        port: requestedPort,
        maxPayload: MAX_PAYLOAD_BYTES
      })
      this.pendingServer = server

      let settled = false

      const onListening = (): void => {
        if (settled) return
        settled = true
        if (this.pendingServer !== server) {
          try {
            server.close()
          } catch {
            /* ignore */
          }
          resolve(this.getStatus())
          return
        }
        this.pendingServer = null
        const addr = server.address()
        const boundPort = typeof addr === 'object' && addr !== null ? addr.port : requestedPort
        this.wss = server
        server.on('connection', (ws, req) => this.handleConnection(ws, req))
        const status: BridgeStatus = {
          state: 'listening',
          port: boundPort,
          error: null,
          connectedClients: 0,
          pairedExtensionId: pairedId
        }
        this.emitStatus(status)
        resolve(this.getStatus())
      }

      const onError = (err: Error): void => {
        const code = (err as NodeJS.ErrnoException).code
        const errorMessage = code === 'EADDRINUSE' ? 'Port in use' : err.message || 'Bridge error'

        if (!settled) {
          settled = true
          if (this.pendingServer === server) {
            this.pendingServer = null
          }
          try {
            server.close()
          } catch {
            /* ignore */
          }
          if (this.wss === server) {
            this.wss = null
          }
          const status: BridgeStatus = {
            state: 'error',
            port: requestedPort,
            error: errorMessage,
            connectedClients: 0,
            pairedExtensionId: pairedId
          }
          this.emitStatus(status)
          resolve(this.getStatus())
          return
        }

        const status: BridgeStatus = {
          state: 'error',
          port: this.status.port,
          error: errorMessage,
          connectedClients: this.authenticatedSockets.size,
          pairedExtensionId: this.config.extensionId.trim()
        }
        this.emitStatus(status)
      }

      server.once('listening', onListening)
      server.on('error', onError)
    })
  }

  async stop(): Promise<void> {
    const server = this.wss ?? this.pendingServer
    this.wss = null
    this.pendingServer = null

    const closingSockets = Array.from(this.allSockets)
    for (const ws of closingSockets) {
      try {
        ws.close(1000, 'Bridge stopping')
      } catch {
        /* ignore */
      }
    }
    this.allSockets.clear()
    this.authenticatedSockets.clear()
    this.configSubscribedSockets.clear()

    if (server) {
      const killTimer = setTimeout(() => {
        for (const ws of closingSockets) {
          try {
            if (ws.readyState !== WebSocket.CLOSED) ws.terminate()
          } catch {
            /* ignore */
          }
        }
      }, 100)
      killTimer.unref?.()
      await new Promise<void>((resolve) => {
        server.close(() => {
          clearTimeout(killTimer)
          resolve()
        })
      })
    }

    this.emitStatus({
      state: 'stopped',
      port: this.config.port,
      error: null,
      connectedClients: 0,
      pairedExtensionId: this.config.extensionId.trim()
    })
  }

  async updateConfig(patch: Partial<BridgeConfig>): Promise<BridgeStatus> {
    const nextPort = patch.port !== undefined ? patch.port : this.config.port
    const nextToken = patch.token !== undefined ? patch.token : this.config.token
    const nextExtId =
      patch.extensionId !== undefined ? patch.extensionId.trim() : this.config.extensionId.trim()
    const prevStreamOnlyNew = this.config.streamOnlyNew !== false
    const nextStreamOnlyNew =
      patch.streamOnlyNew !== undefined ? patch.streamOnlyNew : prevStreamOnlyNew

    const portChanged = nextPort !== this.config.port || this.status.state !== 'listening'
    const authChanged = nextToken !== this.config.token || nextExtId !== this.config.extensionId

    this.config = {
      port: nextPort,
      token: nextToken,
      extensionId: nextExtId,
      streamOnlyNew: nextStreamOnlyNew
    }

    if (portChanged) {
      return this.start()
    }

    if (authChanged) {
      for (const ws of this.allSockets) {
        try {
          ws.close(BRIDGE_CLOSE_POLICY_VIOLATION, 'Bridge credentials updated')
        } catch {
          /* ignore */
        }
      }
      this.allSockets.clear()
      this.authenticatedSockets.clear()
      this.configSubscribedSockets.clear()
      this.emitStatus({
        ...this.status,
        connectedClients: 0,
        pairedExtensionId: nextExtId
      })
      return this.getStatus()
    }

    if (nextStreamOnlyNew !== prevStreamOnlyNew) {
      const payload = JSON.stringify({ type: 'config', streamOnlyNew: nextStreamOnlyNew })
      for (const ws of this.configSubscribedSockets) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(payload)
          } catch {
            /* ignore */
          }
        }
      }
    }

    return this.getStatus()
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    let handshakeTimer: ReturnType<typeof setTimeout> | null = null
    ws.on('error', () => {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer)
        handshakeTimer = null
      }
      /* Swallow per-socket errors (e.g. abrupt extension reload) so server stays alive */
    })

    if (!isOriginAllowed(req.headers.origin, this.config.extensionId)) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(BRIDGE_CLOSE_POLICY_VIOLATION, 'Invalid origin')
      } else if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate()
      }
      return
    }

    if (this.allSockets.size >= MAX_BRIDGE_CONNECTIONS) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(BRIDGE_CLOSE_POLICY_VIOLATION, 'Too many bridge connections')
      } else if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate()
      }
      return
    }

    this.allSockets.add(ws)
    let authenticated = false
    let provider: BridgeProvider = 'chatgpt'

    handshakeTimer = setTimeout(() => {
      handshakeTimer = null
      if (!authenticated && ws.readyState === WebSocket.OPEN) {
        ws.close(BRIDGE_CLOSE_POLICY_VIOLATION, 'Handshake timeout')
      }
    }, HANDSHAKE_TIMEOUT_MS)
    handshakeTimer.unref?.()

    ws.on('message', (rawData) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(rawDataToString(rawData))
      } catch {
        if (!authenticated) {
          if (handshakeTimer) {
            clearTimeout(handshakeTimer)
            handshakeTimer = null
          }
          ws.close(BRIDGE_CLOSE_POLICY_VIOLATION, 'Malformed handshake')
        }
        return
      }

      if (!authenticated) {
        if (handshakeTimer) {
          clearTimeout(handshakeTimer)
          handshakeTimer = null
        }
        if (
          !isPlainObject(parsed) ||
          parsed.type !== 'hello' ||
          !isValidBridgeProvider(parsed.provider) ||
          !constantTimeTokenEqual(parsed.token, this.config.token)
        ) {
          ws.close(BRIDGE_CLOSE_POLICY_VIOLATION, 'Invalid handshake')
          return
        }

        authenticated = true
        provider = parsed.provider
        this.authenticatedSockets.add(ws)
        if (parsed.supportsConfig === true) {
          this.configSubscribedSockets.add(ws)
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(
                JSON.stringify({
                  type: 'welcome',
                  streamOnlyNew: this.config.streamOnlyNew !== false
                })
              )
            } catch {
              /* ignore */
            }
          }
        }
        this.emitStatus({
          ...this.status,
          connectedClients: this.authenticatedSockets.size
        })
        return
      }

      if (!isPlainObject(parsed)) return

      if (parsed.type === 'ping') {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'pong' }))
          } catch {
            /* ignore */
          }
        }
        return
      }

      if (parsed.type === 'content') {
        this.ingestor.ingest(parsed, provider)
      }
    })

    ws.on('close', () => {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer)
        handshakeTimer = null
      }
      this.allSockets.delete(ws)
      this.configSubscribedSockets.delete(ws)
      if (this.authenticatedSockets.delete(ws) && this.status.state === 'listening') {
        this.emitStatus({
          ...this.status,
          connectedClients: this.authenticatedSockets.size
        })
      }
    })
  }
}

let appBridge: BridgeServer | null = null

export async function startAppBridge(
  config: BridgeConfig,
  hooks: BridgeHooks
): Promise<BridgeStatus> {
  if (appBridge) {
    await appBridge.stop()
  }
  appBridge = new BridgeServer(config, hooks)
  return appBridge.start()
}

export async function updateAppBridgeConfig(patch: Partial<BridgeConfig>): Promise<BridgeStatus> {
  if (!appBridge) {
    return {
      state: 'stopped',
      port: patch.port ?? 47821,
      error: null,
      connectedClients: 0,
      pairedExtensionId: patch.extensionId?.trim() ?? ''
    }
  }
  return appBridge.updateConfig(patch)
}

export function getAppBridgeStatus(): BridgeStatus {
  if (!appBridge) {
    return {
      state: 'stopped',
      port: 47821,
      error: null,
      connectedClients: 0,
      pairedExtensionId: ''
    }
  }
  return appBridge.getStatus()
}

export async function stopAppBridge(): Promise<void> {
  if (!appBridge) return
  await appBridge.stop()
  appBridge = null
}
