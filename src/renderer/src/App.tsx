import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import type {
  Settings,
  Session,
  ContentIncomingPayload,
  ShortcutId,
  WindowApplyPayload,
  MetricsMarkPayload,
  BridgeStatus,
  AIProviderId,
  AITransformKind,
  ReadingMode,
  AIStreamStartPayload,
  AIStreamChunkPayload,
  AIStreamDonePayload,
  AIStreamErrorPayload,
  ResizeEdge,
  ContextEditAction,
  UpdateStatus
} from '../../shared/types'
import { DEFAULT_SETTINGS } from '../../shared/types'
import { applySettingsToDOM } from './lib/themes'
import { setScrollMetricsEnabled, isMetricsTrackingEnabled } from './lib/autoscroll'
import { splitSentences, clampSentenceIndex } from './lib/sentences'
import Reader from './components/Reader'
import Toolbar, { type VoiceSyncUiState } from './components/Toolbar'
import SettingsPanel from './components/SettingsPanel'
import PromptBar from './components/PromptBar'
import ContextMenu, { type ContextMenuState } from './components/ContextMenu'
import { VoiceSyncSession } from './audio/voice-sync-session'
import { computeVoiceScriptUpdate } from './lib/voice-aligner'
import {
  IconChevronLeft,
  IconChevronRight,
  IconClipboard,
  IconClose,
  IconDragCorner,
  IconEdit,
  IconEye,
  IconFolder,
  IconLock,
  IconMaximize,
  IconMic,
  IconMode,
  IconPause,
  IconPlay,
  IconSettings,
  IconSparkles,
  IconTopCenter
} from './components/Icons'

declare global {
  interface Window {
    api: {
      settingsGet: () => Promise<Settings>
      settingsSet: (patch: Partial<Settings>) => Promise<void>
      sessionsList: () => Promise<Session[]>
      sessionLoad: (id: string) => Promise<Session | null>
      sessionSave: (session: Session) => Promise<void>
      sessionDelete: (id: string) => Promise<void>
      sessionsClear: () => Promise<void>
      fileOpenDialog: () => Promise<string | null>
      fileImport: (filePath: string) => Promise<string>
      clipboardImport: () => Promise<void>
      shortcutsConflicts: () => Promise<ShortcutId[]>
      windowApply: (payload: WindowApplyPayload) => Promise<void>
      windowDragStart: () => void
      windowDragMove: () => void
      windowDragEnd: () => void
      windowResizeStart: (edge: ResizeEdge) => void
      windowResizeMove: () => void
      windowResizeEnd: () => void
      windowSetIgnoreMouse: (ignore: boolean) => void
      contextEditAction: (action: ContextEditAction) => void
      appQuit: () => void
      bridgeStatusGet: () => Promise<BridgeStatus>
      bridgeTokenRegenerate: () => Promise<string>
      bridgeRemoteGenerate: () => Promise<{ remoteRoomId: string }>
      bridgeRemoteCopy: () => Promise<boolean>
      bridgeRemoteClear: () => Promise<void>
      secretsSetKey: (provider: AIProviderId, apiKey: string) => Promise<void>
      secretsHasKey: (provider: AIProviderId) => Promise<boolean>
      secretsDeleteKey: (provider: AIProviderId) => Promise<void>
      aiStreamStart: (payload: AIStreamStartPayload) => Promise<void>
      aiStreamAbort: (streamId?: string) => Promise<boolean>
      aiListModels: (provider: AIProviderId, ollamaUrl?: string) => Promise<string[]>
      updateStatusGet: () => Promise<UpdateStatus>
      updateCheck: () => Promise<UpdateStatus>
      updateDownload: () => Promise<UpdateStatus>
      updateInstall: () => Promise<void>
      voiceLoopbackArm: (armed: boolean) => Promise<boolean>
      asrStatusGet: (
        tier?: import('../../shared/types').VoiceModelTier
      ) => Promise<import('../../shared/types').AsrCacheStatus>
      asrDownloadStart: (
        tier?: import('../../shared/types').VoiceModelTier
      ) => Promise<import('../../shared/types').AsrCacheStatus>
      asrDownloadCancel: () => Promise<boolean>
      asrDeleteCache: (
        tier?: import('../../shared/types').VoiceModelTier
      ) => Promise<import('../../shared/types').AsrCacheStatus>
      asrLoadAssets: (
        tier?: import('../../shared/types').VoiceModelTier
      ) => Promise<import('../../shared/types').AsrLoadAssetsResult>
      asrStudioPrecheck: () => Promise<import('../../shared/types').StudioPrecheckResult>
      asrStudioBenchmark: () => Promise<import('../../shared/types').AsrTierBenchmarkResult>
      asrStudioBenchmarkCancel: () => Promise<boolean>
      studioSessionStart: () => Promise<import('../../shared/types').StudioSessionStartResult>
      studioSessionStop: () => Promise<void>
      metricsEnabled: () => Promise<boolean>
      metricsMark: (payload: MetricsMarkPayload) => void
      onContentIncoming: (cb: (payload: ContentIncomingPayload) => void) => () => void
      onCommand: (cb: (cmd: ShortcutId) => void) => () => void
      onToast: (cb: (msg: string) => void) => () => void
      onSettingsUpdated: (cb: (settings: Settings) => void) => () => void
      onBridgeStatusUpdated: (cb: (status: BridgeStatus) => void) => () => void
      onAiStreamChunk: (cb: (payload: AIStreamChunkPayload) => void) => () => void
      onAiStreamDone: (cb: (payload: AIStreamDonePayload) => void) => () => void
      onAiStreamError: (cb: (payload: AIStreamErrorPayload) => void) => () => void
      onMaximizeChanged: (cb: (maximized: boolean) => void) => () => void
      onGhostModeChanged: (cb: (ghost: boolean) => void) => () => void
      onUpdateStatusUpdated: (cb: (status: UpdateStatus) => void) => () => void
      onAsrDownloadProgress: (
        cb: (progress: import('../../shared/types').AsrDownloadProgress) => void
      ) => () => void
      onStudioOverload: (
        cb: (payload: import('../../shared/types').StudioOverloadPayload) => void
      ) => () => void
      getPathForFile: (file: File) => string
    }
  }
}

function makeTitle(text: string): string {
  const cleaned = text.replace(/[\r\n]+/g, ' ').trim()
  if (!cleaned) return 'Untitled'
  return cleaned.slice(0, 40)
}

function newUuid(): string {
  return crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

function normalizeDropText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replaceAll('\0', '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export default function App(): ReactElement {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS)
  const [tabs, setTabs] = useState<Session[]>([])
  const [activeTabId, setActiveTabId] = useState<string | null>(null)
  const [previousSessionId, setPreviousSessionId] = useState<string | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [showPromptBar, setShowPromptBar] = useState(false)
  const [isAiStreaming, setIsAiStreaming] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const [showToolbar, setShowToolbar] = useState(false)
  const [windowHeight, setWindowHeight] = useState(window.innerHeight)
  const [shellSize, setShellSize] = useState({
    width: Math.max(120, window.innerWidth - 44),
    height: Math.max(80, window.innerHeight - 44)
  })
  const [isEditing, setIsEditing] = useState(false)
  const [streamingSessionIds, setStreamingSessionIds] = useState<string[]>([])
  const [isDraggingOver, setIsDraggingOver] = useState(false)
  const [isMaximized, setIsMaximized] = useState(false)
  const [isGhostMode, setIsGhostMode] = useState(false)
  const [isReaderScrolling, setIsReaderScrolling] = useState(false)
  const [voiceAnchorWordIndex, setVoiceAnchorWordIndex] = useState(0)
  const voiceScrollDriverRef = useRef<((targetWordIndex: number | null) => void) | null>(null)
  const [voiceSyncState, setVoiceSyncState] = useState<VoiceSyncUiState>('idle')
  const [voiceLastHeard, setVoiceLastHeard] = useState('')
  const [dockScrollEdges, setDockScrollEdges] = useState({ up: false, down: false })
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [domTooltip, setDomTooltip] = useState<{
    text: string
    left: number
    top: number
    below: boolean
  } | null>(null)
  const [commandEvent, setCommandEvent] = useState<{ cmd: ShortcutId; seq: number } | null>(null)
  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatus>({
    state: 'stopped',
    port: DEFAULT_SETTINGS.bridgePort,
    error: null,
    connectedClients: 0,
    pairedExtensionId: ''
  })
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sentenceSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const bridgeSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const editSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingEditSessionRef = useRef<Session | null>(null)
  const editSnapshotRef = useRef<{ id: string; text: string; title: string } | null>(null)
  const userEditedTabIdsRef = useRef<Set<string>>(new Set())
  const pendingBridgeChunksRef = useRef<Map<string, ContentIncomingPayload>>(new Map())
  const bridgeChunkRafRef = useRef<number | null>(null)
  const pendingAiChunkRef = useRef<AIStreamChunkPayload | null>(null)
  const aiChunkRafRef = useRef<number | null>(null)
  const modeSwitchStartRef = useRef<number | null>(null)
  const extDockInnerRef = useRef<HTMLDivElement>(null)
  const syncDockScrollEdges = useCallback(() => {
    const el = extDockInnerRef.current
    if (!el) return
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    const up = maxScroll > 2 && el.scrollTop > 2
    const down = maxScroll > 2 && el.scrollTop < maxScroll - 2
    setDockScrollEdges((prev) => (prev.up === up && prev.down === down ? prev : { up, down }))
  }, [])
  const activeAiStreamRef = useRef<{
    streamId: string
    sessionId: string
    prePromptSessionId: string | null
  } | null>(null)
  const tabsRef = useRef<Session[]>([])
  const activeTabIdRef = useRef<string | null>(null)
  const streamingIdsRef = useRef<string[]>([])
  const openInNewTabRef = useRef(settings.openInNewTab)
  const saveWatchedRef = useRef(settings.saveWatchedToHistory)
  const pageModeRef = useRef(settings.pageMode)
  const appShellRef = useRef<HTMLDivElement | null>(null)
  const tabBarRef = useRef<HTMLDivElement | null>(null)
  const hoverLeaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const settingsRef = useRef<Settings>(settings)
  settingsRef.current = settings
  const previousSessionIdRef = useRef<string | null>(previousSessionId)
  previousSessionIdRef.current = previousSessionId
  const showSettingsRef = useRef<boolean>(showSettings)
  showSettingsRef.current = showSettings
  const voiceLastHeardRef = useRef<string>('')
  const voiceSyncSessionRef = useRef<VoiceSyncSession | null>(null)
  const prevTextForVoiceRef = useRef<string>('')
  const prevTabIdForVoiceRef = useRef<string | null>(null)
  const textRef = useRef<string>('')
  const isCurrentStreamingRef = useRef<boolean>(false)
  const cmdSeq = useRef(0)
  const draggingWinRef = useRef(false)
  const resizingEdgeRef = useRef<ResizeEdge | null>(null)
  const ignoreMouseRef = useRef(false)
  const tooltipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tooltipTargetRef = useRef<HTMLElement | null>(null)

  const hideDomTooltip = useCallback((): void => {
    if (tooltipTimerRef.current !== null) {
      clearTimeout(tooltipTimerRef.current)
      tooltipTimerRef.current = null
    }
    tooltipTargetRef.current = null
    setDomTooltip(null)
  }, [])

  useEffect(() => {
    const onMouseOver = (e: MouseEvent): void => {
      const target = (e.target as HTMLElement | null)?.closest('[data-tooltip]') as HTMLElement | null
      if (!target) {
        if (tooltipTargetRef.current) hideDomTooltip()
        return
      }
      if (target === tooltipTargetRef.current) return
      const tip = target.getAttribute('data-tooltip')
      if (!tip) return
      hideDomTooltip()
      tooltipTargetRef.current = target
      tooltipTimerRef.current = setTimeout(() => {
        const shell = appShellRef.current
        if (!shell || !target.isConnected) return
        const shellRect = shell.getBoundingClientRect()
        if (shellRect.height < 110) return
        const rect = target.getBoundingClientRect()
        const left = Math.max(
          shellRect.left + 6,
          Math.min(rect.left + rect.width / 2, shellRect.right - 6)
        )
        const preferBelow = rect.top - shellRect.top < 36
        const top = preferBelow ? rect.bottom + 6 : rect.top - 6
        setDomTooltip({
          text: tip,
          left,
          top: Math.max(shellRect.top + 4, Math.min(top, shellRect.bottom - 24)),
          below: preferBelow
        })
      }, 320)
    }
    const onClear = (): void => hideDomTooltip()
    document.addEventListener('mouseover', onMouseOver, true)
    document.addEventListener('pointerdown', onClear, true)
    window.addEventListener('blur', onClear)
    return () => {
      hideDomTooltip()
      document.removeEventListener('mouseover', onMouseOver, true)
      document.removeEventListener('pointerdown', onClear, true)
      window.removeEventListener('blur', onClear)
    }
  }, [hideDomTooltip])

  const openContextMenu = useCallback(
    (e: React.MouseEvent): void => {
      e.preventDefault()
      e.stopPropagation()
      hideDomTooltip()
      const shell = appShellRef.current
      if (!shell) return
      const rect = shell.getBoundingClientRect()
      const rawTarget = e.target as HTMLElement | null
      const editableEl = rawTarget?.closest('input, textarea, [contenteditable="true"]') as
        | HTMLInputElement
        | HTMLTextAreaElement
        | HTMLElement
        | null
      const isEditable = Boolean(editableEl)
      let hasSelection = false
      if (editableEl && (editableEl.tagName === 'INPUT' || editableEl.tagName === 'TEXTAREA')) {
        const inp = editableEl as HTMLInputElement | HTMLTextAreaElement
        hasSelection = (inp.selectionStart ?? 0) !== (inp.selectionEnd ?? 0)
      } else {
        hasSelection = (window.getSelection()?.toString().trim().length ?? 0) > 0
      }
      setContextMenu({
        x: Math.max(4, e.clientX - rect.left),
        y: Math.max(4, e.clientY - rect.top),
        isEditable,
        hasSelection
      })
    },
    [hideDomTooltip]
  )

  const setIgnoreMouse = useCallback((ignore: boolean): void => {
    if (ignoreMouseRef.current === ignore) return
    ignoreMouseRef.current = ignore
    window.api?.windowSetIgnoreMouse(ignore)
  }, [])

  const enterChromeHover = useCallback((): void => {
    if (hoverLeaveTimerRef.current !== null) {
      clearTimeout(hoverLeaveTimerRef.current)
      hoverLeaveTimerRef.current = null
    }
    setShowToolbar(true)
  }, [])

  const scheduleLeaveChromeHover = useCallback((): void => {
    if (hoverLeaveTimerRef.current !== null) {
      clearTimeout(hoverLeaveTimerRef.current)
    }
    hoverLeaveTimerRef.current = setTimeout(() => {
      hoverLeaveTimerRef.current = null
      setShowToolbar(false)
    }, 160)
  }, [])

  useEffect(() => {
    return () => {
      if (hoverLeaveTimerRef.current !== null) {
        clearTimeout(hoverLeaveTimerRef.current)
      }
    }
  }, [])

  tabsRef.current = tabs
  activeTabIdRef.current = activeTabId
  streamingIdsRef.current = streamingSessionIds
  openInNewTabRef.current = settings.openInNewTab
  saveWatchedRef.current = settings.saveWatchedToHistory
  pageModeRef.current = settings.pageMode

  const currentSession = tabs.find((t) => t.id === activeTabId) ?? null
  const currentTabIndex = tabs.findIndex((t) => t.id === activeTabId)
  const text = currentSession?.text ?? ''
  textRef.current = text

  const flushPendingEditSave = useCallback((): void => {
    if (editSaveTimer.current) {
      clearTimeout(editSaveTimer.current)
      editSaveTimer.current = null
    }
    const pending = pendingEditSessionRef.current
    if (pending) {
      pendingEditSessionRef.current = null
      if (pending.source !== 'clipboard-watch' || saveWatchedRef.current) {
        void window.api?.sessionSave(pending)
      }
    }
  }, [])

  useEffect(() => {
    const activeEl = tabBarRef.current?.querySelector('.tab-item.active') as HTMLElement | null
    activeEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTabId, tabs.length])

  useEffect(() => {
    if (showSettings) {
      setVoiceLastHeard(voiceLastHeardRef.current)
    }
  }, [showSettings])

  useEffect(() => {
    return () => {
      flushPendingEditSave()
      if (toastTimer.current) {
        clearTimeout(toastTimer.current)
        toastTimer.current = null
      }
      if (sentenceSaveTimer.current) {
        clearTimeout(sentenceSaveTimer.current)
        sentenceSaveTimer.current = null
      }
      if (bridgeSaveTimer.current) {
        clearTimeout(bridgeSaveTimer.current)
        bridgeSaveTimer.current = null
      }
    }
  }, [flushPendingEditSave])

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    const duration = /error|failed|401|403|404|429|timed out|decommissioned|not found/i.test(msg)
      ? 4500
      : 2000
    toastTimer.current = setTimeout(() => setToast(null), duration)
  }, [])

  // Load initial settings, metrics flag, and newest session as first tab
  useEffect(() => {
    if (!window.api) return
    let cancelled = false

      ; (async () => {
        const [metricsOn, loadedSettings, list, initialBridgeStatus] = await Promise.all([
          window.api.metricsEnabled(),
          window.api.settingsGet(),
          window.api.sessionsList(),
          window.api.bridgeStatusGet()
        ])
        if (cancelled) return

        setScrollMetricsEnabled(metricsOn)
        setSettings(loadedSettings)
        setBridgeStatus(initialBridgeStatus)
        applySettingsToDOM(loadedSettings)

        if (loadedSettings.openLastSessionOnStartup && list.length > 0) {
          const newest = list[0]
          setTabs([newest])
          setActiveTabId(newest.id)
        } else {
          const blank: Session = {
            id: newUuid(),
            title: 'New tab',
            source: 'typed',
            text: '',
            sentenceIndex: 0,
            createdAt: Date.now(),
            updatedAt: Date.now()
          }
          setTabs([blank])
          setActiveTabId(blank.id)
        }
      })()

    return () => {
      cancelled = true
    }
  }, [])

  // Window & inner shell resize observer for smooth compact/desktop chrome transitions
  useEffect(() => {
    const handleResize = (): void => setWindowHeight(window.innerHeight)
    window.addEventListener('resize', handleResize)

    const shellEl = appShellRef.current
    if (!shellEl || typeof ResizeObserver === 'undefined') {
      return () => window.removeEventListener('resize', handleResize)
    }
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (!rect) return
      const w = Math.round(rect.width)
      const h = Math.round(rect.height)
      setShellSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
    })
    ro.observe(shellEl)

    return () => {
      window.removeEventListener('resize', handleResize)
      ro.disconnect()
    }
  }, [])

  // Handle incoming content: update active/matching bridge session in place or open new tab via §7.4
  const handleNewContent = useCallback(
    (payload: ContentIncomingPayload) => {
      const receiveTime = performance.timeOrigin + performance.now()
      const currentActiveId = activeTabIdRef.current
      const existingBridgeSession = payload.bridgeId
        ? tabsRef.current.find((t) => t.bridgeMessageId === payload.bridgeId)
        : undefined

      if (existingBridgeSession && payload.bridgeId) {
        const isAlreadySettled = !streamingIdsRef.current.includes(existingBridgeSession.id)
        if (
          userEditedTabIdsRef.current.has(existingBridgeSession.id) &&
          isAlreadySettled &&
          payload.final !== false
        ) {
          return
        }
        const clampedIndex = pageModeRef.current
          ? clampSentenceIndex(
              existingBridgeSession.sentenceIndex,
              splitSentences(payload.text).length
            )
          : existingBridgeSession.sentenceIndex
        const updatedSession: Session = {
          ...existingBridgeSession,
          title: payload.fileName ? payload.fileName.slice(0, 40) : makeTitle(payload.text),
          text: payload.text,
          sentenceIndex: clampedIndex,
          updatedAt: Date.now()
        }
        const nextTabs = tabsRef.current.map((t) => (t.id === updatedSession.id ? updatedSession : t))
        tabsRef.current = nextTabs
        setTabs(nextTabs)
        if (updatedSession.id === currentActiveId) {
          setIsEditing(false)
        }

        if (payload.final === false) {
          setStreamingSessionIds((prev) =>
            prev.includes(updatedSession.id) ? prev : [...prev, updatedSession.id]
          )
          if (bridgeSaveTimer.current) clearTimeout(bridgeSaveTimer.current)
          bridgeSaveTimer.current = setTimeout(() => {
            window.api.sessionSave(updatedSession)
          }, 500)
        } else {
          setStreamingSessionIds((prev) => prev.filter((id) => id !== updatedSession.id))
          if (bridgeSaveTimer.current) {
            clearTimeout(bridgeSaveTimer.current)
            bridgeSaveTimer.current = null
          }
          window.api.sessionSave(updatedSession)
        }
      } else {
        flushPendingEditSave()
        editSnapshotRef.current = null
        const newSession: Session = {
          id: newUuid(),
          title: payload.fileName ? payload.fileName.slice(0, 40) : makeTitle(payload.text),
          source: payload.source,
          fileName: payload.fileName,
          bridgeMessageId: payload.bridgeId,
          text: payload.text,
          sentenceIndex: 0,
          createdAt: Date.now(),
          updatedAt: Date.now()
        }

        const current = tabsRef.current.find((t) => t.id === currentActiveId)

        // Reuse only a blank unused placeholder tab (e.g. startup "New tab"), or non-bridge
        // imports when openInNewTab is disabled. Every new answer opens its own active tab.
        const currentIsEmptyBlank = Boolean(
          current &&
          current.text.trim() === '' &&
          current.source !== 'bridge' &&
          !streamingIdsRef.current.includes(current.id)
        )

        const shouldReplaceCurrentTab = Boolean(
          current &&
          (currentIsEmptyBlank || (payload.source !== 'bridge' && !openInNewTabRef.current))
        )

        const finalSession =
          shouldReplaceCurrentTab && current
            ? { ...newSession, id: current.id }
            : newSession

        const nextTabs =
          shouldReplaceCurrentTab && current
            ? tabsRef.current.map((t) => (t.id === current.id ? finalSession : t))
            : [...tabsRef.current, finalSession]

        userEditedTabIdsRef.current.delete(finalSession.id)
        tabsRef.current = nextTabs
        setTabs(nextTabs)
        if (currentActiveId && finalSession.id !== currentActiveId) {
          setPreviousSessionId(currentActiveId)
        }
        activeTabIdRef.current = finalSession.id
        setActiveTabId(finalSession.id)
        setIsEditing(false)

        // Watcher imports kept in memory only unless saveWatchedToHistory is true
        if (payload.source !== 'clipboard-watch' || saveWatchedRef.current) {
          window.api.sessionSave(finalSession)
        }
        if (payload.final === false) {
          setStreamingSessionIds((prev) =>
            prev.includes(finalSession.id) ? prev : [...prev, finalSession.id]
          )
        } else {
          setStreamingSessionIds((prev) => prev.filter((id) => id !== finalSession.id))
        }
      }

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const paintedTime = performance.timeOrigin + performance.now()
          window.api.metricsMark({
            metric: 'content-display',
            phase: 'duration',
            timeMs: paintedTime - receiveTime
          })
          if (payload.source === 'clipboard-hotkey') {
            window.api.metricsMark({
              metric: 'clipboard-transfer',
              phase: 'end',
              timeMs: paintedTime
            })
          } else if (payload.source === 'bridge' && payload.bridgeSentAt !== undefined) {
            window.api.metricsMark({
              metric: 'bridge-transfer',
              phase: 'duration',
              timeMs: paintedTime - payload.bridgeSentAt
            })
          }
        })
      })
    },
    [flushPendingEditSave]
  )

  const switchToTab = useCallback(
    (targetId: string) => {
      flushPendingEditSave()
      editSnapshotRef.current = null
      setIsEditing(false)
      if (!targetId || targetId === activeTabIdRef.current) return
      if (activeTabIdRef.current) {
        setPreviousSessionId(activeTabIdRef.current)
      }
      activeTabIdRef.current = targetId
      setActiveTabId(targetId)
    },
    [flushPendingEditSave]
  )

  const stepAnswer = useCallback(
    (delta: -1 | 1): void => {
      const list = tabsRef.current
      if (list.length <= 1) return
      const idx = list.findIndex((t) => t.id === activeTabIdRef.current)
      if (idx < 0) return
      const next = list[idx + delta]
      if (!next) return
      switchToTab(next.id)
    },
    [switchToTab]
  )

  const openSessionInTabs = useCallback(
    (session: Session) => {
      flushPendingEditSave()
      editSnapshotRef.current = null
      const currentActive = activeTabIdRef.current
      if (currentActive && currentActive !== session.id) {
        setPreviousSessionId(currentActive)
      }
      setTabs((prev) => {
        const exists = prev.some((t) => t.id === session.id)
        const nextTabs = exists ? prev.map((t) => (t.id === session.id ? session : t)) : [...prev, session]
        tabsRef.current = nextTabs
        return nextTabs
      })
      activeTabIdRef.current = session.id
      setActiveTabId(session.id)
      setIsEditing(false)
    },
    [flushPendingEditSave]
  )

  const handleBack = useCallback(async (): Promise<void> => {
    const prevId = previousSessionIdRef.current
    if (!prevId) {
      showToast('No previous text.')
      return
    }
    const existingTab = tabsRef.current.find((t) => t.id === prevId)
    if (existingTab) {
      openSessionInTabs(existingTab)
      return
    }
    const session = await window.api.sessionLoad(prevId)
    if (!session) {
      showToast('No previous text.')
      return
    }
    openSessionInTabs(session)
  }, [openSessionInTabs, showToast])

  const handleSettingsChange = useCallback(async (patch: Partial<Settings>): Promise<void> => {
    setSettings((prev) => {
      if (patch.readingMode !== undefined && patch.readingMode !== prev.readingMode) {
        modeSwitchStartRef.current = performance.timeOrigin + performance.now()
      }
      const updated: Settings = {
        ...prev,
        ...patch,
        shortcuts: patch.shortcuts ? { ...prev.shortcuts, ...patch.shortcuts } : prev.shortcuts
      }
      applySettingsToDOM(updated)
      return updated
    })
    await window.api.settingsSet(patch)
  }, [])

  useEffect(() => {
    const startMs = modeSwitchStartRef.current
    if (startMs === null) return
    modeSwitchStartRef.current = null
    if (!isMetricsTrackingEnabled() || !window.api) return
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const paintedAt = performance.timeOrigin + performance.now()
        window.api.metricsMark({
          metric: 'mode-switch',
          phase: 'duration',
          timeMs: Math.max(0, paintedAt - startMs)
        })
      })
    })
  }, [settings.readingMode])

  const handleToggleLock = useCallback(() => {
    handleSettingsChange({ locked: !settings.locked })
  }, [settings.locked, handleSettingsChange])

  const toggleVoiceSync = useCallback(async (): Promise<void> => {
    if (settings.voiceSyncEnabled) {
      await handleSettingsChange({ voiceSyncEnabled: false })
      showToast('Voice-Sync off')
      return
    }
    try {
      const status = await window.api.asrStatusGet(settings.voiceModelTier)
      if (!status.installed) {
        const label =
          settings.voiceModelTier === 'studio'
            ? 'Studio (Nemotron)'
            : settings.voiceModelTier === 'high-accuracy'
              ? 'High-Accuracy Voice Model'
              : 'Standard (Beta) model'
        showToast(`Download ${label} in Settings → Audio`)
        return
      }
      if (settings.voiceModelTier === 'studio' && !settings.voiceStudioBenchmark?.passed) {
        showToast('Run the Studio Call-Load check in Settings → Audio first')
        return
      }
      await handleSettingsChange({ voiceSyncEnabled: true })
      showToast('Voice-Sync on')
    } catch {
      showToast('Failed to check voice model status')
    }
  }, [
    settings.voiceSyncEnabled,
    settings.voiceModelTier,
    settings.voiceStudioBenchmark,
    handleSettingsChange,
    showToast
  ])

  const handleToggleVoiceSyncClick = useCallback((): void => {
    void toggleVoiceSync()
  }, [toggleVoiceSync])

  const handleVoiceReanchor = useCallback((idx: number): void => {
    setVoiceAnchorWordIndex(idx)
    voiceScrollDriverRef.current?.(idx)
    voiceSyncSessionRef.current?.reanchor(idx)
  }, [])

  const voiceStopQueueRef = useRef<Promise<void>>(Promise.resolve())
  const voiceSyncShouldRun =
    settings.voiceSyncEnabled && !settings.pageMode && settings.readingMode !== 'rsvp'

  useEffect(() => {
    if (!voiceSyncShouldRun) {
      const existing = voiceSyncSessionRef.current
      voiceSyncSessionRef.current = null
      if (existing) {
        voiceStopQueueRef.current = voiceStopQueueRef.current.then(() =>
          existing.stop().catch(() => {})
        )
      }
      setVoiceSyncState('idle')
      setVoiceLastHeard('')
      voiceLastHeardRef.current = ''
      voiceScrollDriverRef.current?.(null)
      return
    }

    if (settings.voiceModelTier === 'studio' && !settings.voiceStudioBenchmark?.passed) {
      showToast('Run the Studio Call-Load check in Settings → Audio first')
      void handleSettingsChange({ voiceSyncEnabled: false })
      return
    }

    let cancelled = false
    const session = new VoiceSyncSession()
    voiceSyncSessionRef.current = session
    const bootPlan = computeVoiceScriptUpdate(
      '',
      textRef.current,
      isCurrentStreamingRef.current
    )
    const initialBootText = bootPlan.type === 'set' ? bootPlan.scriptText : ''
    prevTextForVoiceRef.current = bootPlan.nextPrevText
    prevTabIdForVoiceRef.current = activeTabIdRef.current
    setVoiceAnchorWordIndex(0)
    voiceScrollDriverRef.current?.(0)
    setVoiceLastHeard('')
    voiceLastHeardRef.current = ''
    setVoiceSyncState('listening')

    void voiceStopQueueRef.current
      .then(() => {
        if (cancelled) return undefined
        return session.start({
          scriptText: initialBootText,
          micDeviceId: settings.voiceMicDeviceId || undefined,
          acousticMode: settings.voiceAcousticMode,
          bleedRatio: settings.voiceBleedRatio,
          nlmsEnabled: settings.voiceNlmsEnabled,
          browserDspEnabled: settings.voiceBrowserDspEnabled,
          modelTier: settings.voiceModelTier,
          onAnchorChange: (idx) => {
            if (!cancelled) {
              setVoiceAnchorWordIndex(idx)
              voiceScrollDriverRef.current?.(idx)
            }
          },
          onScrollTargetChange: (targetWordIdx) => {
            if (!cancelled) {
              voiceScrollDriverRef.current?.(targetWordIdx)
            }
          },
          onPartial: (partialText) => {
            if (cancelled) return
            voiceLastHeardRef.current = partialText
            if (showSettingsRef.current) {
              setVoiceLastHeard(partialText)
            }
          },
          onLevels: (_mic, _loop, gateOpen) => {
            if (cancelled) return
            const next: VoiceSyncUiState = gateOpen ? 'listening' : 'gated'
            setVoiceSyncState((prev) => (prev === next ? prev : next))
          },
          onLoopbackDegraded: (reason) => {
            if (!cancelled) {
              showToast(`Loopback unavailable (${reason}) - earphones mode`)
            }
          },
          onOverload: async (payload) => {
            if (cancelled) return
            try {
              const st = await window.api.asrStatusGet('high-accuracy')
              const hasHigh = Boolean(st?.tiers?.['high-accuracy']?.installed)
              const hasStd = Boolean(st?.tiers?.standard?.installed)
              if (hasHigh || hasStd) {
                const nextTier = hasHigh ? 'high-accuracy' : 'standard'
                const label = hasHigh ? 'High-Accuracy' : 'Standard'
                showToast(
                  `Studio overloaded on this call (RTF ${payload.rollingRtf.toFixed(2)}) - switched to ${label}`
                )
                void handleSettingsChange({ voiceModelTier: nextTier })
              } else {
                showToast(
                  `Studio overloaded on this call (RTF ${payload.rollingRtf.toFixed(2)}) - paused Voice-Sync`
                )
                void handleSettingsChange({ voiceSyncEnabled: false })
              }
            } catch {
              showToast('Studio overloaded on this call - paused Voice-Sync')
              void handleSettingsChange({ voiceSyncEnabled: false })
            }
          },
          onError: (err) => {
            if (cancelled) return
            showToast(`Voice-Sync error: ${err}`)
            void handleSettingsChange({ voiceSyncEnabled: false })
          }
        })
      })
      .then((res) => {
        if (!cancelled && res && textRef.current !== prevTextForVoiceRef.current) {
          const plan = computeVoiceScriptUpdate(
            prevTextForVoiceRef.current,
            textRef.current,
            isCurrentStreamingRef.current
          )
          if (plan.type !== 'noop') {
            prevTextForVoiceRef.current = plan.nextPrevText
            if (plan.type === 'append') {
              session.appendScript(plan.additionalText)
            } else {
              session.setScript(plan.scriptText)
            }
          }
        }
      })
      .catch((err) => {
        if (cancelled) return
        showToast(err instanceof Error ? err.message : 'Voice-Sync failed to start')
        void handleSettingsChange({ voiceSyncEnabled: false })
      })

    return () => {
      cancelled = true
      if (voiceSyncSessionRef.current === session) {
        voiceSyncSessionRef.current = null
      }
      voiceStopQueueRef.current = voiceStopQueueRef.current.then(() =>
        session.stop().catch(() => {})
      )
    }
  }, [
    voiceSyncShouldRun,
    settings.voiceMicDeviceId,
    settings.voiceAcousticMode,
    settings.voiceBleedRatio,
    settings.voiceNlmsEnabled,
    settings.voiceBrowserDspEnabled,
    settings.voiceModelTier,
    settings.voiceStudioBenchmark,
    handleSettingsChange,
    showToast
  ])

  const isCurrentStreaming =
    Boolean(currentSession && streamingSessionIds.includes(currentSession.id)) ||
    (isAiStreaming && activeAiStreamRef.current?.sessionId === currentSession?.id)
  isCurrentStreamingRef.current = isCurrentStreaming

  useEffect(() => {
    if (!voiceSyncShouldRun) return
    const session = voiceSyncSessionRef.current
    if (!session) return

    if (activeTabId !== prevTabIdForVoiceRef.current) {
      prevTabIdForVoiceRef.current = activeTabId
      prevTextForVoiceRef.current = text
      setVoiceAnchorWordIndex(0)
      voiceScrollDriverRef.current?.(0)
      session.setScript(text)
      return
    }

    if (text !== prevTextForVoiceRef.current) {
      const plan = computeVoiceScriptUpdate(prevTextForVoiceRef.current, text, isCurrentStreaming)
      if (plan.type === 'noop') return
      prevTextForVoiceRef.current = plan.nextPrevText
      if (plan.type === 'append') {
        session.appendScript(plan.additionalText)
      } else {
        setVoiceAnchorWordIndex(0)
        voiceScrollDriverRef.current?.(0)
        session.setScript(plan.scriptText)
      }
    }
  }, [activeTabId, text, isCurrentStreaming, voiceSyncShouldRun])

  const handleOpenFile = useCallback(async (): Promise<void> => {
    const filePath = await window.api.fileOpenDialog()
    if (!filePath) return
    try {
      await window.api.fileImport(filePath)
    } catch {
      // Toast displayed from main
    }
  }, [])

  const handleCycleMode = useCallback((): void => {
    const order: ReadingMode[] = ['flow', 'rsvp', 'bionic']
    const next = order[(order.indexOf(settings.readingMode) + 1) % order.length]
    handleSettingsChange({ readingMode: next })
    const label = next === 'flow' ? 'Flow' : next === 'rsvp' ? 'RSVP' : 'Bionic'
    showToast(`Mode: ${label}`)
  }, [settings.readingMode, handleSettingsChange, showToast])

  const handleStartAiPrompt = useCallback(
    (promptText: string, transform?: AITransformKind): void => {
      if (!window.api) return
      if (activeAiStreamRef.current) {
        void window.api.aiStreamAbort(activeAiStreamRef.current.streamId)
      }

      const currentActiveId = activeTabIdRef.current
      const currentTab = tabsRef.current.find((t) => t.id === currentActiveId) ?? null
      const contextText = currentTab?.text.trim() ? currentTab.text : undefined
      const prePromptSessionId = currentTab && currentTab.text.trim() ? currentTab.id : currentActiveId

      const replaceCurrent = Boolean(currentTab && (currentTab.text === '' || !openInNewTabRef.current))
      const sessionId = replaceCurrent && currentTab ? currentTab.id : newUuid()
      const streamId = newUuid()
      const initialTitle = transform
        ? transform.charAt(0).toUpperCase() + transform.slice(1)
        : makeTitle(promptText)

      const newSession: Session = {
        id: sessionId,
        title: initialTitle,
        source: 'ai',
        aiProvider: settings.aiProvider,
        aiPrompt: promptText || transform,
        text: '',
        sentenceIndex: 0,
        createdAt: Date.now(),
        updatedAt: Date.now()
      }

      const nextTabs =
        replaceCurrent && currentTab
          ? tabsRef.current.map((t) => (t.id === currentTab.id ? newSession : t))
          : [...tabsRef.current, newSession]
      tabsRef.current = nextTabs
      setTabs(nextTabs)
      if (prePromptSessionId && prePromptSessionId !== sessionId) {
        setPreviousSessionId(prePromptSessionId)
      }
      activeTabIdRef.current = sessionId
      setActiveTabId(sessionId)
      setIsEditing(false)

      activeAiStreamRef.current = { streamId, sessionId, prePromptSessionId }
      setIsAiStreaming(true)

      void window.api.aiStreamStart({
        streamId,
        prompt: promptText,
        contextText,
        transform,
        provider: settings.aiProvider,
        model: settings.aiModel,
        ollamaUrl: settings.ollamaUrl
      })
    },
    [settings.aiProvider, settings.aiModel, settings.ollamaUrl]
  )

  const handleAbortAiPrompt = useCallback((): void => {
    if (!window.api || !activeAiStreamRef.current) return
    void window.api.aiStreamAbort(activeAiStreamRef.current.streamId)
  }, [])

  // Handle commands from global shortcuts or context menu
  const handleCommand = useCallback(
    (cmd: ShortcutId): void => {
      switch (cmd) {
        case 'openSettings':
          setShowSettings((v) => !v)
          break
        case 'openPrompt':
          setShowPromptBar((v) => !v)
          break
        case 'toggleLock':
          handleToggleLock()
          break
        case 'back':
          handleBack()
          break
        case 'cycleMode':
          handleCycleMode()
          break
        case 'fontUp':
          handleSettingsChange({ fontSize: Math.min(200, settingsRef.current.fontSize + 2) })
          break
        case 'fontDown':
          handleSettingsChange({ fontSize: Math.max(8, settingsRef.current.fontSize - 2) })
          break
        case 'nextSentence':
          if (pageModeRef.current) {
            cmdSeq.current += 1
            setCommandEvent({ cmd, seq: cmdSeq.current })
          } else {
            stepAnswer(1)
          }
          break
        case 'prevSentence':
          if (pageModeRef.current) {
            cmdSeq.current += 1
            setCommandEvent({ cmd, seq: cmdSeq.current })
          } else {
            stepAnswer(-1)
          }
          break
        case 'toggleScroll':
          cmdSeq.current += 1
          setCommandEvent({ cmd, seq: cmdSeq.current })
          break
        case 'toggleVoiceSync':
          void toggleVoiceSync()
          break
        default:
          break
      }
    },
    [
      handleToggleLock,
      handleSettingsChange,
      handleBack,
      handleCycleMode,
      stepAnswer,
      toggleVoiceSync
    ]
  )

  const handleNewContentRef = useRef(handleNewContent)
  handleNewContentRef.current = handleNewContent
  const handleCommandRef = useRef(handleCommand)
  handleCommandRef.current = handleCommand

  // Register push listeners once on mount (frame-coalesce mid-stream chunks for smooth 60 FPS rendering)
  useEffect(() => {
    if (!window.api) return
    const pendingBridgeChunks = pendingBridgeChunksRef.current

    const flushPendingBridgeChunks = (): void => {
      bridgeChunkRafRef.current = null
      if (pendingBridgeChunks.size === 0) return
      const queued = Array.from(pendingBridgeChunks.values())
      pendingBridgeChunks.clear()
      for (const item of queued) {
        handleNewContentRef.current(item)
      }
    }

    const applyAiChunkNow = (payload: AIStreamChunkPayload): void => {
      const receivedAt = performance.timeOrigin + performance.now()
      const active = activeAiStreamRef.current
      if (!active || active.streamId !== payload.streamId) return

      const nextTabs = tabsRef.current.map((t) => {
        if (t.id !== active.sessionId) return t
        const sentenceIndex = pageModeRef.current
          ? clampSentenceIndex(t.sentenceIndex, splitSentences(payload.text).length)
          : t.sentenceIndex
        return {
          ...t,
          title: makeTitle(payload.text) || t.title,
          text: payload.text,
          sentenceIndex,
          updatedAt: Date.now()
        }
      })
      tabsRef.current = nextTabs
      setTabs(nextTabs)

      if (isMetricsTrackingEnabled()) {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const paintedAt = performance.timeOrigin + performance.now()
            window.api.metricsMark({
              metric: 'ai-chunk-paint',
              phase: 'duration',
              timeMs: Math.max(0, paintedAt - receivedAt)
            })
          })
        })
      }
    }

    const unContent = window.api.onContentIncoming((payload) => {
      const bridgeId = payload.bridgeId
      const isContinuationChunk = Boolean(
        payload.final === false &&
          bridgeId &&
          tabsRef.current.some((t) => t.bridgeMessageId === bridgeId)
      )
      if (!isContinuationChunk || !bridgeId) {
        if (bridgeId) {
          pendingBridgeChunksRef.current.delete(bridgeId)
        }
        handleNewContentRef.current(payload)
        return
      }
      pendingBridgeChunksRef.current.set(bridgeId, payload)
      if (bridgeChunkRafRef.current === null) {
        bridgeChunkRafRef.current = requestAnimationFrame(flushPendingBridgeChunks)
      }
    })
    const unCommand = window.api.onCommand((cmd) => handleCommandRef.current(cmd))
    const unToast = window.api.onToast((msg) => showToast(msg))
    const unSettings = window.api.onSettingsUpdated((updated) => {
      setSettings(updated)
      applySettingsToDOM(updated)
    })
    const unBridge = window.api.onBridgeStatusUpdated((status) => {
      setBridgeStatus(status)
    })

    const unAiChunk = window.api.onAiStreamChunk((payload) => {
      const active = activeAiStreamRef.current
      if (!active || active.streamId !== payload.streamId) return
      const activeTab = tabsRef.current.find((t) => t.id === active.sessionId)
      if (!activeTab || activeTab.text.length === 0) {
        pendingAiChunkRef.current = null
        applyAiChunkNow(payload)
        return
      }
      pendingAiChunkRef.current = payload
      if (aiChunkRafRef.current === null) {
        aiChunkRafRef.current = requestAnimationFrame(() => {
          aiChunkRafRef.current = null
          const queued = pendingAiChunkRef.current
          pendingAiChunkRef.current = null
          if (queued) applyAiChunkNow(queued)
        })
      }
    })

    const unAiDone = window.api.onAiStreamDone((payload) => {
      pendingAiChunkRef.current = null
      if (aiChunkRafRef.current !== null) {
        cancelAnimationFrame(aiChunkRafRef.current)
        aiChunkRafRef.current = null
      }
      const active = activeAiStreamRef.current
      if (!active || active.streamId !== payload.streamId) return
      activeAiStreamRef.current = null
      setIsAiStreaming(false)

      if (payload.text.trim()) {
        let finalized: Session | null = null
        const nextTabs = tabsRef.current.map((t) => {
          if (t.id !== active.sessionId) return t
          const sentenceIndex = pageModeRef.current
            ? clampSentenceIndex(t.sentenceIndex, splitSentences(payload.text).length)
            : t.sentenceIndex
          finalized = {
            ...t,
            title: makeTitle(payload.text),
            text: payload.text,
            sentenceIndex,
            updatedAt: Date.now()
          }
          return finalized
        })
        tabsRef.current = nextTabs
        setTabs(nextTabs)
        if (finalized) {
          void window.api.sessionSave(finalized)
        }
        if (payload.aborted) {
          showToast('Stopped (partial response saved)')
        } else {
          setShowPromptBar(false)
        }
      } else {
        // Cancelled before first token arrived: restore previous tab if one existed
        const filtered = tabsRef.current.filter((t) => t.id !== active.sessionId)
        tabsRef.current = filtered
        setTabs(filtered)
        if (active.prePromptSessionId && filtered.some((t) => t.id === active.prePromptSessionId)) {
          activeTabIdRef.current = active.prePromptSessionId
          setActiveTabId(active.prePromptSessionId)
        } else {
          const fallbackId = filtered[0]?.id ?? null
          activeTabIdRef.current = fallbackId
          setActiveTabId(fallbackId)
        }
        if (payload.aborted) {
          showToast('AI request cancelled')
        }
      }
    })

    const unAiError = window.api.onAiStreamError((payload) => {
      pendingAiChunkRef.current = null
      if (aiChunkRafRef.current !== null) {
        cancelAnimationFrame(aiChunkRafRef.current)
        aiChunkRafRef.current = null
      }
      const active = activeAiStreamRef.current
      if (!active || active.streamId !== payload.streamId) return
      activeAiStreamRef.current = null
      setIsAiStreaming(false)

      const failedTab = tabsRef.current.find((t) => t.id === active.sessionId)
      if (failedTab && !failedTab.text.trim()) {
        const filtered = tabsRef.current.filter((t) => t.id !== active.sessionId)
        tabsRef.current = filtered
        setTabs(filtered)
        if (active.prePromptSessionId && filtered.some((t) => t.id === active.prePromptSessionId)) {
          activeTabIdRef.current = active.prePromptSessionId
          setActiveTabId(active.prePromptSessionId)
        }
      } else if (failedTab) {
        void window.api.sessionSave(failedTab)
      }
    })

    const unMaximize = window.api.onMaximizeChanged((max) => {
      setIsMaximized(max)
      if (max) setIgnoreMouse(false)
    })

    const unGhost = window.api.onGhostModeChanged((ghost) => {
      setIsGhostMode(ghost)
      ignoreMouseRef.current = ghost
      if (ghost) {
        setContextMenu(null)
        hideDomTooltip()
        setShowToolbar(false)
        setIsDraggingOver(false)
      }
    })

    return () => {
      if (bridgeChunkRafRef.current !== null) {
        cancelAnimationFrame(bridgeChunkRafRef.current)
        bridgeChunkRafRef.current = null
      }
      if (aiChunkRafRef.current !== null) {
        cancelAnimationFrame(aiChunkRafRef.current)
        aiChunkRafRef.current = null
      }
      pendingBridgeChunks.clear()
      pendingAiChunkRef.current = null
      unContent()
      unCommand()
      unToast()
      unSettings()
      unBridge()
      unAiChunk()
      unAiDone()
      unAiError()
      unMaximize()
      unGhost()
    }
  }, [showToast, setIgnoreMouse, hideDomTooltip])

  const enterEditMode = useCallback((): void => {
    const active = tabsRef.current.find((t) => t.id === activeTabIdRef.current)
    editSnapshotRef.current = active
      ? { id: active.id, text: active.text, title: active.title }
      : null
    setShowSettings(false)
    setShowPromptBar(false)
    setIsEditing(true)
  }, [])

  const exitEditMode = useCallback((): void => {
    flushPendingEditSave()
    editSnapshotRef.current = null
    setIsEditing(false)
  }, [flushPendingEditSave])

  const toggleEditMode = useCallback((): void => {
    if (isEditing) {
      exitEditMode()
    } else {
      enterEditMode()
    }
  }, [isEditing, enterEditMode, exitEditMode])

  // Local keydowns: Esc aborts AI stream, Ctrl+Alt+P/M fallbacks, Ctrl+E (Edit), Ctrl+V (Paste)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && activeAiStreamRef.current) {
        e.preventDefault()
        handleAbortAiPrompt()
        return
      }
      if (e.ctrlKey && e.altKey && !e.shiftKey) {
        const k = e.key.toLowerCase()
        if (k === 'p') {
          e.preventDefault()
          setShowPromptBar((v) => !v)
          return
        }
        if (k === 'm') {
          e.preventDefault()
          handleCycleMode()
          return
        }
        if (k === 'b') {
          e.preventDefault()
          void handleBack()
          return
        }
      }
      const target = e.target as HTMLElement | null
      const inEditable = Boolean(
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      )

      if (
        (!inEditable || target?.classList.contains('edit-textarea')) &&
        e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === 'e' || e.key === 'E')
      ) {
        e.preventDefault()
        toggleEditMode()
        return
      }
      if (!isEditing && !inEditable && e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === 'o' || e.key === 'O')) {
        e.preventDefault()
        void handleOpenFile()
        return
      }
      if (!isEditing && !inEditable && e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === 'v' || e.key === 'V')) {
        e.preventDefault()
        window.api?.clipboardImport()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isEditing, toggleEditMode, handleAbortAiPrompt, handleCycleMode, handleBack, handleOpenFile])

  const revertEditMode = useCallback(async (): Promise<void> => {
    if (editSaveTimer.current) {
      clearTimeout(editSaveTimer.current)
      editSaveTimer.current = null
    }
    pendingEditSessionRef.current = null
    const snap = editSnapshotRef.current
    editSnapshotRef.current = null
    setIsEditing(false)

    if (!snap) return
    const target = tabsRef.current.find((t) => t.id === snap.id)
    if (!target) return

    const restored: Session = {
      ...target,
      text: snap.text,
      title: snap.title,
      updatedAt: Date.now()
    }
    const nextTabs = tabsRef.current.map((t) => (t.id === restored.id ? restored : t))
    tabsRef.current = nextTabs
    setTabs(nextTabs)
    userEditedTabIdsRef.current.delete(restored.id)
    if (restored.source !== 'clipboard-watch' || saveWatchedRef.current) {
      await window.api.sessionSave(restored)
    }
  }, [])

  const handleLiveEditChange = useCallback((rawText: string): void => {
    // Edit-mode sync applies steps 1 and 2 (line endings + NUL) per §6.5 cleanly without cursor jump
    const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replaceAll('\0', '')
    const current = tabsRef.current.find((t) => t.id === activeTabIdRef.current)

    let updated: Session
    let nextTabs: Session[]

    if (current) {
      updated = {
        ...current,
        text: normalized,
        title: normalized.trim() ? makeTitle(normalized) : (current.source === 'typed' ? 'New tab' : 'Untitled'),
        updatedAt: Date.now()
      }
      nextTabs = tabsRef.current.map((t) => (t.id === updated.id ? updated : t))
    } else {
      updated = {
        id: newUuid(),
        title: normalized.trim() ? makeTitle(normalized) : 'New tab',
        source: 'typed',
        text: normalized,
        sentenceIndex: 0,
        createdAt: Date.now(),
        updatedAt: Date.now()
      }
      nextTabs = [...tabsRef.current, updated]
      activeTabIdRef.current = updated.id
      setActiveTabId(updated.id)
    }

    userEditedTabIdsRef.current.add(updated.id)
    tabsRef.current = nextTabs
    setTabs(nextTabs)
    pendingEditSessionRef.current = updated

    if (editSaveTimer.current) clearTimeout(editSaveTimer.current)
    editSaveTimer.current = setTimeout(() => {
      editSaveTimer.current = null
      const pending = pendingEditSessionRef.current
      if (pending) {
        pendingEditSessionRef.current = null
        if (pending.source !== 'clipboard-watch' || saveWatchedRef.current) {
          void window.api.sessionSave(pending)
        }
      }
    }, 300)
  }, [])

  // Save session 500ms after sentenceIndex last changed (§7.4)
  const handleSentenceChange = useCallback(
    (index: number): void => {
      const current = tabsRef.current.find((t) => t.id === activeTabIdRef.current)
      if (!current) return
      const updated = { ...current, sentenceIndex: index, updatedAt: Date.now() }
      const nextTabs = tabsRef.current.map((t) => (t.id === updated.id ? updated : t))
      tabsRef.current = nextTabs
      setTabs(nextTabs)

      if (updated.source === 'clipboard-watch' && !saveWatchedRef.current) {
        return
      }

      if (sentenceSaveTimer.current) clearTimeout(sentenceSaveTimer.current)
      sentenceSaveTimer.current = setTimeout(() => {
        sentenceSaveTimer.current = null
        void window.api.sessionSave(updated)
      }, 500)
    },
    []
  )

  const handleCloseTab = useCallback(
    (tabId: string) => {
      flushPendingEditSave()
      userEditedTabIdsRef.current.delete(tabId)
      const list = tabsRef.current
      const idx = list.findIndex((t) => t.id === tabId)
      const nextTabs = list.filter((t) => t.id !== tabId)
      tabsRef.current = nextTabs
      setTabs(nextTabs)
      if (activeTabIdRef.current === tabId) {
        const fallback = nextTabs[Math.min(idx, nextTabs.length - 1)] ?? null
        activeTabIdRef.current = fallback?.id ?? null
        setActiveTabId(fallback?.id ?? null)
        editSnapshotRef.current = null
        setIsEditing(false)
      }
    },
    [flushPendingEditSave]
  )

  const handleNewBlankTab = useCallback(() => {
    flushPendingEditSave()
    editSnapshotRef.current = null
    const blank: Session = {
      id: newUuid(),
      title: 'New tab',
      source: 'typed',
      text: '',
      sentenceIndex: 0,
      createdAt: Date.now(),
      updatedAt: Date.now()
    }
    if (activeTabId) setPreviousSessionId(activeTabId)
    const nextTabs = [...tabsRef.current, blank]
    tabsRef.current = nextTabs
    setTabs(nextTabs)
    activeTabIdRef.current = blank.id
    setActiveTabId(blank.id)
    setIsEditing(false)
  }, [activeTabId, flushPendingEditSave])

  // Drag and drop handlers
  const handleDrop = useCallback(
    async (e: React.DragEvent): Promise<void> => {
      e.preventDefault()
      setIsDraggingOver(false)

      if (e.dataTransfer.files.length > 0) {
        if (e.dataTransfer.files.length > 1) {
          showToast('Only the first file was opened.')
        }
        const file = e.dataTransfer.files[0]
        const filePath = window.api.getPathForFile(file)
        try {
          await window.api.fileImport(filePath)
        } catch {
          // Toast handled in main
        }
        return
      }

      const dropText = e.dataTransfer.getData('text/plain')
      if (dropText) {
        const cleaned = normalizeDropText(dropText)
        if (!cleaned) return
        handleNewContent({
          text: cleaned,
          source: 'drop-text',
          sentAt: performance.timeOrigin + performance.now()
        })
      }
    },
    [handleNewContent, showToast]
  )

  const handleDragOver = useCallback((e: React.DragEvent): void => {
    e.preventDefault()
    setIsDraggingOver(true)
  }, [])

  const handleDragLeave = useCallback((): void => {
    setIsDraggingOver(false)
  }, [])

  const finishHandleDrag = useCallback((): void => {
    if (!draggingWinRef.current) return
    draggingWinRef.current = false
    window.api?.windowDragEnd()
  }, [])

  const finishWindowResize = useCallback((): void => {
    if (!resizingEdgeRef.current) return
    resizingEdgeRef.current = null
    window.api?.windowResizeEnd()
  }, [])

  useEffect(() => {
    const handleWindowBlur = (): void => {
      finishHandleDrag()
      finishWindowResize()
      setIsDraggingOver(false)
    }
    window.addEventListener('blur', handleWindowBlur)
    return () => window.removeEventListener('blur', handleWindowBlur)
  }, [finishHandleDrag, finishWindowResize])

  const isCompactShell =
    !isMaximized &&
    !showSettings &&
    !showPromptBar &&
    !isEditing &&
    (shellSize.width < 320 || shellSize.height < 200)

  useEffect(() => {
    if (!isCompactShell || !showToolbar) return
    syncDockScrollEdges()
    const el = extDockInnerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncDockScrollEdges)
    ro.observe(el)
    return () => ro.disconnect()
  }, [isCompactShell, showToolbar, syncDockScrollEdges])

  if (!window.api) {
    return (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100vh',
          padding: 24,
          background: '#0f1115',
          color: '#e6e8ec',
          fontFamily: '"Segoe UI", sans-serif',
          fontSize: 14,
          textAlign: 'center'
        }}
      >
        OnAir runs inside the Electron desktop window (window.api preload bridge is unavailable in a standard browser tab).
      </div>
    )
  }

  const shouldShowToolbar =
    !isCompactShell &&
    windowHeight >= 100 &&
    (settings.toolbarMode === 'always' || (settings.toolbarMode === 'hover' && showToolbar))

  const shouldShowTabBar = !isCompactShell && tabs.length > 0 && windowHeight >= 100

  const topChromeContent = (
    <>
      {shouldShowToolbar && (
        <Toolbar
          locked={settings.locked}
          isEditing={isEditing}
          readingMode={settings.readingMode}
          overlay={settings.toolbarMode === 'hover'}
          voiceSyncEnabled={settings.voiceSyncEnabled}
          voiceSyncState={voiceSyncState}
          onToggleVoiceSync={handleToggleVoiceSyncClick}
          onCycleMode={handleCycleMode}
          onTogglePrompt={() => {
            if (isEditing) exitEditMode()
            setShowPromptBar((v) => !v)
          }}
          onOpenFile={handleOpenFile}
          onImportClipboard={() => window.api.clipboardImport()}
          onEdit={toggleEditMode}
          onSnapTopCenter={() => window.api.windowApply({ snapTopCenter: true })}
          onToggleLock={handleToggleLock}
          onSettings={() => setShowSettings((v) => !v)}
          onHide={() => window.api.windowApply({ hidden: true })}
          onMinimize={() => window.api.windowApply({ minimize: true })}
          onToggleMaximize={() => window.api.windowApply({ toggleMaximize: true })}
          onClose={() => window.api.windowApply({ close: true })}
        />
      )}

      {showPromptBar && !isEditing && (
        <PromptBar
          hasContextText={text.trim().length > 0}
          isStreaming={isAiStreaming}
          provider={settings.aiProvider}
          model={settings.aiModel}
          onSubmitPrompt={handleStartAiPrompt}
          onAbort={handleAbortAiPrompt}
          onClose={() => setShowPromptBar(false)}
        />
      )}

      {shouldShowTabBar && (
        <div className="tab-bar" ref={tabBarRef}>
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId
            const isTabStreaming = streamingSessionIds.includes(tab.id)
            return (
              <div
                key={tab.id}
                className={`tab-item${isActive ? ' active' : ''}${isTabStreaming ? ' streaming' : ''}`}
                onClick={() => switchToTab(tab.id)}
              >
                <span className="tab-title">{tab.title || 'Untitled'}</span>
                <button
                  type="button"
                  className="tab-close"
                  aria-label="Close tab"
                  onClick={(e) => {
                    e.stopPropagation()
                    handleCloseTab(tab.id)
                  }}
                >
                  ×
                </button>
              </div>
            )
          })}
          <button
            type="button"
            className="tab-add"
            data-tooltip="New tab"
            aria-label="New tab"
            onClick={handleNewBlankTab}
          >
            +
          </button>
        </div>
      )}
    </>
  )

  return (
    <div
      className={`app-viewport${isMaximized ? ' maximized' : ''}${isCompactShell ? ' compact-viewport' : ''}${showToolbar ? ' shell-hovered' : ''}`}
      onContextMenu={(e) => e.preventDefault()}
      onMouseMove={(e) => {
        if (isGhostMode) return
        if (draggingWinRef.current || resizingEdgeRef.current || isMaximized) {
          setIgnoreMouse(false)
          return
        }
        setIgnoreMouse(e.target === e.currentTarget)
      }}
      onMouseLeave={() => {
        setIgnoreMouse(false)
      }}
      onDragEnter={() => {
        setIgnoreMouse(false)
      }}
    >
      <div
        ref={appShellRef}
        className={`app-shell${isDraggingOver ? ' drag-active' : ''}${isCompactShell ? ' compact-shell' : ''}${showToolbar ? ' is-hovered' : ''}${isGhostMode ? ' ghost-active' : ''}`}
        onContextMenu={openContextMenu}
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onMouseEnter={enterChromeHover}
        onMouseLeave={scheduleLeaveChromeHover}
      >
        {!isMaximized &&
          (['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'] as const).map((edge) => (
            <div
              key={edge}
              className={`resize-edge resize-${edge}`}
              onPointerDown={(e) => {
                if (e.button !== 0) return
                e.preventDefault()
                e.stopPropagation()
                try {
                  e.currentTarget.setPointerCapture(e.pointerId)
                } catch {
                  /* ignore */
                }
                resizingEdgeRef.current = edge
                setIgnoreMouse(false)
                window.api.windowResizeStart(edge)
              }}
              onPointerMove={() => {
                if (resizingEdgeRef.current) {
                  window.api.windowResizeMove()
                }
              }}
              onPointerUp={finishWindowResize}
              onPointerCancel={finishWindowResize}
              onLostPointerCapture={finishWindowResize}
            />
          ))}

        {/* Persistent left-edge Ghost Mode glow (pointer-events: none, zero text space used) */}
        <div
          className="ghost-edge-glow"
          data-ghost={isGhostMode ? 'active' : 'inactive'}
          aria-hidden="true"
        />

        {/* Drag strip across top: overlays top border in compact mode so text owns 100% vertical area */}
        <div className={`drag-strip${isCompactShell ? ' compact-drag' : ''}`}>
          {settings.clipboardWatch && <div className="watch-dot" />}
        </div>

        {/* Standard top chrome when window is large enough; compact mode shifts controls to left dock */}
        {!isCompactShell && topChromeContent}

        {/* Reader or live dynamic edit textarea */}
        {isEditing ? (
          <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
            <div className="edit-bar">
              <span>Live editing · auto-saved</span>
              <div className="edit-bar-actions">
                {editSnapshotRef.current && (
                  <button
                    type="button"
                    className="sp-btn"
                    onClick={() => void revertEditMode()}
                    data-tooltip="Revert changes made in this edit session"
                  >
                    Revert
                  </button>
                )}
                <button
                  type="button"
                  className="sp-btn accent"
                  onClick={exitEditMode}
                  data-tooltip="Done editing (Ctrl+Enter / Esc)"
                >
                  Done
                </button>
              </div>
            </div>
            <textarea
              key={currentSession?.id ?? 'new'}
              className="edit-textarea"
              autoComplete="off"
              spellCheck={false}
              value={text}
              placeholder="Type or paste your script here..."
              autoFocus
              style={{ flex: 1, minHeight: 0 }}
              onChange={(e) => handleLiveEditChange(e.target.value)}
              onKeyDown={(e) => {
                if ((e.key === 'Enter' && e.ctrlKey) || e.key === 'Escape') {
                  e.preventDefault()
                  exitEditMode()
                }
              }}
            />
            {tabs.length > 0 && windowHeight >= 72 && (
              <div className="reader-nav-bar">
                <div className="reader-nav-left">
                  <button
                    type="button"
                    className="reader-nav-btn"
                    aria-label="Previous answer"
                    data-tooltip="Previous answer"
                    disabled={currentTabIndex <= 0}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => stepAnswer(-1)}
                  >
                    <IconChevronLeft size={12} />
                  </button>
                  <span className="reader-nav-count" data-tooltip="Current / Total answers">
                    {currentTabIndex >= 0 ? `${currentTabIndex + 1} / ${tabs.length}` : '0 / 0'}
                  </span>
                  <button
                    type="button"
                    className="reader-nav-btn"
                    aria-label="Next answer"
                    data-tooltip="Next answer"
                    disabled={currentTabIndex < 0 || currentTabIndex >= tabs.length - 1}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => stepAnswer(1)}
                  >
                    <IconChevronRight size={12} />
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <Reader
            text={text}
            settings={settings}
            currentSession={currentSession}
            tabIndex={currentTabIndex}
            tabCount={tabs.length}
            compactMode={isCompactShell}
            compactHovered={showToolbar}
            isStreaming={isCurrentStreaming}
            commandEvent={commandEvent}
            voiceSyncEnabled={settings.voiceSyncEnabled}
            voiceAnchorWordIndex={voiceAnchorWordIndex}
            voiceScrollDriverRef={voiceScrollDriverRef}
            onVoiceReanchor={settings.voiceSyncEnabled ? handleVoiceReanchor : undefined}
            onSentenceChange={handleSentenceChange}
            onStepAnswer={stepAnswer}
            onSettingsChange={handleSettingsChange}
            onScrollingChange={setIsReaderScrolling}
          />
        )}

        {/* Settings panel */}
        {showSettings && (
          <SettingsPanel
            settings={settings}
            bridgeStatus={bridgeStatus}
            onChange={handleSettingsChange}
            onClose={() => setShowSettings(false)}
            showToast={showToast}
            voiceSyncState={voiceSyncState}
            voiceLastHeard={voiceLastHeard}
            onSelectSession={async (id) => {
              const s = await window.api.sessionLoad(id)
              if (s) openSessionInTabs(s)
            }}
            onDeleteSession={(id) => handleCloseTab(id)}
            onClearSessions={() => {
              setTabs([])
              setActiveTabId(null)
              setPreviousSessionId(null)
            }}
          />
        )}

        {/* In-DOM Right-Click Context Menu */}
        {contextMenu && (
          <ContextMenu
            menu={contextMenu}
            settings={settings}
            shellRef={appShellRef}
            onClose={() => setContextMenu(null)}
            onEditAction={(action) => window.api.contextEditAction(action)}
            onOpenSettings={() => setShowSettings(true)}
            onOpenFile={() => void handleOpenFile()}
            onImportClipboard={() => window.api.clipboardImport()}
            onTogglePageMode={() => void handleSettingsChange({ pageMode: !settings.pageMode })}
            onSnapDefault={() => void window.api.windowApply({ snapTopCenter: true })}
            onCaptureDefault={() => void window.api.windowApply({ captureDefaultBounds: true })}
            onToggleLock={handleToggleLock}
            onToggleAlwaysOnTop={() => void handleSettingsChange({ alwaysOnTop: !settings.alwaysOnTop })}
            onToggleGhost={() => void window.api.windowApply({ ghostMode: !isGhostMode })}
            onHide={() => void window.api.windowApply({ hidden: true })}
            onQuit={() => window.api.appQuit()}
          />
        )}

        {/* Toast notification */}
        {toast && <div className="toast">{toast}</div>}
      </div>

      {/* In-DOM Tooltip overlay (zero native HWND) */}
      {domTooltip && (
        <div
          className={`dom-tooltip${domTooltip.below ? ' below' : ''}`}
          style={{ left: domTooltip.left, top: domTooltip.top }}
          aria-hidden="true"
        >
          {domTooltip.text}
        </div>
      )}

      {/* Exterior side & bottom docks when extremely small and hovered (never obscures teleprompter text) */}
      {isCompactShell && showToolbar && (
        <>
          <div
            className="ext-side-dock"
            onMouseEnter={enterChromeHover}
            onMouseLeave={scheduleLeaveChromeHover}
            onWheel={(e) => e.stopPropagation()}
          >
            <div
              ref={extDockInnerRef}
              className={`ext-side-dock-inner${dockScrollEdges.up ? ' can-scroll-up' : ''}${dockScrollEdges.down ? ' can-scroll-down' : ''}`}
              onScroll={syncDockScrollEdges}
            >
              <button
                type="button"
                className="ext-dock-btn"
                data-tooltip="Max"
                aria-label="Maximize window"
                onClick={() => window.api.windowApply({ toggleMaximize: true })}
              >
                <IconMaximize size={14} />
              </button>
              <button
                type="button"
                className="ext-dock-btn"
                data-tooltip="Snap"
                aria-label="Snap to default location and size"
                onClick={() => window.api.windowApply({ snapTopCenter: true })}
              >
                <IconTopCenter size={14} />
              </button>
              <button
                type="button"
                className="ext-dock-btn"
                data-tooltip="Settings"
                aria-label="Settings"
                onClick={() => setShowSettings(true)}
              >
                <IconSettings size={14} />
              </button>
              <button
                type="button"
                className={`ext-dock-btn${settings.locked ? ' active-lock' : ''}`}
                data-tooltip="Lock"
                aria-label="Toggle lock"
                onClick={handleToggleLock}
              >
                <IconLock locked={settings.locked} size={14} />
              </button>
              <div className="ext-dock-sep" />
              <button
                type="button"
                className="ext-dock-btn"
                data-tooltip="Open"
                aria-label="Open file"
                onClick={handleOpenFile}
              >
                <IconFolder size={14} />
              </button>
              <button
                type="button"
                className="ext-dock-btn"
                data-tooltip="Paste"
                aria-label="Import clipboard"
                onClick={() => window.api.clipboardImport()}
              >
                <IconClipboard size={14} />
              </button>
              <button
                type="button"
                className={`ext-dock-btn${isEditing ? ' active-edit' : ''}`}
                data-tooltip="Edit"
                aria-label={isEditing ? 'Done editing' : 'Edit text'}
                onClick={toggleEditMode}
              >
                <IconEdit size={14} />
              </button>
              <button
                type="button"
                className="ext-dock-btn"
                data-tooltip="AI"
                aria-label="Quick AI prompt"
                onClick={() => {
                  if (isEditing) exitEditMode()
                  setShowPromptBar((v) => !v)
                }}
              >
                <IconSparkles size={14} />
              </button>
              <button
                type="button"
                className={`ext-dock-btn${settings.readingMode !== 'flow' ? ' active-mode' : ''}`}
                data-tooltip={
                  settings.readingMode === 'rsvp'
                    ? 'RSVP'
                    : settings.readingMode === 'bionic'
                      ? 'Bionic'
                      : 'Flow'
                }
                aria-label="Cycle reading mode"
                onClick={handleCycleMode}
              >
                <IconMode mode={settings.readingMode} size={14} />
              </button>
              <button
                type="button"
                className={`ext-dock-btn${settings.voiceSyncEnabled ? ` voice-${voiceSyncState}` : ''}`}
                data-tooltip="Voice Sync (Beta) - offline voice scrolling"
                aria-label={settings.voiceSyncEnabled ? 'Disable voice sync' : 'Enable voice sync'}
                onClick={() => void toggleVoiceSync()}
              >
                <IconMic size={14} />
              </button>
              <button
                type="button"
                className="ext-dock-btn"
                data-tooltip="Hide"
                aria-label="Hide window"
                onClick={() => window.api.windowApply({ hidden: true })}
              >
                <IconEye size={14} />
              </button>
              <button
                type="button"
                className="ext-dock-btn close"
                data-tooltip="Close"
                aria-label="Close window"
                onClick={() => window.api.windowApply({ close: true })}
              >
                <IconClose size={14} />
              </button>
            </div>
          </div>
          <div
            className="ext-bottom-dock"
            onMouseEnter={enterChromeHover}
            onMouseLeave={scheduleLeaveChromeHover}
          >
            <button
              type="button"
              className="ext-dock-btn"
              aria-label="Previous answer"
              data-tooltip="Previous answer"
              disabled={currentTabIndex <= 0}
              onClick={() => stepAnswer(-1)}
            >
              <IconChevronLeft size={14} />
            </button>
            <span className="ext-dock-count">
              {tabs.length > 0 && currentTabIndex >= 0 ? `${currentTabIndex + 1}/${tabs.length}` : '0/0'}
            </span>
            <button
              type="button"
              className="ext-dock-btn"
              aria-label="Next answer"
              data-tooltip="Next answer"
              disabled={currentTabIndex < 0 || currentTabIndex >= tabs.length - 1}
              onClick={() => stepAnswer(1)}
            >
              <IconChevronRight size={14} />
            </button>
            {!settings.pageMode && (
              <button
                type="button"
                className={`ext-dock-btn${isReaderScrolling ? ' active-scroll' : ''}`}
                aria-label={isReaderScrolling ? 'Pause scroll' : 'Play scroll'}
                data-tooltip={isReaderScrolling ? 'Pause scroll (Space)' : 'Play scroll (Space)'}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  cmdSeq.current += 1
                  setCommandEvent({ cmd: 'toggleScroll', seq: cmdSeq.current })
                }}
              >
                {isReaderScrolling ? <IconPause size={13} /> : <IconPlay size={13} />}
              </button>
            )}
          </div>
        </>
      )}

      {/* Exterior circular drag handle positioned in the bottom-left exterior angle */}
      {!isMaximized && (
        <button
          type="button"
          className="ext-drag-btn"
          aria-label="Drag to move window"
          onMouseEnter={enterChromeHover}
          onMouseLeave={scheduleLeaveChromeHover}
          onPointerDown={(e) => {
            if (e.button !== 0) return
            e.preventDefault()
            try {
              e.currentTarget.setPointerCapture(e.pointerId)
            } catch {
              /* ignore */
            }
            draggingWinRef.current = true
            setIgnoreMouse(false)
            window.api.windowDragStart()
          }}
          onPointerMove={() => {
            if (draggingWinRef.current) {
              window.api.windowDragMove()
            }
          }}
          onPointerUp={finishHandleDrag}
          onPointerCancel={finishHandleDrag}
          onLostPointerCapture={finishHandleDrag}
        >
          <IconDragCorner size={14} />
        </button>
      )}
    </div>
  )
}
