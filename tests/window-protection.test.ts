import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, IPC, type Settings } from '../src/shared/types'

const {
  mockState,
  mockApp,
  mockGlobalShortcut,
  MockBrowserWindow,
  mockScreen,
  mockLoadSettings,
  mockSaveSettings
} = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void

  class TinyEmitter {
    private listeners = new Map<string, Set<Listener>>()

    on(event: string, fn: Listener): this {
      let set = this.listeners.get(event)
      if (!set) {
        set = new Set()
        this.listeners.set(event, set)
      }
      set.add(fn)
      return this
    }

    once(event: string, fn: Listener): this {
      const wrapper: Listener = (...args) => {
        this.removeListener(event, wrapper)
        fn(...args)
      }
      return this.on(event, wrapper)
    }

    removeListener(event: string, fn: Listener): this {
      this.listeners.get(event)?.delete(fn)
      return this
    }

    removeAllListeners(): this {
      this.listeners.clear()
      return this
    }

    emit(event: string, ...args: unknown[]): boolean {
      const set = this.listeners.get(event)
      if (!set || set.size === 0) return false
      for (const fn of [...set]) {
        fn(...args)
      }
      return true
    }
  }

  class FakeWebContents extends TinyEmitter {
    send = vi.fn()
    setWindowOpenHandler = vi.fn()
    isDevToolsOpened = vi.fn(() => false)
    cut = vi.fn()
    copy = vi.fn()
    paste = vi.fn()
    selectAll = vi.fn()
  }

  class FakeWindow extends TinyEmitter {
    webContents = new FakeWebContents()
    destroyed = false
    minimized = false
    maximized = false
    visible = false
    alwaysOnTopFlag = true
    currentBounds = { x: 100, y: 100, width: 380, height: 180 }
    constructorOptions: Record<string, unknown>

    removeMenu = vi.fn()
    setContentProtection = vi.fn()
    setSkipTaskbar = vi.fn()
    setAlwaysOnTop = vi.fn((flag: boolean) => {
      this.alwaysOnTopFlag = flag
    })
    setMinimizable = vi.fn()
    setIgnoreMouseEvents = vi.fn()
    loadURL = vi.fn()
    loadFile = vi.fn()
    moveTop = vi.fn()
    focus = vi.fn()
    show = vi.fn(() => {
      this.visible = true
      this.emit('show')
    })
    hide = vi.fn(() => {
      this.visible = false
    })
    minimize = vi.fn(() => {
      this.minimized = true
      this.emit('minimize')
    })
    restore = vi.fn(() => {
      this.minimized = false
      this.emit('restore')
    })
    maximize = vi.fn(() => {
      this.maximized = true
      this.emit('maximize')
    })
    unmaximize = vi.fn(() => {
      this.maximized = false
      this.emit('unmaximize')
    })
    close = vi.fn(() => {
      this.destroyed = true
      this.emit('closed')
    })
    isDestroyed = vi.fn(() => this.destroyed)
    isMinimized = vi.fn(() => this.minimized)
    isMaximized = vi.fn(() => this.maximized)
    isVisible = vi.fn(() => this.visible)
    isAlwaysOnTop = vi.fn(() => this.alwaysOnTopFlag)
    getBounds = vi.fn(() => ({ ...this.currentBounds }))
    getNormalBounds = vi.fn(() => ({ ...this.currentBounds }))
    setBounds = vi.fn((rect: { x: number; y: number; width: number; height: number }) => {
      this.currentBounds = { ...rect }
    })
    setSize = vi.fn((w: number, h: number) => {
      this.currentBounds = { ...this.currentBounds, width: w, height: h }
    })

    constructor(opts: Record<string, unknown>) {
      super()
      this.constructorOptions = opts
      this.currentBounds = {
        x: Number(opts.x ?? 100),
        y: Number(opts.y ?? 100),
        width: Number(opts.width ?? 380),
        height: Number(opts.height ?? 180)
      }
      state.lastWindow = this
    }
  }

  class FakeScreen extends TinyEmitter {
    getAllDisplays = vi.fn(() => [
      { workArea: { x: 0, y: 0, width: 1920, height: 1032 } }
    ])
    getPrimaryDisplay = vi.fn(() => ({
      workArea: { x: 0, y: 0, width: 1920, height: 1032 }
    }))
    getDisplayMatching = vi.fn(() => ({
      workArea: { x: 0, y: 0, width: 1920, height: 1032 }
    }))
    getCursorScreenPoint = vi.fn(() => ({ x: 0, y: 0 }))
  }

  const registeredMap = new Map<string, () => void>()
  const globalShortcutObj = {
    registeredMap,
    register: vi.fn((accel: string, cb: () => void) => {
      registeredMap.set(accel, cb)
      return true
    }),
    unregister: vi.fn((accel: string) => {
      registeredMap.delete(accel)
    })
  }

  const appObj = {
    isPackaged: false,
    getPath: () => '.',
    getAppPath: () => '.',
    setLoginItemSettings: vi.fn(),
    quit: vi.fn()
  }

  const state: { lastWindow: FakeWindow | null; settings: Settings | null } = {
    lastWindow: null,
    settings: null
  }

  return {
    mockState: state,
    mockApp: appObj,
    mockGlobalShortcut: globalShortcutObj,
    MockBrowserWindow: FakeWindow,
    mockScreen: new FakeScreen(),
    mockLoadSettings: vi.fn(async () => state.settings!),
    mockSaveSettings: vi.fn(async (s: Settings) => {
      state.settings = s
    })
  }
})

vi.mock('electron', () => ({
  app: mockApp,
  BrowserWindow: MockBrowserWindow,
  screen: mockScreen,
  globalShortcut: mockGlobalShortcut,
  clipboard: { readText: vi.fn(async () => ''), has: vi.fn(async () => false) },
  nativeImage: { createFromPath: vi.fn(() => ({ isEmpty: () => true })) }
}))

vi.mock('../src/main/storage', () => ({
  loadSettings: mockLoadSettings,
  saveSettings: mockSaveSettings
}))

import {
  createReaderWindow,
  applyWindowSettings,
  reassertContentProtection,
  showReaderWindow,
  hideReaderWindow,
  setGhostMode,
  setGhostShortcutConflictChecker,
  setWindowIgnoreMouse,
  isGhostModeActive,
  syncLoginItemSettings
} from '../src/main/window'
import { registerShortcuts } from '../src/main/shortcuts'

describe('Screen capture protection, visibility recovery, Ghost Mode & DPI resizing', () => {
  beforeEach(() => {
    mockState.settings = { ...DEFAULT_SETTINGS, shortcuts: { ...DEFAULT_SETTINGS.shortcuts } }
    mockState.lastWindow = null
    mockApp.isPackaged = false
    mockGlobalShortcut.registeredMap.clear()
    mockScreen.removeAllListeners()
    setGhostShortcutConflictChecker(() => false)
    vi.clearAllMocks()
  })

  it('constructs with skipTaskbar and applies setContentProtection(true) before show()', async () => {
    const win = (await createReaderWindow()) as unknown as InstanceType<typeof MockBrowserWindow>

    expect(win.constructorOptions.skipTaskbar).toBe(true)
    expect(win.constructorOptions.show).toBe(false)
    expect(win.constructorOptions.transparent).toBe(true)
    expect(win.constructorOptions.resizable).toBe(true)
    expect(win.setContentProtection).toHaveBeenCalledWith(true)
    expect(win.setSkipTaskbar).toHaveBeenCalledWith(true)
    expect(win.show).not.toHaveBeenCalled()

    // Window open requests denied (prevents secondary BrowserWindow leaks)
    expect(win.webContents.setWindowOpenHandler).toHaveBeenCalledTimes(1)
    const openHandler = win.webContents.setWindowOpenHandler.mock.calls[0][0]
    expect(openHandler({ url: 'https://example.com' })).toEqual({ action: 'deny' })

    // No native context menu popup — default webContents menu prevented
    const fakeEvent = { preventDefault: vi.fn() }
    win.webContents.emit('context-menu', fakeEvent)
    expect(fakeEvent.preventDefault).toHaveBeenCalledTimes(1)

    // ready-to-show re-asserts protection BEFORE win.show()
    win.setContentProtection.mockClear()
    win.emit('ready-to-show')
    expect(win.setContentProtection).toHaveBeenCalledWith(true)
    expect(win.show).toHaveBeenCalledTimes(1)
    const protectOrder = win.setContentProtection.mock.invocationCallOrder[0]
    const showOrder = win.show.mock.invocationCallOrder[0]
    expect(protectOrder).toBeLessThan(showOrder)
  })

  it('re-asserts protection on restore, maximize/unmaximize, and display changes', async () => {
    const win = (await createReaderWindow()) as unknown as InstanceType<typeof MockBrowserWindow>
    win.setContentProtection.mockClear()
    win.setSkipTaskbar.mockClear()

    win.emit('restore')
    expect(win.setContentProtection).toHaveBeenLastCalledWith(true)
    expect(win.setSkipTaskbar).toHaveBeenLastCalledWith(true)

    win.setContentProtection.mockClear()
    win.setSkipTaskbar.mockClear()
    mockScreen.emit('display-metrics-changed')
    expect(win.setContentProtection).toHaveBeenCalledWith(true)
    expect(win.setSkipTaskbar).not.toHaveBeenCalled()

    win.setContentProtection.mockClear()
    win.emit('maximize')
    expect(win.setContentProtection).toHaveBeenCalledWith(true)

    win.setContentProtection.mockClear()
    win.emit('unmaximize')
    expect(win.setContentProtection).toHaveBeenCalledWith(true)

    // Listener cleanup when window closes
    win.close()
    win.setContentProtection.mockClear()
    mockScreen.emit('display-metrics-changed')
    expect(win.setContentProtection).not.toHaveBeenCalled()
  })

  it('routes minimize & minimizeOnBlur to win.hide() when protected (zero taskbar/stub artifacts)', async () => {
    mockState.settings!.alwaysOnTop = false
    mockState.settings!.locked = false
    mockState.settings!.minimizeOnBlur = true

    const win = (await createReaderWindow()) as unknown as InstanceType<typeof MockBrowserWindow>
    win.visible = true

    await applyWindowSettings(win as never, { minimize: true })
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(win.minimize).not.toHaveBeenCalled()

    // Re-show restores affinity cleanly without taskbar churn on show
    win.setSkipTaskbar.mockClear()
    await applyWindowSettings(win as never, { hidden: false })
    expect(win.setContentProtection).toHaveBeenCalledWith(true)
    expect(win.show).toHaveBeenCalled()
    expect(win.setSkipTaskbar).not.toHaveBeenCalled()

    // minimizeOnBlur hides rather than minimizing while protected
    win.hide.mockClear()
    win.emit('blur')
    await new Promise((r) => setTimeout(r, 10))
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(win.minimize).not.toHaveBeenCalled()
  })

  it('allows disabling and re-enabling contentProtection + normal minimize when disabled', async () => {
    const win = (await createReaderWindow()) as unknown as InstanceType<typeof MockBrowserWindow>

    await applyWindowSettings(win as never, { contentProtection: false })
    expect(win.setContentProtection).toHaveBeenLastCalledWith(false)
    expect(win.setSkipTaskbar).toHaveBeenLastCalledWith(false)

    // When disabled, minimize performs standard OS minimize
    await applyWindowSettings(win as never, { minimize: true })
    expect(win.minimize).toHaveBeenCalledTimes(1)

    await applyWindowSettings(win as never, { contentProtection: true })
    expect(win.setContentProtection).toHaveBeenLastCalledWith(true)
    expect(win.setSkipTaskbar).toHaveBeenLastCalledWith(true)

    reassertContentProtection(win as never)
    expect(win.setContentProtection).toHaveBeenLastCalledWith(true)

    // DevTools opened emits leak warning toast
    win.webContents.emit('devtools-opened')
    expect(win.webContents.send).toHaveBeenCalledWith(
      IPC.toast,
      expect.stringMatching(/DevTools opened/i)
    )
  })

  it('unifies UI Hide/Minimize + Ctrl+Alt+R recovery with synchronous topmost, moveTop & focus without setSkipTaskbar churn', async () => {
    const win = (await createReaderWindow()) as unknown as InstanceType<typeof MockBrowserWindow>
    win.emit('ready-to-show')

    // Hide via UI -> Ctrl+Alt+R recovery via showReaderWindow
    await applyWindowSettings(win as never, { hidden: true })
    expect(win.isVisible()).toBe(false)

    win.setSkipTaskbar.mockClear()
    win.setAlwaysOnTop.mockClear()
    win.moveTop.mockClear()
    win.focus.mockClear()
    showReaderWindow(win as never, { focus: true })
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver')
    expect(win.show).toHaveBeenCalled()
    expect(win.moveTop).toHaveBeenCalledTimes(1)
    expect(win.focus).toHaveBeenCalledTimes(1)
    expect(win.setSkipTaskbar).not.toHaveBeenCalled()
    expect(win.isVisible()).toBe(true)

    // Minimized window recovery restores + shows cleanly
    win.minimized = true
    win.restore.mockClear()
    showReaderWindow(win as never, { focus: true })
    expect(win.restore).toHaveBeenCalledTimes(1)
    expect(win.isMinimized()).toBe(false)

    hideReaderWindow(win as never)
    expect(win.isVisible()).toBe(false)
  })

  it('keeps window hidden on --hidden startup and reveals only on explicit showReaderWindow()', async () => {
    const win = (await createReaderWindow({ startHidden: true })) as unknown as InstanceType<
      typeof MockBrowserWindow
    >
    win.emit('ready-to-show')
    expect(win.show).not.toHaveBeenCalled()
    expect(win.isVisible()).toBe(false)
    expect(win.setContentProtection).toHaveBeenCalledWith(true)

    showReaderWindow(win as never, { focus: true })
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.isVisible()).toBe(true)
  })

  it('gates app.setLoginItemSettings(--hidden) strictly to packaged builds', () => {
    mockApp.isPackaged = false
    syncLoginItemSettings(true)
    expect(mockApp.setLoginItemSettings).not.toHaveBeenCalled()

    mockApp.isPackaged = true
    syncLoginItemSettings(true)
    expect(mockApp.setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      path: process.execPath,
      args: ['--hidden']
    })

    syncLoginItemSettings(false)
    expect(mockApp.setLoginItemSettings).toHaveBeenLastCalledWith({
      openAtLogin: false,
      path: process.execPath,
      args: ['--hidden']
    })
  })

  it('enforces Ghost Mode click-through without forward, blocks overwrite, refuses on shortcut conflict, and exits on second-instance', async () => {
    const win = (await createReaderWindow()) as unknown as InstanceType<typeof MockBrowserWindow>

    // Conflict prevents Ghost Mode lockout
    setGhostShortcutConflictChecker(() => true)
    expect(setGhostMode(win as never, true)).toBe(false)
    expect(isGhostModeActive()).toBe(false)
    expect(win.webContents.send).toHaveBeenCalledWith(
      IPC.toast,
      expect.stringMatching(/conflicts/i)
    )

    // Conflict-free enters Ghost Mode (1 arg, NO { forward: true })
    setGhostShortcutConflictChecker(() => false)
    win.setIgnoreMouseEvents.mockClear()
    expect(setGhostMode(win as never, true)).toBe(true)
    expect(isGhostModeActive()).toBe(true)
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledWith(true)
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledTimes(1)
    expect(win.webContents.send).toHaveBeenCalledWith(IPC.windowGhostChanged, true)

    // Mousemove IPC ignore=false must NOT overwrite Ghost Mode
    win.setIgnoreMouseEvents.mockClear()
    setWindowIgnoreMouse(false)
    expect(win.setIgnoreMouseEvents).not.toHaveBeenCalled()

    // Relaunch / second-instance with exitGhost: true exits Ghost Mode
    showReaderWindow(win as never, { focus: true, exitGhost: true })
    expect(isGhostModeActive()).toBe(false)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
    expect(win.webContents.send).toHaveBeenCalledWith(IPC.windowGhostChanged, false)
  })

  it('resizes cleanly via DPI-safe nudgeSize and cycleSizePreset clamped inside workArea', async () => {
    const win = (await createReaderWindow()) as unknown as InstanceType<typeof MockBrowserWindow>
    win.currentBounds = { x: 1850, y: 950, width: 380, height: 180 }

    // Expanding wider near screen right edge clamps X so window stays inside 1920x1032 workArea
    win.setContentProtection.mockClear()
    await applyWindowSettings(win as never, { nudgeSize: { dw: 100, dh: 0 } })
    expect(win.setBounds).toHaveBeenLastCalledWith({
      x: 1440,
      y: 852,
      width: 480,
      height: 180
    })
    expect(win.setContentProtection).toHaveBeenCalledWith(true)

    // Shrinking below minimum clamps cleanly at 180x110
    await applyWindowSettings(win as never, { nudgeSize: { dw: -500, dh: -500 } })
    expect(win.currentBounds.width).toBe(180)
    expect(win.currentBounds.height).toBe(110)

    // Preset cycling cycles Compact -> Wide -> Column -> Default via setBounds (never raw setSize)
    win.setSize.mockClear()
    await applyWindowSettings(win as never, { cycleSizePreset: true })
    expect(win.currentBounds.width).toBe(438)
    expect(win.currentBounds.height).toBe(438)
    expect(win.setSize).not.toHaveBeenCalled()

    await applyWindowSettings(win as never, { cycleSizePreset: true })
    expect(win.currentBounds.width).toBe(938)
    expect(win.currentBounds.height).toBe(398)
  })

  it('registers all mid-share shortcuts and auto-exits Ghost Mode on openSettings / openPrompt', async () => {
    const win = (await createReaderWindow()) as unknown as InstanceType<typeof MockBrowserWindow>
    const conflicts = await registerShortcuts()
    expect(conflicts).toHaveLength(0)

    expect(mockGlobalShortcut.registeredMap.has('Ctrl+Alt+G')).toBe(true)
    expect(mockGlobalShortcut.registeredMap.has('Ctrl+Alt+W')).toBe(true)
    expect(mockGlobalShortcut.registeredMap.has('Ctrl+Alt+Home')).toBe(true)
    expect(mockGlobalShortcut.registeredMap.has('Ctrl+Alt+Shift+Right')).toBe(true)
    expect(mockGlobalShortcut.registeredMap.has('Ctrl+Alt+Shift+Left')).toBe(true)
    expect(mockGlobalShortcut.registeredMap.has('Ctrl+Alt+Shift+Down')).toBe(true)
    expect(mockGlobalShortcut.registeredMap.has('Ctrl+Alt+Shift+Up')).toBe(true)

    // Enable Ghost Mode via hotkey, then trigger openSettings -> must exit Ghost Mode & focus
    mockGlobalShortcut.registeredMap.get('Ctrl+Alt+G')!()
    expect(isGhostModeActive()).toBe(true)

    mockGlobalShortcut.registeredMap.get('Ctrl+Alt+S')!()
    expect(isGhostModeActive()).toBe(false)
    expect(win.focus).toHaveBeenCalled()
    expect(win.webContents.send).toHaveBeenCalledWith(IPC.command, 'openSettings')

    // Re-enter Ghost Mode, trigger openPrompt -> must exit Ghost Mode & focus
    mockGlobalShortcut.registeredMap.get('Ctrl+Alt+G')!()
    expect(isGhostModeActive()).toBe(true)
    win.focus.mockClear()
    mockGlobalShortcut.registeredMap.get('Ctrl+Alt+P')!()
    expect(isGhostModeActive()).toBe(false)
    expect(win.focus).toHaveBeenCalled()
    expect(win.webContents.send).toHaveBeenCalledWith(IPC.command, 'openPrompt')
  })
})
