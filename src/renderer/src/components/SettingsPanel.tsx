import { useEffect, useRef, useState, type ReactElement } from 'react'
import {
  DEFAULT_SETTINGS,
  type Settings,
  type Session,
  type ThemeId,
  type ShortcutId,
  type BridgeMode,
  type BridgeStatus,
  type AIProviderId,
  type UpdateStatus,
  type VoiceAcousticMode,
  type VoiceModelTier,
  type AsrCacheStatus,
  type AsrDownloadProgress,
  type StudioPrecheckResult
} from '../../../shared/types'
import { normalizeRelayUrl } from '../../../shared/relay-crypto'
import { THEME_PRESETS } from '../lib/themes'
import { VoiceCaptureController } from '../audio/voice-capture'
import { AsrBenchmarkController } from '../audio/asr-benchmark'
import { ColorRow, CustomSelect } from './InDomControls'

/* ─── Constants ───────────────────────────────────────────────────────────── */
const CLOUD_PROVIDERS: AIProviderId[] = ['openai', 'anthropic', 'gemini', 'groq']

interface VoiceModelTierInfo {
  tier: VoiceModelTier
  label: string
  downloadBytes: number
  description: string
  attribution: string
}

const VOICE_MODEL_TIERS: readonly VoiceModelTierInfo[] = [
  {
    tier: 'standard',
    label: 'Standard (Beta)',
    downloadBytes: 84338202,
    description: 'Fast, lighter streaming voice model for everyday laptops and battery life.',
    attribution: 'Kroko Zipformer EN (Banafo/Kroko-ASR) · License: CC-BY-SA'
  },
  {
    tier: 'high-accuracy',
    label: 'High-Accuracy Voice Model',
    downloadBytes: 201912609,
    description:
      'Larger LibriSpeech + GigaSpeech int8 model for fewer word misses and steadier tracking (~512 MB RAM while active).',
    attribution: 'Icefall Streaming Zipformer EN 2023-06-21 · License: Apache-2.0'
  },
  {
    tier: 'studio',
    label: 'Studio (Nemotron 0.6B)',
    downloadBytes: 463945051,
    description:
      'Highest accuracy with automatic punctuation (~810 MB RAM while active). Requires passing a quick Call-Load capability check.',
    attribution: 'NVIDIA Nemotron EN 0.6B (560ms int8) · sherpa-onnx v2.0.3 · License: NVIDIA Open Model'
  }
]

const SHARED_VAD_DOWNLOAD_BYTES = 3472999 + 2313101
const STUDIO_RUNTIME_DOWNLOAD_BYTES = 8958589

const DEFAULT_MODELS_BY_PROVIDER: Record<AIProviderId, string> = {
  ollama: 'llama3.2',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-20250514',
  gemini: 'gemini-2.5-flash',
  groq: 'openai/gpt-oss-120b'
}

const FONT_OPTIONS = [
  'Segoe UI',
  'Arial',
  'Calibri',
  'Cambria',
  'Consolas',
  'Georgia',
  'Times New Roman',
  'Trebuchet MS',
  'Verdana',
  'Impact'
]

const FONT_WEIGHT_OPTIONS = [
  { value: 100, label: 'Thin (100)' },
  { value: 200, label: 'Extra Light (200)' },
  { value: 300, label: 'Light (300)' },
  { value: 400, label: 'Regular (400)' },
  { value: 500, label: 'Medium (500)' },
  { value: 600, label: 'Semi Bold (600)' },
  { value: 700, label: 'Bold (700)' },
  { value: 800, label: 'Extra Bold (800)' },
  { value: 900, label: 'Black (900)' }
]

const SHORTCUT_LABELS: Record<ShortcutId, string> = {
  toggleWindow: 'Show / Hide window',
  toggleGhost: 'Ghost Mode (click-through)',
  cycleSizePreset: 'Cycle window preset',
  snapDefault: 'Snap to default location',
  resizeWider: 'Widen window (+40px)',
  resizeNarrower: 'Narrow window (−40px)',
  resizeTaller: 'Taller window (+30px)',
  resizeShorter: 'Shorter window (−30px)',
  importClipboard: 'Import clipboard',
  fontUp: 'Font size +2',
  fontDown: 'Font size −2',
  nextSentence: 'Next answer',
  prevSentence: 'Previous answer',
  toggleScroll: 'Start / Pause scroll',
  toggleLock: 'Lock on screen',
  back: 'Back to previous',
  openSettings: 'Open settings',
  openPrompt: 'Quick AI prompt',
  cycleMode: 'Cycle reading mode',
  toggleVoiceSync: 'Toggle voice sync'
}

const TABS = [
  { id: 'appearance', label: 'Look' },
  { id: 'reading', label: 'Read' },
  { id: 'window', label: 'Window' },
  { id: 'ai', label: 'AI' },
  { id: 'audio', label: 'Audio' },
  { id: 'bridge', label: 'Bridge' },
  { id: 'shortcuts', label: 'Keys' },
  { id: 'history', label: 'History' }
] as const

type TabId = (typeof TABS)[number]['id']

/* ─── Helpers ─────────────────────────────────────────────────────────────── */
function keyEventToAccelerator(e: React.KeyboardEvent): string | null {
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return null
  if (!e.ctrlKey && !e.altKey) return null
  const parts: string[] = []
  if (e.ctrlKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  let key = e.key
  if (key === ' ') key = 'Space'
  else if (key === 'ArrowUp') key = 'Up'
  else if (key === 'ArrowDown') key = 'Down'
  else if (key === 'ArrowLeft') key = 'Left'
  else if (key === 'ArrowRight') key = 'Right'
  else if (key.length === 1) key = key.toUpperCase()
  parts.push(key)
  return parts.join('+')
}

/* ─── Sub-components ──────────────────────────────────────────────────────── */

function Toggle({
  checked,
  onChange,
  id
}: {
  checked: boolean
  onChange: (v: boolean) => void
  id?: string
}): ReactElement {
  return (
    <label className="sp-toggle" htmlFor={id}>
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <div className="sp-toggle-track">
        <div className="sp-toggle-thumb" />
      </div>
    </label>
  )
}

function Row({
  label,
  hint,
  children
}: {
  label: string
  hint?: string
  children: React.ReactNode
}): ReactElement {
  return (
    <>
      <div className="sp-row">
        <span className="sp-label">{label}</span>
        {children}
      </div>
      {hint && <p className="sp-hint">{hint}</p>}
    </>
  )
}

function SliderRow({
  label,
  value,
  min,
  max,
  step,
  format,
  onChange
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  format?: (v: number) => string
  onChange: (v: number) => void
}): ReactElement {
  return (
    <div style={{ marginBottom: 10 }}>
      <div className="sp-row" style={{ marginBottom: 4 }}>
        <span className="sp-label">{label}</span>
        <span className="sp-value">{format ? format(value) : value}</span>
      </div>
      <input
        type="range"
        className="sp-range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </div>
  )
}

/* ─── Main component ──────────────────────────────────────────────────────── */
interface SettingsPanelProps {
  settings: Settings
  bridgeStatus: BridgeStatus
  onChange: (patch: Partial<Settings>) => void
  onClose: () => void
  onSelectSession: (id: string) => Promise<void>
  onDeleteSession: (id: string) => void
  onClearSessions: () => void
  showToast: (msg: string) => void
  voiceSyncState?: 'idle' | 'listening' | 'gated'
  voiceLastHeard?: string
}

export default function SettingsPanel({
  settings,
  bridgeStatus,
  onChange,
  onClose,
  onSelectSession,
  onDeleteSession,
  onClearSessions,
  showToast,
  voiceSyncState = 'idle',
  voiceLastHeard = ''
}: SettingsPanelProps): ReactElement {
  const [tab, setTab] = useState<TabId>('appearance')
  const [sessions, setSessions] = useState<Session[]>([])
  const [conflicts, setConflicts] = useState<ShortcutId[]>([])
  const [recordingId, setRecordingId] = useState<ShortcutId | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [portDraft, setPortDraft] = useState(String(settings.bridgePort))
  const [relayUrlDraft, setRelayUrlDraft] = useState(settings.remoteRelayUrl)
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [hasKeyMap, setHasKeyMap] = useState<Partial<Record<AIProviderId, boolean>>>({})
  const [availableModels, setAvailableModels] = useState<string[]>([])
  const [loadingModels, setLoadingModels] = useState(false)
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>({
    state: 'idle',
    currentVersion: '1.2.0'
  })
  const [audioDevices, setAudioDevices] = useState<{
    inputs: MediaDeviceInfo[]
    outputs: MediaDeviceInfo[]
  }>({ inputs: [], outputs: [] })
  const [asrStatus, setAsrStatus] = useState<AsrCacheStatus | null>(null)
  const [asrProgress, setAsrProgress] = useState<AsrDownloadProgress | null>(null)
  const [runningBenchmarkTier, setRunningBenchmarkTier] = useState<VoiceModelTier | null>(null)
  const [benchmarkError, setBenchmarkError] = useState<{
    tier: VoiceModelTier
    message: string
  } | null>(null)
  const [studioPrecheckRunning, setStudioPrecheckRunning] = useState(false)
  const [studioPrecheckResult, setStudioPrecheckResult] = useState<StudioPrecheckResult | null>(null)
  const [selfTestRunning, setSelfTestRunning] = useState(false)
  const [selfTestLevels, setSelfTestLevels] = useState({
    mic: 0,
    loopback: 0,
    gateOpen: true,
    loopbackActive: false,
    maxMic: 0,
    maxLoop: 0,
    blockedObserved: false
  })
  const selfTestCaptureRef = useRef<VoiceCaptureController | null>(null)
  const selfTestTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const benchmarkControllerRef = useRef<AsrBenchmarkController | null>(null)
  const benchmarkRanForDownloadRef = useRef<Partial<Record<VoiceModelTier, boolean>>>({})
  const modelFetchSeqRef = useRef(0)
  const voiceSyncEnabledRef = useRef(settings.voiceSyncEnabled)
  voiceSyncEnabledRef.current = settings.voiceSyncEnabled
  const voiceModelTierRef = useRef(settings.voiceModelTier)
  voiceModelTierRef.current = settings.voiceModelTier
  const voiceBenchmarkRef = useRef(settings.voiceHighAccuracyBenchmark)
  voiceBenchmarkRef.current = settings.voiceHighAccuracyBenchmark
  const voiceStudioBenchmarkRef = useRef(settings.voiceStudioBenchmark)
  voiceStudioBenchmarkRef.current = settings.voiceStudioBenchmark
  const benchmarkRunningRef = useRef(runningBenchmarkTier !== null)
  benchmarkRunningRef.current = runningBenchmarkTier !== null
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const isCustomFont = !FONT_OPTIONS.includes(settings.fontFamily)

  useEffect(() => {
    setPortDraft(String(settings.bridgePort))
  }, [settings.bridgePort])

  useEffect(() => {
    setRelayUrlDraft(settings.remoteRelayUrl)
  }, [settings.remoteRelayUrl])

  useEffect(() => {
    let cancelled = false
    Promise.all(
      CLOUD_PROVIDERS.map(async (p) => [p, await window.api.secretsHasKey(p)] as const)
    ).then((entries) => {
      if (cancelled) return
      const next: Partial<Record<AIProviderId, boolean>> = {}
      for (const [p, present] of entries) next[p] = present
      setHasKeyMap(next)
    })
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    let active = true
    window.api.shortcutsConflicts().then((c) => {
      if (active) setConflicts(c)
    })
    return () => { active = false }
  }, [settings.shortcuts])

  useEffect(() => {
    if (tab !== 'history') return
    let active = true
    window.api.sessionsList().then((list) => {
      if (active) setSessions(list)
    })
    return () => { active = false }
  }, [tab])

  useEffect(() => {
    let active = true
    window.api.updateStatusGet?.().then((s) => {
      if (active && s) setUpdateStatus(s)
    })
    const off = window.api.onUpdateStatusUpdated?.((s) => {
      if (active) setUpdateStatus(s)
    })
    return () => {
      active = false
      off?.()
    }
  }, [])

  const handleFetchModels = async (quiet = false): Promise<void> => {
    const reqSeq = ++modelFetchSeqRef.current
    const targetProvider = settings.aiProvider
    const currentModel = settings.aiModel
    setLoadingModels(true)
    try {
      const models = await window.api.aiListModels(targetProvider, settings.ollamaUrl)
      if (!mountedRef.current || reqSeq !== modelFetchSeqRef.current) return
      setAvailableModels(models)
      if (!quiet) {
        showToast(models.length > 0 ? `Loaded ${models.length} models.` : 'No models returned.')
      }
      if (models.length > 0 && !models.includes(currentModel)) {
        const preferred = models.includes(DEFAULT_MODELS_BY_PROVIDER[targetProvider])
          ? DEFAULT_MODELS_BY_PROVIDER[targetProvider]
          : models[0]
        onChange({ aiModel: preferred })
      }
    } catch (err: unknown) {
      if (!mountedRef.current || reqSeq !== modelFetchSeqRef.current) return
      setAvailableModels([])
      if (!quiet) {
        showToast(err instanceof Error && err.message ? err.message : 'Could not load models.')
      }
    } finally {
      if (mountedRef.current && reqSeq === modelFetchSeqRef.current) {
        setLoadingModels(false)
      }
    }
  }

  useEffect(() => {
    setAvailableModels([])
    if (tab !== 'ai') return
    if (settings.aiProvider === 'ollama' || hasKeyMap[settings.aiProvider]) {
      void handleFetchModels(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, settings.aiProvider, hasKeyMap[settings.aiProvider]])

  const refreshAudioDevices = async (): Promise<void> => {
    if (!navigator.mediaDevices?.enumerateDevices) return
    try {
      const all = await navigator.mediaDevices.enumerateDevices()
      if (!mountedRef.current) return
      setAudioDevices({
        inputs: all.filter((d) => d.kind === 'audioinput'),
        outputs: all.filter((d) => d.kind === 'audiooutput')
      })
    } catch {
      /* ignore */
    }
  }

  const stopSelfTest = (): void => {
    if (selfTestTimerRef.current !== null) {
      clearTimeout(selfTestTimerRef.current)
      selfTestTimerRef.current = null
    }
    const cap = selfTestCaptureRef.current
    selfTestCaptureRef.current = null
    if (cap) {
      void cap.stop()
    }
    setSelfTestRunning(false)
  }

  const runHardwareBenchmark = async (
    targetTier: 'high-accuracy' | 'studio' = 'high-accuracy',
    autoTriggered = false
  ): Promise<void> => {
    if (benchmarkRunningRef.current || voiceSyncEnabledRef.current) return
    benchmarkControllerRef.current?.cancel()
    const ctrl = new AsrBenchmarkController()
    benchmarkControllerRef.current = ctrl
    setRunningBenchmarkTier(targetTier)
    setBenchmarkError(null)
    try {
      const result = await ctrl.run({ tier: targetTier })
      if (!mountedRef.current) return
      if (targetTier === 'studio') {
        onChange({ voiceStudioBenchmark: result })
      } else {
        onChange({ voiceHighAccuracyBenchmark: result })
      }
      if (!result.passed) {
        showToast(
          `${targetTier === 'studio' ? 'Call-Load check failed' : 'Speed test slow'} (RTF ${result.rtf.toFixed(2)}, P95 ${result.p95ChunkMs.toFixed(0)} ms)`
        )
      } else if (!autoTriggered) {
        showToast(
          `${targetTier === 'studio' ? 'Studio Call-Load passed' : 'Speed test passed'} (RTF ${result.rtf.toFixed(2)}, P95 ${result.p95ChunkMs.toFixed(0)} ms)`
        )
      }
    } catch (err) {
      if (!mountedRef.current) return
      const msg = err instanceof Error ? err.message : 'Speed test failed'
      if (msg !== 'Speed test cancelled') {
        setBenchmarkError({ tier: targetTier, message: msg })
        if (!autoTriggered) showToast(msg)
      }
    } finally {
      if (benchmarkControllerRef.current === ctrl) {
        benchmarkControllerRef.current = null
      }
      if (mountedRef.current) {
        setRunningBenchmarkTier(null)
      }
    }
  }

  useEffect(() => {
    if (tab !== 'audio') return
    let active = true
    void refreshAudioDevices()
    window.api.asrStatusGet?.(voiceModelTierRef.current).then((st) => {
      if (active) setAsrStatus(st)
    })
    const off = window.api.onAsrDownloadProgress?.((prog) => {
      if (!active) return
      setAsrProgress(prog)
      if (prog.state === 'completed' || prog.state === 'error' || prog.state === 'cancelled') {
        void window.api.asrStatusGet(voiceModelTierRef.current).then((st) => {
          if (!active) return
          setAsrStatus(st)
          if (
            prog.state === 'completed' &&
            prog.tier === 'high-accuracy' &&
            !benchmarkRanForDownloadRef.current['high-accuracy'] &&
            !voiceBenchmarkRef.current &&
            !voiceSyncEnabledRef.current
          ) {
            benchmarkRanForDownloadRef.current['high-accuracy'] = true
            void runHardwareBenchmark('high-accuracy', true)
          } else if (
            prog.state === 'completed' &&
            prog.tier === 'studio' &&
            !benchmarkRanForDownloadRef.current.studio &&
            !voiceStudioBenchmarkRef.current &&
            !voiceSyncEnabledRef.current
          ) {
            benchmarkRanForDownloadRef.current.studio = true
            void runHardwareBenchmark('studio', true)
          }
        })
      }
    })
    return () => {
      active = false
      off?.()
      stopSelfTest()
      benchmarkControllerRef.current?.cancel()
      benchmarkControllerRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab])

  const startSelfTest = async (): Promise<void> => {
    if (settings.voiceSyncEnabled) return
    stopSelfTest()
    setSelfTestLevels({
      mic: 0,
      loopback: 0,
      gateOpen: true,
      loopbackActive: false,
      maxMic: 0,
      maxLoop: 0,
      blockedObserved: false
    })
    const cap = new VoiceCaptureController()
    selfTestCaptureRef.current = cap
    setSelfTestRunning(true)
    try {
      const res = await cap.start({
        micDeviceId: settings.voiceMicDeviceId || undefined,
        acousticMode: settings.voiceAcousticMode,
        bleedRatio: settings.voiceBleedRatio,
        browserDspEnabled: settings.voiceBrowserDspEnabled,
        onLevels: (mic, loopback, gateOpen) => {
          if (selfTestCaptureRef.current !== cap) return
          setSelfTestLevels((prev) => ({
            ...prev,
            mic,
            loopback,
            gateOpen,
            maxMic: Math.max(prev.maxMic, mic),
            maxLoop: Math.max(prev.maxLoop, loopback),
            blockedObserved: prev.blockedObserved || (!gateOpen && loopback >= 0.012)
          }))
        }
      })
      if (selfTestCaptureRef.current !== cap) {
        await cap.stop().catch(() => {})
        return
      }
      setSelfTestLevels((prev) => ({ ...prev, loopbackActive: res.loopbackActive }))
      selfTestTimerRef.current = setTimeout(() => {
        stopSelfTest()
      }, 10000)
    } catch {
      if (selfTestCaptureRef.current === cap) {
        showToast('Self-test failed: check mic permission')
        stopSelfTest()
      } else {
        await cap.stop().catch(() => {})
      }
    }
  }

  /* ── Handlers ─────────────────────────────────────────────── */
  const handleProviderChange = (nextProvider: AIProviderId): void => {
    const knownDefaults = new Set([...Object.values(DEFAULT_MODELS_BY_PROVIDER), 'llama-3.3-70b-versatile'])
    const nextModel =
      !settings.aiModel.trim() || knownDefaults.has(settings.aiModel.trim())
        ? DEFAULT_MODELS_BY_PROVIDER[nextProvider]
        : settings.aiModel
    setApiKeyDraft('')
    onChange({ aiProvider: nextProvider, aiModel: nextModel })
  }

  const handleSaveApiKey = async (): Promise<void> => {
    const trimmed = apiKeyDraft.trim()
    if (!trimmed || settings.aiProvider === 'ollama') return
    try {
      await window.api.secretsSetKey(settings.aiProvider, trimmed)
      if (!mountedRef.current) return
      setApiKeyDraft('')
      setHasKeyMap((prev) => ({ ...prev, [settings.aiProvider]: true }))
      showToast(`${settings.aiProvider} API key saved (encrypted).`)
      void handleFetchModels(true)
    } catch (err: unknown) {
      if (!mountedRef.current) return
      showToast(err instanceof Error && err.message ? err.message : 'Failed to save encrypted API key.')
    }
  }

  const handleClearApiKey = async (): Promise<void> => {
    if (settings.aiProvider === 'ollama') return
    await window.api.secretsDeleteKey(settings.aiProvider)
    setApiKeyDraft('')
    setHasKeyMap((prev) => ({ ...prev, [settings.aiProvider]: false }))
    showToast(`${settings.aiProvider} API key cleared.`)
  }

  const commitBridgePort = (): void => {
    const parsed = Number.parseInt(portDraft, 10)
    if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 65535) {
      setPortDraft(String(settings.bridgePort))
      showToast('Port must be 1024–65535.')
      return
    }
    if (parsed !== settings.bridgePort) onChange({ bridgePort: parsed })
  }

  const commitRelayUrl = (): void => {
    const trimmed = relayUrlDraft.trim()
    if (!trimmed) {
      if (settings.remoteRelayUrl !== '') onChange({ remoteRelayUrl: '' })
      return
    }
    const normalized = normalizeRelayUrl(trimmed)
    if (!normalized) {
      setRelayUrlDraft(settings.remoteRelayUrl)
      showToast('Invalid Relay URL (use https:// or wss://).')
      return
    }
    setRelayUrlDraft(normalized)
    if (normalized !== settings.remoteRelayUrl) {
      onChange({ remoteRelayUrl: normalized })
    }
  }

  const handleShortcutKeyDown = (id: ShortcutId, e: React.KeyboardEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    if (e.key === 'Escape') { setRecordingId(null); return }
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return
    if (!e.ctrlKey && !e.altKey) { showToast('Shortcut must include Ctrl or Alt.'); return }
    const accel = keyEventToAccelerator(e)
    if (!accel) return
    const dup = (Object.entries(settings.shortcuts) as [ShortcutId, string][]).find(
      ([oid, oa]) => oid !== id && oa.toLowerCase() === accel.toLowerCase()
    )
    if (dup) { showToast('Shortcut already assigned to another action.'); return }
    setRecordingId(null)
    onChange({ shortcuts: { ...settings.shortcuts, [id]: accel } })
  }

  const handleThemeSelect = (t: (typeof THEME_PRESETS)[number]): void => {
    const t0 = performance.timeOrigin + performance.now()
    onChange({ theme: t.id as ThemeId, bgColor: t.bg, textColor: t.text })
    requestAnimationFrame(() => requestAnimationFrame(() => {
      window.api.metricsMark({ metric: 'theme-switch', phase: 'duration', timeMs: (performance.timeOrigin + performance.now()) - t0 })
    }))
  }

  const handleSessionClick = async (id: string): Promise<void> => {
    const t0 = performance.timeOrigin + performance.now()
    await onSelectSession(id)
    requestAnimationFrame(() => requestAnimationFrame(() => {
      window.api.metricsMark({ metric: 'session-switch', phase: 'duration', timeMs: (performance.timeOrigin + performance.now()) - t0 })
    }))
    onClose()
  }

  /* ── Tab content ──────────────────────────────────────────── */
  const renderAppearance = (): ReactElement => (
    <>
      {/* ── Themes ── */}
      <p className="sp-section-title">Theme</p>
      <div className="sp-theme-grid">
        {THEME_PRESETS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`sp-theme-swatch${settings.theme === t.id ? ' active' : ''}`}
            onClick={() => handleThemeSelect(t)}
            aria-label={t.label}
          >
            <div className="sp-swatch-circle">
              <div className="sp-swatch-half left" style={{ background: t.bg }} />
              <div className="sp-swatch-half right" style={{ background: t.text }} />
            </div>
            <span className="sp-swatch-label">{t.label}</span>
          </button>
        ))}
        <button
          type="button"
          className={`sp-theme-swatch${settings.theme === 'custom' ? ' active' : ''}`}
          onClick={() => onChange({ theme: 'custom' })}
          aria-label="Custom theme"
        >
          <div className="sp-swatch-circle" style={{ background: 'conic-gradient(red, yellow, lime, cyan, blue, magenta, red)' }} />
          <span className="sp-swatch-label">Custom</span>
        </button>
      </div>

      {settings.theme === 'custom' && (
        <>
          <ColorRow label="Background" value={settings.bgColor} onChange={(v) => onChange({ bgColor: v })} />
          <ColorRow label="Text color" value={settings.textColor} onChange={(v) => onChange({ textColor: v })} />
        </>
      )}

      {/* ── Typography ── */}
      <p className="sp-section-title">Typography</p>

      <Row label="Font">
        <CustomSelect
          ariaLabel="Font"
          value={isCustomFont ? 'custom' : settings.fontFamily}
          options={[
            ...FONT_OPTIONS.map((f) => ({ value: f, label: f })),
            { value: 'custom', label: 'Custom font…' }
          ]}
          onChange={(val) => onChange({ fontFamily: val === 'custom' ? '' : val })}
        />
      </Row>

      {isCustomFont && (
        <Row label="Custom font name">
          <input
            type="text"
            className="sp-input"
            autoComplete="off"
            spellCheck={false}
            value={settings.fontFamily}
            onChange={(e) => onChange({ fontFamily: e.target.value })}
            placeholder="Installed font name"
            style={{ width: 140 }}
          />
        </Row>
      )}

      <Row label="Weight">
        <CustomSelect
          ariaLabel="Weight"
          value={String(settings.fontWeight)}
          options={FONT_WEIGHT_OPTIONS.map((o) => ({ value: String(o.value), label: o.label }))}
          onChange={(val) => onChange({ fontWeight: Number(val) })}
        />
      </Row>

      <Row label="Alignment">
        <CustomSelect
          ariaLabel="Alignment"
          value={settings.textAlign}
          options={[
            { value: 'left', label: 'Left' },
            { value: 'center', label: 'Center' },
            { value: 'right', label: 'Right' },
            { value: 'justify', label: 'Justify' }
          ]}
          onChange={(val) => onChange({ textAlign: val as Settings['textAlign'] })}
        />
      </Row>

      <SliderRow label="Font size" value={settings.fontSize} min={8} max={200} step={1}
        format={(v) => `${v}px`} onChange={(v) => onChange({ fontSize: v })} />
      <SliderRow label="Line height" value={settings.lineHeight} min={1.0} max={3.0} step={0.05}
        format={(v) => v.toFixed(2)} onChange={(v) => onChange({ lineHeight: v })} />
      <SliderRow label="Letter spacing" value={settings.letterSpacing} min={-2} max={10} step={0.5}
        format={(v) => `${v}px`} onChange={(v) => onChange({ letterSpacing: v })} />
      <SliderRow label="Padding" value={settings.padding} min={0} max={80} step={2}
        format={(v) => `${v}px`} onChange={(v) => onChange({ padding: v })} />

      {/* ── Glow / Shadow ── */}
      <p className="sp-section-title">Text Glow / Shadow</p>
      <Row label="Enable text shadow">
        <Toggle checked={settings.textShadow} onChange={(v) => onChange({ textShadow: v })} />
      </Row>
      {settings.textShadow && (
        <>
          <ColorRow label="Shadow color" value={settings.textShadowColor}
            onChange={(v) => onChange({ textShadowColor: v })} />
          <SliderRow label="Blur radius" value={settings.textShadowBlur} min={0} max={32} step={1}
            format={(v) => `${v}px`} onChange={(v) => onChange({ textShadowBlur: v })} />
        </>
      )}

      {/* ── Layout & Display ── */}
      <p className="sp-section-title">Stage &amp; Optics</p>
      <Row
        label="Responsive stage scaling"
        hint="Dynamically enlarges text on wide screens while keeping >= 3 vertical lines, and scales cleanly down in compact panes."
      >
        <Toggle checked={settings.responsiveScale} onChange={(v) => onChange({ responsiveScale: v })} />
      </Row>
      <Row label="Column width" hint="Constrains reading width on wide screens. 0 = full width.">
        <CustomSelect
          ariaLabel="Column width"
          value={
            [0, 480, 640, 800, 1024].includes(settings.maxContentWidth)
              ? String(settings.maxContentWidth)
              : 'custom'
          }
          options={[
            { value: '0', label: 'Full width' },
            { value: '480', label: 'Narrow (480px)' },
            { value: '640', label: 'Medium (640px)' },
            { value: '800', label: 'Wide (800px)' },
            { value: '1024', label: 'Stage (1024px)' },
            ...([0, 480, 640, 800, 1024].includes(settings.maxContentWidth)
              ? []
              : [{ value: 'custom', label: `Custom (${settings.maxContentWidth}px)` }])
          ]}
          onChange={(v) => onChange({ maxContentWidth: v === 'custom' ? 720 : Number(v) })}
        />
      </Row>
      {settings.maxContentWidth > 0 && (
        <SliderRow label="Custom width" value={settings.maxContentWidth} min={320} max={1400} step={20}
          format={(v) => `${v}px`} onChange={(v) => onChange({ maxContentWidth: v })} />
      )}
      <Row label="Show scrollbar">
        <Toggle checked={settings.showScrollbar} onChange={(v) => onChange({ showScrollbar: v })} />
      </Row>
      <Row label="Mirror horizontally" hint="Flips text left-to-right for glass beam-splitter teleprompters.">
        <Toggle checked={settings.mirrorX} onChange={(v) => onChange({ mirrorX: v })} />
      </Row>
      <Row label="Mirror vertically" hint="Flips text top-to-bottom for inverted teleprompter rigs.">
        <Toggle checked={settings.mirrorY} onChange={(v) => onChange({ mirrorY: v })} />
      </Row>

      {/* ── UI Chrome ── */}
      <p className="sp-section-title">UI Chrome</p>
      <ColorRow label="Accent color" value={settings.uiAccentColor}
        onChange={(v) => onChange({ uiAccentColor: v })} />
      <ColorRow label="Chrome surface" value={settings.uiSurfaceColor}
        onChange={(v) => onChange({ uiSurfaceColor: v })} />
      <Row label="Show chrome borders">
        <Toggle checked={settings.showChromeBorder} onChange={(v) => onChange({ showChromeBorder: v })} />
      </Row>
      <Row label="Transition speed">
        <CustomSelect
          ariaLabel="Transition speed"
          value={settings.uiTransitionSpeed}
          options={[
            { value: 'none', label: 'None (instant)' },
            { value: 'fast', label: 'Fast (60ms)' },
            { value: 'normal', label: 'Normal (120ms)' },
            { value: 'slow', label: 'Slow (250ms)' }
          ]}
          onChange={(v) => onChange({ uiTransitionSpeed: v as Settings['uiTransitionSpeed'] })}
        />
      </Row>

      <div className="sp-divider" />
      <button
        type="button"
        className="sp-btn"
        style={{ width: '100%' }}
        onClick={() => {
          onChange({
            theme: DEFAULT_SETTINGS.theme,
            fontFamily: DEFAULT_SETTINGS.fontFamily,
            fontSize: DEFAULT_SETTINGS.fontSize,
            fontWeight: DEFAULT_SETTINGS.fontWeight,
            lineHeight: DEFAULT_SETTINGS.lineHeight,
            letterSpacing: DEFAULT_SETTINGS.letterSpacing,
            padding: DEFAULT_SETTINGS.padding,
            textAlign: DEFAULT_SETTINGS.textAlign,
            textColor: DEFAULT_SETTINGS.textColor,
            bgColor: DEFAULT_SETTINGS.bgColor,
            textShadow: DEFAULT_SETTINGS.textShadow,
            textShadowColor: DEFAULT_SETTINGS.textShadowColor,
            textShadowBlur: DEFAULT_SETTINGS.textShadowBlur,
            maxContentWidth: DEFAULT_SETTINGS.maxContentWidth,
            mirrorX: DEFAULT_SETTINGS.mirrorX,
            mirrorY: DEFAULT_SETTINGS.mirrorY,
            readingGuide: DEFAULT_SETTINGS.readingGuide,
            responsiveScale: DEFAULT_SETTINGS.responsiveScale,
            smartReflow: DEFAULT_SETTINGS.smartReflow,
            edgeFade: DEFAULT_SETTINGS.edgeFade,
            uiAccentColor: DEFAULT_SETTINGS.uiAccentColor,
            uiSurfaceColor: DEFAULT_SETTINGS.uiSurfaceColor,
            showChromeBorder: DEFAULT_SETTINGS.showChromeBorder,
            showScrollbar: DEFAULT_SETTINGS.showScrollbar,
            uiTransitionSpeed: DEFAULT_SETTINGS.uiTransitionSpeed,
            opacity: DEFAULT_SETTINGS.opacity,
            pageMode: DEFAULT_SETTINGS.pageMode,
            readingMode: DEFAULT_SETTINGS.readingMode,
            rsvpWpm: DEFAULT_SETTINGS.rsvpWpm,
            rsvpOrpColor: DEFAULT_SETTINGS.rsvpOrpColor,
            bionicStrength: DEFAULT_SETTINGS.bionicStrength,
            autoScrollSpeed: DEFAULT_SETTINGS.autoScrollSpeed,
            autoScrollOnStream: DEFAULT_SETTINGS.autoScrollOnStream,
            pauseScrollOnHover: DEFAULT_SETTINGS.pauseScrollOnHover,
            autoScrollLoop: DEFAULT_SETTINGS.autoScrollLoop,
            cursorHideOnPlay: DEFAULT_SETTINGS.cursorHideOnPlay
          })
          window.api.windowApply({
            opacity: DEFAULT_SETTINGS.opacity
          })
          showToast('Appearance & reading settings reset to defaults.')
        }}
      >
        Reset look &amp; reading to defaults
      </button>
    </>
  )

  const renderReading = (): ReactElement => (
    <>
      <p className="sp-section-title">Reading Mode</p>
      <Row label="Mode">
        <CustomSelect
          ariaLabel="Reading mode"
          value={settings.readingMode}
          options={[
            { value: 'flow', label: 'Flow (continuous)' },
            { value: 'rsvp', label: 'RSVP (speed reader)' },
            { value: 'bionic', label: 'Bionic (prefix bold)' }
          ]}
          onChange={(v) => onChange({ readingMode: v as Settings['readingMode'] })}
        />
      </Row>
      <Row label="Page-by-page view" hint="One sentence per screen. Use ← → to navigate.">
        <Toggle checked={settings.pageMode} onChange={(v) => onChange({ pageMode: v })} />
      </Row>
      <Row label="Reading guide band" hint="Highlights your camera-aligned eye-line across the stage in Flow and Bionic modes.">
        <Toggle checked={settings.readingGuide} onChange={(v) => onChange({ readingGuide: v })} />
      </Row>
      <Row label="Peripheral edge fade" hint="Softens overflowing top/bottom boundaries to reduce visual crowding.">
        <Toggle checked={settings.edgeFade} onChange={(v) => onChange({ edgeFade: v })} />
      </Row>
      <Row label="Smart PDF / copy reflow" hint="Unwraps broken mid-clause line breaks while preserving headings, bullets, and Key: Value rows.">
        <Toggle checked={settings.smartReflow} onChange={(v) => onChange({ smartReflow: v })} />
      </Row>

      <p className="sp-section-title">RSVP</p>
      <SliderRow label="RSVP speed" value={settings.rsvpWpm} min={150} max={1000} step={25}
        format={(v) => `${v} WPM`} onChange={(v) => onChange({ rsvpWpm: v })} />
      <ColorRow label="Focal letter (ORP)" value={settings.rsvpOrpColor}
        onChange={(v) => onChange({ rsvpOrpColor: v })} />

      <p className="sp-section-title">Bionic</p>
      <SliderRow label="Bionic strength" value={settings.bionicStrength} min={0.2} max={0.7} step={0.05}
        format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => onChange({ bionicStrength: v })} />

      <p className="sp-section-title">Teleprompter Scroll</p>
      <SliderRow label="Scroll speed" value={settings.autoScrollSpeed} min={10} max={400} step={10}
        format={(v) => `${v} px/s`} onChange={(v) => onChange({ autoScrollSpeed: v })} />
      <Row
        label="Auto-scroll on LLM stream"
        hint="Automatically starts scrolling the moment an AI answer starts streaming."
      >
        <Toggle
          checked={settings.autoScrollOnStream}
          onChange={(v) => onChange({ autoScrollOnStream: v })}
        />
      </Row>
      <Row label="Pause scroll on hover" hint="Temporarily pauses scrolling while your pointer rests over the script.">
        <Toggle checked={settings.pauseScrollOnHover} onChange={(v) => onChange({ pauseScrollOnHover: v })} />
      </Row>
      <Row label="Loop at end" hint="Continuously restarts from the top after reaching the end.">
        <Toggle checked={settings.autoScrollLoop} onChange={(v) => onChange({ autoScrollLoop: v })} />
      </Row>
      <Row label="Hide cursor while playing" hint="Hides mouse cursor over the stage during playback and streaming.">
        <Toggle checked={settings.cursorHideOnPlay} onChange={(v) => onChange({ cursorHideOnPlay: v })} />
      </Row>

      <p className="sp-section-title">Startup, Tabs &amp; Clipboard</p>
      <Row label="Open last pasted item on startup" hint="Checked: reopens your last script when OnAir opens. Unchecked: starts with a new tab.">
        <Toggle checked={settings.openLastSessionOnStartup} onChange={(v) => onChange({ openLastSessionOnStartup: v })} />
      </Row>
      <Row label="Open imports in new tab" hint="When off, pasted or opened files replace the active tab.">
        <Toggle checked={settings.openInNewTab} onChange={(v) => onChange({ openInNewTab: v })} />
      </Row>
      <Row label="Monitor clipboard" hint="Automatically imports text you copy. Avoid when using a password manager.">
        <Toggle checked={settings.clipboardWatch} onChange={(v) => onChange({ clipboardWatch: v })} />
      </Row>
      {settings.clipboardWatch && (
        <Row label="Save watched to history">
          <Toggle checked={settings.saveWatchedToHistory} onChange={(v) => onChange({ saveWatchedToHistory: v })} />
        </Row>
      )}

      <p className="sp-section-title">History</p>
      <Row label="Keep history for" hint="Sessions older than this are pruned. 0 = keep forever.">
        <CustomSelect
          ariaLabel="Keep history for"
          value={String(settings.sessionPruneAgeDays)}
          options={[
            { value: '0', label: 'Forever' },
            { value: '1', label: '1 day' },
            { value: '3', label: '3 days' },
            { value: '7', label: '7 days' },
            { value: '14', label: '14 days' },
            { value: '30', label: '30 days' },
            { value: '90', label: '90 days' }
          ]}
          onChange={(v) => onChange({ sessionPruneAgeDays: Number(v) })}
        />
      </Row>
    </>
  )

  const renderWindow = (): ReactElement => (
    <>
      <p className="sp-section-title">Screen Capture &amp; Privacy</p>
      <Row
        label="Hide from screen shares &amp; taskbar"
        hint={
          conflicts.includes('toggleWindow')
            ? `${settings.shortcuts.toggleWindow} is in use by another app - relaunch OnAir icon to recover if hidden. ${settings.shortcuts.toggleGhost} toggles Ghost Mode (click-through).`
            : `Excludes OnAir from Zoom/Meet/Teams/Discord, OBS, Snipping Tool, taskbar & locks cursor glyph cleanly. Press ${settings.shortcuts.toggleGhost} for Ghost Mode click-through; use Drag & Drop or Ctrl+Alt+V instead of Open file while sharing.`
        }
      >
        <Toggle
          checked={settings.contentProtection}
          onChange={(v) => {
            onChange({ contentProtection: v })
            window.api.windowApply({ contentProtection: v })
          }}
        />
      </Row>

      <Row
        label="Start hidden at Windows login"
        hint="Launches silently in the background (--hidden) on startup so Ctrl+Alt+R opens OnAir immediately (synced in installed builds)."
      >
        <Toggle
          checked={settings.openAtLogin}
          onChange={(v) => onChange({ openAtLogin: v })}
        />
      </Row>

      <p className="sp-section-title">Window Behavior</p>
      <SliderRow label="Opacity" value={settings.opacity} min={0.3} max={1.0} step={0.05}
        format={(v) => `${Math.round(v * 100)}%`}
        onChange={(v) => { onChange({ opacity: v }); window.api.windowApply({ opacity: v }) }} />

      <Row label="Toolbar visibility">
        <CustomSelect
          ariaLabel="Toolbar visibility"
          value={settings.toolbarMode}
          options={[
            { value: 'hover', label: 'Show on hover' },
            { value: 'always', label: 'Always visible' },
            { value: 'minimal', label: 'Hidden (right-click menu)' }
          ]}
          onChange={(v) => onChange({ toolbarMode: v as Settings['toolbarMode'] })}
        />
      </Row>

      <Row label="Always on top">
        <Toggle checked={settings.alwaysOnTop} onChange={(v) => {
          onChange({ alwaysOnTop: v }); window.api.windowApply({ alwaysOnTop: v || settings.locked })
        }} />
      </Row>

      <Row
        label="Always open at default location &amp; size"
        hint="On every launch, snaps to your saved custom default or top-center at your current window size."
      >
        <Toggle
          checked={settings.alwaysOpenAtTopCenter}
          onChange={(v) => {
            onChange({ alwaysOpenAtTopCenter: v })
            if (v) window.api.windowApply({ snapTopCenter: true })
          }}
        />
      </Row>

      <p className="sp-section-title">Default Location &amp; Size</p>
      <div className="sp-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
          <span className="sp-label" style={{ flex: '1 1 120px', fontSize: 11, color: 'var(--ui-text-muted)' }}>
            {settings.defaultBounds
              ? `Custom: ${settings.defaultBounds.width}×${settings.defaultBounds.height} at (${settings.defaultBounds.x}, ${settings.defaultBounds.y})`
              : 'Top-center, keeps current size'}
          </span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, flexShrink: 0 }}>
            <button
              type="button"
              className="sp-btn accent"
              onClick={() => window.api.windowApply({ captureDefaultBounds: true })}
              data-tooltip="Save current window position and size as default"
            >
              Use Current
            </button>
            <button
              type="button"
              className="sp-btn"
              onClick={() => window.api.windowApply({ snapTopCenter: true })}
              data-tooltip="Snap to top-center (keeps current size unless a custom default is saved)"
            >
              Snap
            </button>
            {settings.defaultBounds && (
              <button
                type="button"
                className="sp-btn"
                onClick={() => onChange({ defaultBounds: null })}
                data-tooltip="Reset to built-in camera top-center default"
              >
                Reset
              </button>
            )}
          </div>
        </div>
        {(() => {
          const bounds = settings.defaultBounds
          if (!bounds) return null
          return (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 }}>
              {(['width', 'height', 'x', 'y'] as const).map((field) => (
                <label key={field} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 10, color: 'var(--ui-text-dim)' }}>
                  <span style={{ textTransform: 'uppercase', width: 10 }}>{field[0]}</span>
                  <input
                    type="number"
                    className="sp-input"
                    autoComplete="off"
                    style={{ width: '100%', minWidth: 0, padding: '2px 5px', fontSize: 10.5 }}
                    value={bounds[field]}
                    min={field === 'width' ? 180 : field === 'height' ? 110 : undefined}
                    onChange={(e) => {
                      const num = Number(e.target.value)
                      if (!Number.isFinite(num)) return
                      const clamped =
                        field === 'width'
                          ? Math.max(180, Math.min(3840, Math.round(num)))
                          : field === 'height'
                            ? Math.max(110, Math.min(2160, Math.round(num)))
                            : Math.round(num)
                      onChange({
                        defaultBounds: { ...bounds, [field]: clamped }
                      })
                    }}
                  />
                </label>
              ))}
            </div>
          )
        })()}
      </div>

      <Row label="Lock on screen" hint="Keeps OnAir pinned on top until closed or toggled with the shortcut, while keeping drag, resize, and drop active.">
        <Toggle checked={settings.locked} onChange={(v) => {
          onChange({ locked: v }); window.api.windowApply({ locked: v, alwaysOnTop: v || settings.alwaysOnTop })
        }} />
      </Row>

      <Row label="Minimize on focus loss" hint="Automatically minimizes (or hides while share-protected) when clicking outside an unlocked window.">
        <Toggle checked={settings.minimizeOnBlur} onChange={(v) => onChange({ minimizeOnBlur: v })} />
      </Row>

      <p className="sp-section-title">Size Presets</p>
      <div className="sp-chip-row">
        {(['Column', 'Compact', 'Wide', 'Stage'] as const).map((p) => (
          <button key={p} type="button" className="sp-chip"
            onClick={() => window.api.windowApply({ sizePreset: p })}>
            {p === 'Column' ? 'Column  360×640'
              : p === 'Compact' ? 'Compact  400×400'
              : p === 'Wide' ? 'Wide  900×360'
              : 'Stage  1280×720'}
          </button>
        ))}
      </div>

      <p className="sp-section-title">Updates</p>
      <div className="sp-row" style={{ marginBottom: 6 }}>
        <span className="sp-label">Current version</span>
        <span className="sp-value">v{updateStatus.currentVersion}</span>
      </div>
      <div className="sp-row" style={{ marginBottom: 8, gap: 6, flexWrap: 'wrap' }}>
        <span className="sp-hint" style={{ margin: 0, flex: '1 1 130px' }}>
          {updateStatus.state === 'checking'
            ? 'Checking GitHub Releases…'
            : updateStatus.state === 'available'
              ? `Update v${updateStatus.version ?? ''} available.`
              : updateStatus.state === 'not-available'
                ? 'You are on the latest version.'
                : updateStatus.state === 'downloading'
                  ? `Downloading update… ${updateStatus.percent ?? 0}%`
                  : updateStatus.state === 'downloaded'
                    ? `v${updateStatus.version ?? ''} ready to install.`
                    : updateStatus.state === 'error'
                      ? updateStatus.error || 'Update check failed.'
                      : 'Check GitHub Releases for updates.'}
        </span>
        <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
          {(updateStatus.state === 'idle' ||
            updateStatus.state === 'not-available' ||
            updateStatus.state === 'error' ||
            updateStatus.state === 'checking') && (
            <button
              type="button"
              className="sp-btn"
              disabled={updateStatus.state === 'checking'}
              onClick={() => void window.api.updateCheck()}
            >
              {updateStatus.state === 'checking' ? 'Checking…' : 'Check for Updates'}
            </button>
          )}
          {updateStatus.state === 'available' && (
            <button
              type="button"
              className="sp-btn accent"
              onClick={() => void window.api.updateDownload()}
            >
              Download Update
            </button>
          )}
          {updateStatus.state === 'downloaded' && (
            <button
              type="button"
              className="sp-btn accent"
              onClick={() => void window.api.updateInstall()}
            >
              Restart &amp; Install
            </button>
          )}
        </div>
      </div>
      {updateStatus.state === 'downloading' && (
        <div
          style={{
            height: 4,
            borderRadius: 2,
            background: 'rgba(255, 255, 255, 0.08)',
            overflow: 'hidden',
            marginBottom: 8
          }}
        >
          <div
            style={{
              height: '100%',
              width: `${updateStatus.percent ?? 0}%`,
              background: 'var(--ui-accent)',
              transition: 'width 120ms ease'
            }}
          />
        </div>
      )}
    </>
  )

  const renderAI = (): ReactElement => (
    <>
      <p className="sp-section-title">AI Provider</p>
      <Row label="Provider">
        <CustomSelect
          ariaLabel="AI Provider"
          value={settings.aiProvider}
          options={[
            { value: 'ollama', label: 'Ollama (Local)' },
            { value: 'openai', label: 'OpenAI' },
            { value: 'anthropic', label: 'Anthropic' },
            { value: 'gemini', label: 'Gemini' },
            { value: 'groq', label: 'Groq' }
          ]}
          onChange={(v) => handleProviderChange(v as AIProviderId)}
        />
      </Row>

      <Row label="Model">
        <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
          <input
            type="text"
            className="sp-input"
            autoComplete="off"
            spellCheck={false}
            value={settings.aiModel}
            onChange={(e) => onChange({ aiModel: e.target.value })}
            placeholder={DEFAULT_MODELS_BY_PROVIDER[settings.aiProvider]}
            style={{ width: 136 }}
          />
          <button
            type="button"
            className="sp-btn"
            onClick={() => void handleFetchModels(false)}
            disabled={loadingModels}
            data-tooltip="Fetch available models from provider"
            aria-label="Fetch available models"
            style={{ padding: '3px 7px' }}
          >
            {loadingModels ? '…' : '↻'}
          </button>
        </div>
      </Row>
      {availableModels.length > 0 && (
        <Row label="Available">
          <CustomSelect
            ariaLabel="Available models"
            value={availableModels.includes(settings.aiModel) ? settings.aiModel : ''}
            placeholder="Select fetched model…"
            options={availableModels.map((m) => ({ value: m, label: m }))}
            onChange={(v) => {
              if (v) onChange({ aiModel: v })
            }}
            style={{ width: 168 }}
          />
        </Row>
      )}

      {settings.aiProvider === 'ollama' ? (
        <Row label="Ollama URL">
          <input
            type="text"
            className="sp-input"
            autoComplete="off"
            spellCheck={false}
            value={settings.ollamaUrl}
            onChange={(e) => onChange({ ollamaUrl: e.target.value })}
            placeholder="http://127.0.0.1:11434"
            style={{ width: 150 }}
          />
        </Row>
      ) : (
        <>
          <p className="sp-section-title">API Key - {settings.aiProvider}</p>
          <div className="sp-row" style={{ marginBottom: 6 }}>
            <span className="sp-label">Status</span>
            <span style={{ fontSize: 10, color: hasKeyMap[settings.aiProvider] ? '#4ade80' : 'var(--ui-text-dim)' }}>
              {hasKeyMap[settings.aiProvider] ? '✓ Saved (encrypted)' : 'Not set'}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 5, marginBottom: 8 }}>
            <input
              type="password"
              className="sp-input"
              autoComplete="new-password"
              spellCheck={false}
              value={apiKeyDraft}
              onChange={(e) => setApiKeyDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void handleSaveApiKey() }}
              placeholder={hasKeyMap[settings.aiProvider] ? 'Enter new key to replace…' : 'Paste API key…'}
              style={{ flex: 1, minWidth: 0 }}
            />
            <button type="button" className="sp-btn accent" onClick={() => void handleSaveApiKey()}
              disabled={!apiKeyDraft.trim()}>Save</button>
            {hasKeyMap[settings.aiProvider] && (
              <button type="button" className="sp-btn danger" onClick={() => void handleClearApiKey()}>Clear</button>
            )}
          </div>
        </>
      )}
    </>
  )

  const renderBridge = (): ReactElement => {
    const isRemote = settings.bridgeMode === 'remote'
    const remoteState = bridgeStatus.remoteState ?? 'stopped'
    const remoteSenders = bridgeStatus.remoteSendersConnected ?? 0

    const stateClass = isRemote
      ? remoteState === 'connected'
        ? 'ok'
        : remoteState === 'error'
          ? 'err'
          : 'off'
      : bridgeStatus.state === 'listening'
        ? 'ok'
        : bridgeStatus.state === 'error'
          ? 'err'
          : 'off'

    const stateLabel = isRemote
      ? remoteState === 'connected'
        ? `Connected${remoteSenders > 0 ? ` · ${remoteSenders} sender${remoteSenders === 1 ? '' : 's'}` : ' · waiting for sender'}`
        : remoteState === 'connecting'
          ? 'Connecting to relay…'
          : remoteState === 'reconnecting'
            ? 'Reconnecting…'
            : remoteState === 'error'
              ? bridgeStatus.remoteError || 'Error'
              : 'Stopped'
      : bridgeStatus.state === 'listening'
        ? `Listening :${bridgeStatus.port}${bridgeStatus.connectedClients > 0 ? ` · ${bridgeStatus.connectedClients} active` : ''}`
        : bridgeStatus.state === 'error'
          ? bridgeStatus.error || 'Error'
          : 'Stopped'

    return (
      <>
        <p className="sp-section-title">Status</p>
        <div className="sp-row" style={{ marginBottom: 10 }}>
          <span className={`sp-status-badge ${stateClass}`}>
            <span style={{ width: 6, height: 6, borderRadius: '50%',
              background: stateClass === 'ok' ? '#4ade80' : stateClass === 'err' ? '#f87171' : '#52525b',
              flexShrink: 0 }} />
            {stateLabel}
          </span>
        </div>

        <p className="sp-section-title">Configuration</p>
        <Row label="Bridge Mode">
          <CustomSelect
            ariaLabel="Bridge mode"
            value={settings.bridgeMode}
            options={[
              { value: 'local', label: 'Local (127.0.0.1)' },
              { value: 'remote', label: 'Remote Room (E2EE)' }
            ]}
            onChange={(v) => onChange({ bridgeMode: v as BridgeMode })}
          />
        </Row>

        {!isRemote ? (
          <>
            <Row label="Port (127.0.0.1)">
              <input
                type="number" className="sp-input" min={1024} max={65535}
                autoComplete="off"
                value={portDraft}
                onChange={(e) => setPortDraft(e.target.value)}
                onBlur={commitBridgePort}
                onKeyDown={(e) => { if (e.key === 'Enter') { commitBridgePort(); (e.target as HTMLInputElement).blur() } }}
                style={{ width: 88 }}
              />
            </Row>

            <Row label="Chrome Extension ID">
              <input
                type="text" className="sp-input"
                autoComplete="off"
                spellCheck={false}
                value={settings.bridgeExtensionId}
                placeholder="Extension ID"
                onChange={(e) => onChange({ bridgeExtensionId: e.target.value.trim() })}
                style={{ width: 140 }}
              />
            </Row>
          </>
        ) : (
          <Row label="Relay Worker URL">
            <input
              type="text" className="sp-input"
              autoComplete="off"
              spellCheck={false}
              value={relayUrlDraft}
              placeholder="https://onair-relay.<you>.workers.dev"
              onChange={(e) => setRelayUrlDraft(e.target.value)}
              onBlur={commitRelayUrl}
              onKeyDown={(e) => { if (e.key === 'Enter') { commitRelayUrl(); (e.target as HTMLInputElement).blur() } }}
              style={{ width: 185, fontFamily: 'var(--ui-font-mono)', fontSize: 10 }}
            />
          </Row>
        )}

        <Row
          label="Start fresh (new answers only)"
          hint="On: starts empty when opening OnAir or toggling mirroring, streaming only answers sent afterward. Off: immediately syncs the latest existing reply."
        >
          <Toggle
            checked={settings.bridgeStreamOnlyNew}
            onChange={(v) => onChange({ bridgeStreamOnlyNew: v })}
          />
        </Row>

        {!isRemote ? (
          <>
            <p className="sp-section-title">Pairing Token</p>
            <input
              type="text" className="sp-input" readOnly
              autoComplete="off"
              spellCheck={false}
              value={settings.bridgeToken}
              aria-label="Pairing token"
              onFocus={(e) => e.target.select()}
              style={{ width: '100%', fontFamily: 'var(--ui-font-mono)', fontSize: 10, marginBottom: 6 }}
            />
            <div style={{ display: 'flex', gap: 5, marginBottom: 8 }}>
              <button type="button" className="sp-btn" style={{ flex: 1 }}
                onClick={async () => {
                  try { await navigator.clipboard.writeText(settings.bridgeToken); showToast('Token copied.') }
                  catch { showToast('Select token text to copy.') }
                }}>Copy token</button>
              <button type="button" className="sp-btn" style={{ flex: 1 }}
                onClick={async () => { await window.api.bridgeTokenRegenerate(); showToast('Token regenerated.') }}>
                Regenerate</button>
            </div>
            <p className="sp-hint">
              Listens on 127.0.0.1 only. Each mirrored answer opens a new tab in OnAir; connections require matching Extension ID + token.
            </p>
          </>
        ) : (
          <>
            <p className="sp-section-title">Remote Room (E2EE)</p>
            <input
              type="text" className="sp-input" readOnly
              autoComplete="off"
              spellCheck={false}
              value={settings.remoteRoomId || 'No room generated yet'}
              aria-label="Remote room ID"
              style={{ width: '100%', fontFamily: 'var(--ui-font-mono)', fontSize: 10, marginBottom: 6 }}
            />
            <div style={{ display: 'flex', gap: 5, marginBottom: 6 }}>
              <button type="button" className="sp-btn" style={{ flex: 1 }}
                onClick={async () => {
                  try {
                    await window.api.bridgeRemoteGenerate()
                    showToast('New Remote Room generated.')
                  } catch (err: unknown) {
                    showToast(err instanceof Error && err.message ? err.message : 'Failed to generate room.')
                  }
                }}>Generate New Room</button>
              <button type="button" className="sp-btn" style={{ flex: 1 }}
                disabled={!settings.remoteRoomId}
                onClick={async () => {
                  const ok = await window.api.bridgeRemoteCopy()
                  showToast(ok ? 'Pairing code copied to clipboard.' : 'Generate a room first.')
                }}>Copy Pairing Code</button>
            </div>
            <button type="button" className="sp-btn" style={{ width: '100%', marginBottom: 8 }}
              disabled={!settings.remoteRoomId}
              onClick={async () => {
                await window.api.bridgeRemoteClear()
                showToast('Remote Room cleared.')
              }}>Clear Room</button>
            <p className="sp-hint">
              End-to-end encrypted (AES-256-GCM). Only the public Room ID is stored in settings; the pairing secret stays encrypted in Windows DPAPI and is never sent to Cloudflare.
            </p>
          </>
        )}
      </>
    )
  }

  const renderAudio = (): ReactElement => {
    const selectedTier: VoiceModelTier = settings.voiceModelTier ?? 'standard'
    const selectedTierStatus = asrStatus?.tiers?.[selectedTier]
    const selectedTierInstalled = Boolean(selectedTierStatus?.installed ?? asrStatus?.installed)
    const downloading = Boolean(
      asrStatus?.downloading ||
        asrProgress?.state === 'downloading' ||
        asrProgress?.state === 'verifying'
    )
    const downloadingTier: VoiceModelTier | null =
      asrProgress?.tier ?? asrStatus?.downloadingTier ?? (downloading ? selectedTier : null)
    const micPct = Math.min(100, Math.round(selfTestLevels.mic * 400))
    const loopPct = Math.min(100, Math.round(selfTestLevels.loopback * 400))
    const benchmark = settings.voiceHighAccuracyBenchmark ?? null
    const studioBenchmark = settings.voiceStudioBenchmark ?? null

    return (
      <>
        <p className="sp-section-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span>Voice-Sync Teleprompter</span>
          <span
            style={{
              fontSize: 9,
              fontWeight: 600,
              padding: '1px 5px',
              borderRadius: 4,
              background: 'var(--ui-accent-dim)',
              color: 'var(--ui-accent)',
              letterSpacing: '0.04em',
              textTransform: 'uppercase'
            }}
          >
            Beta
          </span>
        </p>
        <Row
          label="Voice-Sync scrolling"
          hint="Runs fully on your device - no audio leaves your computer. Accuracy varies with microphone quality and background noise."
        >
          <Toggle
            id="sp-voice-sync"
            checked={settings.voiceSyncEnabled}
            onChange={(v) => {
              if (v && !selectedTierInstalled) {
                const label =
                  selectedTier === 'studio'
                    ? 'Studio (Nemotron 0.6B)'
                    : selectedTier === 'high-accuracy'
                      ? 'High-Accuracy Voice Model'
                      : 'Standard (Beta) model'
                showToast(`Download ${label} below first.`)
                return
              }
              if (v && selectedTier === 'studio' && !studioBenchmark?.passed) {
                showToast('Run the Studio Call-Load capability check below first.')
                return
              }
              onChange({ voiceSyncEnabled: v })
            }}
          />
        </Row>

        {settings.voiceSyncEnabled && (
          <div
            style={{
              marginBottom: 8,
              padding: '6px 8px',
              borderRadius: 6,
              background: 'var(--ui-surface)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8
            }}
          >
            <span
              className="sp-label"
              style={{
                fontSize: 11,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}
            >
              Last heard: {voiceLastHeard ? `"${voiceLastHeard}"` : 'Listening…'}
            </span>
            <span
              className="sp-value"
              style={{
                fontSize: 10,
                flexShrink: 0,
                color:
                  voiceSyncState === 'listening'
                    ? 'var(--ui-ok, #22c55e)'
                    : 'var(--ui-text-dim)'
              }}
            >
              {voiceSyncState === 'gated'
                ? 'Gate: BLOCKED'
                : voiceSyncState === 'listening'
                  ? 'Gate: OPEN'
                  : 'Starting…'}
            </span>
          </div>
        )}

        <Row
          label="Acoustic mode"
          hint="Earphones: zero speaker bleed. Open Speakers: suppresses caller/TTS loopback."
        >
          <CustomSelect
            value={settings.voiceAcousticMode}
            options={[
              { value: 'auto', label: 'Auto' },
              { value: 'earphones', label: 'Earphones' },
              { value: 'speakers', label: 'Open Speakers' }
            ]}
            onChange={(v) => onChange({ voiceAcousticMode: v as VoiceAcousticMode })}
            ariaLabel="Acoustic mode"
          />
        </Row>

        <SliderRow
          label="Bleed gate ratio"
          value={settings.voiceBleedRatio}
          min={1.0}
          max={3.0}
          step={0.05}
          format={(v) => `${v.toFixed(2)}×`}
          onChange={(v) => onChange({ voiceBleedRatio: v })}
        />

        <div className="sp-divider" />
        <p className="sp-section-title">Experimental</p>
        <Row
          label="NLMS bleed suppressor"
          hint="Adaptive loopback subtraction for open speakers. Off by default; may distort speech if clocks drift."
        >
          <Toggle
            id="sp-voice-nlms"
            checked={settings.voiceNlmsEnabled}
            onChange={(v) => onChange({ voiceNlmsEnabled: v })}
          />
        </Row>

        <Row
          label="Browser mic noise suppression & AGC (turn off for studio/USB mics)"
          hint="Enabled by default for built-in laptop mics. Turn off for studio or USB microphones if you want raw audio before Silero VAD."
        >
          <Toggle
            id="sp-voice-browser-dsp"
            checked={settings.voiceBrowserDspEnabled}
            onChange={(v) => onChange({ voiceBrowserDspEnabled: v })}
          />
        </Row>

        <div className="sp-divider" />
        <p className="sp-section-title">Audio Channels</p>

        <Row label="Physical Mic (Ch B)">
          <CustomSelect
            value={settings.voiceMicDeviceId}
            options={[
              { value: '', label: 'System Default' },
              ...audioDevices.inputs.map((d, i) => ({
                value: d.deviceId,
                label: d.label || `Microphone ${i + 1}`
              }))
            ]}
            onChange={(v) => onChange({ voiceMicDeviceId: v })}
            ariaLabel="Physical microphone"
          />
        </Row>

        <Row label="Loopback / Output">
          <CustomSelect
            value={settings.voiceLoopbackDeviceId}
            options={[
              { value: 'wasapi-loopback', label: 'System Loopback (WASAPI)' },
              { value: '', label: 'System Default' },
              ...audioDevices.outputs.map((d, i) => ({
                value: d.deviceId,
                label: d.label || `Output ${i + 1}`
              }))
            ]}
            onChange={(v) => onChange({ voiceLoopbackDeviceId: v })}
            ariaLabel="Loopback output device"
          />
        </Row>

        <button
          type="button"
          className="sp-btn"
          style={{ width: '100%', marginBottom: 10 }}
          onClick={() => void refreshAudioDevices()}
        >
          Refresh Audio Devices
        </button>

        <div className="sp-divider" />
        <p className="sp-section-title">Voice Model</p>
        <p className="sp-hint" style={{ marginBottom: 8 }}>
          Runs fully on your device. No audio leaves your computer. Shared speech detector: Silero VAD v5 (14.0 MB).
        </p>

        {VOICE_MODEL_TIERS.map((info) => {
          const tierStatus = asrStatus?.tiers?.[info.tier]
          const isSelected = selectedTier === info.tier
          const isInstalled = Boolean(tierStatus?.installed)
          const isTierDownloading = downloading && downloadingTier === info.tier
          const needsVad = !asrStatus?.vadInstalled
          const needsRuntime = info.tier === 'studio' && !asrStatus?.runtimeInstalled
          const downloadMb = (
            (info.downloadBytes +
              (needsRuntime ? STUDIO_RUNTIME_DOWNLOAD_BYTES : 0) +
              (needsVad ? SHARED_VAD_DOWNLOAD_BYTES : 0)) /
            (1024 * 1024)
          ).toFixed(1)
          const installedSizeMb = tierStatus?.totalBytes
            ? (tierStatus.totalBytes / (1024 * 1024)).toFixed(1)
            : (info.downloadBytes / (1024 * 1024)).toFixed(1)
          const studioBlockedByGate = info.tier === 'studio' && !studioBenchmark?.passed

          return (
            <div
              key={info.tier}
              style={{
                marginBottom: 8,
                padding: '8px 10px',
                borderRadius: 8,
                border: `1px solid ${isSelected ? 'var(--ui-accent)' : 'var(--ui-border)'}`,
                background: isSelected ? 'var(--ui-accent-dim)' : 'var(--ui-surface)'
              }}
            >
              <div className="sp-row" style={{ marginBottom: 3 }}>
                <span className="sp-label" style={{ fontSize: 12, fontWeight: 600 }}>
                  {info.label}
                </span>
                <span className="sp-value" style={{ fontSize: 10 }}>
                  {isInstalled
                    ? isSelected
                      ? `Active · ${installedSizeMb} MB`
                      : `Installed · ${installedSizeMb} MB`
                    : `${downloadMb} MB download`}
                </span>
              </div>

              <p className="sp-hint" style={{ marginBottom: 4 }}>
                {info.description}
              </p>
              <p className="sp-hint" style={{ marginBottom: 6, opacity: 0.85 }}>
                {info.attribution}
              </p>

              {isTierDownloading && (
                <div style={{ marginBottom: 8 }}>
                  <div
                    style={{
                      height: 6,
                      borderRadius: 3,
                      background: 'var(--ui-bg)',
                      overflow: 'hidden',
                      marginBottom: 4
                    }}
                  >
                    <div
                      style={{
                        width: `${Math.max(0, Math.min(100, asrProgress?.percent ?? 0))}%`,
                        height: '100%',
                        background: 'var(--ui-accent)',
                        transition: 'width 0.15s ease'
                      }}
                    />
                  </div>
                  <p className="sp-hint" style={{ margin: 0 }}>
                    {asrProgress?.file ? `${asrProgress.file} · ` : ''}
                    {asrProgress?.percent ?? 0}%
                  </p>
                </div>
              )}

              {asrProgress?.state === 'error' &&
                asrProgress.error &&
                (!asrProgress.tier || asrProgress.tier === info.tier) && (
                  <p
                    className="sp-conflict"
                    style={{
                      marginBottom: 6,
                      textAlign: 'left',
                      overflowWrap: 'anywhere',
                      wordBreak: 'break-all'
                    }}
                  >
                    {asrProgress.error}
                  </p>
                )}

              <div style={{ display: 'flex', gap: 6 }}>
                {isTierDownloading ? (
                  <button
                    type="button"
                    className="sp-btn danger"
                    style={{ flex: 1 }}
                    onClick={() => void window.api.asrDownloadCancel()}
                  >
                    Cancel Download
                  </button>
                ) : !isInstalled ? (
                  <button
                    type="button"
                    className="sp-btn accent"
                    style={{ flex: 1 }}
                    disabled={downloading || (info.tier === 'studio' && studioPrecheckRunning)}
                    onClick={async () => {
                      if (info.tier === 'studio') {
                        setStudioPrecheckRunning(true)
                        setStudioPrecheckResult(null)
                        try {
                          const pre = await window.api.asrStudioPrecheck()
                          if (!mountedRef.current) return
                          setStudioPrecheckResult(pre)
                          const refreshed = await window.api.asrStatusGet('studio')
                          if (mountedRef.current) setAsrStatus(refreshed)
                          if (!pre.ok) {
                            showToast(pre.reason || 'PC did not pass Studio pre-check.')
                            return
                          }
                        } finally {
                          if (mountedRef.current) setStudioPrecheckRunning(false)
                        }
                        benchmarkRanForDownloadRef.current.studio = false
                      } else if (info.tier === 'high-accuracy') {
                        benchmarkRanForDownloadRef.current['high-accuracy'] = false
                      }
                      const st = await window.api.asrDownloadStart(info.tier)
                      setAsrStatus(st)
                    }}
                  >
                    {info.tier === 'studio' && studioPrecheckRunning
                      ? 'Checking PC & runtime…'
                      : `Download (${downloadMb} MB)`}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`sp-btn${isSelected || studioBlockedByGate ? '' : ' accent'}`}
                      style={{ flex: 1 }}
                      disabled={isSelected || studioBlockedByGate || runningBenchmarkTier !== null}
                      onClick={() => {
                        onChange({ voiceModelTier: info.tier })
                        showToast(`Switched Voice Model to ${info.label}`)
                      }}
                    >
                      {isSelected
                        ? 'Selected'
                        : studioBlockedByGate
                          ? 'Run Check Below'
                          : 'Use This Model'}
                    </button>
                    <button
                      type="button"
                      className="sp-btn"
                      disabled={downloading || runningBenchmarkTier !== null}
                      onClick={async () => {
                        const fallbackCandidates: VoiceModelTier[] = ['high-accuracy', 'standard', 'studio']
                        const fallbackTier = fallbackCandidates.find(
                          (t) =>
                            t !== info.tier &&
                            Boolean(asrStatus?.tiers?.[t]?.installed) &&
                            (t !== 'studio' || Boolean(studioBenchmark?.passed))
                        )
                        const patch: Partial<Settings> = {}
                        if (info.tier === 'high-accuracy') {
                          patch.voiceHighAccuracyBenchmark = null
                        } else if (info.tier === 'studio') {
                          patch.voiceStudioBenchmark = null
                          setStudioPrecheckResult(null)
                        }
                        if (isSelected) {
                          if (fallbackTier) {
                            patch.voiceModelTier = fallbackTier
                          } else if (settings.voiceSyncEnabled) {
                            patch.voiceSyncEnabled = false
                            patch.voiceModelTier = 'standard'
                          } else {
                            patch.voiceModelTier = 'standard'
                          }
                        }
                        if (Object.keys(patch).length > 0) {
                          onChange(patch)
                        }
                        const st = await window.api.asrDeleteCache(info.tier)
                        setAsrStatus(st)
                        setAsrProgress(null)
                        showToast(`${info.label} deleted.`)
                      }}
                    >
                      Delete
                    </button>
                  </>
                )}
              </div>

              {info.tier === 'studio' && !isInstalled && studioPrecheckResult && !studioPrecheckResult.ok && (
                <p
                  className="sp-conflict"
                  style={{
                    marginTop: 6,
                    marginBottom: 0,
                    textAlign: 'left',
                    overflowWrap: 'anywhere',
                    wordBreak: 'break-word'
                  }}
                >
                  {studioPrecheckResult.reason}
                </p>
              )}

              {info.tier === 'high-accuracy' && isInstalled && !isTierDownloading && (
                <div style={{ marginTop: 8 }}>
                  <button
                    type="button"
                    className="sp-btn"
                    style={{ width: '100%' }}
                    disabled={runningBenchmarkTier !== null || settings.voiceSyncEnabled}
                    onClick={() => void runHardwareBenchmark('high-accuracy', false)}
                  >
                    {runningBenchmarkTier === 'high-accuracy'
                      ? 'Testing speed on this PC…'
                      : 'Test speed on this PC'}
                  </button>
                  {settings.voiceSyncEnabled && (
                    <p className="sp-hint" style={{ marginTop: 4, marginBottom: 0 }}>
                      Pause Voice-Sync to run speed test
                    </p>
                  )}
                  {benchmarkError?.tier === 'high-accuracy' && (
                    <p
                      className="sp-conflict"
                      style={{
                        marginTop: 4,
                        marginBottom: 0,
                        textAlign: 'left',
                        overflowWrap: 'anywhere',
                        wordBreak: 'break-all'
                      }}
                    >
                      {benchmarkError.message}
                    </p>
                  )}
                  {benchmark && benchmark.passed && (
                    <p
                      className="sp-hint"
                      style={{ marginTop: 4, marginBottom: 0, color: 'var(--ui-ok, #22c55e)' }}
                    >
                      Speed test passed · RTF {benchmark.rtf.toFixed(2)} · P95{' '}
                      {benchmark.p95ChunkMs.toFixed(0)} ms
                    </p>
                  )}
                  {benchmark && !benchmark.passed && (
                    <div
                      style={{
                        marginTop: 6,
                        padding: '6px 8px',
                        borderRadius: 6,
                        border: '1px solid #f59e0b',
                        background: 'rgba(245, 158, 11, 0.12)'
                      }}
                    >
                      <p className="sp-hint" style={{ margin: '0 0 6px 0', color: '#fbbf24' }}>
                        This PC ran the High-Accuracy Voice Model slower than real-time target (RTF{' '}
                        {benchmark.rtf.toFixed(2)}, P95 {benchmark.p95ChunkMs.toFixed(0)} ms). Live
                        highlighting may lag.
                      </p>
                      <button
                        type="button"
                        className="sp-btn"
                        style={{ width: '100%' }}
                        onClick={() => {
                          onChange({ voiceModelTier: 'standard' })
                          showToast('Switched to Standard (Beta)')
                        }}
                      >
                        Switch to Standard
                      </button>
                    </div>
                  )}
                </div>
              )}

              {info.tier === 'studio' && isInstalled && !isTierDownloading && (
                <div style={{ marginTop: 8 }}>
                  <p className="sp-hint" style={{ marginBottom: 4 }}>
                    Tip: Run while on a live video call for the most realistic check.
                  </p>
                  <button
                    type="button"
                    className="sp-btn"
                    style={{ width: '100%' }}
                    disabled={runningBenchmarkTier !== null || settings.voiceSyncEnabled}
                    onClick={() => void runHardwareBenchmark('studio', false)}
                  >
                    {runningBenchmarkTier === 'studio'
                      ? 'Running Call-Load check…'
                      : 'Run Call-Load Capability Check'}
                  </button>
                  {settings.voiceSyncEnabled && (
                    <p className="sp-hint" style={{ marginTop: 4, marginBottom: 0 }}>
                      Pause Voice-Sync to run capability check
                    </p>
                  )}
                  {benchmarkError?.tier === 'studio' && (
                    <p
                      className="sp-conflict"
                      style={{
                        marginTop: 4,
                        marginBottom: 0,
                        textAlign: 'left',
                        overflowWrap: 'anywhere',
                        wordBreak: 'break-all'
                      }}
                    >
                      {benchmarkError.message}
                    </p>
                  )}
                  {studioBenchmark && studioBenchmark.passed && (
                    <p
                      className="sp-hint"
                      style={{ marginTop: 4, marginBottom: 0, color: 'var(--ui-ok, #22c55e)' }}
                    >
                      Call-Load check passed · RTF {studioBenchmark.rtf.toFixed(2)} · P95{' '}
                      {studioBenchmark.p95ChunkMs.toFixed(0)} ms
                      {studioBenchmark.freeMemMb !== undefined
                        ? ` · ${(studioBenchmark.freeMemMb / 1024).toFixed(1)} GB free`
                        : ''}
                    </p>
                  )}
                  {studioBenchmark && !studioBenchmark.passed && (
                    <div
                      style={{
                        marginTop: 6,
                        padding: '6px 8px',
                        borderRadius: 6,
                        border: '1px solid #f59e0b',
                        background: 'rgba(245, 158, 11, 0.12)'
                      }}
                    >
                      <p className="sp-hint" style={{ margin: '0 0 6px 0', color: '#fbbf24' }}>
                        Studio exceeded safe call-load limits (RTF {studioBenchmark.rtf.toFixed(2)}{' '}
                        ≤ 0.65, P95 {studioBenchmark.p95ChunkMs.toFixed(0)} ms ≤ 420 ms
                        {studioBenchmark.freeMemMb !== undefined
                          ? `, free ${(studioBenchmark.freeMemMb / 1024).toFixed(1)} GB ≥ 1.8 GB`
                          : ''}
                        ). Use High-Accuracy or Standard for smooth tracking.
                      </p>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="sp-btn"
                          style={{ flex: 1 }}
                          onClick={() => {
                            const hasHigh = Boolean(asrStatus?.tiers?.['high-accuracy']?.installed)
                            const nextTier: VoiceModelTier = hasHigh ? 'high-accuracy' : 'standard'
                            onChange({ voiceModelTier: nextTier })
                            showToast(`Switched to ${hasHigh ? 'High-Accuracy' : 'Standard (Beta)'}`)
                          }}
                        >
                          Switch Tier
                        </button>
                        <button
                          type="button"
                          className="sp-btn danger"
                          style={{ flex: 1 }}
                          onClick={async () => {
                            if (settings.voiceModelTier === 'studio') {
                              const hasHigh = Boolean(asrStatus?.tiers?.['high-accuracy']?.installed)
                              onChange({
                                voiceModelTier: hasHigh ? 'high-accuracy' : 'standard',
                                voiceStudioBenchmark: null
                              })
                            } else {
                              onChange({ voiceStudioBenchmark: null })
                            }
                            const st = await window.api.asrDeleteCache('studio')
                            setAsrStatus(st)
                            setAsrProgress(null)
                            showToast('Studio cache removed.')
                          }}
                        >
                          Remove Studio Cache
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}

        {asrStatus?.hasLegacyCache && !asrStatus?.tiers?.standard?.installed && !downloading && (
          <div style={{ marginBottom: 10 }}>
            <p className="sp-hint" style={{ marginBottom: 6, color: 'var(--ui-accent)' }}>
              Older model cache detected ({asrStatus.legacyVersions?.join(', ')}).
            </p>
            <button
              type="button"
              className="sp-btn"
              style={{ width: '100%' }}
              onClick={async () => {
                const st = await window.api.asrDeleteCache('standard')
                setAsrStatus(st)
                showToast('Older model cache cleaned.')
              }}
            >
              Clean Old Cache
            </button>
          </div>
        )}

        <div className="sp-divider" />
        <p className="sp-section-title">10-Second Isolation Self-Test</p>

        <button
          type="button"
          className={`sp-btn${selfTestRunning ? ' danger' : ''}`}
          style={{ width: '100%', marginBottom: settings.voiceSyncEnabled && !selfTestRunning ? 4 : 8 }}
          disabled={settings.voiceSyncEnabled && !selfTestRunning}
          onClick={() => {
            if (selfTestRunning) stopSelfTest()
            else void startSelfTest()
          }}
        >
          {selfTestRunning ? 'Stop Self-Test' : 'Start 10s Dual-Channel Self-Test'}
        </button>
        {settings.voiceSyncEnabled && !selfTestRunning && (
          <div className="sp-hint" style={{ marginBottom: 8 }}>
            Pause Voice-Sync to run self-test
          </div>
        )}

        <div style={{ marginBottom: 6 }}>
          <div className="sp-row" style={{ marginBottom: 3 }}>
            <span className="sp-label" style={{ fontSize: 11 }}>
              Channel B (Your Mic)
            </span>
            <span
              className="sp-value"
              style={{
                fontSize: 10,
                color: selfTestLevels.gateOpen ? 'var(--ui-ok, #22c55e)' : 'var(--ui-text-dim)'
              }}
            >
              {selfTestLevels.gateOpen ? 'Gate: OPEN' : 'Gate: BLOCKED'}
            </span>
          </div>
          <div
            style={{
              height: 6,
              borderRadius: 3,
              background: 'var(--ui-surface)',
              overflow: 'hidden'
            }}
          >
            <div
              style={{
                width: `${micPct}%`,
                height: '100%',
                background: selfTestLevels.gateOpen ? 'var(--ui-ok, #22c55e)' : 'var(--ui-text-dim)',
                transition: 'width 0.06s linear'
              }}
            />
          </div>
        </div>

        <div style={{ marginBottom: 8 }}>
          <div className="sp-row" style={{ marginBottom: 3 }}>
            <span className="sp-label" style={{ fontSize: 11 }}>
              Channel A (Loopback)
            </span>
            <span className="sp-value" style={{ fontSize: 10 }}>
              {selfTestLevels.loopbackActive ? 'Active' : 'Inactive'}
            </span>
          </div>
          <div
            style={{
              height: 6,
              borderRadius: 3,
              background: 'var(--ui-surface)',
              overflow: 'hidden'
            }}
          >
            <div
              style={{
                width: `${loopPct}%`,
                height: '100%',
                background: 'var(--ui-accent)',
                transition: 'width 0.06s linear'
              }}
            />
          </div>
        </div>

        <div className="sp-hint" style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <span>
            • <strong>AI Isolation Check:</strong> Talk while system audio is silent - Channel A stays flat{' '}
            {selfTestLevels.maxMic > 0.003
              ? selfTestLevels.maxLoop < 0.012
                ? '(PASS)'
                : '(Loopback active)'
              : ''}
          </span>
          <span>
            • <strong>Speaker Bleed Gate Check (Open Speakers):</strong> Play system audio while silent - Channel A spikes and Gate switches to BLOCKED{' '}
            {selfTestLevels.maxLoop >= 0.012
              ? selfTestLevels.blockedObserved
                ? '(PASS)'
                : '(Waiting for Gate: BLOCKED)'
              : ''}
          </span>
        </div>
      </>
    )
  }

  const renderShortcuts = (): ReactElement => (
    <>
      <p className="sp-section-title">Global Shortcuts</p>
      {(Object.keys(SHORTCUT_LABELS) as ShortcutId[]).map((id) => {
        const hasConflict = conflicts.includes(id)
        const isRecording = recordingId === id
        return (
          <div key={id} style={{ marginBottom: 8 }}>
            <div className="sp-row">
              <span className="sp-label" style={{ fontSize: 11 }}>{SHORTCUT_LABELS[id]}</span>
              <button
                type="button"
                className={`sp-shortcut-btn${isRecording ? ' recording' : ''}`}
                onClick={() => setRecordingId(isRecording ? null : id)}
                onBlur={() => { if (isRecording) setRecordingId(null) }}
                onKeyDown={(e) => { if (isRecording) handleShortcutKeyDown(id, e) }}
              >
                {isRecording ? 'Press keys…' : settings.shortcuts[id]}
              </button>
            </div>
            {hasConflict && <p className="sp-conflict">⚠ In use by another app</p>}
          </div>
        )
      })}
    </>
  )

  const renderHistory = (): ReactElement => (
    <>
      <p className="sp-section-title">Saved Texts (last 20)</p>
      {sessions.length === 0 && (
        <p style={{ color: 'var(--ui-text-dim)', fontSize: 11, fontFamily: 'var(--ui-font)' }}>No saved texts yet.</p>
      )}
      {sessions.map((s) => (
        <div key={s.id} className="sp-history-item">
          <button
            type="button"
            className="sp-history-title"
            onClick={() => void handleSessionClick(s.id)}
          >
            {s.title}
          </button>
          <span className="sp-history-date">{new Date(s.updatedAt).toLocaleDateString()}</span>
          <button
            type="button"
            className="sp-history-del"
            aria-label="Delete"
            onClick={async () => {
              await window.api.sessionDelete(s.id)
              setSessions((prev) => prev.filter((item) => item.id !== s.id))
              onDeleteSession(s.id)
            }}
          >
            ×
          </button>
        </div>
      ))}

      {sessions.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div className="sp-divider" />
          {!confirmClear ? (
            <button type="button" className="sp-btn danger" style={{ width: '100%', marginTop: 8 }}
              onClick={() => setConfirmClear(true)}>
              Clear all history
            </button>
          ) : (
            <>
              <p style={{ fontFamily: 'var(--ui-font)', fontSize: 11, color: 'var(--ui-text-muted)', marginBottom: 8 }}>
                Delete all saved texts?
              </p>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" className="sp-btn danger" style={{ flex: 1 }}
                  onClick={async () => {
                    await window.api.sessionsClear()
                    setSessions([])
                    setConfirmClear(false)
                    onClearSessions()
                  }}>Delete All</button>
                <button type="button" className="sp-btn" style={{ flex: 1 }}
                  onClick={() => setConfirmClear(false)}>Cancel</button>
              </div>
            </>
          )}
        </div>
      )}
    </>
  )

  const TAB_CONTENT: Record<TabId, () => ReactElement> = {
    appearance: renderAppearance,
    reading: renderReading,
    window: renderWindow,
    ai: renderAI,
    audio: renderAudio,
    bridge: renderBridge,
    shortcuts: renderShortcuts,
    history: renderHistory
  }

  return (
    <div
      className="settings-overlay"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="settings-panel" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <span style={{ fontFamily: 'var(--ui-font)', fontWeight: 600, fontSize: 12, color: 'var(--ui-text)' }}>
            Settings
          </span>
          <button
            type="button"
            className="sp-close-btn"
            aria-label="Close settings"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        {/* Tab nav */}
        <div
          className="sp-nav"
          onWheel={(e) => {
            if (e.deltaY !== 0) {
              e.currentTarget.scrollLeft += e.deltaY
            }
          }}
        >
          {TABS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className={`sp-nav-btn${tab === id ? ' active' : ''}`}
              onClick={(e) => {
                setTab(id)
                e.currentTarget.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' })
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Tab content */}
        {TAB_CONTENT[tab]()}
      </div>
    </div>
  )
}
