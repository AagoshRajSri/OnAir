/**
 * vad-gate.ts - Pure pre-speech ring buffer + post-speech hangover state machine.
 *
 * Bridges raw 512-sample 16 kHz frames + Silero VAD decisions to the streaming ASR:
 *   - Pre-speech ring buffer: 10 × 512 samples = 5,120 samples (320 ms)
 *   - Post-speech hangover:    6 × 512 samples = 3,072 samples (192 ms)
 *   - Non-speech frames:      0 samples forwarded to ASR
 *   - On hangover expiry:     signals `endpoint: true` so ASR flushes tail zeros + inputFinished()
 *
 * Zero DOM, zero Worker globals - 100% unit-testable with Vitest.
 */

export const VAD_PRE_SPEECH_WINDOWS = 10 // 10 × 512 = 5120 samples = 320 ms
export const VAD_HANGOVER_WINDOWS = 6    // 6 × 512 = 3072 samples = 192 ms

export type VadGateState = 'silence' | 'speech' | 'hangover'

/** Fixed-capacity circular buffer preserving insertion order on drain. */
export class RingBuffer<T> {
  private readonly buf: Array<T | undefined>
  private head = 0
  private count = 0

  constructor(readonly capacity: number) {
    if (capacity < 0 || !Number.isInteger(capacity)) {
      throw new Error(`Invalid RingBuffer capacity: ${capacity}`)
    }
    this.buf = new Array<T | undefined>(capacity)
  }

  push(item: T): void {
    if (this.capacity === 0) return
    const writeIdx = (this.head + this.count) % this.capacity
    this.buf[writeIdx] = item
    if (this.count < this.capacity) {
      this.count++
    } else {
      this.head = (this.head + 1) % this.capacity
    }
  }

  drain(): T[] {
    if (this.count === 0) return []
    const out: T[] = new Array<T>(this.count)
    for (let i = 0; i < this.count; i++) {
      const idx = (this.head + i) % this.capacity
      out[i] = this.buf[idx] as T
      this.buf[idx] = undefined
    }
    this.head = 0
    this.count = 0
    return out
  }

  size(): number {
    return this.count
  }

  clear(): void {
    this.buf.fill(undefined)
    this.head = 0
    this.count = 0
  }
}

export interface VadStepResult {
  /** Ordered 512-sample frames to forward to ASR for this step. */
  forward: Float32Array[]
  /** True when hangover just expired, so caller should flush tail zeros + inputFinished(). */
  endpoint: boolean
}

const EMPTY_FORWARD: Float32Array[] = []

export class VadHangover {
  private state: VadGateState = 'silence'
  private remainingHangover = 0
  private readonly ring: RingBuffer<Float32Array>
  private readonly hangoverWindows: number
  private readonly singleForward: Float32Array[] = []
  private readonly stepResult: VadStepResult = { forward: EMPTY_FORWARD, endpoint: false }

  constructor(
    preSpeechWindows = VAD_PRE_SPEECH_WINDOWS,
    hangoverWindows = VAD_HANGOVER_WINDOWS
  ) {
    this.ring = new RingBuffer<Float32Array>(preSpeechWindows)
    this.hangoverWindows = Math.max(0, Math.floor(hangoverWindows))
  }

  getState(): VadGateState {
    return this.state
  }

  processFrame(samples: Float32Array, isSpeech: boolean): VadStepResult {
    if (isSpeech) {
      if (this.state === 'silence') {
        const pre = this.ring.drain()
        this.state = 'speech'
        this.remainingHangover = this.hangoverWindows
        pre.push(samples)
        this.stepResult.forward = pre
        this.stepResult.endpoint = false
        return this.stepResult
      }
      this.state = 'speech'
      this.remainingHangover = this.hangoverWindows
      this.singleForward[0] = samples
      this.stepResult.forward = this.singleForward
      this.stepResult.endpoint = false
      return this.stepResult
    }

    // isSpeech === false
    if (this.state === 'silence') {
      this.ring.push(samples)
      this.singleForward.length = 0
      this.stepResult.forward = EMPTY_FORWARD
      this.stepResult.endpoint = false
      return this.stepResult
    }

    if (this.hangoverWindows === 0) {
      this.state = 'silence'
      this.remainingHangover = 0
      this.singleForward.length = 0
      this.stepResult.forward = EMPTY_FORWARD
      this.stepResult.endpoint = true
      return this.stepResult
    }

    if (this.state === 'speech') {
      this.state = 'hangover'
      this.remainingHangover = this.hangoverWindows - 1
    } else {
      this.remainingHangover--
    }

    this.singleForward[0] = samples
    this.stepResult.forward = this.singleForward
    if (this.remainingHangover <= 0) {
      this.state = 'silence'
      this.remainingHangover = 0
      this.stepResult.endpoint = true
      return this.stepResult
    }

    this.stepResult.endpoint = false
    return this.stepResult
  }

  reset(): void {
    this.state = 'silence'
    this.remainingHangover = 0
    this.singleForward.length = 0
    this.stepResult.forward = EMPTY_FORWARD
    this.stepResult.endpoint = false
    this.ring.clear()
  }
}

