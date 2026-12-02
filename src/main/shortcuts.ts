import { globalShortcut } from 'electron'
import type { ShortcutId } from '../shared/types'
import { IPC } from '../shared/types'
import { loadSettings } from './storage'
import { importFromClipboard } from './clipboard'
import {
  applyWindowSettings,
  getMainWindow,
  hideReaderWindow,
  isGhostModeActive,
  setGhostMode,
  setGhostShortcutConflictChecker,
  showReaderWindow
} from './window'

let registeredKeys: string[] = []
let currentConflicts: ShortcutId[] = []
let registerSeq = 0

setGhostShortcutConflictChecker(() => currentConflicts.includes('toggleGhost'))

export function getShortcutConflicts(): ShortcutId[] {
  return [...currentConflicts]
}

export async function registerShortcuts(): Promise<ShortcutId[]> {
  const seq = ++registerSeq
  unregisterAll()
  const settings = await loadSettings()
  if (seq !== registerSeq) {
    return [...currentConflicts]
  }

  const sendCommand = (cmd: ShortcutId): void => {
    const win = getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.command, cmd)
    }
  }

  const exitGhostAndFocus = (): void => {
    const win = getMainWindow()
    if (win && !win.isDestroyed() && isGhostModeActive()) {
      setGhostMode(win, false)
      win.focus()
    }
  }

  const shortcutMap: Record<ShortcutId, () => void> = {
    toggleWindow: () => {
      const win = getMainWindow()
      if (!win || win.isDestroyed()) return
      if (win.isMinimized() || !win.isVisible()) {
        showReaderWindow(win, { focus: true })
      } else {
        hideReaderWindow(win)
      }
    },
    toggleGhost: () => {
      const win = getMainWindow()
      if (!win || win.isDestroyed()) return
      setGhostMode(win, !isGhostModeActive())
    },
    cycleSizePreset: () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        void applyWindowSettings(win, { cycleSizePreset: true }).catch(() => {})
      }
    },
    snapDefault: () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        void applyWindowSettings(win, { snapTopCenter: true }).catch(() => {})
      }
    },
    resizeWider: () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        void applyWindowSettings(win, { nudgeSize: { dw: 40, dh: 0 } }).catch(() => {})
      }
    },
    resizeNarrower: () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        void applyWindowSettings(win, { nudgeSize: { dw: -40, dh: 0 } }).catch(() => {})
      }
    },
    resizeTaller: () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        void applyWindowSettings(win, { nudgeSize: { dw: 0, dh: 30 } }).catch(() => {})
      }
    },
    resizeShorter: () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        void applyWindowSettings(win, { nudgeSize: { dw: 0, dh: -30 } }).catch(() => {})
      }
    },
    importClipboard: () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        void importFromClipboard(win)
      }
    },
    fontUp: () => sendCommand('fontUp'),
    fontDown: () => sendCommand('fontDown'),
    nextSentence: () => sendCommand('nextSentence'),
    prevSentence: () => sendCommand('prevSentence'),
    toggleScroll: () => sendCommand('toggleScroll'),
    toggleLock: () => sendCommand('toggleLock'),
    back: () => sendCommand('back'),
    openSettings: () => {
      exitGhostAndFocus()
      sendCommand('openSettings')
    },
    openPrompt: () => {
      exitGhostAndFocus()
      sendCommand('openPrompt')
    },
    cycleMode: () => sendCommand('cycleMode'),
    toggleVoiceSync: () => sendCommand('toggleVoiceSync')
  }

  const conflicts: ShortcutId[] = []

  for (const [id, accelerator] of Object.entries(settings.shortcuts) as [ShortcutId, string][]) {
    const handler = Object.prototype.hasOwnProperty.call(shortcutMap, id) ? shortcutMap[id] : undefined
    if (!handler || typeof accelerator !== 'string' || !accelerator) continue
    let success = false
    try {
      success = globalShortcut.register(accelerator, handler)
    } catch {
      success = false
    }
    if (!success) {
      conflicts.push(id)
    } else {
      registeredKeys.push(accelerator)
    }
  }

  currentConflicts = conflicts
  return conflicts
}

export function unregisterAll(): void {
  for (const key of registeredKeys) {
    try {
      globalShortcut.unregister(key)
    } catch {
      /* ignore */
    }
  }
  registeredKeys = []
}
