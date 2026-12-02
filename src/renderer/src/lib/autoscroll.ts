// lib/autoscroll.ts — RAF-based auto-scroll with optional Section 9 Smoothness metrics

export type SmoothnessCallback = (avgFps: number, over33Pct: number) => void

let scrollMetricsEnabled = false

export function setScrollMetricsEnabled(enabled: boolean): void {
  scrollMetricsEnabled = enabled
}

export function isMetricsTrackingEnabled(): boolean {
  return scrollMetricsEnabled
}

// ── Voice PD controller constants ────────────────────────────────────────────
/** Proportional gain: px of positional error → px/s of velocity. */
const VOICE_KP = 3.0
/** Derivative-on-measurement damping gain applied to measured velocity (-KD * velocity). */
const VOICE_KD = 0.18
/** Maximum catch-up / deceleration speed in px/s. */
const VOICE_VMAX = 400
/** Deadzone in px: errors smaller than this decay velocity toward 0. */
const VOICE_DEAD_PX = 1.5
/** Velocity below which it is snapped to 0 to avoid micro-drift. */
const VOICE_VMIN_PX_S = 0.5
/** Velocity convergence rate coefficient (per-second). Higher = faster smoothing. */
const VOICE_SMOOTH_HZ = 12
/** Manual-scroll cooldown before voice drive resumes, in ms. */
export const VOICE_COOLDOWN_MS = 1500
/** Exponential decay rate for velocity when cooling down or no target. */
const VOICE_DECAY_RATE = 0.05

export class AutoScroller {
  private rafId: number | null = null
  private pos = 0
  private lastAppliedScroll = 0
  private lastTimestamp = 0
  private container: HTMLElement | null = null
  private onEnd: (() => void) | null = null
  private onSmoothness: SmoothnessCallback | null = null
  private frameDeltas: number[] = []
  private elapsedMs = 0
  private streaming = false
  private loop = false
  private hoverPaused = false
  public speed = 60 // px/s

  // ── Voice PD controller state ─────────────────────────────────────────────
  private voiceMode = false
  private mainScrollActive = false
  private voiceTargetScrollTop: number | null = null
  private voicePos = 0
  private voiceVelocityPxS = 0
  private voiceManualCooldownUntil = 0
  private onVoiceReanchor: ((scrollTop: number) => void) | null = null

  setStreaming(streaming: boolean): void {
    this.streaming = streaming
  }

  setLoop(loop: boolean): void {
    this.loop = loop
  }

  /** Sync internal scroll accumulators after a programmatic scrollTop assignment. */
  syncScrollPosition(scrollTop: number): void {
    this.pos = scrollTop
    this.voicePos = scrollTop
    this.lastAppliedScroll = scrollTop
    this.voiceVelocityPxS = 0
  }

  /** Temporarily pause/resume scrolling on pointer hover without terminating the scroll session. */
  setHoverPaused(paused: boolean): void {
    if (this.voiceMode && paused) return
    if (this.hoverPaused === paused) return
    this.hoverPaused = paused
    if (paused) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId)
        this.rafId = null
      }
      return
    }
    if (this.container && this.rafId === null) {
      this.pos = this.container.scrollTop
      this.voicePos = this.pos
      this.lastAppliedScroll = this.pos
      this.lastTimestamp = performance.now()
      this.rafId = requestAnimationFrame(this.tick)
    }
  }

  start(
    container: HTMLElement,
    speed: number,
    onEnd: () => void,
    onSmoothness?: SmoothnessCallback
  ): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.stop()
    this.mainScrollActive = true
    this.container = container
    this.speed = speed
    this.onEnd = onEnd
    this.onSmoothness = onSmoothness ?? null
    this.pos = container.scrollTop
    this.lastAppliedScroll = this.pos
    this.lastTimestamp = performance.now()
    this.frameDeltas = []
    this.elapsedMs = 0
    this.rafId = requestAnimationFrame(this.tick)
  }

  stop(): void {
    this.mainScrollActive = false
    if (this.voiceMode) {
      // Voice mode keeps the RAF alive — only reset constant-velocity state
      this.voiceVelocityPxS = 0
      this.frameDeltas = []
      this.elapsedMs = 0
      this.onEnd = null
      this.onSmoothness = null
      return
    }
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.hoverPaused = false
    this.lastAppliedScroll = 0
    this.container = null
    this.frameDeltas = []
    this.elapsedMs = 0
  }

  isRunning(): boolean {
    return this.rafId !== null || this.hoverPaused
  }

  // ── Voice PD controller public API ─────────────────────────────────────────

  private lastReanchorAt = -Infinity
  private pendingReanchorScrollTop: number | null = null

  /**
   * Arm the PD voice controller.
   * When voice mode is active, `tick()` uses PD-driven velocity instead of
   * constant speed.  Kicks off the RAF loop if it isn't already running.
   *
   * @param container  The same scroll container used by `start()`.
   * @param onReanchor Callback fired after a manual scroll cooldown with the
   *                   current scrollTop, so the caller can re-anchor anchorWordIndex.
   */
  startVoice(container: HTMLElement, onReanchor?: (scrollTop: number) => void): void {
    this.hoverPaused = false
    this.voiceMode = true
    this.container = container
    this.pos = container.scrollTop
    this.voicePos = this.pos
    this.lastAppliedScroll = this.pos
    this.voiceVelocityPxS = 0
    this.voiceManualCooldownUntil = 0
    this.lastReanchorAt = -Infinity
    this.pendingReanchorScrollTop = null
    this.onVoiceReanchor = onReanchor ?? null
    // Kick RAF if not already running
    if (this.rafId === null) {
      this.lastTimestamp = performance.now()
      this.rafId = requestAnimationFrame(this.tick)
    }
  }

  /**
   * Disarm the PD voice controller.
   * Stops the RAF loop if the main scroll is also inactive.
   */
  stopVoice(): void {
    this.voiceMode = false
    this.voiceTargetScrollTop = null
    this.voiceVelocityPxS = 0
    this.lastReanchorAt = -Infinity
    this.pendingReanchorScrollTop = null
    this.onVoiceReanchor = null
    // Stop RAF only if the main constant-velocity scroll is also inactive
    if (!this.mainScrollActive && this.rafId !== null) {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
      this.hoverPaused = false
      this.lastAppliedScroll = 0
      this.container = null
    }
  }

  /**
   * Update the PD controller's target scroll position.
   * Pass `null` to let velocity decay to 0 (e.g., during cross-talk gate / pause).
   *
   * Caller computes:
   *   targetScrollTop = wordContentY − container.clientHeight × FOCUS_FRACTION
   * where `wordContentY` is the target word's Y offset within the scroll content.
   */
  setVoiceTargetScrollTop(target: number | null): void {
    this.voiceTargetScrollTop = target
  }

  /**
   * Whether the PD voice controller is currently armed.
   */
  isVoiceActive(): boolean {
    return this.voiceMode
  }

  setSpeed(speed: number): void {
    this.speed = speed
  }

  private tick = (timestamp: number): void => {
    if (!this.container || this.hoverPaused) return

    const deltaMs = timestamp - this.lastTimestamp
    const stepMs = Math.min(50, Math.max(0, deltaMs))
    const deltaSec = stepMs / 1000
    this.lastTimestamp = timestamp

    if (scrollMetricsEnabled && deltaMs > 0 && deltaMs <= 1000) {
      this.frameDeltas.push(deltaMs)
      this.elapsedMs += deltaMs

      if (this.elapsedMs >= 10_000 && this.frameDeltas.length > 0) {
        const totalFrames = this.frameDeltas.length
        const avgFps = (totalFrames * 1000) / this.elapsedMs
        const over33Count = this.frameDeltas.filter((d) => d > 33).length
        const over33Pct = (over33Count / totalFrames) * 100

        this.onSmoothness?.(avgFps, over33Pct)
        this.frameDeltas = []
        this.elapsedMs = 0
      }
    }

    const maxScroll = Math.max(0, this.container.scrollHeight - this.container.clientHeight)
    const currentScroll = this.container.scrollTop

    // Sync only on deliberate external/manual scroll rather than DPI rounding or temporary maxScroll clamping
    const clampedByMax = this.lastAppliedScroll > maxScroll && Math.abs(currentScroll - maxScroll) <= 3
    const isExternalScroll = !clampedByMax && Math.abs(currentScroll - this.lastAppliedScroll) > 3

    // ── Voice PD controller ───────────────────────────────────────────────────
    if (this.voiceMode) {
      const now = timestamp

      // Detect manual scroll (externally changed scrollTop > 3px since last apply)
      if (isExternalScroll) {
        this.voiceManualCooldownUntil = now + VOICE_COOLDOWN_MS
        this.voicePos = currentScroll
        this.voiceVelocityPxS = 0
        if (now - this.lastReanchorAt >= 150) {
          this.lastReanchorAt = now
          this.pendingReanchorScrollTop = null
          this.onVoiceReanchor?.(currentScroll)
        } else {
          this.pendingReanchorScrollTop = currentScroll
        }
      } else if (this.pendingReanchorScrollTop !== null && now - this.lastReanchorAt >= 150) {
        const pending = this.pendingReanchorScrollTop
        this.pendingReanchorScrollTop = null
        this.lastReanchorAt = now
        this.onVoiceReanchor?.(pending)
      }

      const isCoolingDown = now < this.voiceManualCooldownUntil

      if (!isCoolingDown && this.voiceTargetScrollTop !== null) {
        const clampedTarget = Math.max(0, Math.min(maxScroll, this.voiceTargetScrollTop))
        const err = clampedTarget - this.voicePos
        if (Math.abs(err) > VOICE_DEAD_PX) {
          // Derivative-on-measurement (-KD * velocity) eliminates setpoint step kicks
          const rawVel = VOICE_KP * err - VOICE_KD * this.voiceVelocityPxS
          const targetVel = Math.max(-VOICE_VMAX, Math.min(VOICE_VMAX, rawVel))
          // Smooth velocity with first-order lag (VOICE_SMOOTH_HZ Hz convergence rate)
          const alpha = Math.min(1, deltaSec * VOICE_SMOOTH_HZ)
          this.voiceVelocityPxS += (targetVel - this.voiceVelocityPxS) * alpha
        } else {
          // Within deadzone: exponential velocity decay toward 0
          this.voiceVelocityPxS *= Math.pow(VOICE_DECAY_RATE, deltaSec)
          if (Math.abs(this.voiceVelocityPxS) < VOICE_VMIN_PX_S) {
            this.voiceVelocityPxS = 0
          }
        }
      } else {
        // Cooling down or no target: exponential velocity decay without stale derivative kick
        this.voiceVelocityPxS *= Math.pow(VOICE_DECAY_RATE, deltaSec)
        if (Math.abs(this.voiceVelocityPxS) < VOICE_VMIN_PX_S) {
          this.voiceVelocityPxS = 0
        }
      }

      // Apply PD velocity using sub-pixel voicePos accumulator to avoid integer scrollTop stalling
      if (Math.abs(this.voiceVelocityPxS) >= VOICE_VMIN_PX_S) {
        this.voicePos = Math.max(0, Math.min(maxScroll, this.voicePos + this.voiceVelocityPxS * deltaSec))
        this.container.scrollTop = this.voicePos
        this.lastAppliedScroll = this.container.scrollTop
      } else {
        this.voicePos = currentScroll
        // Prevent next tick from mistaking inactivity as manual scroll
        this.lastAppliedScroll = currentScroll
      }

      this.rafId = requestAnimationFrame(this.tick)
      return // skip constant-velocity logic below
    }
    // ── End voice PD controller ───────────────────────────────────────────────

    if (isExternalScroll) {
      this.pos = currentScroll
    }

    this.pos = Math.min(maxScroll, this.pos + this.speed * deltaSec)
    this.container.scrollTop = this.pos
    this.lastAppliedScroll = this.container.scrollTop

    if (this.pos >= maxScroll - 0.5) {
      if (this.streaming) {
        this.pos = maxScroll
        this.container.scrollTop = this.pos
        this.lastAppliedScroll = this.container.scrollTop
        this.rafId = requestAnimationFrame(this.tick)
        return
      }
      if (this.loop && maxScroll > 0) {
        this.pos = 0
        this.container.scrollTop = 0
        this.lastAppliedScroll = 0
        this.lastTimestamp = timestamp
        this.rafId = requestAnimationFrame(this.tick)
        return
      }
      this.stop()
      this.onEnd?.()
      return
    }

    this.rafId = requestAnimationFrame(this.tick)
  }
}
