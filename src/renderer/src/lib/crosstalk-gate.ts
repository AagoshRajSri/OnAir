/**
 * crosstalk-gate.ts — Layer 2 Cross-Talk Bleed Gate.
 *
 * Consumes raw per-frame RMS energy from two channels:
 *   - Channel B (physical microphone)  — computed by AudioWorklet (M2)
 *   - Loopback (Windows WASAPI system playback) — computed from WASAPI tap (M2)
 *
 * Outputs a gate decision (open / gated) used by the voice aligner to decide
 * whether to feed ASR tokens and advance the teleprompter position.
 *
 * Zero DOM, zero audio APIs, zero network — 100% unit-testable with Vitest.
 */

export interface CrosstalkGateConfig {
  /**
   * Acoustic environment mode.
   * 'earphones' — no speaker-to-mic bleed possible; gate based on VAD floor only.
   * 'speakers'  — always apply loopback bleed ratio test.
   * 'auto'      — apply speakers logic only when loopback energy is detectably active;
   *               otherwise behaves like 'earphones'.
   */
  acousticMode?: 'auto' | 'earphones' | 'speakers'
  /**
   * Minimum smoothed mic RMS to open the gate from silence/closed.
   * Default: 0.0025
   */
  vadFloor?: number
  /**
   * Lower mic RMS hysteresis floor to keep an already-open gate open across minor dips.
   * Default: 0.65 * vadFloor (~0.001625)
   */
  vadCloseFloor?: number
  /**
   * Minimum smoothed loopback RMS to consider speakers "active".
   * Default: 0.012
   */
  loopbackActiveThreshold?: number
  /**
   * Lower loopback RMS hysteresis threshold for clearing active speaker status faster.
   * Default: 0.7 * loopbackActiveThreshold (~0.0084)
   */
  loopbackCloseThreshold?: number
  /**
   * Minimum ratio  micRms / (loopbackRms + eps)  to open the gate under active loopback.
   * Default: 1.35
   */
  bleedRatio?: number
  /**
   * Lower ratio hysteresis threshold to keep an already-open gate open under minor fluctuation.
   * Default: Math.max(1.0, 0.8 * bleedRatio) (~1.08)
   */
  bleedCloseRatio?: number
  /**
   * Symmetric EMA override for mic RMS (legacy callers/tests). When unset, uses asymmetric attack/release.
   */
  micAlpha?: number
  /** Fast attack EMA alpha for rising mic speech onset. Default: 0.40 */
  micAttackAlpha?: number
  /** Slower release EMA alpha for falling mic energy. Default: 0.10 */
  micReleaseAlpha?: number
  /**
   * Symmetric EMA override for loopback RMS (legacy callers/tests). When unset, uses asymmetric attack/release.
   */
  loopbackAlpha?: number
  /** Attack EMA alpha for rising loopback energy. Default: 0.35 */
  loopbackAttackAlpha?: number
  /** Release EMA alpha for falling loopback energy (clears faster once playback stops). Default: 0.12 */
  loopbackReleaseAlpha?: number
}

const EPS = 1e-5

export class CrosstalkGate {
  private acousticMode: 'auto' | 'earphones' | 'speakers'
  private readonly vadFloor: number
  private readonly vadCloseFloor: number
  private readonly loopbackActiveThreshold: number
  private readonly loopbackCloseThreshold: number
  private readonly bleedRatio: number
  private readonly bleedCloseRatio: number
  private readonly micAttackAlpha: number
  private readonly micReleaseAlpha: number
  private readonly loopbackAttackAlpha: number
  private readonly loopbackReleaseAlpha: number

  private smoothMicRms = 0
  private smoothLoopbackRms = 0
  private openState = false
  private loopbackActiveState = false

  constructor(config: CrosstalkGateConfig = {}) {
    this.acousticMode = config.acousticMode ?? 'auto'
    this.vadFloor = config.vadFloor ?? 0.0025
    this.vadCloseFloor = config.vadCloseFloor ?? this.vadFloor * 0.65
    this.loopbackActiveThreshold = config.loopbackActiveThreshold ?? 0.012
    this.loopbackCloseThreshold = config.loopbackCloseThreshold ?? this.loopbackActiveThreshold * 0.7
    this.bleedRatio = config.bleedRatio ?? 1.35
    this.bleedCloseRatio = config.bleedCloseRatio ?? Math.max(1.0, this.bleedRatio * 0.8)
    this.micAttackAlpha = config.micAttackAlpha ?? config.micAlpha ?? 0.4
    this.micReleaseAlpha = config.micReleaseAlpha ?? config.micAlpha ?? 0.1
    this.loopbackAttackAlpha = config.loopbackAttackAlpha ?? config.loopbackAlpha ?? 0.35
    this.loopbackReleaseAlpha = config.loopbackReleaseAlpha ?? config.loopbackAlpha ?? 0.12
  }

  // ── Frame updates ────────────────────────────────────────────────────────────

  /** Feed a raw (un-smoothed) mic RMS value using asymmetric attack/release EMA. */
  updateMicRms(rawRms: number): void {
    const alpha = rawRms > this.smoothMicRms ? this.micAttackAlpha : this.micReleaseAlpha
    this.smoothMicRms = alpha * rawRms + (1 - alpha) * this.smoothMicRms
    this._updateGateStates()
  }

  /** Feed a raw loopback (WASAPI system-playback) RMS value using asymmetric attack/release EMA. */
  updateLoopbackRms(rawRms: number): void {
    const alpha =
      rawRms > this.smoothLoopbackRms ? this.loopbackAttackAlpha : this.loopbackReleaseAlpha
    this.smoothLoopbackRms = alpha * rawRms + (1 - alpha) * this.smoothLoopbackRms
    this._updateGateStates()
  }

  private _updateGateStates(): void {
    // 1. Loopback active hysteresis
    if (this.loopbackActiveState) {
      if (this.smoothLoopbackRms <= this.loopbackCloseThreshold) {
        this.loopbackActiveState = false
      }
    } else if (this.smoothLoopbackRms > this.loopbackActiveThreshold) {
      this.loopbackActiveState = true
    }

    // 2. Gate open/close hysteresis (VAD floor + mode-aware bleed ratio)
    const enforceBleed =
      this.acousticMode === 'speakers' ||
      (this.acousticMode === 'auto' && this.loopbackActiveState)

    if (this.openState) {
      if (this.smoothMicRms < this.vadCloseFloor) {
        this.openState = false
        return
      }
      if (enforceBleed) {
        const ratio = this.smoothMicRms / (this.smoothLoopbackRms + EPS)
        if (ratio < this.bleedCloseRatio) {
          this.openState = false
        }
      }
    } else {
      if (this.smoothMicRms < this.vadFloor) {
        return
      }
      if (enforceBleed) {
        const ratio = this.smoothMicRms / (this.smoothLoopbackRms + EPS)
        if (ratio < this.bleedRatio) {
          return
        }
      }
      this.openState = true
    }
  }

  // ── Gate decision ────────────────────────────────────────────────────────────

  /**
   * Returns `true` when the gate is **open** (user is speaking — safe to feed ASR).
   * Returns `false` when **gated** (speaker bleed, remote caller audio, or silence).
   */
  isOpen(): boolean {
    return this.openState
  }

  /** Returns `true` when the gate is **closed** (bleed or silence). Inverse of isOpen(). */
  isGated(): boolean {
    return !this.openState
  }

  // ── Accessors ────────────────────────────────────────────────────────────────

  getSmoothedMicRms(): number {
    return this.smoothMicRms
  }

  getSmoothedLoopbackRms(): number {
    return this.smoothLoopbackRms
  }

  /**
   * Returns `true` while speaker loopback energy exceeds `loopbackActiveThreshold` (with hysteresis).
   * Used in `'auto'` mode to switch between 1-hit (silent) and 2-hit (active playback) confirmation.
   */
  isLoopbackActive(): boolean {
    return this.loopbackActiveState
  }

  setAcousticMode(mode: 'auto' | 'earphones' | 'speakers'): void {
    this.acousticMode = mode
    this._updateGateStates()
  }

  /** Reset both smoothed envelopes and hysteresis latches to initial closed state. */
  reset(): void {
    this.smoothMicRms = 0
    this.smoothLoopbackRms = 0
    this.openState = false
    this.loopbackActiveState = false
  }
}

// ── Standalone utility ───────────────────────────────────────────────────────

/**
 * Compute RMS energy from a PCM audio frame (normalized floats in [-1, 1]).
 * Suitable for use inside an AudioWorkletProcessor (M2).
 */
export function computeRms(frame: Float32Array): number {
  if (frame.length === 0) return 0
  let sum = 0
  for (let i = 0; i < frame.length; i++) {
    sum += frame[i] * frame[i]
  }
  return Math.sqrt(sum / frame.length)
}

/**
 * Lightweight loopback-referenced NLMS bleed suppressor for Channel B.
 * Searches a small lag window across recent loopback samples to account for
 * speaker-to-mic acoustic delay, adapts a scalar coupling gain via NLMS,
 * and subtracts the estimated speaker bleed from the mic frame in-place/copy.
 */
export class LoopbackBleedSuppressor {
  private gain = 0
  private readonly mu: number
  private readonly eps: number

  constructor(mu = 0.2, eps = 1e-4) {
    this.mu = mu
    this.eps = eps
  }

  process(micFrame: Float32Array, loopbackFrame: Float32Array | null): Float32Array {
    if (!loopbackFrame || loopbackFrame.length === 0 || micFrame.length === 0) {
      return micFrame
    }

    const n = Math.min(micFrame.length, loopbackFrame.length)
    // Estimate best integer lag over 0..64 samples (~0..4 ms at 16 kHz)
    let bestLag = 0
    let bestCorr = 0
    for (let lag = 0; lag <= 64; lag += 8) {
      let corr = 0
      const limit = n - lag
      for (let i = 0; i < limit; i += 4) {
        corr += Math.abs(micFrame[i + lag] * loopbackFrame[i])
      }
      if (corr > bestCorr) {
        bestCorr = corr
        bestLag = lag
      }
    }

    let refEnergy = 0
    let cross = 0
    for (let i = bestLag; i < n; i++) {
      const ref = loopbackFrame[i - bestLag]
      refEnergy += ref * ref
      cross += micFrame[i] * ref
    }

    if (refEnergy > this.eps) {
      const targetGain = Math.max(0, Math.min(1.5, cross / (refEnergy + this.eps)))
      this.gain = (1 - this.mu) * this.gain + this.mu * targetGain
    } else {
      this.gain *= 0.95
    }

    if (this.gain < 0.01) return micFrame

    const out = new Float32Array(micFrame.length)
    out.set(micFrame)
    for (let i = bestLag; i < n; i++) {
      out[i] = micFrame[i] - this.gain * loopbackFrame[i - bestLag]
    }
    return out
  }

  getGain(): number {
    return this.gain
  }

  reset(): void {
    this.gain = 0
  }
}

