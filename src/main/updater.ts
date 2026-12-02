import { app } from 'electron'
import { autoUpdater } from 'electron-updater'
import { IPC, type UpdateStatus } from '../shared/types'
import { getMainWindow } from './window'

let initialized = false
let isInstallingUpdate = false
let currentStatus: UpdateStatus = {
  state: 'idle',
  currentVersion: app.getVersion()
}

function emitStatus(next: UpdateStatus): void {
  currentStatus = next
  const win = getMainWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send(IPC.updateStatus, next)
  }
}

export function isUpdateInstalling(): boolean {
  return isInstallingUpdate
}

export function getUpdateStatus(): UpdateStatus {
  return {
    ...currentStatus,
    currentVersion: app.getVersion()
  }
}

export function initUpdater(): void {
  if (initialized) return
  initialized = true
  currentStatus = {
    state: 'idle',
    currentVersion: app.getVersion()
  }

  if (!app.isPackaged) return

  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.disableWebInstaller = true

  autoUpdater.on('checking-for-update', () => {
    emitStatus({
      state: 'checking',
      currentVersion: app.getVersion()
    })
  })

  autoUpdater.on('update-available', (info) => {
    emitStatus({
      state: 'available',
      currentVersion: app.getVersion(),
      version: info?.version
    })
  })

  autoUpdater.on('update-not-available', (info) => {
    emitStatus({
      state: 'not-available',
      currentVersion: app.getVersion(),
      version: info?.version
    })
  })

  autoUpdater.on('download-progress', (progress) => {
    emitStatus({
      state: 'downloading',
      currentVersion: app.getVersion(),
      version: currentStatus.version,
      percent: Math.max(0, Math.min(100, Math.round(progress?.percent ?? 0)))
    })
  })

  autoUpdater.on('update-downloaded', (info) => {
    emitStatus({
      state: 'downloaded',
      currentVersion: app.getVersion(),
      version: info?.version ?? currentStatus.version,
      percent: 100
    })
  })

  autoUpdater.on('error', (err) => {
    isInstallingUpdate = false
    emitStatus({
      state: 'error',
      currentVersion: app.getVersion(),
      version: currentStatus.version,
      error: err?.message || 'Update check failed'
    })
  })
}

export async function checkForUpdates(): Promise<UpdateStatus> {
  initUpdater()
  if (!app.isPackaged) {
    return getUpdateStatus()
  }
  try {
    emitStatus({
      state: 'checking',
      currentVersion: app.getVersion()
    })
    await autoUpdater.checkForUpdates()
  } catch (err) {
    emitStatus({
      state: 'error',
      currentVersion: app.getVersion(),
      error: (err as Error)?.message || 'Update check failed'
    })
  }
  return getUpdateStatus()
}

export async function downloadUpdate(): Promise<UpdateStatus> {
  initUpdater()
  if (!app.isPackaged) {
    return getUpdateStatus()
  }
  try {
    emitStatus({
      state: 'downloading',
      currentVersion: app.getVersion(),
      version: currentStatus.version,
      percent: 0
    })
    await autoUpdater.downloadUpdate()
  } catch (err) {
    emitStatus({
      state: 'error',
      currentVersion: app.getVersion(),
      version: currentStatus.version,
      error: (err as Error)?.message || 'Failed to download update'
    })
  }
  return getUpdateStatus()
}

export function installUpdate(): void {
  if (!app.isPackaged) return
  isInstallingUpdate = true
  autoUpdater.quitAndInstall(false, true)
}

