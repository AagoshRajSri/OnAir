export type ThemeId =
  | 'obsidian'
  | 'midnight'
  | 'forest'
  | 'warm-charcoal'
  | 'oled-black'
  | 'slate'
  | 'custom'

export type ReadingMode = 'flow' | 'rsvp' | 'bionic'

export type VoiceAcousticMode = 'auto' | 'earphones' | 'speakers'

export type VoiceModelTier = 'standard' | 'high-accuracy' | 'studio'

export type AIProviderId = 'ollama' | 'openai' | 'anthropic' | 'gemini' | 'groq'

export type AITransformKind = 'summarize' | 'bullets' | 'simplify'

export type ShortcutId =
  | 'toggleWindow'
  | 'toggleGhost'
  | 'cycleSizePreset'
  | 'snapDefault'
  | 'resizeWider'
  | 'resizeNarrower'
  | 'resizeTaller'
  | 'resizeShorter'
  | 'importClipboard'
  | 'fontUp'
  | 'fontDown'
  | 'nextSentence'
  | 'prevSentence'
  | 'toggleScroll'
  | 'toggleLock'
  | 'back'
  | 'openSettings'
  | 'openPrompt'
  | 'cycleMode'
  | 'toggleVoiceSync'

export interface Settings {
  version: 1
  // ── Presentation stage ──────────────────────────────────────
  theme: ThemeId
  fontFamily: string
  fontSize: number           // 8–200
  fontWeight: number         // 100–900 (variable weight)
  lineHeight: number         // 1.0–3.0
  letterSpacing: number      // -2–10 px
  padding: number            // 0–80 px
  textAlign: 'left' | 'center' | 'right' | 'justify'
  textColor: string
  bgColor: string
  textShadow: boolean        // subtle glow behind text for readability
  textShadowColor: string    // shadow / glow color (hex)
  textShadowBlur: number     // 0–32 px blur radius
  maxContentWidth: number    // 0 = full width, or 320–1400 px centered column
  mirrorX: boolean           // horizontal flip for glass beam-splitter teleprompters
  mirrorY: boolean           // vertical flip for inverted teleprompter rigs
  readingGuide: boolean      // horizontal optical eye-line focus band in Flow/Bionic modes
  responsiveScale: boolean   // scale stage typography cleanly with viewport size & aspect ratio
  smartReflow: boolean       // unwrap broken PDF/copied soft line-wraps for flowing teleprompting
  edgeFade: boolean          // subtle top/bottom peripheral gradient fade on overflowing text
  // ── Chrome / UI appearance ──────────────────────────────────
  uiAccentColor: string      // replaces amber accent (#f59e0b default)
  uiSurfaceColor: string     // chrome panel bg (#0d0d0d default)
  showChromeBorder: boolean  // hairline borders on toolbar / tab bar
  showScrollbar: boolean     // show thin reader scrollbar
  toolbarMode: 'hover' | 'always' | 'minimal'
  uiTransitionSpeed: 'none' | 'fast' | 'normal' | 'slow'
  // ── Window ──────────────────────────────────────────────────
  opacity: number            // 0.30–1.00
  contentProtection: boolean // hide window from screen shares, screenshots, and taskbar
  openAtLogin: boolean       // start hidden (--hidden) at Windows login for instant Ctrl+Alt+R wake
  alwaysOnTop: boolean
  alwaysOpenAtTopCenter: boolean // always launch centered at top edge below camera
  locked: boolean
  minimizeOnBlur: boolean    // minimize when unlocked and clicking away
  cursorHideOnPlay: boolean  // hide mouse cursor while teleprompter plays/scrolls
  // ── Scroll & Playback ───────────────────────────────────────
  autoScrollSpeed: number    // 10–400
  autoScrollOnStream: boolean // automatically start scrolling when an LLM answer begins streaming
  pauseScrollOnHover: boolean
  autoScrollLoop: boolean
  // ── Voice Sync ──────────────────────────────────────────────
  voiceSyncEnabled: boolean
  voiceMicDeviceId: string        // '' = system default
  voiceLoopbackDeviceId: string   // 'wasapi-loopback' or explicit virtual cable ID
  voiceAcousticMode: VoiceAcousticMode
  voiceBleedRatio: number         // 1.0–3.0
  voiceLookaheadWords: number     // 4–32
  voiceNlmsEnabled: boolean       // opt-in NLMS loopback bleed suppressor (Experimental)
  voiceBrowserDspEnabled: boolean // WebRTC NS/AGC (on by default for built-in mics; turn off for studio/USB mics)
  voiceModelTier: VoiceModelTier  // 'standard' | 'high-accuracy' | 'studio'
  voiceHighAccuracyBenchmark: AsrTierBenchmarkResult | null // one-time / manual speed test result for high-accuracy tier
  voiceStudioBenchmark: AsrTierBenchmarkResult | null // two-stage call-load capability check for studio tier
  // ── Tabs & Clipboard ────────────────────────────────────────
  openLastSessionOnStartup: boolean // true = open last session on startup; false = start with a new tab
  openInNewTab: boolean      // open non-bridge imports in a new tab vs replace current
  clipboardWatch: boolean
  saveWatchedToHistory: boolean
  // ── Reading ─────────────────────────────────────────────────
  pageMode: boolean
  readingMode: ReadingMode
  rsvpWpm: number            // 150–1000, step 25
  rsvpOrpColor: string       // focal character highlight color
  bionicStrength: number     // 0.2–0.7
  // ── History ─────────────────────────────────────────────────
  sessionPruneAgeDays: number // 1–90, 0 = never
  // ── AI ──────────────────────────────────────────────────────
  aiProvider: AIProviderId
  aiModel: string
  ollamaUrl: string
  // ── System ──────────────────────────────────────────────────
  bounds: { x: number; y: number; width: number; height: number } | null
  defaultBounds: { x: number; y: number; width: number; height: number } | null
  bridgeMode: BridgeMode
  bridgePort: number
  bridgeToken: string
  bridgeExtensionId: string
  bridgeStreamOnlyNew: boolean // skip old settled replies on open/toggle; stream only new answers
  remoteRelayUrl: string
  remoteRoomId: string
  shortcuts: Record<ShortcutId, string>
}

export const DEFAULT_SETTINGS: Settings = {
  version: 1,
  // Presentation stage
  theme: 'obsidian',
  fontFamily: 'Segoe UI',
  fontSize: 28,
  fontWeight: 400,
  lineHeight: 1.5,
  letterSpacing: 0,
  padding: 16,
  textAlign: 'left',
  textColor: '#e6e8ec',
  bgColor: '#0f1115',
  textShadow: false,
  textShadowColor: '#ffffff',
  textShadowBlur: 8,
  maxContentWidth: 0,
  mirrorX: false,
  mirrorY: false,
  readingGuide: true,
  responsiveScale: true,
  smartReflow: true,
  edgeFade: true,
  // Chrome / UI
  uiAccentColor: '#f59e0b',
  uiSurfaceColor: '#0d0d0d',
  showChromeBorder: true,
  showScrollbar: true,
  toolbarMode: 'hover',
  uiTransitionSpeed: 'normal',
  // Window
  opacity: 1,
  contentProtection: true,
  openAtLogin: false,
  alwaysOnTop: true,
  alwaysOpenAtTopCenter: false,
  locked: false,
  minimizeOnBlur: false,
  cursorHideOnPlay: false,
  // Scroll
  autoScrollSpeed: 60,
  autoScrollOnStream: true,
  pauseScrollOnHover: false,
  autoScrollLoop: false,
  // Voice Sync
  voiceSyncEnabled: false,
  voiceMicDeviceId: '',
  voiceLoopbackDeviceId: 'wasapi-loopback',
  voiceAcousticMode: 'auto',
  voiceBleedRatio: 1.35,
  voiceLookaheadWords: 16,
  voiceNlmsEnabled: false,
  voiceBrowserDspEnabled: true,
  voiceModelTier: 'standard',
  voiceHighAccuracyBenchmark: null,
  voiceStudioBenchmark: null,
  // Tabs & Clipboard
  openLastSessionOnStartup: false,
  openInNewTab: true,
  clipboardWatch: false,
  saveWatchedToHistory: false,
  // Reading
  pageMode: false,
  readingMode: 'flow',
  rsvpWpm: 350,
  rsvpOrpColor: '#ff5252',
  bionicStrength: 0.4,
  // History
  sessionPruneAgeDays: 7,
  // AI
  aiProvider: 'ollama',
  aiModel: 'llama3.2',
  ollamaUrl: 'http://127.0.0.1:11434',
  // System
  bounds: null,
  defaultBounds: null,
  bridgeMode: 'local',
  bridgePort: 47821,
  bridgeToken: '',
  bridgeExtensionId: '',
  bridgeStreamOnlyNew: true,
  remoteRelayUrl: '',
  remoteRoomId: '',
  shortcuts: {
    toggleWindow: 'Ctrl+Alt+R',
    toggleGhost: 'Ctrl+Alt+G',
    cycleSizePreset: 'Ctrl+Alt+W',
    snapDefault: 'Ctrl+Alt+Home',
    resizeWider: 'Ctrl+Alt+Shift+Right',
    resizeNarrower: 'Ctrl+Alt+Shift+Left',
    resizeTaller: 'Ctrl+Alt+Shift+Down',
    resizeShorter: 'Ctrl+Alt+Shift+Up',
    importClipboard: 'Ctrl+Alt+V',
    fontUp: 'Ctrl+Alt+Up',
    fontDown: 'Ctrl+Alt+Down',
    nextSentence: 'Ctrl+Alt+Right',
    prevSentence: 'Ctrl+Alt+Left',
    toggleScroll: 'Ctrl+Alt+Space',
    toggleLock: 'Ctrl+Alt+L',
    back: 'Ctrl+Alt+B',
    openSettings: 'Ctrl+Alt+S',
    openPrompt: 'Ctrl+Alt+P',
    cycleMode: 'Ctrl+Alt+M',
    toggleVoiceSync: 'Ctrl+Alt+K'
  }
}

export type BridgeProvider = 'chatgpt' | 'claude' | 'selection'

export type BridgeMode = 'local' | 'remote'

export type BridgeState = 'stopped' | 'listening' | 'error'

export type RemoteBridgeState = 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'error'

export interface BridgeStatus {
  mode?: BridgeMode
  state: BridgeState
  port: number
  error: string | null
  connectedClients: number
  pairedExtensionId: string
  remoteState?: RemoteBridgeState
  remoteError?: string | null
  remoteRoomId?: string
  remoteSendersConnected?: number
}

export interface Session {
  id: string // crypto.randomUUID()
  title: string // first 40 characters, line breaks turned into spaces; 'Untitled' if empty
  source: 'typed' | 'clipboard-hotkey' | 'clipboard-watch' | 'drop-text' | 'file' | 'bridge' | 'ai'
  fileName?: string
  bridgeMessageId?: string
  aiProvider?: AIProviderId
  aiPrompt?: string
  text: string
  sentenceIndex: number
  createdAt: number // epoch milliseconds
  updatedAt: number
}

export const IPC = {
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  sessionsList: 'sessions:list',
  sessionLoad: 'sessions:load',
  sessionSave: 'sessions:save',
  sessionDelete: 'sessions:delete',
  sessionsClear: 'sessions:clear',
  fileOpenDialog: 'file:open-dialog',
  fileImport: 'file:import',
  clipboardImport: 'clipboard:import',
  shortcutsConflicts: 'shortcuts:conflicts',
  contentIncoming: 'content:incoming',
  command: 'command',
  toast: 'toast',
  windowApply: 'window:apply',
  windowDragStart: 'window:drag-start',
  windowDragMove: 'window:drag-move',
  windowDragEnd: 'window:drag-end',
  windowResizeStart: 'window:resize-start',
  windowResizeMove: 'window:resize-move',
  windowResizeEnd: 'window:resize-end',
  windowSetIgnoreMouse: 'window:set-ignore-mouse',
  windowMaximizeChanged: 'window:maximize-changed',
  windowGhostChanged: 'window:ghost-changed',
  contextEditAction: 'window:context-edit',
  appQuit: 'app:quit',
  settingsUpdated: 'settings:updated',
  metricsMark: 'metrics:mark',
  metricsEnabled: 'metrics:enabled',
  bridgeStatusGet: 'bridge:status-get',
  bridgeStatusUpdated: 'bridge:status-updated',
  bridgeTokenRegenerate: 'bridge:token-regenerate',
  bridgeRemoteGenerate: 'bridge:remote-generate',
  bridgeRemoteCopy: 'bridge:remote-copy',
  bridgeRemoteClear: 'bridge:remote-clear',
  aiStreamStart: 'ai:stream-start',
  aiStreamAbort: 'ai:stream-abort',
  aiListModels: 'ai:list-models',
  aiStreamChunk: 'ai:stream-chunk',
  aiStreamDone: 'ai:stream-done',
  aiStreamError: 'ai:stream-error',
  secretsSetKey: 'secrets:set-key',
  secretsHasKey: 'secrets:has-key',
  secretsDeleteKey: 'secrets:delete-key',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  updateStatusGet: 'update:status-get',
  updateStatus: 'update:status',
  voiceLoopbackArm: 'voice:loopback-arm',
  asrStatusGet: 'asr:status-get',
  asrDownloadStart: 'asr:download-start',
  asrDownloadCancel: 'asr:download-cancel',
  asrDeleteCache: 'asr:delete-cache',
  asrLoadAssets: 'asr:load-assets',
  asrDownloadProgress: 'asr:download-progress',
  asrStudioPrecheck: 'asr:studio-precheck',
  asrStudioBenchmark: 'asr:studio-benchmark',
  asrStudioBenchmarkCancel: 'asr:studio-benchmark-cancel',
  studioSessionStart: 'studio:session-start',
  studioSessionStop: 'studio:session-stop',
  studioPort: 'studio:port',
  studioOverload: 'studio:overload'
} as const

export type UpdateState =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error'

export interface UpdateStatus {
  state: UpdateState
  currentVersion: string
  version?: string
  percent?: number
  error?: string
}

export interface AIStreamStartPayload {
  streamId: string
  prompt: string
  contextText?: string
  transform?: AITransformKind
  provider: AIProviderId
  model: string
  ollamaUrl?: string
}

export interface AIStreamChunkPayload {
  streamId: string
  delta: string
  text: string
  t0: number
}

export interface AIStreamDonePayload {
  streamId: string
  text: string
  aborted: boolean
  ttftMs: number | null
  tokensPerSec: number | null
  totalTokens: number
}

export interface AIStreamErrorPayload {
  streamId: string
  error: string
}

export interface ContentIncomingPayload {
  text: string
  source: Session['source']
  fileName?: string
  bridgeId?: string
  provider?: BridgeProvider
  final?: boolean
  sentAt: number
  bridgeSentAt?: number
}

export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se'

export type ContextEditAction = 'cut' | 'copy' | 'paste' | 'selectAll'

export interface WindowApplyPayload {
  opacity?: number
  contentProtection?: boolean
  alwaysOnTop?: boolean
  locked?: boolean
  hidden?: boolean
  minimize?: boolean
  ghostMode?: boolean
  toggleMaximize?: boolean
  close?: boolean
  snapTopCenter?: boolean
  captureDefaultBounds?: boolean
  cycleSizePreset?: boolean
  nudgeSize?: { dw: number; dh: number }
  sizePreset?: 'Column' | 'Compact' | 'Wide' | 'Stage'
}

export interface MetricsMarkPayload {
  metric: string
  phase: 'start' | 'end' | 'duration'
  timeMs: number
}

export type AsrDownloadState =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'completed'
  | 'cancelled'
  | 'error'

export interface AsrDownloadProgress {
  state: AsrDownloadState
  tier?: VoiceModelTier
  file: string
  downloadedBytes: number
  totalBytes: number
  percent: number
  error?: string
}

export interface AsrTierBenchmarkResult {
  passed: boolean
  rtf: number
  p95ChunkMs: number
  testedAt: number
  loadedRtf?: number
  freeMemMb?: number
}

export interface StudioPrecheckResult {
  ok: boolean
  reason?: string
  arch: string
  logicalCores: number
  totalMemMb: number
  freeMemMb: number
  freeDiskMb: number | null
  runtimeReady: boolean
}

export interface StudioPaths {
  runtimeDir: string
  modelDir: string
}

export type StudioSessionStartResult =
  | { ok: true; token: string }
  | { ok: false; error: string }

export interface StudioOverloadPayload {
  rollingRtf: number
  p95DecodeMs: number
  queuedAudioMs: number
}

export interface AsrTierStatus {
  tier: VoiceModelTier
  installed: boolean
  version: string
  totalBytes: number
  downloading: boolean
  error?: string
}

export interface AsrCacheStatus {
  installed: boolean
  vadInstalled?: boolean
  runtimeInstalled?: boolean
  hasLegacyCache?: boolean
  legacyVersions?: string[]
  version: string
  tier?: VoiceModelTier
  totalBytes: number
  vadBytes?: number
  runtimeBytes?: number
  tiers?: Record<VoiceModelTier, AsrTierStatus>
  downloading: boolean
  downloadingTier?: VoiceModelTier | null
  error?: string
}

export interface AsrAssetsPayload {
  glueJs: Uint8Array
  wasmBinary: Uint8Array
  encoder: Uint8Array
  decoder: Uint8Array
  joiner: Uint8Array
  tokens: Uint8Array
}

export interface VadAssetsPayload {
  vadGlueJs: Uint8Array    // sherpa-onnx-wasm-main-vad.js (Emscripten glue)
  vadWrapperJs: Uint8Array // sherpa-onnx-vad.js (createVad / Vad class)
  vadWasmBinary: Uint8Array
  vadModel: Uint8Array     // silero_vad.onnx extracted from .data file bytes [1076, end]
}

export type AsrLoadAssetsResult =
  | { ok: true; assets?: AsrAssetsPayload; vadAssets?: VadAssetsPayload; studioPaths?: StudioPaths }
  | { ok: false; error: string }
