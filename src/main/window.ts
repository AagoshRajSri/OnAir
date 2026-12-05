import { app, BrowserWindow, screen, nativeImage, type Rectangle } from 'electron'
import { join } from 'path'
import { loadSettings, saveSettings } from './storage'
import { isPlainObject } from './bridge-ingest'
import { metrics } from './metrics'
import { armVoiceLoopback } from './audio-loopback'
import { killStudioSidecarImmediate } from './voice-sidecar'
import type { Settings, WindowApplyPayload, ContentIncomingPayload, ResizeEdge } from '../shared/types'
import { IPC } from '../shared/types'

const MIN_WIN_WIDTH = 180
const MIN_WIN_HEIGHT = 110
const DEFAULT_WIN_WIDTH = 380
const DEFAULT_WIN_HEIGHT = 180
// .app-viewport uses padding: 6px 6px 38px 38px:
// - horizontal card center is shifted +16px right relative to BrowserWindow center
// - top edge of visible card sits 6px below BrowserWindow.y
const CARD_CENTER_X_OFFSET = 16
const CARD_TOP_PAD_OFFSET = 6

let boundsTimer: ReturnType<typeof setTimeout> | null = null
let mainWin: BrowserWindow | null = null
let dragState: { cursor: Electron.Point; mainBounds: Rectangle; lastX: number; lastY: number } | null = null
let resizeState: { edge: ResizeEdge; cursor: Electron.Point; bounds: Rectangle; lastBounds: Rectangle } | null = null
let suppressAutoHideCount = 0
let windowLocked = false
let windowAlwaysOnTop = true
let windowContentProtected = true
let windowGhostMode = false
let manualMinimizeAllowed = false
let manualMinimizeTimer: ReturnType<typeof setTimeout> | null = null
let lockedRestoreTimer: ReturnType<typeof setTimeout> | null = null
let ignoreMouseState = false
let ghostConflictChecker: () => boolean = () => false
let presetCycleIndex = -1
let cleanupScreenListeners: (() => void) | null = null

const VALID_RESIZE_EDGES: ReadonlySet<string> = new Set([
  'n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'
])

const CYCLE_PRESETS: Array<'Compact' | 'Wide' | 'Column' | 'Default'> = [
  'Compact',
  'Wide',
  'Column',
  'Default'
]

const SIZE_PRESET_DIMS: Record<'Column' | 'Compact' | 'Wide' | 'Stage', { width: number; height: number }> = {
  Column: { width: 398, height: 678 },
  Compact: { width: 438, height: 438 },
  Wide: { width: 938, height: 398 },
  Stage: { width: 1280, height: 720 }
}

export function setGhostShortcutConflictChecker(checker: () => boolean): void {
  ghostConflictChecker = checker
}

export function syncLoginItemSettings(openAtLogin: boolean): void {
  if (!app.isPackaged) return
  try {
    app.setLoginItemSettings({
      openAtLogin,
      path: process.execPath,
      args: ['--hidden']
    })
  } catch {
    /* ignore restricted OS environments */
  }
}

export function isGhostModeActive(): boolean {
  return windowGhostMode
}

export function reassertContentProtection(
  win: BrowserWindow,
  enabled = windowContentProtected
): void {
  if (win.isDestroyed()) return
  win.setContentProtection(enabled)
}

export function applyCaptureProtection(
  win: BrowserWindow,
  enabled: boolean,
  syncTaskbar = true
): void {
  windowContentProtected = enabled
  if (win.isDestroyed()) return
  win.setContentProtection(enabled)
  if (syncTaskbar) {
    win.setSkipTaskbar(enabled)
  }
}

export function setGhostMode(win: BrowserWindow, enabled: boolean): boolean {
  if (win.isDestroyed()) return false
  if (enabled && ghostConflictChecker()) {
    windowGhostMode = false
    ignoreMouseState = false
    win.setIgnoreMouseEvents(false)
    win.webContents.send(IPC.windowGhostChanged, false)
    win.webContents.send(
      IPC.toast,
      'Ghost Mode shortcut conflicts with another app - reassign it in Keys first.'
    )
    return false
  }
  windowGhostMode = enabled
  ignoreMouseState = enabled
  dragState = null
  resizeState = null
  if (enabled) {
    // Pass-through without { forward: true } so mouse hover cannot trigger toolbar/cursors
    win.setIgnoreMouseEvents(true)
  } else {
    win.setIgnoreMouseEvents(false)
  }
  win.webContents.send(IPC.windowGhostChanged, enabled)
  return true
}

export function showReaderWindow(
  win: BrowserWindow,
  opts: { focus?: boolean; exitGhost?: boolean } = {}
): void {
  if (win.isDestroyed()) return
  const { focus = true, exitGhost = false } = opts
  metrics.start('show-window')
  dragState = null
  resizeState = null

  if (exitGhost && windowGhostMode) {
    setGhostMode(win, false)
  }

  if (win.isMinimized()) {
    win.restore()
  }

  reassertContentProtection(win, windowContentProtected)

  if (windowLocked || windowAlwaysOnTop) {
    win.setAlwaysOnTop(true, 'screen-saver')
  } else {
    win.setAlwaysOnTop(false)
  }

  win.show()
  if (typeof win.moveTop === 'function') {
    win.moveTop()
  }
  if (focus && typeof win.focus === 'function') {
    win.focus()
  }
}

export function hideReaderWindow(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  dragState = null
  resizeState = null
  win.hide()
}

export function setSuppressAutoHide(suppress: boolean): void {
  suppressAutoHideCount = suppress
    ? suppressAutoHideCount + 1
    : Math.max(0, suppressAutoHideCount - 1)
}

export function getMainWindow(): BrowserWindow | null {
  return mainWin && !mainWin.isDestroyed() ? mainWin : null
}

/**
 * Position the window top-center on the given workArea so the visible teleprompter card
 * sits dead-center below the webcam and attached flush to the top edge.
 */
export function computeTopCenterBounds(
  workArea: Rectangle,
  width = DEFAULT_WIN_WIDTH,
  height = DEFAULT_WIN_HEIGHT
): Rectangle {
  const safeW = Math.max(MIN_WIN_WIDTH, Math.round(width))
  const safeH = Math.max(MIN_WIN_HEIGHT, Math.round(height))
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - safeW)
  const centeredX = Math.round(workArea.x + (workArea.width - safeW) / 2 - CARD_CENTER_X_OFFSET)
  return {
    x: Math.max(workArea.x, Math.min(maxX, centeredX)),
    y: workArea.y - CARD_TOP_PAD_OFFSET,
    width: safeW,
    height: safeH
  }
}

function hasDisplayOverlap(rect: Rectangle, displays: Electron.Display[]): boolean {
  const MIN_W_OVERLAP = 100
  const MIN_H_OVERLAP = 40
  for (const d of displays) {
    const wa = d.workArea
    const overlapX = Math.min(rect.x + rect.width, wa.x + wa.width) - Math.max(rect.x, wa.x)
    const overlapY = Math.min(rect.y + rect.height, wa.y + wa.height) - Math.max(rect.y, wa.y)
    if (overlapX >= MIN_W_OVERLAP && overlapY >= MIN_H_OVERLAP) {
      return true
    }
  }
  return false
}

export function resolveDefaultBounds(
  defaultBounds: Settings['defaultBounds'],
  fallbackWorkArea: Rectangle
): Rectangle {
  if (defaultBounds) {
    return {
      x: Math.round(defaultBounds.x),
      y: Math.round(defaultBounds.y),
      width: Math.max(MIN_WIN_WIDTH, Math.round(defaultBounds.width)),
      height: Math.max(MIN_WIN_HEIGHT, Math.round(defaultBounds.height))
    }
  }
  return computeTopCenterBounds(fallbackWorkArea, DEFAULT_WIN_WIDTH, DEFAULT_WIN_HEIGHT)
}

function getValidBounds(
  saved: Settings['bounds'],
  alwaysOpenAtTopCenter = false,
  defaultBounds: Settings['defaultBounds'] = null
): Rectangle {
  const displays = screen.getAllDisplays()
  const primaryWa = screen.getPrimaryDisplay().workArea

  if (alwaysOpenAtTopCenter) {
    if (defaultBounds) {
      // User has a fully-custom default: use it (with display-overlap fallback)
      const candidate = resolveDefaultBounds(defaultBounds, primaryWa)
      return hasDisplayOverlap(candidate, displays)
        ? candidate
        : computeTopCenterBounds(primaryWa, candidate.width, candidate.height)
    }
    // No custom default: snap to top-center but preserve the last-used size
    const savedW = saved ? Math.max(MIN_WIN_WIDTH, saved.width) : DEFAULT_WIN_WIDTH
    const savedH = saved ? Math.max(MIN_WIN_HEIGHT, saved.height) : DEFAULT_WIN_HEIGHT
    return computeTopCenterBounds(primaryWa, savedW, savedH)
  }

  if (saved) {
    const normalized: Rectangle = {
      x: Math.round(saved.x),
      y: Math.round(saved.y),
      width: Math.max(MIN_WIN_WIDTH, Math.round(saved.width)),
      height: Math.max(MIN_WIN_HEIGHT, Math.round(saved.height))
    }
    if (hasDisplayOverlap(normalized, displays)) {
      return normalized
    }
  }

  const fallback = resolveDefaultBounds(defaultBounds, primaryWa)
  return !defaultBounds || hasDisplayOverlap(fallback, displays)
    ? fallback
    : computeTopCenterBounds(primaryWa, fallback.width, fallback.height)
}

function getAppIcon(): Electron.NativeImage | undefined {
  const candidates = [
    join(app.getAppPath(), 'build/icon.png'),
    join(app.getAppPath(), 'src/onairlogo.png')
  ]
  for (const p of candidates) {
    const img = nativeImage.createFromPath(p)
    if (!img.isEmpty()) return img
  }
  return undefined
}

function persistCurrentBounds(): void {
  if (!mainWin || mainWin.isDestroyed()) return
  const currentBounds = mainWin.getNormalBounds()
  void loadSettings()
    .then((s) => saveSettings({ ...s, bounds: currentBounds }))
    .catch(() => { })
}

export async function flushBoundsNow(): Promise<void> {
  if (boundsTimer) {
    clearTimeout(boundsTimer)
    boundsTimer = null
  }
  if (!mainWin || mainWin.isDestroyed()) return
  const currentBounds = mainWin.getNormalBounds()
  await loadSettings()
    .then((s) => saveSettings({ ...s, bounds: currentBounds }))
    .catch(() => { })
}

export function startHandleDrag(): void {
  if (!mainWin || mainWin.isDestroyed() || mainWin.isMaximized()) return
  const bounds = mainWin.getBounds()
  dragState = {
    cursor: screen.getCursorScreenPoint(),
    mainBounds: bounds,
    lastX: bounds.x,
    lastY: bounds.y
  }
}

export function moveHandleDrag(): void {
  if (!dragState || !mainWin || mainWin.isDestroyed()) return
  const cur = screen.getCursorScreenPoint()
  const nx = Math.round(dragState.mainBounds.x + (cur.x - dragState.cursor.x))
  const ny = Math.round(dragState.mainBounds.y + (cur.y - dragState.cursor.y))
  if (nx === dragState.lastX && ny === dragState.lastY) return
  dragState.lastX = nx
  dragState.lastY = ny
  // Pass fixed initial width/height via setBounds: Electron's setPosition() accumulates size drift per call at fractional DPI (e.g. 125%)
  mainWin.setBounds({
    x: nx,
    y: ny,
    width: Math.round(dragState.mainBounds.width),
    height: Math.round(dragState.mainBounds.height)
  })
}

export function endHandleDrag(): void {
  if (!dragState) return
  const saved = dragState
  dragState = null
  if (mainWin && !mainWin.isDestroyed()) {
    const cur = mainWin.getBounds()
    if (cur.width !== saved.mainBounds.width || cur.height !== saved.mainBounds.height) {
      mainWin.setBounds({
        x: Math.round(cur.x),
        y: Math.round(cur.y),
        width: Math.round(saved.mainBounds.width),
        height: Math.round(saved.mainBounds.height)
      })
    }
  }
  persistCurrentBounds()
}

export function startWindowResize(edge: ResizeEdge): void {
  if (typeof edge !== 'string' || !VALID_RESIZE_EDGES.has(edge)) return
  if (!mainWin || mainWin.isDestroyed() || mainWin.isMaximized()) return
  const bounds = mainWin.getBounds()
  resizeState = {
    edge,
    cursor: screen.getCursorScreenPoint(),
    bounds,
    lastBounds: { ...bounds }
  }
}

export function moveWindowResize(): void {
  if (!resizeState || !mainWin || mainWin.isDestroyed()) return
  const cur = screen.getCursorScreenPoint()
  const dx = cur.x - resizeState.cursor.x
  const dy = cur.y - resizeState.cursor.y
  const orig = resizeState.bounds
  const wa = screen.getDisplayMatching(orig).workArea

  let { x, y, width, height } = orig

  if (resizeState.edge.includes('e')) {
    width = Math.max(MIN_WIN_WIDTH, Math.min(wa.width, orig.width + dx))
  }
  if (resizeState.edge.includes('s')) {
    height = Math.max(MIN_WIN_HEIGHT, Math.min(wa.height, orig.height + dy))
  }
  if (resizeState.edge.includes('w')) {
    const maxDx = orig.width - MIN_WIN_WIDTH
    const minDx = Math.min(0, wa.x - orig.x)
    const clampedDx = Math.max(minDx, Math.min(dx, maxDx))
    x = orig.x + clampedDx
    width = Math.min(wa.width, orig.width - clampedDx)
  }
  if (resizeState.edge.includes('n')) {
    const maxDy = orig.height - MIN_WIN_HEIGHT
    const minDy = Math.min(0, wa.y - CARD_TOP_PAD_OFFSET - orig.y)
    const clampedDy = Math.max(minDy, Math.min(dy, maxDy))
    y = orig.y + clampedDy
    height = Math.min(wa.height, orig.height - clampedDy)
  }

  x = Math.round(x)
  y = Math.round(y)
  width = Math.round(width)
  height = Math.round(height)

  const prev = resizeState.lastBounds
  if (x === prev.x && y === prev.y && width === prev.width && height === prev.height) return
  resizeState.lastBounds = { x, y, width, height }
  mainWin.setBounds({ x, y, width, height })
}

export function endWindowResize(): void {
  if (!resizeState) return
  resizeState = null
  persistCurrentBounds()
}

export function setWindowIgnoreMouse(ignore: boolean): void {
  if (!mainWin || mainWin.isDestroyed()) return
  if (windowGhostMode) return
  if (ignore === ignoreMouseState) return
  ignoreMouseState = ignore
  if (ignore) {
    mainWin.setIgnoreMouseEvents(true, { forward: true })
  } else {
    mainWin.setIgnoreMouseEvents(false)
  }
}

function scheduleBoundsPersist(): void {
  if (boundsTimer) clearTimeout(boundsTimer)
  boundsTimer = setTimeout(() => {
    boundsTimer = null
    persistCurrentBounds()
  }, 300)
  boundsTimer.unref?.()
}

function applyWorkAreaClampedSize(win: BrowserWindow, width: number, height: number): Rectangle {
  if (win.isMaximized()) {
    win.unmaximize()
  }
  if (boundsTimer) {
    clearTimeout(boundsTimer)
    boundsTimer = null
  }
  const cur = win.getNormalBounds()
  const wa = screen.getDisplayMatching(cur).workArea
  const nextW = Math.max(MIN_WIN_WIDTH, Math.min(wa.width, Math.round(width)))
  const nextH = Math.max(MIN_WIN_HEIGHT, Math.min(wa.height, Math.round(height)))
  const nextX = Math.max(wa.x, Math.min(wa.x + wa.width - nextW, cur.x))
  const minY = wa.y - CARD_TOP_PAD_OFFSET
  const nextY = Math.max(minY, Math.min(wa.y + wa.height - nextH, cur.y))
  const target: Rectangle = { x: nextX, y: nextY, width: nextW, height: nextH }
  reassertContentProtection(win, windowContentProtected)
  win.setBounds(target)
  reassertContentProtection(win, windowContentProtected)
  return target
}

export async function createReaderWindow(
  opts: { startHidden?: boolean } = {}
): Promise<BrowserWindow> {
  cleanupScreenListeners?.()
  cleanupScreenListeners = null

  const settings = await loadSettings()
  const bounds = getValidBounds(
    settings.bounds,
    settings.alwaysOpenAtTopCenter,
    settings.defaultBounds
  )

  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: MIN_WIN_WIDTH,
    minHeight: MIN_WIN_HEIGHT,
    icon: getAppIcon(),
    frame: false,
    transparent: true,
    hasShadow: false,
    thickFrame: false,
    roundedCorners: false,
    backgroundMaterial: 'none',
    autoHideMenuBar: true,
    skipTaskbar: settings.contentProtection,
    resizable: true,
    movable: true,
    minimizable: !settings.locked,
    alwaysOnTop: settings.locked || settings.alwaysOnTop,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  win.removeMenu()
  mainWin = win
  windowLocked = settings.locked
  windowAlwaysOnTop = settings.alwaysOnTop
  windowContentProtected = settings.contentProtection
  windowGhostMode = false
  presetCycleIndex = -1
  ignoreMouseState = false
  applyCaptureProtection(win, settings.contentProtection, true)

  if (settings.locked || settings.alwaysOnTop) {
    win.setAlwaysOnTop(true, 'screen-saver')
  } else {
    win.setAlwaysOnTop(false)
  }

  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.on('did-start-navigation', () => {
    armVoiceLoopback(false)
    killStudioSidecarImmediate()
  })
  win.webContents.on('destroyed', () => {
    armVoiceLoopback(false)
    killStudioSidecarImmediate()
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('context-menu', (e) => e.preventDefault())
  win.webContents.on('devtools-opened', () => {
    if (!win.isDestroyed()) {
      win.webContents.send(
        IPC.toast,
        'DevTools opened: close or dock DevTools before screen sharing.'
      )
    }
  })

  win.webContents.on('did-finish-load', () => {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC.windowMaximizeChanged, win.isMaximized())
      win.webContents.send(IPC.windowGhostChanged, windowGhostMode)
    }
  })

  win.once('ready-to-show', () => {
    reassertContentProtection(win, windowContentProtected)
    if (!opts.startHidden) {
      showReaderWindow(win, { focus: true })
    }
  })

  win.on('show', () => {
    metrics.end('show-window')
    reassertContentProtection(win, windowContentProtected)
    if (!windowGhostMode) {
      setWindowIgnoreMouse(false)
    }
    if (!win.isDestroyed()) {
      win.setMinimizable(!windowLocked)
      if (windowLocked || windowAlwaysOnTop) {
        win.setAlwaysOnTop(true, 'screen-saver')
      }
    }
  })

  win.on('maximize', () => {
    if (!win.isDestroyed()) {
      reassertContentProtection(win, windowContentProtected)
      if (!windowGhostMode) {
        setWindowIgnoreMouse(false)
      }
      win.webContents.send(IPC.windowMaximizeChanged, true)
    }
  })

  win.on('unmaximize', () => {
    if (!win.isDestroyed()) {
      reassertContentProtection(win, windowContentProtected)
      win.webContents.send(IPC.windowMaximizeChanged, false)
    }
  })

  win.on('restore', () => {
    if (!win.isDestroyed()) {
      applyCaptureProtection(win, windowContentProtected, true)
      win.setMinimizable(!windowLocked)
      if (windowLocked || windowAlwaysOnTop) {
        win.setAlwaysOnTop(true, 'screen-saver')
      }
      if (!windowGhostMode) {
        setWindowIgnoreMouse(false)
      }
    }
  })

  // Stay pinned on top when locked/alwaysOnTop; avoid redundant SetWindowPos calls on blur
  win.on('blur', async () => {
    dragState = null
    resizeState = null
    try {
      if (win.isDestroyed()) return
      const s = await loadSettings()
      if (win.isDestroyed() || windowGhostMode || (typeof win.isFocused === 'function' && win.isFocused())) return
      if (s.locked || s.alwaysOnTop) {
        if (win.isVisible() && !win.isAlwaysOnTop()) {
          win.setAlwaysOnTop(true, 'screen-saver')
        }
        return
      }
      if (s.minimizeOnBlur && suppressAutoHideCount === 0 && !win.webContents.isDevToolsOpened() && win.isVisible()) {
        if (s.contentProtection) {
          hideReaderWindow(win)
        } else {
          win.minimize()
        }
      }
    } catch {
      /* ignore */
    }
  })

  win.on('minimize', () => {
    if (manualMinimizeAllowed) {
      manualMinimizeAllowed = false
      return
    }
    if (!windowLocked) return
    if (lockedRestoreTimer) clearTimeout(lockedRestoreTimer)
    lockedRestoreTimer = setTimeout(() => {
      lockedRestoreTimer = null
      if (win.isDestroyed() || !windowLocked) return
      reassertContentProtection(win, windowContentProtected)
      if (win.isMinimized()) {
        win.restore()
      }
      win.setAlwaysOnTop(true, 'screen-saver')
    }, 50)
  })

  const handleDisplayReassert = (): void => {
    if (!win.isDestroyed()) {
      reassertContentProtection(win, windowContentProtected)
    }
  }
  if (typeof screen.on === 'function') {
    screen.on('display-added', handleDisplayReassert)
    screen.on('display-removed', handleDisplayReassert)
    screen.on('display-metrics-changed', handleDisplayReassert)
    cleanupScreenListeners = () => {
      if (typeof screen.removeListener === 'function') {
        screen.removeListener('display-added', handleDisplayReassert)
        screen.removeListener('display-removed', handleDisplayReassert)
        screen.removeListener('display-metrics-changed', handleDisplayReassert)
      }
    }
  }

  win.on('closed', () => {
    cleanupScreenListeners?.()
    cleanupScreenListeners = null
    if (manualMinimizeTimer) {
      clearTimeout(manualMinimizeTimer)
      manualMinimizeTimer = null
    }
    if (lockedRestoreTimer) {
      clearTimeout(lockedRestoreTimer)
      lockedRestoreTimer = null
    }
    dragState = null
    resizeState = null
    ignoreMouseState = false
    windowGhostMode = false
    if (mainWin === win) mainWin = null
  })

  const handleBoundsChange = (): void => {
    if (dragState || resizeState) return
    scheduleBoundsPersist()
  }

  win.on('resize', handleBoundsChange)
  win.on('move', handleBoundsChange)

  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

export function deliverContentToWindow(
  win: BrowserWindow | null,
  payload: ContentIncomingPayload
): void {
  const target = win && !win.isDestroyed() ? win : getMainWindow()
  if (target && !target.isDestroyed()) {
    target.webContents.send(IPC.contentIncoming, payload)
  }
}

async function snapToDefaultBounds(
  win: BrowserWindow,
  keepCurrentSizeWhenUnset: boolean
): Promise<{ target: Rectangle; settings: Settings }> {
  if (win.isMaximized()) {
    win.unmaximize()
  }
  if (boundsTimer) {
    clearTimeout(boundsTimer)
    boundsTimer = null
  }
  const cur = win.getNormalBounds()
  const display = screen.getDisplayMatching(cur)
  const s = await loadSettings()
  const displays = screen.getAllDisplays()
  let target: Rectangle
  if (s.defaultBounds) {
    target = resolveDefaultBounds(s.defaultBounds, display.workArea)
    if (!hasDisplayOverlap(target, displays)) {
      target = computeTopCenterBounds(display.workArea, target.width, target.height)
    }
  } else if (keepCurrentSizeWhenUnset) {
    target = computeTopCenterBounds(display.workArea, cur.width, cur.height)
  } else {
    target = resolveDefaultBounds(null, display.workArea)
  }
  reassertContentProtection(win, windowContentProtected)
  win.setBounds(target)
  reassertContentProtection(win, windowContentProtected)
  s.bounds = target
  await saveSettings(s)
  return { target, settings: s }
}

export async function applyWindowSettings(
  win: BrowserWindow,
  payload: WindowApplyPayload
): Promise<void> {
  if (win.isDestroyed() || !isPlainObject(payload)) return

  if (typeof payload.hidden === 'boolean') {
    if (payload.hidden) {
      hideReaderWindow(win)
    } else {
      showReaderWindow(win, { focus: true })
    }
    return
  }

  if (payload.minimize === true) {
    if (windowContentProtected) {
      hideReaderWindow(win)
      return
    }
    manualMinimizeAllowed = true
    win.setMinimizable(true)
    win.minimize()
    if (manualMinimizeTimer) {
      clearTimeout(manualMinimizeTimer)
    }
    manualMinimizeTimer = setTimeout(() => {
      manualMinimizeTimer = null
      manualMinimizeAllowed = false
    }, 300)
    manualMinimizeTimer.unref?.()
    return
  }

  if (typeof payload.ghostMode === 'boolean') {
    setGhostMode(win, payload.ghostMode)
    return
  }

  if (payload.toggleMaximize === true) {
    if (win.isMaximized()) {
      win.unmaximize()
    } else {
      win.maximize()
    }
    return
  }

  if (payload.captureDefaultBounds === true) {
    const cur = win.getNormalBounds()
    const s = await loadSettings()
    const updated: Settings = { ...s, defaultBounds: cur }
    await saveSettings(updated)
    if (!win.isDestroyed()) {
      win.webContents.send(IPC.settingsUpdated, updated)
      win.webContents.send(IPC.toast, `Default saved (${cur.width}×${cur.height})`)
    }
    return
  }

  if (payload.snapTopCenter === true) {
    const { settings: updated } = await snapToDefaultBounds(win, true)
    if (!win.isDestroyed()) {
      win.webContents.send(IPC.settingsUpdated, updated)
    }
    return
  }

  if (
    isPlainObject(payload.nudgeSize) &&
    typeof payload.nudgeSize.dw === 'number' &&
    Number.isFinite(payload.nudgeSize.dw) &&
    typeof payload.nudgeSize.dh === 'number' &&
    Number.isFinite(payload.nudgeSize.dh)
  ) {
    const cur = win.getNormalBounds()
    applyWorkAreaClampedSize(
      win,
      cur.width + payload.nudgeSize.dw,
      cur.height + payload.nudgeSize.dh
    )
    scheduleBoundsPersist()
    return
  }

  if (payload.cycleSizePreset === true) {
    const cur = win.getNormalBounds()
    const matched = CYCLE_PRESETS.findIndex((preset) => {
      if (preset === 'Default') return false
      const dim = SIZE_PRESET_DIMS[preset]
      return Math.abs(cur.width - dim.width) <= 4 && Math.abs(cur.height - dim.height) <= 4
    })
    presetCycleIndex =
      matched >= 0
        ? (matched + 1) % CYCLE_PRESETS.length
        : (presetCycleIndex + 1) % CYCLE_PRESETS.length

    const nextPreset = CYCLE_PRESETS[presetCycleIndex]
    if (nextPreset === 'Default') {
      const { target, settings: updated } = await snapToDefaultBounds(win, false)
      if (!win.isDestroyed()) {
        win.webContents.send(IPC.settingsUpdated, updated)
        win.webContents.send(IPC.toast, `Size: Default (${target.width}×${target.height})`)
      }
      return
    }
    const dim = SIZE_PRESET_DIMS[nextPreset]
    const target = applyWorkAreaClampedSize(win, dim.width, dim.height)
    const s = await loadSettings()
    await saveSettings({ ...s, bounds: target })
    if (!win.isDestroyed()) {
      win.webContents.send(IPC.toast, `Size: ${nextPreset}`)
    }
    return
  }

  if (payload.close === true) {
    win.close()
    return
  }

  // Opacity is rendered via CSS --win-opacity on .app-viewport inside the transparent BrowserWindow

  if (typeof payload.contentProtection === 'boolean') {
    applyCaptureProtection(win, payload.contentProtection, true)
  }

  if (typeof payload.alwaysOnTop === 'boolean') {
    windowAlwaysOnTop = payload.alwaysOnTop
  }

  if (typeof payload.locked === 'boolean') {
    windowLocked = payload.locked
    win.setMinimizable(!payload.locked)
  }

  if (typeof payload.alwaysOnTop === 'boolean' || typeof payload.locked === 'boolean') {
    if (windowAlwaysOnTop || windowLocked) {
      win.setAlwaysOnTop(true, 'screen-saver')
    } else {
      win.setAlwaysOnTop(false)
    }
  }

  if (typeof payload.sizePreset === 'string' && Object.hasOwn(SIZE_PRESET_DIMS, payload.sizePreset)) {
    const dim = SIZE_PRESET_DIMS[payload.sizePreset as keyof typeof SIZE_PRESET_DIMS]
    applyWorkAreaClampedSize(win, dim.width, dim.height)
    scheduleBoundsPersist()
  }
}
