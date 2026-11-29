import { EventEmitter } from 'events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../src/shared/types'

let mockIsPackaged = false
let mockVersion = '1.2.0'
const mockSend = vi.fn()

class MockAutoUpdater extends EventEmitter {
  autoDownload = true
  autoInstallOnAppQuit = false
  disableWebInstaller = false
  checkForUpdates = vi.fn(async () => undefined)
  downloadUpdate = vi.fn(async () => undefined)
  quitAndInstall = vi.fn()
}

let mockUpdater: MockAutoUpdater

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return mockIsPackaged
    },
    getVersion: () => mockVersion
  }
}))

vi.mock('electron-updater', () => ({
  get autoUpdater() {
    return mockUpdater
  }
}))

vi.mock('../src/main/window', () => ({
  getMainWindow: () => ({
    isDestroyed: () => false,
    webContents: { send: mockSend }
  })
}))

describe('Main-process GitHub Releases updater', () => {
  beforeEach(() => {
    vi.resetModules()
    mockSend.mockReset()
    mockIsPackaged = false
    mockVersion = '1.2.0'
    mockUpdater = new MockAutoUpdater()
  })

  it('is a strict no-op when !app.isPackaged (dev mode & tests)', async () => {
    mockIsPackaged = false
    const updater = await import('../src/main/updater')

    updater.initUpdater()
    const status = await updater.checkForUpdates()
    await updater.downloadUpdate()
    updater.installUpdate()

    expect(status).toEqual({ state: 'idle', currentVersion: '1.2.0' })
    expect(mockUpdater.checkForUpdates).not.toHaveBeenCalled()
    expect(mockUpdater.downloadUpdate).not.toHaveBeenCalled()
    expect(mockUpdater.quitAndInstall).not.toHaveBeenCalled()
    expect(updater.isUpdateInstalling()).toBe(false)
  })

  it('tracks checking -> available -> downloading -> downloaded state transitions in packaged mode', async () => {
    mockIsPackaged = true
    const updater = await import('../src/main/updater')

    updater.initUpdater()
    expect(mockUpdater.autoDownload).toBe(false)
    expect(mockUpdater.autoInstallOnAppQuit).toBe(true)

    mockUpdater.checkForUpdates.mockImplementationOnce(async () => {
      mockUpdater.emit('update-available', { version: '1.3.0' })
    })
    const afterCheck = await updater.checkForUpdates()
    expect(afterCheck).toEqual({
      state: 'available',
      currentVersion: '1.2.0',
      version: '1.3.0'
    })

    mockUpdater.downloadUpdate.mockImplementationOnce(async () => {
      mockUpdater.emit('download-progress', { percent: 42.4 })
      mockUpdater.emit('update-downloaded', { version: '1.3.0' })
    })
    const afterDownload = await updater.downloadUpdate()
    expect(afterDownload).toEqual({
      state: 'downloaded',
      currentVersion: '1.2.0',
      version: '1.3.0',
      percent: 100
    })

    expect(mockSend).toHaveBeenCalledWith(IPC.updateStatus, {
      state: 'checking',
      currentVersion: '1.2.0'
    })
    expect(mockSend).toHaveBeenCalledWith(IPC.updateStatus, {
      state: 'available',
      currentVersion: '1.2.0',
      version: '1.3.0'
    })
    expect(mockSend).toHaveBeenCalledWith(IPC.updateStatus, {
      state: 'downloading',
      currentVersion: '1.2.0',
      version: '1.3.0',
      percent: 42
    })
    expect(mockSend).toHaveBeenCalledWith(IPC.updateStatus, {
      state: 'downloaded',
      currentVersion: '1.2.0',
      version: '1.3.0',
      percent: 100
    })
  })

  it('surfaces errors cleanly without throwing', async () => {
    mockIsPackaged = true
    const updater = await import('../src/main/updater')

    updater.initUpdater()
    mockUpdater.checkForUpdates.mockRejectedValueOnce(new Error('Network offline'))
    const errStatus = await updater.checkForUpdates()

    expect(errStatus).toEqual({
      state: 'error',
      currentVersion: '1.2.0',
      error: 'Network offline'
    })
    expect(mockSend).toHaveBeenLastCalledWith(IPC.updateStatus, errStatus)
  })

  it('sets isUpdateInstalling() and calls quitAndInstall(false, true) on installUpdate()', async () => {
    mockIsPackaged = true
    const updater = await import('../src/main/updater')

    updater.initUpdater()
    updater.installUpdate()

    expect(updater.isUpdateInstalling()).toBe(true)
    expect(mockUpdater.quitAndInstall).toHaveBeenCalledWith(false, true)
  })
})

