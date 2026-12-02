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
  loadSettings,
  saveSettings,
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
import {
  generateBridgeToken,
  getAppBridgeStatus,
  updateAppBridgeConfig
} from './bridge'
import {
  getAppRelayStatus,
  getCombinedBridgeStatus,
  updateAppRelayConfig
} from './relay-client'
import { emitCombinedBridgeStatus, startBridgeForSettings } from './bridge-runtime'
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

export function setupIpc(): void {
  ipcMain.handle(IPC.settingsGet, async () => {
    return loadSettings()
  })

  ipcMain.handle(IPC.settingsSet, async (_e, rawPatch: Partial<Settings>) => {
    const patch: Partial<Settings> =
      rawPatch && typeof rawPatch === 'object' && !Array.isArray(rawPatch) ? rawPatch : {}
    const win = getMainWindow()
    const current = await loadSettings()
    const updated: Settings = {
      ...current,
      ...patch,
      shortcuts: patch.shortcuts
        ? { ...current.shortcuts, ...patch.shortcuts }
        : current.shortcuts
    }
    await saveSettings(updated)

    if (patch.bridgeMode !== undefined && updated.bridgeMode !== current.bridgeMode) {
      await startBridgeForSettings(updated)
    } else if (updated.bridgeMode === 'remote') {
      if (patch.remoteRelayUrl !== undefined || patch.bridgeStreamOnlyNew !== undefined) {
        await updateAppRelayConfig({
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
      await updateAppBridgeConfig({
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
        opacity: patch.opacity,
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
      if (patch.clipboardWatch) {
        startClipboardWatcher(getMainWindow)
      } else {
        stopClipboardWatcher()
      }
    }

    if (patch.shortcuts !== undefined) {
      await registerShortcuts()
    }

    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.settingsUpdated, updated)
    }
  })

  ipcMain.handle(IPC.sessionsList, async () => {
    return listSessions()
  })

  ipcMain.handle(IPC.sessionLoad, async (_e, id: string) => {
    return loadSession(id)
  })

  ipcMain.handle(IPC.sessionSave, async (_e, session: Session) => {
    await saveSession(session)
    await pruneSessions()
  })

  ipcMain.handle(IPC.sessionDelete, async (_e, id: string) => {
    await deleteSession(id)
  })

  ipcMain.handle(IPC.sessionsClear, async () => {
    await clearSessions()
  })

  ipcMain.handle(IPC.fileOpenDialog, async () => {
    const win = getMainWindow()
    if (!win) return null
    return openFileDialog(win)
  })

  ipcMain.handle(IPC.fileImport, async (_e, filePath: string) => {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new Error('Invalid file path')
    }
    const win = getMainWindow()
    if (!win) throw new Error('No active window')
    return importFile(filePath, win)
  })

  ipcMain.handle(IPC.clipboardImport, async () => {
    const win = getMainWindow()
    if (win) await importFromClipboard(win)
  })

  ipcMain.handle(IPC.shortcutsConflicts, async () => {
    return getShortcutConflicts()
  })

  ipcMain.handle(IPC.windowApply, async (_e, payload: WindowApplyPayload) => {
    const win = getMainWindow()
    if (win) await applyWindowSettings(win, payload)
  })

  ipcMain.on(IPC.windowDragStart, () => {
    startHandleDrag()
  })

  ipcMain.on(IPC.windowDragMove, () => {
    moveHandleDrag()
  })

  ipcMain.on(IPC.windowDragEnd, () => {
    endHandleDrag()
  })

  ipcMain.on(IPC.windowResizeStart, (_e, edge: ResizeEdge) => {
    startWindowResize(edge)
  })

  ipcMain.on(IPC.windowResizeMove, () => {
    moveWindowResize()
  })

  ipcMain.on(IPC.windowResizeEnd, () => {
    endWindowResize()
  })

  ipcMain.on(IPC.windowSetIgnoreMouse, (_e, ignore: boolean) => {
    setWindowIgnoreMouse(Boolean(ignore))
  })

  ipcMain.on(IPC.contextEditAction, (_e, action: ContextEditAction) => {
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

  ipcMain.on(IPC.appQuit, () => {
    app.quit()
  })

  ipcMain.handle(IPC.metricsEnabled, async () => {
    return isMetricsEnabled
  })

  ipcMain.on(IPC.metricsMark, (_e, payload: MetricsMarkPayload) => {
    if (
      payload &&
      typeof payload.metric === 'string' &&
      typeof payload.timeMs === 'number' &&
      Number.isFinite(payload.timeMs)
    ) {
      metrics.handleMark(payload)
    }
  })

  ipcMain.handle(IPC.bridgeStatusGet, async () => {
    const settings = await loadSettings()
    return getCombinedBridgeStatus(settings.bridgeMode, getAppBridgeStatus(), getAppRelayStatus())
  })

  ipcMain.handle(IPC.bridgeTokenRegenerate, async () => {
    const win = getMainWindow()
    const current = await loadSettings()
    const updated: Settings = {
      ...current,
      bridgeToken: generateBridgeToken()
    }
    await saveSettings(updated)
    await updateAppBridgeConfig({ token: updated.bridgeToken })
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.settingsUpdated, updated)
    }
    return updated.bridgeToken
  })

  ipcMain.handle(IPC.bridgeRemoteGenerate, async () => {
    const win = getMainWindow()
    const { pairingCode, roomId } = generatePairingCode()
    await setRemotePairingCode(pairingCode)
    const current = await loadSettings()
    const updated: Settings = {
      ...current,
      remoteRoomId: roomId
    }
    await saveSettings(updated)
    if (updated.bridgeMode === 'remote') {
      await updateAppRelayConfig({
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

  ipcMain.handle(IPC.bridgeRemoteCopy, async () => {
    const pairingCode = await getRemotePairingCode()
    if (!pairingCode) return false
    clipboard.writeText(pairingCode)
    return true
  })

  ipcMain.handle(IPC.bridgeRemoteClear, async () => {
    const win = getMainWindow()
    await deleteRemotePairingCode()
    const current = await loadSettings()
    const updated: Settings = {
      ...current,
      remoteRoomId: ''
    }
    await saveSettings(updated)
    if (updated.bridgeMode === 'remote') {
      await updateAppRelayConfig({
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

  ipcMain.handle(IPC.secretsSetKey, async (_e, provider: AIProviderId, apiKey: string) => {
    await setSecretKey(provider, apiKey)
  })

  ipcMain.handle(IPC.secretsHasKey, async (_e, provider: AIProviderId) => {
    return hasSecretKey(provider)
  })

  ipcMain.handle(IPC.secretsDeleteKey, async (_e, provider: AIProviderId) => {
    await deleteSecretKey(provider)
  })

  ipcMain.handle(IPC.aiStreamStart, async (_e, payload: AIStreamStartPayload) => {
    const settings = await loadSettings()
    const sendIfAlive = (channel: string, data: unknown): void => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        win.webContents.send(channel, data)
      }
    }

    void runAiStream(
      {
        streamId: payload.streamId,
        provider: payload.provider,
        model: payload.model,
        prompt: payload.prompt,
        contextText: payload.contextText,
        transform: payload.transform,
        ollamaUrl: payload.ollamaUrl?.trim() || settings.ollamaUrl
      },
      {
        onChunk: (chunk) => sendIfAlive(IPC.aiStreamChunk, chunk),
        onDone: (done) => sendIfAlive(IPC.aiStreamDone, done),
        onError: (err) => sendIfAlive(IPC.aiStreamError, err),
        onToast: (msg) => sendIfAlive(IPC.toast, msg)
      }
    ).catch((err) => {
      sendIfAlive(IPC.aiStreamError, {
        streamId: payload.streamId,
        error: err instanceof Error ? err.message : 'AI stream failed'
      })
    })
  })

  ipcMain.handle(IPC.aiStreamAbort, (_e, streamId?: string) => {
    return abortAiStream(streamId)
  })

  ipcMain.handle(IPC.aiListModels, async (_e, provider: AIProviderId, ollamaUrl?: string) => {
    const settings = await loadSettings()
    return listProviderModels(provider, ollamaUrl?.trim() || settings.ollamaUrl)
  })

  ipcMain.handle(IPC.updateStatusGet, () => {
    return getUpdateStatus()
  })

  ipcMain.handle(IPC.updateCheck, async () => {
    return checkForUpdates()
  })

  ipcMain.handle(IPC.updateDownload, async () => {
    return downloadUpdate()
  })

  ipcMain.handle(IPC.updateInstall, () => {
    installUpdate()
  })

  ipcMain.handle(IPC.voiceLoopbackArm, (_e, armed: boolean) => {
    return armVoiceLoopback(Boolean(armed))
  })

  const parseTier = (tier?: unknown): VoiceModelTier =>
    tier === 'high-accuracy' ? 'high-accuracy' : 'standard'

  ipcMain.handle(IPC.asrStatusGet, async (_e, tier?: VoiceModelTier) => {
    return getAsrStatus(parseTier(tier))
  })

  ipcMain.handle(IPC.asrDownloadStart, async (_e, tier?: VoiceModelTier) => {
    return startAsrDownload(parseTier(tier))
  })

  ipcMain.handle(IPC.asrDownloadCancel, () => {
    return cancelAsrDownload()
  })

  ipcMain.handle(IPC.asrDeleteCache, async (_e, tier?: VoiceModelTier) => {
    return deleteAsrCache(parseTier(tier))
  })

  ipcMain.handle(IPC.asrLoadAssets, async (_e, tier?: VoiceModelTier) => {
    return loadAsrAssets(parseTier(tier))
  })
}
