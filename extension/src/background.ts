import type { ProviderId } from './providers/types'
import {
  buildRoomWsUrl,
  decryptRelayEnvelope,
  deriveRoomAesKey,
  encryptRelayEnvelope,
  isRelayWireEnvelope,
  normalizeRelayUrl,
  parsePairingCode,
  type RelayPlaintextMessage
} from '../../src/shared/relay-crypto'

const DEFAULT_PORT = 47821
const KEEPALIVE_INTERVAL_MS = 20_000
const WAN_COALESCE_MS = 45
const RECONNECT_MIN_MS = 2000
const RECONNECT_MAX_MS = 15_000
const ENABLED_TABS_KEY = 'enabledTabs'
const STREAM_ONLY_NEW_KEY = 'bridgeStreamOnlyNew'
const MENU_TOGGLE_ID = 'onair-toggle-mirror'
const MENU_SELECTION_ID = 'onair-send-selection'
const SUPPORTED_URL_PATTERNS = ['https://chatgpt.com/*', 'https://claude.ai/*']

type BridgeMode = 'local' | 'remote'

interface StorageConfig {
  bridgeMode: BridgeMode
  bridgePort: number
  bridgeToken: string
  remoteRelayUrl: string
  remotePairingCode: string
  streamOnlyNew: boolean
}

interface OutboundContentMessage {
  type: 'content'
  id: string
  seq: number
  text: string
  final: boolean
  provider: ProviderId | 'selection'
  sentAt: number
}

interface ContentPingResponse {
  alive?: boolean
  hasReply?: boolean
  isStreaming?: boolean
}

interface ExtractLatestResponse {
  ok?: boolean
  provider?: ProviderId
  reply?: {
    id: string
    text: string
    isStreaming: boolean
  } | null
}

type ConnectionState = 'connected' | 'connecting' | 'disconnected' | 'unconfigured'

let socket: WebSocket | null = null
let connectionState: ConnectionState = 'unconfigured'
let lastError: string | null = null
let rejectedAuth = false
let connectInitiatedByUser = false
let lastPongAt = 0
let connectTimeoutTimer: ReturnType<typeof setTimeout> | null = null
let activeConfig: StorageConfig = {
  bridgeMode: 'local',
  bridgePort: DEFAULT_PORT,
  bridgeToken: '',
  remoteRelayUrl: '',
  remotePairingCode: '',
  streamOnlyNew: true
}
let activeProvider: ProviderId | 'selection' = 'chatgpt'
let keepaliveTimer: ReturnType<typeof setInterval> | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let coalesceTimer: ReturnType<typeof setTimeout> | null = null
let reconnectDelayMs = RECONNECT_MIN_MS
let idleRetryCount = 0
let pendingMessage: OutboundContentMessage | null = null
let pendingIsManual = false
let coalescedMessage: OutboundContentMessage | null = null
let coalescedIsManual = false
let menuRegisterSeq = 0
let sentCount = 0
let lastSentAt: number | null = null
let manualResendSeq = 0
const streamingTabs = new Set<number>()
let senderSid = crypto.randomUUID()
let remoteKey: CryptoKey | null = null
let remoteRoomId = ''
let remoteOutgoingSeq = 0
let remoteReceiverOnline = false
const lastRemoteIncomingSeqBySid = new Map<string, number>()
let activeWsBaseUrl = ''
let reconnectEpoch = 0
let connectPromise: Promise<void> | null = null
let relaySendQueue: Promise<void> = Promise.resolve()

function isActiveModeConfigured(cfg: StorageConfig = activeConfig): boolean {
  if (cfg.bridgeMode === 'remote') {
    return Boolean(normalizeRelayUrl(cfg.remoteRelayUrl) && parsePairingCode(cfg.remotePairingCode))
  }
  return Boolean(cfg.bridgeToken)
}

function providerFromUrl(url?: string): ProviderId | null {
  if (!url) return null
  if (url.startsWith('https://claude.ai')) return 'claude'
  if (url.startsWith('https://chatgpt.com')) return 'chatgpt'
  return null
}

async function loadConfig(): Promise<StorageConfig> {
  const res = await chrome.storage.local.get({
    bridgeMode: 'local',
    bridgePort: DEFAULT_PORT,
    bridgeToken: '',
    remoteRelayUrl: '',
    remotePairingCode: '',
    [STREAM_ONLY_NEW_KEY]: true
  })
  const port = Number(res.bridgePort)
  activeConfig = {
    bridgeMode: res.bridgeMode === 'remote' ? 'remote' : 'local',
    bridgePort: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_PORT,
    bridgeToken: typeof res.bridgeToken === 'string' ? res.bridgeToken.trim() : '',
    remoteRelayUrl: typeof res.remoteRelayUrl === 'string' ? res.remoteRelayUrl.trim() : '',
    remotePairingCode: typeof res.remotePairingCode === 'string' ? res.remotePairingCode.trim() : '',
    streamOnlyNew: res[STREAM_ONLY_NEW_KEY] !== false
  }
  return activeConfig
}

async function applyStreamOnlyNewConfig(next: boolean, syncExistingOnDisable: boolean): Promise<void> {
  activeConfig = { ...activeConfig, streamOnlyNew: next }
  if (next && pendingMessage && pendingMessage.final && !pendingIsManual) {
    pendingMessage = null
    pendingIsManual = false
  }
  try {
    await chrome.storage.local.set({ [STREAM_ONLY_NEW_KEY]: next })
  } catch {
    /* ignore */
  }
  try {
    const tabs = await chrome.tabs.query({ url: SUPPORTED_URL_PATTERNS })
    await Promise.all(
      tabs.map((tab) =>
        tab.id !== undefined
          ? chrome.tabs
              .sendMessage(tab.id, {
                type: 'stream-only-new-changed',
                streamOnlyNew: next,
                syncExisting: syncExistingOnDisable
              })
              .catch(() => {})
          : Promise.resolve()
      )
    )
  } catch {
    /* ignore */
  }
}

async function getEnabledTabsMap(): Promise<Record<string, boolean>> {
  const data = await chrome.storage.session.get({ [ENABLED_TABS_KEY]: {} })
  return (data[ENABLED_TABS_KEY] as Record<string, boolean>) ?? {}
}

async function hasAnyEnabledTab(): Promise<boolean> {
  const map = await getEnabledTabsMap()
  return Object.keys(map).length > 0
}

async function isTabEnabled(tabId: number | undefined): Promise<boolean> {
  if (tabId === undefined) return false
  const map = await getEnabledTabsMap()
  return Boolean(map[String(tabId)])
}

async function pingContentScript(tabId: number | undefined): Promise<ContentPingResponse | null> {
  if (tabId === undefined) return null
  try {
    const res = (await chrome.tabs.sendMessage(tabId, { type: 'ping-content' })) as
      | ContentPingResponse
      | undefined
    return res?.alive ? res : null
  } catch {
    return null
  }
}

async function updateActionBadge(targetTabId?: number): Promise<void> {
  try {
    let tabId = targetTabId
    if (tabId === undefined) {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true })
      tabId = active?.id
    }
    if (tabId === undefined) return

    const enabled = await isTabEnabled(tabId)
    if (!enabled) {
      await chrome.action.setBadgeText({ tabId, text: '' })
      return
    }

    if (streamingTabs.has(tabId)) {
      await chrome.action.setBadgeText({ tabId, text: 'LIVE' })
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' })
    } else if (connectionState === 'connected') {
      await chrome.action.setBadgeText({ tabId, text: 'ON' })
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#16a34a' })
    } else {
      await chrome.action.setBadgeText({ tabId, text: '...' })
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#d97706' })
    }
  } catch {
    /* Ignore transient tab close errors */
  }
}

async function setTabEnabled(tabId: number, enabled: boolean): Promise<boolean> {
  const map = await getEnabledTabsMap()
  if (enabled) {
    map[String(tabId)] = true
  } else {
    delete map[String(tabId)]
    streamingTabs.delete(tabId)
  }
  await chrome.storage.session.set({ [ENABLED_TABS_KEY]: map })
  await updateActionBadge(tabId)
  try {
    await loadConfig()
    await chrome.tabs.sendMessage(tabId, {
      type: 'tab-enabled-changed',
      enabled,
      streamOnlyNew: activeConfig.streamOnlyNew
    })
    return true
  } catch {
    return false
  }
}

function clearTimers(): void {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer)
    keepaliveTimer = null
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  if (coalesceTimer) {
    clearTimeout(coalesceTimer)
    coalesceTimer = null
  }
  if (connectTimeoutTimer) {
    clearTimeout(connectTimeoutTimer)
    connectTimeoutTimer = null
  }
}

function disconnectSocket(): void {
  reconnectEpoch++
  clearTimers()
  coalescedMessage = null
  coalescedIsManual = false
  remoteKey = null
  remoteRoomId = ''
  remoteReceiverOnline = false
  lastRemoteIncomingSeqBySid.clear()
  activeWsBaseUrl = ''
  if (socket) {
    try {
      socket.onopen = null
      socket.onmessage = null
      socket.onerror = null
      socket.onclose = null
      socket.close(1000, 'Reconfiguring')
    } catch {
      /* ignore */
    }
    socket = null
  }
  connectionState = isActiveModeConfigured() ? 'disconnected' : 'unconfigured'
  void updateActionBadge()
}

function scheduleReconnect(): void {
  if (!isActiveModeConfigured() || reconnectTimer || rejectedAuth) return
  const epoch = reconnectEpoch
  void hasAnyEnabledTab()
    .then((anyEnabled) => {
      if (epoch !== reconnectEpoch) return
      if (!anyEnabled && !pendingMessage) {
        if (idleRetryCount >= 2) return
        idleRetryCount += 1
      } else {
        idleRetryCount = 0
      }
      if (reconnectTimer || !isActiveModeConfigured() || rejectedAuth) return
      const delay = reconnectDelayMs
      reconnectDelayMs = Math.min(RECONNECT_MAX_MS, reconnectDelayMs * 2)
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        void connectWebSocket()
      }, delay)
    })
    .catch(() => {})
}

function sendRelayEncrypted(ws: WebSocket, payload: RelayPlaintextMessage): Promise<void> {
  const next = relaySendQueue
    .catch(() => {})
    .then(async () => {
      if (ws !== socket || ws.readyState !== WebSocket.OPEN || !remoteKey || !remoteRoomId) {
        throw new Error('Remote relay socket not ready')
      }
      const seq = ++remoteOutgoingSeq
      const envelope = await encryptRelayEnvelope({
        key: remoteKey,
        roomId: remoteRoomId,
        role: 'sender',
        sid: senderSid,
        seq,
        payload
      })
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(envelope))
      }
    })
  relaySendQueue = next.catch(() => {})
  return next
}

async function connectWebSocket(): Promise<void> {
  if (connectPromise) return connectPromise
  connectPromise = performConnectWebSocket().finally(() => {
    connectPromise = null
  })
  return connectPromise
}

async function performConnectWebSocket(): Promise<void> {
  await loadConfig()
  const isRemote = activeConfig.bridgeMode === 'remote'

  let wsBaseUrl = ''
  let parsedRemoteCode: ReturnType<typeof parsePairingCode> = null
  if (isRemote) {
    const normalizedUrl = normalizeRelayUrl(activeConfig.remoteRelayUrl)
    parsedRemoteCode = parsePairingCode(activeConfig.remotePairingCode)
    if (!normalizedUrl || !parsedRemoteCode) {
      disconnectSocket()
      activeWsBaseUrl = ''
      lastError = connectInitiatedByUser
        ? !normalizedUrl
          ? 'Enter a valid Relay Worker URL (https:// or wss://).'
          : 'Enter a valid OA1 pairing code.'
        : null
      rejectedAuth = false
      return
    }
    wsBaseUrl = buildRoomWsUrl(normalizedUrl, parsedRemoteCode.roomId, 'sender')
  } else {
    if (!activeConfig.bridgeToken) {
      disconnectSocket()
      activeWsBaseUrl = ''
      lastError = null
      rejectedAuth = false
      return
    }
    wsBaseUrl = `ws://127.0.0.1:${activeConfig.bridgePort}`
  }

  if (
    socket &&
    activeWsBaseUrl === wsBaseUrl &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  ) {
    // Check for zombie: OPEN but no pong for >35s
    if (socket.readyState === WebSocket.OPEN && lastPongAt > 0 && Date.now() - lastPongAt > 35_000) {
      disconnectSocket()
      scheduleReconnect()
      return
    }
    return
  }

  if (socket) {
    disconnectSocket()
  }

  let wsUrl = wsBaseUrl
  if (isRemote && parsedRemoteCode) {
    // Mint a fresh senderSid whenever remoteOutgoingSeq resets to 0 so desktop
    // never drops frames as replays against a prior socket's sequence numbers.
    senderSid = crypto.randomUUID()
    wsUrl = `${wsBaseUrl}&sid=${encodeURIComponent(senderSid)}`
    remoteKey = await deriveRoomAesKey(parsedRemoteCode.roomId, parsedRemoteCode.secretBytes)
    remoteRoomId = parsedRemoteCode.roomId
    remoteOutgoingSeq = 0
    lastRemoteIncomingSeqBySid.clear()
    remoteReceiverOnline = false
  }
  activeWsBaseUrl = wsBaseUrl

  clearTimers()
  connectionState = 'connecting'
  void updateActionBadge()

  let ws: WebSocket
  try {
    ws = new WebSocket(wsUrl)
  } catch {
    connectionState = 'disconnected'
    if (connectInitiatedByUser) {
      lastError = isRemote ? 'Invalid Relay URL.' : 'Invalid bridge URL or port.'
    }
    void updateActionBadge()
    return
  }
  socket = ws

  // 10s handshake timeout — if still CONNECTING after 10s treat as stale without double onclose handling
  connectTimeoutTimer = setTimeout(() => {
    connectTimeoutTimer = null
    if (socket === ws && ws.readyState === WebSocket.CONNECTING) {
      socket = null
      ws.onopen = null
      ws.onmessage = null
      ws.onerror = null
      ws.onclose = null
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      connectionState = 'disconnected'
      void updateActionBadge()
      scheduleReconnect()
    }
  }, 10_000)

  ws.onopen = () => {
    if (socket !== ws) return
    if (connectTimeoutTimer) {
      clearTimeout(connectTimeoutTimer)
      connectTimeoutTimer = null
    }
    lastPongAt = Date.now() // treat open as first pong baseline
    reconnectDelayMs = RECONNECT_MIN_MS
    idleRetryCount = 0
    connectInitiatedByUser = false
    rejectedAuth = false
    connectionState = 'connected'
    lastError = null

    if (isRemote) {
      void (async () => {
        try {
          await sendRelayEncrypted(ws, {
            type: 'hello',
            provider: activeProvider,
            supportsConfig: true
          })
          if (pendingMessage && (!activeConfig.streamOnlyNew || pendingIsManual || !pendingMessage.final)) {
            await sendRelayEncrypted(ws, pendingMessage)
            sentCount += 1
            lastSentAt = Date.now()
          }
          pendingMessage = null
          pendingIsManual = false
        } catch {
          /* Preserve pendingMessage for retry on next open */
        }
        void updateActionBadge()
      })()

      keepaliveTimer = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return
        // Pong liveness check: if no pong for >35s after first pong, treat as zombie
        if (lastPongAt > 0 && Date.now() - lastPongAt > 35_000) {
          disconnectSocket()
          scheduleReconnect()
          return
        }
        try {
          ws.send('ping')
        } catch {
          /* ignore */
        }
      }, KEEPALIVE_INTERVAL_MS)
      return
    }

    try {
      ws.send(
        JSON.stringify({
          type: 'hello',
          token: activeConfig.bridgeToken,
          provider: activeProvider,
          supportsConfig: true
        })
      )
    } catch {
      return
    }

    keepaliveTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (lastPongAt > 0 && Date.now() - lastPongAt > 35_000) {
        disconnectSocket()
        scheduleReconnect()
        return
      }
      try {
        ws.send(JSON.stringify({ type: 'ping' }))
      } catch {
        /* ignore */
      }
    }, KEEPALIVE_INTERVAL_MS)

    if (pendingMessage && (!activeConfig.streamOnlyNew || pendingIsManual || !pendingMessage.final)) {
      try {
        ws.send(JSON.stringify(pendingMessage))
        sentCount += 1
        lastSentAt = Date.now()
      } catch {
        /* ignore */
      }
    }
    pendingMessage = null
    pendingIsManual = false
    void updateActionBadge()
  }

  ws.onmessage = (event) => {
    const rawStr = String(event.data)
    if (rawStr === 'pong') {
      lastPongAt = Date.now()
      return
    }

    let msg: Record<string, unknown>
    try {
      const parsed = JSON.parse(rawStr) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      msg = parsed as Record<string, unknown>
    } catch {
      return
    }

    if (isRemote) {
      if (msg.type === 'relay-peer') {
        remoteReceiverOnline = Boolean(msg.receiverOnline)
        void updateActionBadge()
        return
      }
      if (msg.type === 'relay-auth-mismatch') {
        if (!msg.sid || msg.sid === senderSid) {
          rejectedAuth = true
          lastError = 'Pairing code mismatch with OnAir desktop app.'
          disconnectSocket()
          void updateActionBadge()
        }
        return
      }
      if (isRelayWireEnvelope(msg) && remoteKey && remoteRoomId) {
        const prevSidSeq = lastRemoteIncomingSeqBySid.get(msg.sid) ?? -1
        if (msg.seq <= prevSidSeq) return
        void decryptRelayEnvelope({
          key: remoteKey,
          roomId: remoteRoomId,
          expectedRole: 'receiver',
          envelope: msg
        })
          .then((plaintext) => {
            const latestSidSeq = lastRemoteIncomingSeqBySid.get(msg.sid) ?? -1
            if (socket !== ws || msg.seq <= latestSidSeq) return
            lastRemoteIncomingSeqBySid.set(msg.sid, msg.seq)
            if (lastRemoteIncomingSeqBySid.size > 50) {
              const oldest = lastRemoteIncomingSeqBySid.keys().next().value
              if (oldest !== undefined) lastRemoteIncomingSeqBySid.delete(oldest)
            }
            if (plaintext.type === 'welcome' && typeof plaintext.streamOnlyNew === 'boolean') {
              void applyStreamOnlyNewConfig(plaintext.streamOnlyNew, !plaintext.streamOnlyNew)
              return
            }
            if (plaintext.type === 'config' && typeof plaintext.streamOnlyNew === 'boolean') {
              const prev = activeConfig.streamOnlyNew
              void applyStreamOnlyNewConfig(plaintext.streamOnlyNew, prev && !plaintext.streamOnlyNew)
            }
          })
          .catch(() => {
            /* ignore invalid frame */
          })
      }
      return
    }

    if (msg.type === 'pong') {
      lastPongAt = Date.now()
      return
    }
    if (msg.type === 'welcome' && typeof msg.streamOnlyNew === 'boolean') {
      void applyStreamOnlyNewConfig(msg.streamOnlyNew, !msg.streamOnlyNew)
      return
    }
    if (msg.type === 'config' && typeof msg.streamOnlyNew === 'boolean') {
      const prev = activeConfig.streamOnlyNew
      void applyStreamOnlyNewConfig(msg.streamOnlyNew, prev && !msg.streamOnlyNew)
    }
  }

  ws.onerror = () => {
    if (socket !== ws) return
    if (connectInitiatedByUser) {
      lastError = isRemote
        ? 'Cannot reach Remote Relay Worker (check URL and internet connection)'
        : 'Cannot reach OnAir on 127.0.0.1 (make sure OnAir desktop app is running)'
    }
  }

  ws.onclose = (event) => {
    if (socket !== ws) return
    socket = null
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer)
      keepaliveTimer = null
    }
    connectionState = isActiveModeConfigured() ? 'disconnected' : 'unconfigured'
    if (event.code === 1008) {
      rejectedAuth = true
      lastError = isRemote
        ? event.reason || 'Rejected by Remote Relay (room full or invalid room)'
        : 'Rejected (check Extension ID & pairing token)'
    } else if (!connectInitiatedByUser && !rejectedAuth) {
      lastError = null
    }
    void updateActionBadge()
    scheduleReconnect()
  }
}

async function flushPayloadNow(payload: OutboundContentMessage, isManual: boolean): Promise<void> {
  if (socket && socket.readyState === WebSocket.OPEN) {
    try {
      if (activeConfig.bridgeMode === 'remote') {
        await sendRelayEncrypted(socket, payload)
      } else {
        socket.send(JSON.stringify(payload))
      }
      sentCount += 1
      lastSentAt = Date.now()
      return
    } catch {
      /* Fallback to queuing and reconnecting */
    }
  }

  // When "Start fresh" is enabled and OnAir is offline, do not queue already-settled old replies to replay on open
  if (activeConfig.streamOnlyNew && payload.final && !isManual) {
    return
  }

  pendingMessage = payload
  pendingIsManual = isManual
  rejectedAuth = false
  await connectWebSocket()
}

async function sendToBridge(payload: OutboundContentMessage, isManual = false): Promise<void> {
  activeProvider = payload.provider
  await loadConfig()
  if (!isActiveModeConfigured()) {
    connectionState = 'unconfigured'
    lastError = activeConfig.bridgeMode === 'remote'
      ? 'Missing Relay URL or pairing code'
      : 'Missing pairing token'
    return
  }

  if (activeConfig.bridgeMode === 'remote' && !isManual && !payload.final) {
    coalescedMessage = payload
    coalescedIsManual = false
    if (!coalesceTimer) {
      coalesceTimer = setTimeout(() => {
        coalesceTimer = null
        const next = coalescedMessage
        const nextManual = coalescedIsManual
        coalescedMessage = null
        coalescedIsManual = false
        if (next) {
          void flushPayloadNow(next, nextManual)
        }
      }, WAN_COALESCE_MS)
    }
    return
  }

  if (coalesceTimer) {
    clearTimeout(coalesceTimer)
    coalesceTimer = null
    const buffered = coalescedMessage
    const bufferedManual = coalescedIsManual
    coalescedMessage = null
    coalescedIsManual = false
    // Flush buffered partial from another tab/reply before sending final or selection
    if (buffered && buffered.id !== payload.id) {
      await flushPayloadNow(buffered, bufferedManual)
    }
  }
  await flushPayloadNow(payload, isManual)
}

function registerContextMenus(): void {
  const seq = ++menuRegisterSeq
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError
    if (seq !== menuRegisterSeq) return
    chrome.contextMenus.create(
      {
        id: MENU_TOGGLE_ID,
        title: 'Toggle OnAir live mirror for this tab',
        contexts: ['page'],
        documentUrlPatterns: SUPPORTED_URL_PATTERNS
      },
      () => {
        void chrome.runtime.lastError
      }
    )
    chrome.contextMenus.create(
      {
        id: MENU_SELECTION_ID,
        title: 'Send to reader',
        contexts: ['selection']
      },
      () => {
        void chrome.runtime.lastError
      }
    )
  })
}

chrome.runtime.onInstalled.addListener(() => {
  registerContextMenus()
  chrome.alarms.create('onair-keepalive', { periodInMinutes: 1 })
  void connectWebSocket()
})

chrome.runtime.onStartup.addListener(() => {
  registerContextMenus()
  chrome.alarms.create('onair-keepalive', { periodInMinutes: 1 })
  void connectWebSocket()
})

// MV3 alarm: wakes the service worker every minute to restore stale connections
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'onair-keepalive') return
  idleRetryCount = 0
  if (!socket || socket.readyState > WebSocket.OPEN) {
    void connectWebSocket()
  }
})

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_SELECTION_ID && info.selectionText) {
    connectInitiatedByUser = true
    void sendToBridge(
      {
        type: 'content',
        id: crypto.randomUUID(),
        seq: 1,
        text: info.selectionText,
        final: true,
        provider: 'selection',
        sentAt: performance.timeOrigin + performance.now()
      },
      true
    )
    return
  }

  if (info.menuItemId === MENU_TOGGLE_ID && tab?.id) {
    const tabId = tab.id
    void (async () => {
      const next = !(await isTabEnabled(tabId))
      await setTabEnabled(tabId, next)
      if (next) {
        rejectedAuth = false
        reconnectDelayMs = RECONNECT_MIN_MS
        await connectWebSocket()
      }
    })()
  }
})

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return
  if (
    changes.bridgeMode ||
    changes.bridgePort ||
    changes.bridgeToken ||
    changes.remoteRelayUrl ||
    changes.remotePairingCode
  ) {
    reconnectDelayMs = RECONNECT_MIN_MS
    rejectedAuth = false
    disconnectSocket()
    void connectWebSocket()
  }
})

chrome.tabs.onRemoved.addListener((tabId) => {
  streamingTabs.delete(tabId)
  void (async () => {
    try {
      const map = await getEnabledTabsMap()
      if (String(tabId) in map) {
        delete map[String(tabId)]
        await chrome.storage.session.set({ [ENABLED_TABS_KEY]: map })
      }
    } catch {
      /* ignore session storage cleanup errors */
    }
  })()
})

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void updateActionBadge(tabId)
})

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    streamingTabs.delete(tabId)
  }
  if (changeInfo.status === 'complete' || changeInfo.url) {
    void updateActionBadge(tabId)
  }
})

function isPopupSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.tab || sender.id !== chrome.runtime.id) return false
  if (sender.url && !sender.url.startsWith(chrome.runtime.getURL(''))) return false
  return true
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false

  if (message.type === 'get-tab-state') {
    const detected = providerFromUrl(sender.tab?.url)
    if (detected) activeProvider = detected
    const tabId = sender.tab?.id
    void Promise.all([isTabEnabled(tabId), loadConfig()])
      .then(([enabled, cfg]) => {
        if (tabId !== undefined) void updateActionBadge(tabId)
        sendResponse({ enabled, streamOnlyNew: cfg.streamOnlyNew })
      })
      .catch(() => {
        sendResponse({ enabled: false, streamOnlyNew: true })
      })
    return true
  }

  if (message.type === 'content') {
    if (
      typeof message.id !== 'string' ||
      !message.id.trim() ||
      typeof message.seq !== 'number' ||
      !Number.isInteger(message.seq) ||
      message.seq < 0 ||
      typeof message.text !== 'string'
    ) {
      sendResponse({ ok: false })
      return false
    }
    idleRetryCount = 0  // content arriving means user is active — reset backoff
    const tabId = sender.tab?.id
    const detectedProvider = providerFromUrl(sender.tab?.url)
    const provider =
      message.provider === 'claude' || message.provider === 'chatgpt'
        ? message.provider
        : detectedProvider ?? 'chatgpt'
    const clientTimestamp =
      typeof message.t0 === 'number' && Number.isFinite(message.t0)
        ? message.t0
        : typeof message.sentAt === 'number' && Number.isFinite(message.sentAt)
          ? message.sentAt
          : performance.timeOrigin + performance.now()
    const isFinal = Boolean(message.final)

    void (async () => {
      try {
        if (!(await isTabEnabled(tabId))) {
          sendResponse({ ok: false })
          return
        }
        if (tabId !== undefined) {
          if (isFinal) streamingTabs.delete(tabId)
          else streamingTabs.add(tabId)
          void updateActionBadge(tabId)
        }
        await sendToBridge({
          type: 'content',
          id: message.id,
          seq: message.seq,
          text: message.text,
          final: isFinal,
          provider,
          sentAt: clientTimestamp
        })
        sendResponse({ ok: true })
      } catch {
        sendResponse({ ok: false })
      }
    })()
    return true
  }

  if (message.type === 'popup-get-state') {
    if (!isPopupSender(sender)) return false
    const tabId = typeof message.tabId === 'number' ? message.tabId : undefined
    void (async () => {
      try {
        const cfg = await loadConfig()
        if (isActiveModeConfigured(cfg) && connectionState === 'disconnected' && !rejectedAuth) {
          void connectWebSocket()
        }
        const [tabEnabled, pingRes] = await Promise.all([
          isTabEnabled(tabId),
          pingContentScript(tabId)
        ])
        sendResponse({
          extensionId: chrome.runtime.id,
          bridgeMode: cfg.bridgeMode,
          port: cfg.bridgePort,
          token: cfg.bridgeToken,
          remoteRelayUrl: cfg.remoteRelayUrl,
          remotePairingCode: cfg.remotePairingCode,
          remoteReceiverOnline,
          streamOnlyNew: cfg.streamOnlyNew,
          tabEnabled,
          contentAttached: Boolean(pingRes?.alive),
          isStreaming: Boolean(pingRes?.isStreaming),
          hasReply: Boolean(pingRes?.hasReply),
          sentCount,
          lastSentAt,
          connectionState,
          lastError
        })
      } catch {
        sendResponse(null)
      }
    })()
    return true
  }

  if (message.type === 'popup-set-tab-enabled') {
    if (!isPopupSender(sender)) return false
    const tabId = Number(message.tabId)
    const enabled = Boolean(message.enabled)
    void (async () => {
      try {
        const contentAttached = await setTabEnabled(tabId, enabled)
        if (enabled) {
          connectInitiatedByUser = true
          rejectedAuth = false
          reconnectDelayMs = RECONNECT_MIN_MS
          await connectWebSocket()
        }
        sendResponse({ ok: true, enabled, contentAttached })
      } catch {
        sendResponse({ ok: false, enabled: false, contentAttached: false })
      }
    })()
    return true
  }

  if (message.type === 'popup-send-latest') {
    if (!isPopupSender(sender)) return false
    const tabId = Number(message.tabId)
    void (async () => {
      try {
        const res = (await chrome.tabs.sendMessage(tabId, {
          type: 'extract-latest-answer'
        })) as ExtractLatestResponse | undefined
        if (!res?.ok || !res.reply?.text) {
          sendResponse({ ok: false, error: 'No answer found on this tab yet.' })
          return
        }
        connectInitiatedByUser = true
        rejectedAuth = false
        manualResendSeq += 1
        await sendToBridge(
          {
            type: 'content',
            id: `${res.reply.id}-manual-${manualResendSeq}`,
            seq: 1,
            text: res.reply.text,
            final: !res.reply.isStreaming,
            provider: res.provider ?? 'chatgpt',
            sentAt: performance.timeOrigin + performance.now()
          },
          true
        )
        sendResponse({ ok: true })
      } catch {
        sendResponse({ ok: false, error: 'Refresh tab (F5) to activate extension.' })
      }
    })()
    return true
  }

  if (message.type === 'popup-reconnect') {
    if (!isPopupSender(sender)) return false
    reconnectDelayMs = RECONNECT_MIN_MS
    idleRetryCount = 0
    connectInitiatedByUser = true
    rejectedAuth = false
    disconnectSocket()
    void connectWebSocket()
      .then(() => {
        setTimeout(() => {
          sendResponse({ connectionState, lastError })
        }, 180)
      })
      .catch(() => {
        sendResponse({ connectionState, lastError })
      })
    return true
  }

  return false
})
