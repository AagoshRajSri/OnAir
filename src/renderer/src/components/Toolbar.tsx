import { useCallback, useEffect, useRef, useState, type ReactElement, type WheelEvent } from 'react'
import type { ReadingMode } from '../../../shared/types'
import {
  IconClipboard,
  IconClose,
  IconEdit,
  IconEye,
  IconFolder,
  IconLock,
  IconMaximize,
  IconMic,
  IconMinimize,
  IconMode,
  IconSettings,
  IconSparkles,
  IconTopCenter
} from './Icons'

export type VoiceSyncUiState = 'idle' | 'listening' | 'gated' | 'paused'

interface ToolbarProps {
  locked: boolean
  isEditing: boolean
  readingMode: ReadingMode
  overlay?: boolean
  voiceSyncEnabled?: boolean
  voiceSyncState?: VoiceSyncUiState
  onToggleVoiceSync?: () => void
  onCycleMode: () => void
  onTogglePrompt: () => void
  onOpenFile: () => void
  onImportClipboard: () => void
  onEdit: () => void
  onSnapTopCenter: () => void
  onToggleLock: () => void
  onSettings: () => void
  onHide: () => void
  onMinimize: () => void
  onToggleMaximize: () => void
  onClose: () => void
}

const MODE_LABELS: Record<ReadingMode, string> = {
  flow: 'Flow',
  rsvp: 'RSVP',
  bionic: 'Bionic'
}

export default function Toolbar({
  locked,
  isEditing,
  readingMode,
  overlay = false,
  voiceSyncEnabled = false,
  voiceSyncState = 'idle',
  onToggleVoiceSync,
  onCycleMode,
  onTogglePrompt,
  onOpenFile,
  onImportClipboard,
  onEdit,
  onSnapTopCenter,
  onToggleLock,
  onSettings,
  onHide,
  onMinimize,
  onToggleMaximize,
  onClose
}: ToolbarProps): ReactElement {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrollEdges, setScrollEdges] = useState({ left: false, right: false })

  const syncScrollEdges = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
    const left = maxScroll > 2 && el.scrollLeft > 2
    const right = maxScroll > 2 && el.scrollLeft < maxScroll - 2
    setScrollEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
  }, [])

  useEffect(() => {
    syncScrollEdges()
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', syncScrollEdges)
      return () => window.removeEventListener('resize', syncScrollEdges)
    }
    const ro = new ResizeObserver(syncScrollEdges)
    ro.observe(el)
    return () => ro.disconnect()
  }, [syncScrollEdges, locked, isEditing, readingMode])

  const handleWheel = useCallback(
    (e: WheelEvent<HTMLDivElement>) => {
      const el = e.currentTarget
      if (el.scrollWidth <= el.clientWidth + 1) return
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX
      if (delta === 0) return
      e.stopPropagation()
      el.scrollLeft += delta
      syncScrollEdges()
    },
    [syncScrollEdges]
  )

  const scrollClassName = `tb-scroll-actions${scrollEdges.left ? ' can-scroll-left' : ''}${scrollEdges.right ? ' can-scroll-right' : ''}`

  return (
    <div className={`toolbar${overlay ? ' toolbar-overlay' : ''}`}>
      <div
        ref={scrollRef}
        className={scrollClassName}
        onScroll={syncScrollEdges}
        onWheel={handleWheel}
      >
        <button onClick={onOpenFile} aria-label="Open file" data-tooltip="Open">
          <IconFolder />
          <span className="tb-label">Open</span>
        </button>

        <button onClick={onImportClipboard} aria-label="Import clipboard" data-tooltip="Paste">
          <IconClipboard />
          <span className="tb-label">Paste</span>
        </button>

        <button
          onClick={onEdit}
          className={isEditing ? 'active-edit' : ''}
          aria-label={isEditing ? 'Done editing' : 'Edit text'}
          data-tooltip="Edit"
        >
          <IconEdit />
          <span className="tb-label">{isEditing ? 'Done' : 'Edit'}</span>
        </button>

        <button onClick={onTogglePrompt} aria-label="Quick AI prompt" data-tooltip="AI">
          <IconSparkles />
          <span className="tb-label">AI</span>
        </button>

        <div className="tb-sep" />

        <button
          onClick={onCycleMode}
          className={readingMode !== 'flow' ? 'active-mode' : ''}
          aria-label="Cycle reading mode"
          data-tooltip={MODE_LABELS[readingMode]}
        >
          <IconMode mode={readingMode} />
          <span className="tb-label">{MODE_LABELS[readingMode]}</span>
        </button>

        <button
          onClick={onSnapTopCenter}
          data-tooltip="Snap"
          aria-label="Snap to default location and size"
        >
          <IconTopCenter />
          <span className="tb-label">Top</span>
        </button>

        <button
          onClick={onToggleLock}
          className={locked ? 'active-lock' : ''}
          aria-label={locked ? 'Unlock from screen' : 'Lock on screen'}
          data-tooltip="Lock"
        >
          <IconLock locked={locked} />
          <span className="tb-label">{locked ? 'Locked' : 'Lock'}</span>
        </button>

        <div className="tb-sep" />

        {onToggleVoiceSync && (
          <button
            onClick={onToggleVoiceSync}
            className={voiceSyncEnabled ? `voice-${voiceSyncState}` : ''}
            aria-label={voiceSyncEnabled ? 'Disable voice sync' : 'Enable voice sync'}
            data-tooltip="Voice Sync (Beta) — offline voice scrolling"
          >
            <IconMic />
            <span className="tb-label">Voice</span>
          </button>
        )}

        <button onClick={onSettings} aria-label="Settings" data-tooltip="Settings">
          <IconSettings />
          <span className="tb-label">Settings</span>
        </button>

        <button onClick={onHide} aria-label="Hide window" data-tooltip="Hide">
          <IconEye />
          <span className="tb-label">Hide</span>
        </button>
      </div>

      <div className="tb-win-controls">
        <button type="button" className="tb-win-btn" onClick={onMinimize} data-tooltip="Min" aria-label="Minimize window">
          <IconMinimize size={12} />
        </button>
        <button type="button" className="tb-win-btn" onClick={onToggleMaximize} data-tooltip="Max" aria-label="Maximize or restore window">
          <IconMaximize size={12} />
        </button>
        <button type="button" className="tb-win-btn tb-win-close" onClick={onClose} data-tooltip="Close" aria-label="Close window">
          <IconClose size={12} />
        </button>
      </div>
    </div>
  )
}
