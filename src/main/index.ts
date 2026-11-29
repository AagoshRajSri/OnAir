import { app, nativeTheme } from 'electron'
import {
  createReaderWindow,
  getMainWindow,
  showReaderWindow,
  syncLoginItemSettings
} from './window'
import { registerShortcuts, unregisterAll } from './shortcuts'
import { setupIpc } from './ipc'
import { loadSettings, pruneSessions } from './storage'
import { startClipboardWatcher } from './clipboard'
import { startBridgeForSettings, stopAllBridges } from './bridge-runtime'
import { abortAiStream } from './ai/client'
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
    const win = await createReaderWindow({ startHidden })
    const conflicts = await registerShortcuts()

    if (conflicts.includes('toggleWindow') && settings.contentProtection) {
      const warnToggleConflict = (): void => {
        if (!win.isDestroyed()) {
          win.webContents.send(
            IPC.toast,
            `${settings.shortcuts.toggleWindow} is in use by another app — relaunch OnAir icon to recover if hidden.`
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

  app.on('will-quit', () => {
    unregisterAll()
    abortAiStream()
    void stopAllBridges()
  })
}
