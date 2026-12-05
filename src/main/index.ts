import { app, nativeTheme } from 'electron'
import {
  createReaderWindow,
  flushBoundsNow,
  getMainWindow,
  showReaderWindow,
  syncLoginItemSettings
} from './window'
import { registerShortcuts, unregisterAll } from './shortcuts'
import { setupIpc } from './ipc'
import { flushSettings, loadSettings, pruneSessions } from './storage'
import { startClipboardWatcher, stopClipboardWatcher } from './clipboard'
import { startBridgeForSettings, stopAllBridges } from './bridge-runtime'
import { abortAiStream } from './ai/client'
import { initUpdater, isUpdateInstalling } from './updater'
import { armVoiceLoopback } from './audio-loopback'
import { cancelAsrDownload } from './asr-assets'
import { killStudioSidecarImmediate } from './voice-sidecar'
import { IPC } from '../shared/types'

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  const startHidden = process.argv.includes('--hidden')
  nativeTheme.themeSource = 'dark'

  app.on('second-instance', (_event, commandLine) => {
    if (commandLine.includes('--hidden')) return
    const win = getMainWindow()
    if (win && !win.isDestroyed()) {
      showReaderWindow(win, { focus: true, exitGhost: true })
    }
  })

  app.whenReady().then(async () => {
    await pruneSessions()
    const settings = await loadSettings()
    syncLoginItemSettings(settings.openAtLogin)
    setupIpc()
    initUpdater()
    const win = await createReaderWindow({ startHidden })
    const conflicts = await registerShortcuts()

    if (conflicts.includes('toggleWindow') && settings.contentProtection) {
      const warnToggleConflict = (): void => {
        if (!win.isDestroyed()) {
          win.webContents.send(
            IPC.toast,
            `${settings.shortcuts.toggleWindow} is in use by another app - relaunch OnAir icon to recover if hidden.`
          )
        }
      }
      if (win.webContents.isLoading()) {
        win.webContents.once('did-finish-load', warnToggleConflict)
      } else {
        warnToggleConflict()
      }
    }

    await startBridgeForSettings(settings)

    if (settings.clipboardWatch) {
      startClipboardWatcher(getMainWindow)
    }

    app.on('activate', () => {
      const target = getMainWindow()
      if (target && !target.isDestroyed()) {
        showReaderWindow(target, { focus: true })
      }
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  let isQuitting = false
  app.on('before-quit', (e) => {
    if (isQuitting) return
    isQuitting = true
    const installing = isUpdateInstalling()
    if (!installing) {
      e.preventDefault()
    }
    unregisterAll()
    abortAiStream()
    armVoiceLoopback(false)
    killStudioSidecarImmediate()
    cancelAsrDownload()
    stopClipboardWatcher()
    const finalizeFlush = flushBoundsNow().then(() => flushSettings())
    if (installing) {
      void Promise.allSettled([finalizeFlush, stopAllBridges()])
      return
    }
    let quitTimer: ReturnType<typeof setTimeout> | null = null
    void Promise.race([
      Promise.allSettled([finalizeFlush, stopAllBridges()]),
      new Promise<void>((resolve) => {
        quitTimer = setTimeout(resolve, 1500)
        quitTimer.unref?.()
      })
    ]).finally(() => {
      if (quitTimer) clearTimeout(quitTimer)
      app.quit()
    })
  })
}
