import { app } from 'electron'
import { join } from 'path'
import { promises as fs } from 'fs'
import { randomBytes } from 'crypto'
import type { Settings, Session, ThemeId, ReadingMode, AIProviderId } from '../shared/types'
import { DEFAULT_SETTINGS } from '../shared/types'
import { isValidRoomId, normalizeRelayUrl } from '../shared/relay-crypto'
import { isPlainObject } from './bridge-ingest'
import { validateOllamaUrl } from './ai/providers/ollama'

function getUserDataPath(): string {
  return app.getPath('userData')
}

function getSettingsPath(): string {
  return join(getUserDataPath(), 'settings.json')
}

function getSessionsDir(): string {
  return join(getUserDataPath(), 'sessions')
}

const VALID_THEMES: Set<ThemeId> = new Set([
  'obsidian',
  'midnight',
  'forest',
  'warm-charcoal',
  'oled-black',
  'slate',
  'custom'
])

const VALID_READING_MODES: Set<ReadingMode> = new Set(['flow', 'rsvp', 'bionic'])

const VALID_AI_PROVIDERS: Set<AIProviderId> = new Set([
  'ollama',
  'openai',
  'anthropic',
  'gemini',
  'groq'
])

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/

function assertValidSessionId(id: string): string {
  if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) {
    throw new Error(`Invalid session ID: ${String(id)}`)
  }
  return id
}

// ─── Atomic write (with Windows Defender / indexer EPERM/EBUSY retry & serialization) ─
async function renameWithRetry(tmp: string, filePath: string): Promise<void> {
  const maxAttempts = 4
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rename(tmp, filePath)
      return
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code
      if ((code === 'EPERM' || code === 'EBUSY') && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 25 * attempt))
        continue
      }
      throw err
    }
  }
}

async function atomicWrite(filePath: string, data: string): Promise<void> {
  const unique = `${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`
  const tmp = `${filePath}.${unique}.tmp`
  try {
    await fs.writeFile(tmp, data, 'utf-8')
    await renameWithRetry(tmp, filePath)
  } catch (err) {
    await fs.unlink(tmp).catch(() => {})
    throw err
  }
}

let settingsWriteQueue: Promise<void> = Promise.resolve()
const sessionWriteQueues = new Map<string, Promise<void>>()

function enqueueSettingsWrite(fn: () => Promise<void>): Promise<void> {
  const next = settingsWriteQueue.catch(() => {}).then(fn)
  settingsWriteQueue = next.catch(() => {})
  return next
}

function enqueueSessionWrite(id: string, fn: () => Promise<void>): Promise<void> {
  const prev = sessionWriteQueues.get(id) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(fn)
  const settled = next.catch(() => {})
  sessionWriteQueues.set(id, settled)
  void settled.finally(() => {
    if (sessionWriteQueues.get(id) === settled) {
      sessionWriteQueues.delete(id)
    }
  })
  return next
}

// ─── Settings ─────────────────────────────────────────────────
let cachedSettings: Settings | null = null
let settingsDebounce: ReturnType<typeof setTimeout> | null = null
let pendingSettingsWaiters: Array<{ resolve: () => void; reject: (err: unknown) => void }> = []

function isValidBridgeToken(token: unknown): token is string {
  return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token)
}

function clampNum(val: unknown, min: number, max: number, fallback: number, round = false): number {
  const n = typeof val === 'number' ? val : Number(val)
  if (!Number.isFinite(n)) return fallback
  const bounded = Math.max(min, Math.min(max, n))
  return round ? Math.round(bounded) : bounded
}

function clampHex(val: unknown, fallback: string): string {
  return typeof val === 'string' && /^#[0-9a-fA-F]{6}$/.test(val) ? val : fallback
}

function clampBoundsRect(
  val: unknown
): { x: number; y: number; width: number; height: number } | null {
  if (!val || typeof val !== 'object') return null
  const r = val as Record<string, unknown>
  const x = typeof r.x === 'number' && Number.isFinite(r.x) ? Math.round(r.x) : null
  const y = typeof r.y === 'number' && Number.isFinite(r.y) ? Math.round(r.y) : null
  const width =
    typeof r.width === 'number' && Number.isFinite(r.width)
      ? Math.max(180, Math.min(3840, Math.round(r.width)))
      : null
  const height =
    typeof r.height === 'number' && Number.isFinite(r.height)
      ? Math.max(110, Math.min(2160, Math.round(r.height)))
      : null
  if (x === null || y === null || width === null || height === null) return null
  return { x, y, width, height }
}

const VALID_TEXT_ALIGNS = new Set<Settings['textAlign']>(['left', 'center', 'right', 'justify'])
const VALID_TOOLBAR_MODES = new Set<Settings['toolbarMode']>(['hover', 'always', 'minimal'])
const VALID_TRANSITIONS = new Set<Settings['uiTransitionSpeed']>(['none', 'fast', 'normal', 'slow'])
const VALID_ACOUSTIC_MODES = new Set<Settings['voiceAcousticMode']>(['auto', 'earphones', 'speakers'])
const VALID_MODEL_TIERS = new Set<Settings['voiceModelTier']>([
  'standard',
  'high-accuracy',
  'studio'
])
const VALID_SESSION_SOURCES = new Set<Session['source']>([
  'typed',
  'clipboard-hotkey',
  'clipboard-watch',
  'drop-text',
  'file',
  'bridge',
  'ai'
])
const MAX_SESSION_TEXT_CHARS = 500_000

function clampString(val: unknown, fallback: string, maxLen: number): string {
  if (typeof val !== 'string') return fallback
  const trimmed = val.trim()
  return trimmed ? trimmed.slice(0, maxLen) : fallback
}

function clampBenchmark(val: unknown): Settings['voiceHighAccuracyBenchmark'] {
  if (!isPlainObject(val)) return null
  const rtf = typeof val.rtf === 'number' && Number.isFinite(val.rtf) ? Math.max(0, val.rtf) : null
  const p95 = typeof val.p95ChunkMs === 'number' && Number.isFinite(val.p95ChunkMs) ? Math.max(0, val.p95ChunkMs) : null
  const testedAt = typeof val.testedAt === 'number' && Number.isFinite(val.testedAt) ? Math.round(val.testedAt) : null
  if (rtf === null || p95 === null || testedAt === null || typeof val.passed !== 'boolean') return null
  const out: NonNullable<Settings['voiceHighAccuracyBenchmark']> = { rtf, p95ChunkMs: p95, passed: val.passed, testedAt }
  if (typeof val.loadedRtf === 'number' && Number.isFinite(val.loadedRtf)) {
    out.loadedRtf = Math.max(0, val.loadedRtf)
  }
  if (typeof val.freeMemMb === 'number' && Number.isFinite(val.freeMemMb)) {
    out.freeMemMb = Math.max(0, Math.round(val.freeMemMb))
  }
  return out
}

function clampSettings(s: Partial<Settings> & Record<string, unknown>): Settings {
  const fontSize = clampNum(s.fontSize, 8, 200, 28, true)
  const rawWeight = clampNum(s.fontWeight, 100, 900, 400, true)
  const fontWeight = Math.max(100, Math.min(900, Math.round(rawWeight / 100) * 100))
  const lineHeight = clampNum(s.lineHeight, 1.0, 3.0, 1.5)
  const letterSpacing = clampNum(s.letterSpacing, -2, 10, 0)
  const padding = clampNum(s.padding, 0, 80, 16, true)
  const textAlign = typeof s.textAlign === 'string' && VALID_TEXT_ALIGNS.has(s.textAlign as Settings['textAlign'])
    ? (s.textAlign as Settings['textAlign'])
    : 'left'
  const fontFamily = clampString(s.fontFamily, DEFAULT_SETTINGS.fontFamily, 128)
  const textColor = clampHex(s.textColor, '#e6e8ec')
  const bgColor = clampHex(s.bgColor, '#0f1115')
  const opacity = clampNum(s.opacity, 0.3, 1.0, 1.0)
  const autoScrollSpeed = clampNum(s.autoScrollSpeed, 10, 400, 60, true)
  const bridgePort = clampNum(s.bridgePort, 1024, 65535, 47821, true)
  const rawExtId = typeof s.bridgeExtensionId === 'string' ? s.bridgeExtensionId.trim() : ''
  const bridgeExtensionId = /^[a-p]{32}$/.test(rawExtId) ? rawExtId : ''
  const bridgeMode: Settings['bridgeMode'] = s.bridgeMode === 'remote' ? 'remote' : 'local'
  const remoteRelayUrl = normalizeRelayUrl(typeof s.remoteRelayUrl === 'string' ? s.remoteRelayUrl : '') ?? ''
  const remoteRoomId = isValidRoomId(s.remoteRoomId) ? s.remoteRoomId : ''
  const rawMaxW = clampNum(s.maxContentWidth, 0, 1400, 0, true)
  const maxContentWidth = rawMaxW <= 0 ? 0 : Math.max(320, Math.min(1400, rawMaxW))
  const toolbarMode = typeof s.toolbarMode === 'string' && VALID_TOOLBAR_MODES.has(s.toolbarMode as Settings['toolbarMode'])
    ? (s.toolbarMode as Settings['toolbarMode'])
    : 'hover'
  const uiTransitionSpeed = typeof s.uiTransitionSpeed === 'string' && VALID_TRANSITIONS.has(s.uiTransitionSpeed as Settings['uiTransitionSpeed'])
    ? (s.uiTransitionSpeed as Settings['uiTransitionSpeed'])
    : 'normal'
  const bridgeToken = isValidBridgeToken(s.bridgeToken) ? s.bridgeToken : randomBytes(32).toString('hex')
  const theme = typeof s.theme === 'string' && VALID_THEMES.has(s.theme as ThemeId) ? (s.theme as ThemeId) : 'obsidian'
  const readingMode = typeof s.readingMode === 'string' && VALID_READING_MODES.has(s.readingMode as ReadingMode)
    ? (s.readingMode as ReadingMode)
    : 'flow'
  const rawWpm = clampNum(s.rsvpWpm, 150, 1000, 350, true)
  const rsvpWpm = Math.round(rawWpm / 25) * 25
  const bionicStrength = clampNum(s.bionicStrength, 0.2, 0.7, 0.4)
  const aiProvider = typeof s.aiProvider === 'string' && VALID_AI_PROVIDERS.has(s.aiProvider as AIProviderId)
    ? (s.aiProvider as AIProviderId)
    : 'ollama'
  const rawModel = clampString(s.aiModel, 'llama3.2', 128)
  const aiModel =
    aiProvider === 'groq' && rawModel === 'llama-3.3-70b-versatile'
      ? 'openai/gpt-oss-120b'
      : rawModel
  let ollamaUrl = DEFAULT_SETTINGS.ollamaUrl
  if (typeof s.ollamaUrl === 'string' && s.ollamaUrl.trim()) {
    try {
      ollamaUrl = validateOllamaUrl(s.ollamaUrl)
    } catch {
      ollamaUrl = DEFAULT_SETTINGS.ollamaUrl
    }
  }
  const cleanShortcuts = { ...DEFAULT_SETTINGS.shortcuts }
  if (isPlainObject(s.shortcuts)) {
    for (const k of Object.keys(DEFAULT_SETTINGS.shortcuts) as Array<keyof Settings['shortcuts']>) {
      const val = s.shortcuts[k]
      if (typeof val === 'string' && val.length <= 64) {
        cleanShortcuts[k] = val
      }
    }
  }
  const voiceAcousticMode =
    typeof s.voiceAcousticMode === 'string' &&
    VALID_ACOUSTIC_MODES.has(s.voiceAcousticMode as Settings['voiceAcousticMode'])
      ? (s.voiceAcousticMode as Settings['voiceAcousticMode'])
      : 'auto'
  const voiceModelTier =
    typeof s.voiceModelTier === 'string' &&
    VALID_MODEL_TIERS.has(s.voiceModelTier as Settings['voiceModelTier'])
      ? (s.voiceModelTier as Settings['voiceModelTier'])
      : 'standard'

  return {
    version: DEFAULT_SETTINGS.version,
    fontFamily,
    fontSize,
    fontWeight,
    lineHeight,
    letterSpacing,
    padding,
    textAlign,
    theme,
    textColor,
    bgColor,
    opacity,
    alwaysOnTop: s.alwaysOnTop !== false,
    locked: Boolean(s.locked),
    contentProtection: s.contentProtection !== false,
    clipboardWatch: Boolean(s.clipboardWatch),
    saveWatchedToHistory: Boolean(s.saveWatchedToHistory),
    openAtLogin: Boolean(s.openAtLogin),
    autoScrollSpeed,
    pageMode: Boolean(s.pageMode),
    bounds: clampBoundsRect(s.bounds),
    bridgePort,
    bridgeToken,
    bridgeExtensionId,
    bridgeMode,
    remoteRelayUrl,
    remoteRoomId,
    sessionPruneAgeDays: clampNum(s.sessionPruneAgeDays, 0, 90, 7, true),
    textShadow: Boolean(s.textShadow),
    textShadowColor: clampHex(s.textShadowColor, '#ffffff'),
    textShadowBlur: clampNum(s.textShadowBlur, 0, 32, 8, true),
    maxContentWidth,
    mirrorX: Boolean(s.mirrorX),
    mirrorY: Boolean(s.mirrorY),
    readingGuide: s.readingGuide !== false,
    responsiveScale: s.responsiveScale !== false,
    smartReflow: s.smartReflow !== false,
    edgeFade: s.edgeFade !== false,
    uiAccentColor: clampHex(s.uiAccentColor, '#f59e0b'),
    uiSurfaceColor: clampHex(s.uiSurfaceColor, '#0d0d0d'),
    showChromeBorder: s.showChromeBorder !== false,
    showScrollbar: s.showScrollbar !== false,
    toolbarMode,
    uiTransitionSpeed,
    alwaysOpenAtTopCenter: Boolean(s.alwaysOpenAtTopCenter),
    defaultBounds: clampBoundsRect(s.defaultBounds),
    minimizeOnBlur: Boolean(s.minimizeOnBlur),
    cursorHideOnPlay: Boolean(s.cursorHideOnPlay),
    autoScrollOnStream: s.autoScrollOnStream !== false,
    pauseScrollOnHover: Boolean(s.pauseScrollOnHover),
    autoScrollLoop: Boolean(s.autoScrollLoop),
    openLastSessionOnStartup: Boolean(s.openLastSessionOnStartup),
    openInNewTab: s.openInNewTab !== false,
    bridgeStreamOnlyNew: s.bridgeStreamOnlyNew !== false,
    readingMode,
    rsvpWpm,
    rsvpOrpColor: clampHex(s.rsvpOrpColor, '#ff5252'),
    bionicStrength,
    aiProvider,
    aiModel,
    ollamaUrl,
    voiceSyncEnabled: Boolean(s.voiceSyncEnabled),
    voiceMicDeviceId: typeof s.voiceMicDeviceId === 'string' ? s.voiceMicDeviceId.slice(0, 256) : '',
    voiceLoopbackDeviceId:
      typeof s.voiceLoopbackDeviceId === 'string'
        ? s.voiceLoopbackDeviceId.slice(0, 256)
        : 'wasapi-loopback',
    voiceAcousticMode,
    voiceBleedRatio: clampNum(s.voiceBleedRatio, 1.0, 3.0, 1.35),
    voiceLookaheadWords: clampNum(s.voiceLookaheadWords, 4, 64, 16, true),
    voiceNlmsEnabled: Boolean(s.voiceNlmsEnabled),
    voiceBrowserDspEnabled: s.voiceBrowserDspEnabled !== false,
    voiceModelTier,
    voiceHighAccuracyBenchmark: clampBenchmark(s.voiceHighAccuracyBenchmark),
    voiceStudioBenchmark: clampBenchmark(s.voiceStudioBenchmark),
    shortcuts: cleanShortcuts
  }
}

function cloneSettings(s: Settings): Settings {
  return {
    ...s,
    bounds: s.bounds ? { ...s.bounds } : null,
    defaultBounds: s.defaultBounds ? { ...s.defaultBounds } : null,
    voiceHighAccuracyBenchmark: s.voiceHighAccuracyBenchmark
      ? { ...s.voiceHighAccuracyBenchmark }
      : null,
    shortcuts: { ...s.shortcuts }
  }
}

export async function loadSettings(): Promise<Settings> {
  if (cachedSettings) return cloneSettings(cachedSettings)
  const settingsPath = getSettingsPath()
  let needsPersist = false
  try {
    const raw = await fs.readFile(settingsPath, 'utf-8')
    const parsedRaw = JSON.parse(raw) as unknown
    const parsed = isPlainObject(parsedRaw) ? parsedRaw : {}
    needsPersist = !isValidBridgeToken(parsed.bridgeToken)
    cachedSettings = clampSettings({
      ...DEFAULT_SETTINGS,
      ...parsed,
      shortcuts: {
        ...DEFAULT_SETTINGS.shortcuts,
        ...(isPlainObject(parsed.shortcuts) ? parsed.shortcuts : {})
      }
    })
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException
    if (e.code !== 'ENOENT') {
      const corrupt = join(getUserDataPath(), `settings.corrupt-${Date.now()}.json`)
      try {
        await fs.rename(settingsPath, corrupt)
      } catch {
        /* ignore */
      }
    }
    needsPersist = true
    cachedSettings = clampSettings({
      ...DEFAULT_SETTINGS,
      shortcuts: { ...DEFAULT_SETTINGS.shortcuts }
    })
  }
  if (needsPersist) {
    try {
      await fs.mkdir(getUserDataPath(), { recursive: true })
      await enqueueSettingsWrite(() =>
        atomicWrite(settingsPath, JSON.stringify(cachedSettings, null, 2))
      )
    } catch {
      /* ignore write error on restricted startup */
    }
  }
  return cloneSettings(cachedSettings)
}

export async function flushSettings(): Promise<void> {
  if (settingsDebounce) {
    clearTimeout(settingsDebounce)
    settingsDebounce = null
  }
  const waiters = pendingSettingsWaiters
  pendingSettingsWaiters = []
  try {
    const snapshot = cachedSettings ? cloneSettings(cachedSettings) : null
    if (snapshot) {
      await enqueueSettingsWrite(async () => {
        await fs.mkdir(getUserDataPath(), { recursive: true })
        await atomicWrite(getSettingsPath(), JSON.stringify(snapshot, null, 2))
      })
    }
    for (const w of waiters) w.resolve()
  } catch (err) {
    for (const w of waiters) w.reject(err)
    throw err
  }
}

export async function saveSettings(s: Settings): Promise<void> {
  cachedSettings = clampSettings(s as Settings & Record<string, unknown>)
  if (settingsDebounce) clearTimeout(settingsDebounce)
  return new Promise((resolve, reject) => {
    pendingSettingsWaiters.push({ resolve, reject })
    settingsDebounce = setTimeout(() => {
      settingsDebounce = null
      void flushSettings().catch(() => {
        /* individual waiter promises are already rejected inside flushSettings() */
      })
    }, 200)
    settingsDebounce.unref?.()
  })
}

export async function applySettingsPatch(rawPatch: unknown): Promise<Settings> {
  const current = await loadSettings()
  if (!isPlainObject(rawPatch)) return current
  const mergedShortcuts: Record<string, unknown> = { ...current.shortcuts }
  if (isPlainObject(rawPatch.shortcuts)) {
    for (const k of Object.keys(DEFAULT_SETTINGS.shortcuts)) {
      if (Object.hasOwn(rawPatch.shortcuts, k)) {
        mergedShortcuts[k] = rawPatch.shortcuts[k]
      }
    }
  }
  const candidate: Record<string, unknown> = { ...current }
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (key !== 'shortcuts' && Object.hasOwn(rawPatch, key)) {
      candidate[key] = rawPatch[key]
    }
  }
  candidate.shortcuts = mergedShortcuts
  const validated = clampSettings(candidate)
  await saveSettings(validated)
  return cloneSettings(validated)
}

function sanitizeSession(raw: unknown): Session {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid session payload')
  }
  const safeId = assertValidSessionId(raw.id as string)
  const source: Session['source'] =
    typeof raw.source === 'string' && VALID_SESSION_SOURCES.has(raw.source as Session['source'])
      ? (raw.source as Session['source'])
      : 'typed'
  const text = typeof raw.text === 'string' ? raw.text.slice(0, MAX_SESSION_TEXT_CHARS) : ''
  const title = typeof raw.title === 'string' ? raw.title.slice(0, 120) : 'Untitled'
  const now = Date.now()
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
      ? Math.max(0, Math.round(raw.createdAt))
      : now
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
      ? Math.max(0, Math.round(raw.updatedAt))
      : now
  const sentenceIndex =
    typeof raw.sentenceIndex === 'number' && Number.isFinite(raw.sentenceIndex)
      ? Math.max(0, Math.round(raw.sentenceIndex))
      : 0

  const clean: Session = {
    id: safeId,
    title,
    source,
    text,
    sentenceIndex,
    createdAt,
    updatedAt
  }
  if (typeof raw.fileName === 'string' && raw.fileName.trim()) {
    clean.fileName = raw.fileName.trim().slice(0, 260)
  }
  if (typeof raw.bridgeMessageId === 'string' && raw.bridgeMessageId.trim()) {
    clean.bridgeMessageId = raw.bridgeMessageId.trim().slice(0, 128)
  }
  if (typeof raw.aiProvider === 'string' && VALID_AI_PROVIDERS.has(raw.aiProvider as AIProviderId)) {
    clean.aiProvider = raw.aiProvider as AIProviderId
  }
  if (typeof raw.aiPrompt === 'string' && raw.aiPrompt.trim()) {
    clean.aiPrompt = raw.aiPrompt.slice(0, 2000)
  }
  return clean
}

// ─── Sessions ─────────────────────────────────────────────────
async function ensureSessionsDir(): Promise<void> {
  await fs.mkdir(getSessionsDir(), { recursive: true })
}

export async function listSessions(): Promise<Session[]> {
  await ensureSessionsDir()
  const sessionsDir = getSessionsDir()
  let files: string[]
  try {
    files = await fs.readdir(sessionsDir)
  } catch {
    return []
  }
  const sessions: Session[] = []
  for (const f of files) {
    if (!f.endsWith('.json')) continue
    try {
      const raw = await fs.readFile(join(sessionsDir, f), 'utf-8')
      const parsed = sanitizeSession(JSON.parse(raw))
      if (`${parsed.id}.json` === f) {
        sessions.push(parsed)
      }
    } catch {
      /* A session file that cannot be parsed is skipped and left in place */
    }
  }
  sessions.sort((a, b) => b.updatedAt - a.updatedAt)
  return sessions
}

export async function loadSession(id: string): Promise<Session | null> {
  if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) return null
  await ensureSessionsDir()
  try {
    const raw = await fs.readFile(join(getSessionsDir(), `${id}.json`), 'utf-8')
    return sanitizeSession(JSON.parse(raw))
  } catch {
    return null
  }
}

export async function saveSession(session: Session): Promise<void> {
  const clean = sanitizeSession(session)
  await enqueueSessionWrite(clean.id, async () => {
    await ensureSessionsDir()
    await atomicWrite(join(getSessionsDir(), `${clean.id}.json`), JSON.stringify(clean, null, 2))
  })
}

export async function deleteSession(id: string): Promise<void> {
  if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) return
  await enqueueSessionWrite(id, async () => {
    await ensureSessionsDir()
    try {
      await fs.unlink(join(getSessionsDir(), `${id}.json`))
    } catch {
      /* ignore */
    }
  })
}

export async function clearSessions(): Promise<void> {
  await ensureSessionsDir()
  const sessionsDir = getSessionsDir()
  const files = await fs.readdir(sessionsDir)
  await Promise.all(
    files.filter((f) => f.endsWith('.json')).map((f) => fs.unlink(join(sessionsDir, f)).catch(() => {}))
  )
}

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_SESSIONS = 20

export async function pruneSessions(): Promise<void> {
  await ensureSessionsDir()
  const sessionsDir = getSessionsDir()
  const settings = await loadSettings()
  let sessions = await listSessions()

  if (settings.sessionPruneAgeDays > 0) {
    const cutoff = Date.now() - settings.sessionPruneAgeDays * DAY_MS
    const toDelete = sessions.filter((s) => s.updatedAt < cutoff)
    for (const s of toDelete) {
      if (!SESSION_ID_RE.test(s.id)) continue
      try {
        await fs.unlink(join(sessionsDir, `${s.id}.json`))
      } catch {
        /* ignore */
      }
    }
    sessions = sessions.filter((s) => s.updatedAt >= cutoff)
  }

  // Keep newest 20
  if (sessions.length > MAX_SESSIONS) {
    const overflow = sessions.slice(MAX_SESSIONS)
    for (const s of overflow) {
      if (!SESSION_ID_RE.test(s.id)) continue
      try {
        await fs.unlink(join(sessionsDir, `${s.id}.json`))
      } catch {
        /* ignore */
      }
    }
  }
}
