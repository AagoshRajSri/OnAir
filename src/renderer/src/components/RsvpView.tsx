import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { ShortcutId } from '../../../shared/types'
import { computeWordDelayMs, tokenizeRsvp } from '../lib/rsvp'
import { computeRsvpFontSize } from '../lib/optics'
import { estimateRemainingSeconds, formatDurationCompact } from '../lib/reflow'
import { isMetricsTrackingEnabled } from '../lib/autoscroll'
import {
  IconChevronLeft,
  IconChevronRight,
  IconDoubleChevronLeft,
  IconDoubleChevronRight,
  IconMinus,
  IconPause,
  IconPlay,
  IconPlus
} from './Icons'

interface RsvpViewProps {
  text: string
  sessionId: string | null
  isStreaming?: boolean
  wpm: number
  baseFontSize: number
  responsiveScale: boolean
  windowHeight: number
  compactMode?: boolean
  cursorHideOnPlay?: boolean
  commandEvent: { cmd: ShortcutId; seq: number } | null
  onWpmChange: (nextWpm: number) => void
  onPlayingChange?: (playing: boolean) => void
  onWheel?: (e: React.WheelEvent) => void
  voiceSyncEnabled?: boolean
  voiceAnchorWordIndex?: number
}

function clampWpm(wpm: number): number {
  const clamped = Math.max(150, Math.min(1000, wpm))
  return Math.round(clamped / 25) * 25
}

export default function RsvpView({
  text,
  sessionId,
  isStreaming = false,
  wpm,
  baseFontSize,
  responsiveScale,
  windowHeight,
  compactMode = false,
  cursorHideOnPlay = false,
  commandEvent,
  onWpmChange,
  onPlayingChange,
  onWheel,
  voiceSyncEnabled = false,
  voiceAnchorWordIndex
}: RsvpViewProps): ReactElement {
  const tokens = useMemo(() => tokenizeRsvp(text), [text])
  const [wordIndex, setWordIndex] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)
  const [stageSize, setStageSize] = useState({ width: window.innerWidth, height: window.innerHeight })

  const containerRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const wordIndexRef = useRef(0)
  const playingRef = useRef(false)
  const wpmRef = useRef(wpm)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastHandledCmdSeqRef = useRef(0)
  const nextDueRef = useRef(0)
  const scheduledFlipAtRef = useRef<number | null>(null)
  const prevSessionIdRef = useRef<string | null>(sessionId)
  const tokensRef = useRef(tokens)
  const stableLongestCharsRef = useRef<number | null>(null)

  tokensRef.current = tokens
  wpmRef.current = wpm

  const longestWordChars = useMemo(() => {
    if (isStreaming && stableLongestCharsRef.current !== null && prevSessionIdRef.current === sessionId) {
      return stableLongestCharsRef.current
    }
    let maxLen = 8
    for (const tok of tokens) {
      const len = tok.prefix.length + 1 + tok.suffix.length
      if (len > maxLen) maxLen = len
    }
    const computed = Math.min(maxLen, 20)
    stableLongestCharsRef.current = computed
    return computed
  }, [tokens, isStreaming, sessionId])

  const rsvpFontSize = useMemo(
    () =>
      computeRsvpFontSize(
        stageSize.width,
        stageSize.height,
        baseFontSize,
        responsiveScale,
        longestWordChars
      ),
    [stageSize.width, stageSize.height, baseFontSize, responsiveScale, longestWordChars]
  )

  useEffect(() => {
    const el = stageRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (!rect) return
      const w = Math.round(rect.width)
      const h = Math.round(rect.height)
      setStageSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  // Reset on session change; clamp if active session text shrinks
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId
      clearTimer()
      playingRef.current = false
      setIsPlaying(false)
      wordIndexRef.current = 0
      setWordIndex(0)
      return
    }
    const maxIdx = Math.max(0, tokens.length - 1)
    if (wordIndexRef.current > maxIdx) {
      wordIndexRef.current = maxIdx
      setWordIndex(maxIdx)
    }
  }, [sessionId, tokens.length, clearTimer])

  // Focus container on mount so keyboard controls work immediately on mode switch
  useEffect(() => {
    containerRef.current?.focus({ preventScroll: true })
    return () => clearTimer()
  }, [clearTimer])

  // Track spoken word anchor when Voice-Sync is active
  useEffect(() => {
    if (!voiceSyncEnabled || voiceAnchorWordIndex === undefined || tokens.length === 0) return
    const clamped = Math.max(0, Math.min(voiceAnchorWordIndex, tokens.length - 1))
    if (playingRef.current) {
      clearTimer()
      playingRef.current = false
      setIsPlaying(false)
    }
    if (wordIndexRef.current !== clamped) {
      wordIndexRef.current = clamped
      setWordIndex(clamped)
    }
  }, [voiceSyncEnabled, voiceAnchorWordIndex, tokens.length, clearTimer])

  const scheduleFrom = useCallback(
    (startIndex: number, resetClock: boolean) => {
      clearTimer()
      const currentTokens = tokensRef.current
      if (!playingRef.current || currentTokens.length === 0) return
      if (startIndex >= currentTokens.length - 1) {
        playingRef.current = false
        setIsPlaying(false)
        return
      }

      const token = currentTokens[startIndex]
      const delay = computeWordDelayMs(wpmRef.current, token.pauseMultiplier)
      const now = performance.now()
      if (resetClock || nextDueRef.current <= 0) {
        nextDueRef.current = now + delay
      } else {
        nextDueRef.current += delay
        if (now - nextDueRef.current > delay * 2) {
          nextDueRef.current = now + delay
        }
      }

      const waitMs = Math.max(0, nextDueRef.current - now)
      timerRef.current = setTimeout(() => {
        if (!playingRef.current) return
        if (isMetricsTrackingEnabled()) {
          scheduledFlipAtRef.current = nextDueRef.current
        }
        const latestTokens = tokensRef.current
        const nextIdx = Math.min(latestTokens.length - 1, wordIndexRef.current + 1)
        wordIndexRef.current = nextIdx
        setWordIndex(nextIdx)
        scheduleFrom(nextIdx, false)
      }, waitMs)
    },
    [clearTimer]
  )

  useEffect(() => {
    const scheduledAt = scheduledFlipAtRef.current
    if (scheduledAt === null) return
    scheduledFlipAtRef.current = null
    if (!isMetricsTrackingEnabled() || !window.api) return
    requestAnimationFrame(() => {
      const paintNow = performance.now()
      window.api.metricsMark({
        metric: 'rsvp-jitter',
        phase: 'duration',
        timeMs: Math.abs(paintNow - scheduledAt)
      })
    })
  }, [wordIndex])

  useEffect(() => {
    onPlayingChange?.(isPlaying)
  }, [isPlaying, onPlayingChange])

  useEffect(() => {
    playingRef.current = isPlaying
    if (isPlaying) {
      const len = tokensRef.current.length
      if (wordIndexRef.current >= len - 1 && len > 1) {
        wordIndexRef.current = 0
        setWordIndex(0)
      }
      scheduleFrom(wordIndexRef.current, true)
    } else {
      clearTimer()
    }
  }, [isPlaying, scheduleFrom, clearTimer])

  const stepWords = useCallback(
    (delta: number) => {
      if (tokens.length === 0) return
      const target = Math.max(0, Math.min(tokens.length - 1, wordIndexRef.current + delta))
      wordIndexRef.current = target
      setWordIndex(target)
      if (playingRef.current) {
        scheduleFrom(target, true)
      }
    },
    [tokens.length, scheduleFrom]
  )

  const togglePlay = useCallback(() => {
    if (tokens.length === 0) return
    setIsPlaying((prev) => !prev)
  }, [tokens.length])

  const adjustWpm = useCallback(
    (delta: number) => {
      const next = clampWpm(wpmRef.current + delta)
      if (next !== wpmRef.current) {
        onWpmChange(next)
      }
    },
    [onWpmChange]
  )

  // Global shortcut / dock commands forwarded from App (deduped by seq)
  useEffect(() => {
    if (!commandEvent || commandEvent.seq === lastHandledCmdSeqRef.current) return
    lastHandledCmdSeqRef.current = commandEvent.seq
    switch (commandEvent.cmd) {
      case 'toggleScroll':
        togglePlay()
        break
      case 'nextSentence':
        stepWords(1)
        break
      case 'prevSentence':
        stepWords(-1)
        break
      default:
        break
    }
  }, [commandEvent, togglePlay, stepWords])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      switch (e.key) {
        case ' ': {
          e.preventDefault()
          togglePlay()
          break
        }
        case 'ArrowLeft': {
          e.preventDefault()
          stepWords(e.shiftKey ? -10 : -1)
          break
        }
        case 'ArrowRight': {
          e.preventDefault()
          stepWords(e.shiftKey ? 10 : 1)
          break
        }
        case 'ArrowUp': {
          e.preventDefault()
          adjustWpm(25)
          break
        }
        case 'ArrowDown': {
          e.preventDefault()
          adjustWpm(-25)
          break
        }
        case 'Home': {
          e.preventDefault()
          stepWords(-wordIndexRef.current)
          break
        }
        case 'End': {
          e.preventDefault()
          stepWords(Math.max(0, tokens.length - 1 - wordIndexRef.current))
          break
        }
      }
    },
    [togglePlay, stepWords, adjustWpm, tokens.length]
  )

  if (tokens.length === 0) {
    return (
      <div
        className="reader-container"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
      >
        <div className="empty-state">Paste, type, drag a file here, or press Ctrl+Alt+V.</div>
      </div>
    )
  }

  const clampedIdx = Math.max(0, Math.min(wordIndex, tokens.length - 1))
  const current = tokens[clampedIdx]
  const progressRatio = tokens.length > 1 ? clampedIdx / (tokens.length - 1) : 1
  const remainingSec = estimateRemainingSeconds(tokens.length, progressRatio, wpm)
  const showNavBar = !compactMode && windowHeight >= 72
  const isWide = !compactMode && stageSize.width >= 540
  const showReticle = stageSize.height >= 95

  return (
    <div
      className="rsvp-root"
      ref={containerRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onWheel={onWheel}
      style={{ position: 'relative', display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, outline: 'none' }}
    >
      <div
        ref={stageRef}
        className={`rsvp-stage${cursorHideOnPlay && isPlaying ? ' cursor-hide' : ''}`}
        onClick={togglePlay}
        data-tooltip="Click or press Space to play/pause"
      >
        <div className="rsvp-horizon-line" aria-hidden="true" />
        {showReticle && <div className="rsvp-reticle-guide rsvp-reticle-top" aria-hidden="true" />}
        <div className="rsvp-word-grid" style={{ fontSize: `${rsvpFontSize}px` }}>
          <span className="rsvp-prefix">{current.prefix}</span>
          <span className="rsvp-orp">{current.orp}</span>
          <span className="rsvp-suffix">{current.suffix}</span>
        </div>
        {showReticle && <div className="rsvp-reticle-guide rsvp-reticle-bottom" aria-hidden="true" />}
      </div>

      {showNavBar && (
        <div className={`reader-nav-bar${compactMode ? ' compact-nav-overlay' : ''}`}>
          <div className="reader-progress-track" aria-hidden="true">
            <div className="reader-progress-fill" style={{ transform: `scaleX(${progressRatio.toFixed(4)})` }} />
          </div>
          <div className="reader-nav-left" style={{ gap: 3 }}>
            <button
              type="button"
              className="reader-nav-btn"
              aria-label="Step back 10 words"
              data-tooltip="Back 10 words (Shift+Left)"
              disabled={clampedIdx <= 0}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => stepWords(-10)}
            >
              <IconDoubleChevronLeft size={12} />
            </button>
            <button
              type="button"
              className="reader-nav-btn"
              aria-label="Previous word"
              data-tooltip="Previous word (Left)"
              disabled={clampedIdx <= 0}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => stepWords(-1)}
            >
              <IconChevronLeft size={12} />
            </button>
            <button
              type="button"
              className="reader-nav-btn"
              aria-label={isPlaying ? 'Pause RSVP' : 'Play RSVP'}
              data-tooltip="Play / Pause (Space)"
              onMouseDown={(e) => e.preventDefault()}
              onClick={togglePlay}
            >
              {isPlaying ? <IconPause size={12} /> : <IconPlay size={12} />}
            </button>
            <button
              type="button"
              className="reader-nav-btn"
              aria-label="Next word"
              data-tooltip="Next word (Right)"
              disabled={clampedIdx >= tokens.length - 1}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => stepWords(1)}
            >
              <IconChevronRight size={12} />
            </button>
            <button
              type="button"
              className="reader-nav-btn"
              aria-label="Step forward 10 words"
              data-tooltip="Forward 10 words (Shift+Right)"
              disabled={clampedIdx >= tokens.length - 1}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => stepWords(10)}
            >
              <IconDoubleChevronRight size={12} />
            </button>
          </div>

          <div className="reader-nav-center">
            <button
              type="button"
              className="reader-nav-btn"
              aria-label="Decrease WPM"
              data-tooltip="Slower -25 WPM (Down)"
              disabled={wpm <= 150}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => adjustWpm(-25)}
            >
              <IconMinus size={11} />
            </button>
            <span className="reader-nav-count" data-tooltip="Words per minute (Up/Down ±25)">
              {wpm} WPM
            </span>
            <button
              type="button"
              className="reader-nav-btn"
              aria-label="Increase WPM"
              data-tooltip="Faster +25 WPM (Up)"
              disabled={wpm >= 1000}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => adjustWpm(25)}
            >
              <IconPlus size={11} />
            </button>
            {isWide && (
              <span className="reader-hud-meta" data-tooltip="Estimated time remaining at current WPM">
                · ~{formatDurationCompact(remainingSec)} left
              </span>
            )}
          </div>

          <div className="reader-nav-right">
            <span className="reader-nav-count" data-tooltip="Current word / Total words">
              {clampedIdx + 1} / {tokens.length}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}
