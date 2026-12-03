import { normalizeRelayUrl, parsePairingCode } from '../../src/shared/relay-crypto'

const DEFAULT_PORT = 47821

interface PopupState {
  extensionId: string
  bridgeMode: 'local' | 'remote'
  port: number
  token: string
  remoteRelayUrl: string
  remotePairingCode: string
  remoteReceiverOnline: boolean
  streamOnlyNew: boolean
  tabEnabled: boolean
  contentAttached: boolean
  isStreaming: boolean
  hasReply: boolean
  sentCount: number
  lastSentAt: number | null
  connectionState: 'connected' | 'connecting' | 'disconnected' | 'unconfigured'
  lastError: string | null
}

function getSupportedSiteLabel(url?: string): 'ChatGPT' | 'Claude' | null {
  if (!url) return null
  if (url.startsWith('https://chatgpt.com')) return 'ChatGPT'
  if (url.startsWith('https://claude.ai')) return 'Claude'
  return null
}

async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
  return tabs[0] ?? null
}

function formatAgo(epochMs: number): string {
  const diffSec = Math.max(0, Math.round((Date.now() - epochMs) / 1000))
  if (diffSec < 5) return 'just now'
  if (diffSec < 60) return `${diffSec}s ago`
  return `${Math.round(diffSec / 60)}m ago`
}

async function initPopup(): Promise<void> {
  const statusBadge = document.getElementById('status-badge') as HTMLElement
  const statusText = document.getElementById('status-text') as HTMLElement
  const liveChip = document.getElementById('live-chip') as HTMLElement
  const tabSite = document.getElementById('tab-site') as HTMLElement
  const tabToggleWrap = document.getElementById('tab-toggle-wrap') as HTMLElement
  const tabToggle = document.getElementById('tab-toggle') as HTMLInputElement
  const statsText = document.getElementById('stats-text') as HTMLElement
  const sendLatestBtn = document.getElementById('send-latest-btn') as HTMLButtonElement
  const setupToggle = document.getElementById('setup-toggle') as HTMLButtonElement
  const setupMeta = document.getElementById('setup-meta') as HTMLElement
  const setupBody = document.getElementById('setup-body') as HTMLElement
  const modeLocalBtn = document.getElementById('mode-local-btn') as HTMLButtonElement
  const modeRemoteBtn = document.getElementById('mode-remote-btn') as HTMLButtonElement
  const localFields = document.getElementById('local-fields') as HTMLElement
  const remoteFields = document.getElementById('remote-fields') as HTMLElement
  const extIdInput = document.getElementById('ext-id') as HTMLInputElement
  const copyExtIdBtn = document.getElementById('copy-ext-id') as HTMLButtonElement
  const portInput = document.getElementById('port-input') as HTMLInputElement
  const tokenInput = document.getElementById('token-input') as HTMLInputElement
  const toggleTokenBtn = document.getElementById('toggle-token-btn') as HTMLButtonElement
  const relayUrlInput = document.getElementById('relay-url-input') as HTMLInputElement
  const pairingCodeInput = document.getElementById('pairing-code-input') as HTMLInputElement
  const togglePairingBtn = document.getElementById('toggle-pairing-btn') as HTMLButtonElement
  const saveBtn = document.getElementById('save-btn') as HTMLButtonElement
  const feedback = document.getElementById('feedback') as HTMLElement
  const errorBox = document.getElementById('error-box') as HTMLElement
  const guardToggle = document.getElementById('guard-toggle') as HTMLInputElement
  const guardStatus = document.getElementById('guard-status') as HTMLElement

  const activeTab = await getActiveTab()
  const activeTabId = activeTab?.id
  const siteLabel = getSupportedSiteLabel(activeTab?.url)

  const storedGuard = await chrome.storage.local.get({ strictIsolationGuard: false })
  let strictIsolationGuard = Boolean(storedGuard.strictIsolationGuard)
  guardToggle.checked = strictIsolationGuard

  const updateGuardCheck = async (contentAttached: boolean): Promise<void> => {
    if (!strictIsolationGuard) {
      guardStatus.hidden = true
      return
    }
    if (!siteLabel || activeTabId === undefined || !contentAttached) {
      guardStatus.className = 'guard-note'
      guardStatus.textContent = 'Open an active ChatGPT or Claude tab to inspect audio devices.'
      guardStatus.hidden = false
      return
    }
    try {
      const res = (await chrome.tabs.sendMessage(activeTabId, {
        type: 'check-audio-devices'
      })) as { hasPermission?: boolean; hasVirtualCable?: boolean; matchedDevice?: string | null } | undefined
      if (!res || !res.hasPermission) {
        guardStatus.className = 'guard-note'
        guardStatus.textContent = 'Waiting for Live Voice mic permission'
        guardStatus.hidden = false
        return
      }
      if (res.hasVirtualCable) {
        guardStatus.className = 'guard-note ok'
        guardStatus.textContent = `Virtual loopback detected (${res.matchedDevice ?? 'virtual cable'}).`
        guardStatus.hidden = false
        return
      }
      guardStatus.className = 'guard-note warn'
      guardStatus.textContent =
        'No virtual loopback device detected (CABLE Output / VoiceMeeter / BlackHole / Stereo Mix / VB-Audio). Using a physical mic here may cause AI self-interruption.'
      guardStatus.hidden = false
    } catch {
      guardStatus.className = 'guard-note'
      guardStatus.textContent = 'Waiting for Live Voice mic permission'
      guardStatus.hidden = false
    }
  }

  let fieldsInitialized = false
  let setupExpandedUserChoice: boolean | null = null
  let draftMode: 'local' | 'remote' = 'local'

  const applyModeUi = (mode: 'local' | 'remote'): void => {
    draftMode = mode
    const isRemote = mode === 'remote'
    modeLocalBtn.classList.toggle('active', !isRemote)
    modeLocalBtn.setAttribute('aria-selected', String(!isRemote))
    modeRemoteBtn.classList.toggle('active', isRemote)
    modeRemoteBtn.setAttribute('aria-selected', String(isRemote))
    localFields.hidden = isRemote
    remoteFields.hidden = !isRemote
  }

  const setSetupExpanded = (expanded: boolean): void => {
    setupBody.hidden = !expanded
    setupToggle.setAttribute('aria-expanded', String(expanded))
  }

  const renderState = (state: PopupState): void => {
    if (!fieldsInitialized) {
      extIdInput.value = state.extensionId
      portInput.value = String(state.port)
      tokenInput.value = state.token
      relayUrlInput.value = state.remoteRelayUrl
      pairingCodeInput.value = state.remotePairingCode
      applyModeUi(state.bridgeMode)
      fieldsInitialized = true
    }

    const isRemote = state.bridgeMode === 'remote'
    const isConfigured = isRemote
      ? Boolean(normalizeRelayUrl(state.remoteRelayUrl) && parsePairingCode(state.remotePairingCode))
      : Boolean(state.token)

    tabToggle.checked = state.tabEnabled
    setupMeta.textContent = isRemote
      ? state.connectionState === 'connected'
        ? state.remoteReceiverOnline
          ? 'Remote · OnAir online'
          : 'Remote · waiting for OnAir'
        : isConfigured
          ? 'Remote · Edit'
          : 'Remote · Setup needed'
      : state.connectionState === 'connected'
        ? `Paired · :${state.port}`
        : state.token
          ? `:${state.port} · Edit`
          : 'Setup needed'

    // Collapse setup once healthy unless user manually expanded it or there is an error/missing credentials
    const needsSetup = !isConfigured || Boolean(state.lastError)
    if (setupExpandedUserChoice === null) {
      setSetupExpanded(needsSetup)
    }

    statusBadge.className = 'status-badge'
    if (state.connectionState === 'connected') {
      if (isRemote && !state.remoteReceiverOnline) {
        statusBadge.classList.add('warn')
        statusText.textContent = 'Relay ready'
      } else {
        statusBadge.classList.add('ok')
        statusText.textContent = 'Connected'
      }
    } else if (state.connectionState === 'connecting') {
      statusBadge.classList.add('warn')
      statusText.textContent = 'Connecting…'
    } else if (state.connectionState === 'unconfigured') {
      statusBadge.classList.add('warn')
      statusText.textContent = isRemote ? 'Needs pairing' : 'Needs token'
    } else {
      statusBadge.classList.add('err')
      statusText.textContent = state.lastError ? 'Disconnected' : 'OnAir offline'
    }

    if (state.lastError) {
      errorBox.textContent = state.lastError
      errorBox.hidden = false
    } else {
      errorBox.hidden = true
    }

    if (siteLabel && activeTabId !== undefined) {
      tabToggle.disabled = false
      tabToggleWrap.classList.remove('disabled')
      if (!state.contentAttached) {
        tabSite.textContent = `${siteLabel} - refresh tab (F5) to enable mirroring`
        tabSite.className = 'subtext warn'
        liveChip.hidden = true
        sendLatestBtn.disabled = true
      } else {
        tabSite.className = 'subtext'
        if (state.isStreaming && state.tabEnabled) {
          tabSite.textContent = `${siteLabel} · streaming answer…`
        } else if (state.tabEnabled) {
          tabSite.textContent = state.streamOnlyNew
            ? `${siteLabel} · waiting for next answer`
            : `${siteLabel} · syncing latest + new tabs`
        } else {
          tabSite.textContent = `${siteLabel} · paused on this tab`
        }
        liveChip.hidden = !state.tabEnabled
        liveChip.textContent = state.isStreaming ? 'Streaming' : 'Live'
        sendLatestBtn.disabled = !state.hasReply || state.connectionState === 'unconfigured'
      }
    } else {
      tabToggle.disabled = true
      tabToggle.checked = false
      tabToggleWrap.classList.add('disabled')
      liveChip.hidden = true
      tabSite.className = 'subtext'
      tabSite.textContent = 'Open chatgpt.com or claude.ai to mirror'
      sendLatestBtn.disabled = true
    }

    if (state.sentCount > 0 && state.lastSentAt) {
      statsText.textContent = `${state.sentCount} ${state.sentCount === 1 ? 'reply' : 'replies'} synced · ${formatAgo(state.lastSentAt)}`
    } else {
      statsText.textContent = 'Right-click selection → Send to reader'
    }

    void updateGuardCheck(state.contentAttached)
  }

  const refresh = async (): Promise<void> => {
    try {
      const state = (await chrome.runtime.sendMessage({
        type: 'popup-get-state',
        tabId: activeTabId
      })) as PopupState | undefined
      if (state) renderState(state)
    } catch {
      /* Ignore transient service worker wake errors */
    }
  }

  setupToggle.addEventListener('click', () => {
    const next = setupBody.hidden
    setupExpandedUserChoice = next
    setSetupExpanded(next)
  })

  modeLocalBtn.addEventListener('click', () => {
    applyModeUi('local')
    feedback.textContent = ''
  })

  modeRemoteBtn.addEventListener('click', () => {
    applyModeUi('remote')
    feedback.textContent = ''
  })

  toggleTokenBtn.addEventListener('click', () => {
    const showing = tokenInput.type === 'text'
    tokenInput.type = showing ? 'password' : 'text'
    toggleTokenBtn.textContent = showing ? 'Show' : 'Hide'
  })

  togglePairingBtn.addEventListener('click', () => {
    const showing = pairingCodeInput.type === 'text'
    pairingCodeInput.type = showing ? 'password' : 'text'
    togglePairingBtn.textContent = showing ? 'Show' : 'Hide'
  })

  tabToggle.addEventListener('change', () => {
    if (activeTabId === undefined || !siteLabel) return
    const enabled = tabToggle.checked
    void chrome.runtime
      .sendMessage({ type: 'popup-set-tab-enabled', tabId: activeTabId, enabled })
      .then(() => refresh())
      .catch(() => {})
  })

  guardToggle.addEventListener('change', () => {
    strictIsolationGuard = guardToggle.checked
    void chrome.storage.local.set({ strictIsolationGuard }).then(() => refresh())
  })

  sendLatestBtn.addEventListener('click', () => {
    if (activeTabId === undefined || !siteLabel) return
    sendLatestBtn.disabled = true
    void chrome.runtime
      .sendMessage({ type: 'popup-send-latest', tabId: activeTabId })
      .then((res: { ok?: boolean; error?: string } | undefined) => {
        if (res?.ok) {
          statsText.textContent = 'Sent latest answer to new OnAir tab ✓'
        } else {
          feedback.textContent = res?.error || 'No answer found on this page yet.'
        }
        return refresh()
      })
      .catch(() => {})
  })

  copyExtIdBtn.addEventListener('click', () => {
    void navigator.clipboard.writeText(extIdInput.value).then(() => {
      copyExtIdBtn.textContent = 'Copied ✓'
      feedback.textContent = 'Extension ID copied to clipboard.'
      setTimeout(() => {
        copyExtIdBtn.textContent = 'Copy'
      }, 1500)
    })
  })

  saveBtn.addEventListener('click', () => {
    if (draftMode === 'remote') {
      const normalizedUrl = normalizeRelayUrl(relayUrlInput.value)
      if (!normalizedUrl) {
        feedback.textContent = 'Enter a valid Relay URL (https:// or wss://).'
        return
      }
      const parsed = parsePairingCode(pairingCodeInput.value)
      if (!parsed) {
        feedback.textContent = 'Invalid Pairing Code (expected OA1.<room>.<secret>).'
        return
      }
      relayUrlInput.value = normalizedUrl
      pairingCodeInput.value = parsed.pairingCode
      void chrome.storage.local
        .set({
          bridgeMode: 'remote',
          remoteRelayUrl: normalizedUrl,
          remotePairingCode: parsed.pairingCode
        })
        .then(() => chrome.runtime.sendMessage({ type: 'popup-reconnect' }))
        .then(() => {
          feedback.textContent = 'Saved. Connecting to Remote Room...'
          return new Promise((r) => setTimeout(r, 300))
        })
        .then(() => refresh())
        .catch(() => {})
      return
    }

    const parsedPort = Number.parseInt(portInput.value, 10)
    if (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
      feedback.textContent = 'Port must be 1024–65535.'
      portInput.value = String(DEFAULT_PORT)
      return
    }
    const token = tokenInput.value.trim()
    void chrome.storage.local
      .set({ bridgeMode: 'local', bridgePort: parsedPort, bridgeToken: token })
      .then(() => chrome.runtime.sendMessage({ type: 'popup-reconnect' }))
      .then(() => {
        feedback.textContent = token ? 'Saved. Connecting to OnAir...' : 'Saved (enter pairing token).'
        return new Promise((r) => setTimeout(r, 300))
      })
      .then(() => refresh())
      .catch(() => {})
  })

  await refresh()
  const poll = setInterval(() => void refresh(), 700)
  window.addEventListener('unload', () => clearInterval(poll))
}

void initPopup()
