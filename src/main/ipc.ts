import { app, clipboard, ipcMain } from 'electron'
import { IPC } from '../shared/types'
import { generatePairingCode } from '../shared/relay-crypto'
import type {
  Settings,
  Session,
  WindowApplyPayload,
  MetricsMarkPayload,
  AIProviderId,
  AIStreamStartPayload,
  ResizeEdge,
  ContextEditAction,
  VoiceModelTier
} from '../shared/types'
import {
  applySettingsPatch,
  loadSettings,
  listSessions,
  loadSession,
  saveSession,
  deleteSession,
  clearSessions,
  pruneSessions
} from './storage'
import {
  applyWindowSettings,
  getMainWindow,
  startHandleDrag,
  moveHandleDrag,
  endHandleDrag,
  startWindowResize,
  moveWindowResize,
  endWindowResize,
  setWindowIgnoreMouse,
  syncLoginItemSettings
} from './window'
import { importFile, openFileDialog } from './files'
import { metrics, isMetricsEnabled } from './metrics'
import { importFromClipboard, startClipboardWatcher, stopClipboardWatcher } from './clipboard'
import { registerShortcuts, getShortcutConflicts } from './shortcuts'
import { generateBridgeToken, getAppBridgeStatus } from './bridge'
import { getAppRelayStatus, getCombinedBridgeStatus } from './relay-client'
import { isPlainObject } from './bridge-ingest'
import {
  emitCombinedBridgeStatus,
  startBridgeForSettings,
  updateBridgeConfigSerialized,
  updateRelayConfigSerialized
} from './bridge-runtime'
import {
  setSecretKey,
  hasSecretKey,
  deleteSecretKey,
  setRemotePairingCode,
  getRemotePairingCode,
  deleteRemotePairingCode
} from './secrets'
import { abortAiStream, listProviderModels, runAiStream } from './ai/client'
import { checkForUpdates, downloadUpdate, getUpdateStatus, installUpdate } from './updater'
import { armVoiceLoopback } from './audio-loopback'
import {
  cancelAsrDownload,
  deleteAsrCache,
  getAsrStatus,
  loadAsrAssets,
  startAsrDownload
} from './asr-assets'
import {
  cancelStudioCallLoadBenchmark,
  runStudioCallLoadBenchmark,
  runStudioPrecheck,
  startStudioSession,
  stopStudioSession
} from './voice-sidecar'

const VALID_PROVIDERS: ReadonlySet<AIProviderId> = new Set([
  'ollama',
  'openai',
  'anthropic',
  'gemini',
  'groq'
])
const VALID_TRANSFORMS = new Set<string>(['summarize', 'bullets', 'simplify'])
const VALID_EDIT_ACTIONS = new Set<ContextEditAction>(['cut', 'copy', 'paste', 'selectAll'])

function isAuthorizedSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  const win = getMainWindow()
  return Boolean(win && !win.isDestroyed() && event?.sender === win.webContents)
}

function assertAuthorizedSender(event: Electron.IpcMainInvokeEvent): void {
  if (!isAuthorizedSender(event)) {
    throw new Error('Unauthorized IPC sender')
  }
}

export function setupIpc(): void {
  ipcMain.handle(IPC.settingsGet, async (e) => {
    assertAuthorizedSender(e)
    return loadSettings()
  })

  ipcMain.handle(IPC.settingsSet, async (e, rawPatch: Partial<Settings>) => {
    assertAuthorizedSender(e)
    const patch = isPlainObject(rawPatch) ? (rawPatch as Partial<Settings>) : {}
    const win = getMainWindow()
    const current = await loadSettings()
    const updated = await applySettingsPatch(patch)

    if (patch.bridgeMode !== undefined && updated.bridgeMode !== current.bridgeMode) {
      await startBridgeForSettings(updated)
    } else if (updated.bridgeMode === 'remote') {
      if (patch.remoteRelayUrl !== undefined || patch.bridgeStreamOnlyNew !== undefined) {
        await updateRelayConfigSerialized({
          relayUrl: updated.remoteRelayUrl,
          streamOnlyNew: updated.bridgeStreamOnlyNew
        })
        emitCombinedBridgeStatus('remote')
      }
    } else if (
      patch.bridgePort !== undefined ||
      patch.bridgeToken !== undefined ||
      patch.bridgeExtensionId !== undefined ||
      patch.bridgeStreamOnlyNew !== undefined
    ) {
      await updateBridgeConfigSerialized({
        port: updated.bridgePort,
        token: updated.bridgeToken,
        extensionId: updated.bridgeExtensionId,
        streamOnlyNew: updated.bridgeStreamOnlyNew
      })
    }

    if (patch.openAtLogin !== undefined) {
      syncLoginItemSettings(updated.openAtLogin)
    }

    if (win) {
      await applyWindowSettings(win, {
        opacity: typeof patch.opacity === 'number' ? updated.opacity : undefined,
        contentProtection:
          patch.contentProtection !== undefined ? updated.contentProtection : undefined,
        alwaysOnTop: patch.alwaysOnTop !== undefined ? updated.alwaysOnTop : undefined,
        locked: patch.locked !== undefined ? updated.locked : undefined
      })
    }

    if (patch.sessionPruneAgeDays !== undefined) {
      await pruneSessions()
    }

    if (patch.clipboardWatch !== undefined) {
      if (updated.clipboardWatch) {
        startClipboardWatcher(getMainWindow)
      } else {
        stopClipboardWatcher()
      }
    }

    if (
      (patch.voiceSyncEnabled === false && !updated.voiceSyncEnabled) ||
      (patch.voiceModelTier !== undefined && updated.voiceModelTier !== 'studio')
    ) {
      void stopStudioSession()
    }

    if (patch.shortcuts !== undefined) {
      await registerShortcuts()
    }

    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.settingsUpdated, updated)
    }
  })

  ipcMain.handle(IPC.sessionsList, async (e) => {
    assertAuthorizedSender(e)
    return listSessions()
  })

  ipcMain.handle(IPC.sessionLoad, async (e, id: string) => {
    assertAuthorizedSender(e)
    return typeof id === 'string' ? loadSession(id) : null
  })

  ipcMain.handle(IPC.sessionSave, async (e, session: Session) => {
    assertAuthorizedSender(e)
    await saveSession(session)
    await pruneSessions()
  })

  ipcMain.handle(IPC.sessionDelete, async (e, id: string) => {
    assertAuthorizedSender(e)
    if (typeof id === 'string') await deleteSession(id)
  })

  ipcMain.handle(IPC.sessionsClear, async (e) => {
    assertAuthorizedSender(e)
    await clearSessions()
  })

  ipcMain.handle(IPC.fileOpenDialog, async (e) => {
    assertAuthorizedSender(e)
    const win = getMainWindow()
    if (!win) return null
    return openFileDialog(win)
  })

  ipcMain.handle(IPC.fileImport, async (e, filePath: string) => {
    assertAuthorizedSender(e)
    if (typeof filePath !== 'string' || !filePath.trim() || filePath.length > 4096) {
      throw new Error('Invalid file path')
    }
    const win = getMainWindow()
    if (!win) throw new Error('No active window')
    return importFile(filePath, win)
  })

  ipcMain.handle(IPC.clipboardImport, async (e) => {
    assertAuthorizedSender(e)
    const win = getMainWindow()
    if (win) await importFromClipboard(win)
  })

  ipcMain.handle(IPC.shortcutsConflicts, async (e) => {
    assertAuthorizedSender(e)
    return getShortcutConflicts()
  })

  ipcMain.handle(IPC.windowApply, async (e, payload: WindowApplyPayload) => {
    assertAuthorizedSender(e)
    if (!isPlainObject(payload)) return
    const win = getMainWindow()
    if (win) await applyWindowSettings(win, payload)
  })

  ipcMain.on(IPC.windowDragStart, (e) => {
    if (isAuthorizedSender(e)) startHandleDrag()
  })

  ipcMain.on(IPC.windowDragMove, (e) => {
    if (isAuthorizedSender(e)) moveHandleDrag()
  })

  ipcMain.on(IPC.windowDragEnd, (e) => {
    if (isAuthorizedSender(e)) endHandleDrag()
  })

  ipcMain.on(IPC.windowResizeStart, (e, edge: ResizeEdge) => {
    if (isAuthorizedSender(e)) startWindowResize(edge)
  })

  ipcMain.on(IPC.windowResizeMove, (e) => {
    if (isAuthorizedSender(e)) moveWindowResize()
  })

  ipcMain.on(IPC.windowResizeEnd, (e) => {
    if (isAuthorizedSender(e)) endWindowResize()
  })

  ipcMain.on(IPC.windowSetIgnoreMouse, (e, ignore: boolean) => {
    if (isAuthorizedSender(e)) setWindowIgnoreMouse(Boolean(ignore))
  })

  ipcMain.on(IPC.contextEditAction, (e, action: ContextEditAction) => {
    if (!isAuthorizedSender(e)) return
    if (typeof action !== 'string' || !VALID_EDIT_ACTIONS.has(action)) return
    const win = getMainWindow()
    if (!win || win.isDestroyed()) return
    switch (action) {
      case 'cut':
        win.webContents.cut()
        break
      case 'copy':
        win.webContents.copy()
        break
      case 'paste':
        win.webContents.paste()
        break
      case 'selectAll':
        win.webContents.selectAll()
        break
    }
  })

  ipcMain.on(IPC.appQuit, (e) => {
    if (isAuthorizedSender(e)) app.quit()
  })

  ipcMain.handle(IPC.metricsEnabled, async (e) => {
    assertAuthorizedSender(e)
    return isMetricsEnabled
  })

  ipcMain.on(IPC.metricsMark, (e, payload: MetricsMarkPayload) => {
    if (!isAuthorizedSender(e) || !isPlainObject(payload)) return
    metrics.handleMark(payload as unknown as MetricsMarkPayload)
  })

  ipcMain.handle(IPC.bridgeStatusGet, async (e) => {
    assertAuthorizedSender(e)
    const settings = await loadSettings()
    return getCombinedBridgeStatus(settings.bridgeMode, getAppBridgeStatus(), getAppRelayStatus())
  })

  ipcMain.handle(IPC.bridgeTokenRegenerate, async (e) => {
    assertAuthorizedSender(e)
    const win = getMainWindow()
    const updated = await applySettingsPatch({ bridgeToken: generateBridgeToken() })
    await updateBridgeConfigSerialized({ token: updated.bridgeToken })
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.settingsUpdated, updated)
    }
    return updated.bridgeToken
  })

  ipcMain.handle(IPC.bridgeRemoteGenerate, async (e) => {
    assertAuthorizedSender(e)
    const win = getMainWindow()
    const { pairingCode, roomId } = generatePairingCode()
    await setRemotePairingCode(pairingCode)
    const updated = await applySettingsPatch({ remoteRoomId: roomId })
    if (updated.bridgeMode === 'remote') {
      await updateRelayConfigSerialized({
        relayUrl: updated.remoteRelayUrl,
        pairingCode,
        streamOnlyNew: updated.bridgeStreamOnlyNew
      })
      emitCombinedBridgeStatus('remote')
    }
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.settingsUpdated, updated)
    }
    return { remoteRoomId: roomId }
  })

  ipcMain.handle(IPC.bridgeRemoteCopy, async (e) => {
    assertAuthorizedSender(e)
    const pairingCode = await getRemotePairingCode()
    if (!pairingCode) return false
    await clipboard.writeText(pairingCode)
    return true
  })

  ipcMain.handle(IPC.bridgeRemoteClear, async (e) => {
    assertAuthorizedSender(e)
    const win = getMainWindow()
    await deleteRemotePairingCode()
    const updated = await applySettingsPatch({ remoteRoomId: '' })
    if (updated.bridgeMode === 'remote') {
      await updateRelayConfigSerialized({
        relayUrl: updated.remoteRelayUrl,
        pairingCode: null,
        streamOnlyNew: updated.bridgeStreamOnlyNew
      })
      emitCombinedBridgeStatus('remote')
    }
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.settingsUpdated, updated)
    }
  })

  ipcMain.handle(IPC.secretsSetKey, async (e, provider: AIProviderId, apiKey: string) => {
    assertAuthorizedSender(e)
    if (typeof provider !== 'string' || !VALID_PROVIDERS.has(provider) || typeof apiKey !== 'string') {
      throw new Error('Invalid secret parameters')
    }
    await setSecretKey(provider, apiKey)
  })

  ipcMain.handle(IPC.secretsHasKey, async (e, provider: AIProviderId) => {
    assertAuthorizedSender(e)
    if (typeof provider !== 'string' || !VALID_PROVIDERS.has(provider)) return false
    return hasSecretKey(provider)
  })

  ipcMain.handle(IPC.secretsDeleteKey, async (e, provider: AIProviderId) => {
    assertAuthorizedSender(e)
    if (typeof provider !== 'string' || !VALID_PROVIDERS.has(provider)) return
    await deleteSecretKey(provider)
  })

  ipcMain.handle(IPC.aiStreamStart, async (e, rawPayload: AIStreamStartPayload) => {
    assertAuthorizedSender(e)
    if (!isPlainObject(rawPayload)) {
      throw new Error('Invalid AI stream payload')
    }
    const streamId = typeof rawPayload.streamId === 'string' ? rawPayload.streamId.trim().slice(0, 128) : ''
    const provider = rawPayload.provider
    const model = typeof rawPayload.model === 'string' ? rawPayload.model.trim().slice(0, 128) : ''
    const prompt = typeof rawPayload.prompt === 'string' ? rawPayload.prompt.slice(0, 100_000) : ''
    const contextText =
      typeof rawPayload.contextText === 'string' ? rawPayload.contextText.slice(0, 500_000) : undefined
    const transform =
      typeof rawPayload.transform === 'string' && VALID_TRANSFORMS.has(rawPayload.transform)
        ? rawPayload.transform
        : undefined
    const rawOllama = typeof rawPayload.ollamaUrl === 'string' ? rawPayload.ollamaUrl.trim() : ''

    if (!streamId || typeof provider !== 'string' || !VALID_PROVIDERS.has(provider)) {
      throw new Error('Invalid AI stream request parameters')
    }

    const settings = await loadSettings()
    const sendIfAlive = (channel: string, data: unknown): void => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        win.webContents.send(channel, data)
      }
    }

    void runAiStream(
      {
        streamId,
        provider,
        model,
        prompt,
        contextText,
        transform,
        ollamaUrl: rawOllama || settings.ollamaUrl
      },
      {
        onChunk: (chunk) => sendIfAlive(IPC.aiStreamChunk, chunk),
        onDone: (done) => sendIfAlive(IPC.aiStreamDone, done),
        onError: (err) => sendIfAlive(IPC.aiStreamError, err),
        onToast: (msg) => sendIfAlive(IPC.toast, msg)
      }
    ).catch((err) => {
      sendIfAlive(IPC.aiStreamError, {
        streamId,
        error: err instanceof Error ? err.message : 'AI stream failed'
      })
    })
  })

  ipcMain.handle(IPC.aiStreamAbort, (e, streamId?: string) => {
    assertAuthorizedSender(e)
    return abortAiStream(typeof streamId === 'string' ? streamId : undefined)
  })

  ipcMain.handle(IPC.aiListModels, async (e, provider: AIProviderId, ollamaUrl?: string) => {
    assertAuthorizedSender(e)
    if (typeof provider !== 'string' || !VALID_PROVIDERS.has(provider)) {
      throw new Error('Unknown AI provider')
    }
    const settings = await loadSettings()
    const urlStr = typeof ollamaUrl === 'string' ? ollamaUrl.trim() : ''
    return listProviderModels(provider, urlStr || settings.ollamaUrl)
  })

  ipcMain.handle(IPC.updateStatusGet, (e) => {
    assertAuthorizedSender(e)
    return getUpdateStatus()
  })

  ipcMain.handle(IPC.updateCheck, async (e) => {
    assertAuthorizedSender(e)
    return checkForUpdates()
  })

  ipcMain.handle(IPC.updateDownload, async (e) => {
    assertAuthorizedSender(e)
    return downloadUpdate()
  })

  ipcMain.handle(IPC.updateInstall, (e) => {
    assertAuthorizedSender(e)
    installUpdate()
  })

  ipcMain.handle(IPC.voiceLoopbackArm, (e, armed: boolean) => {
    assertAuthorizedSender(e)
    return armVoiceLoopback(Boolean(armed))
  })

  const parseTier = (tier?: unknown): VoiceModelTier =>
    tier === 'studio' ? 'studio' : tier === 'high-accuracy' ? 'high-accuracy' : 'standard'

  ipcMain.handle(IPC.asrStatusGet, async (e, tier?: VoiceModelTier) => {
    assertAuthorizedSender(e)
    return getAsrStatus(parseTier(tier))
  })

  ipcMain.handle(IPC.asrDownloadStart, async (e, tier?: VoiceModelTier) => {
    assertAuthorizedSender(e)
    return startAsrDownload(parseTier(tier))
  })

  ipcMain.handle(IPC.asrDownloadCancel, (e) => {
    assertAuthorizedSender(e)
    return cancelAsrDownload()
  })

  ipcMain.handle(IPC.asrDeleteCache, async (e, tier?: VoiceModelTier) => {
    assertAuthorizedSender(e)
    return deleteAsrCache(parseTier(tier))
  })

  ipcMain.handle(IPC.asrLoadAssets, async (e, tier?: VoiceModelTier) => {
    assertAuthorizedSender(e)
    return loadAsrAssets(parseTier(tier))
  })

  ipcMain.handle(IPC.asrStudioPrecheck, async (e) => {
    assertAuthorizedSender(e)
    return runStudioPrecheck()
  })

  ipcMain.handle(IPC.asrStudioBenchmark, async (e) => {
    assertAuthorizedSender(e)
    return runStudioCallLoadBenchmark()
  })

  ipcMain.handle(IPC.asrStudioBenchmarkCancel, (e) => {
    assertAuthorizedSender(e)
    return cancelStudioCallLoadBenchmark()
  })

  ipcMain.handle(IPC.studioSessionStart, async (e) => {
    assertAuthorizedSender(e)
    const win = getMainWindow()
    if (!win || win.isDestroyed()) {
      return { ok: false, error: 'Window unavailable' }
    }
    return startStudioSession(win)
  })

  ipcMain.handle(IPC.studioSessionStop, async (e) => {
    assertAuthorizedSender(e)
    await stopStudioSession()
  })
}
