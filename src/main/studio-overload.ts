import type { StudioOverloadPayload } from '../shared/types'

export const STUDIO_OVERLOAD_WINDOW_CHUNKS = 10
export const STUDIO_OVERLOAD_RTF_THRESHOLD = 0.9
export const STUDIO_OVERLOAD_SUSTAINED_WINDOWS = 2
export const STUDIO_OVERLOAD_MAX_QUEUE_MS = 2000

/**
 * Tracks rolling 10-chunk decode RTF and queued audio depth for Studio overload detection.
 */
export class StudioOverloadTracker {
  private windowChunks = 0
  private windowDecodeMsSum = 0
  private windowAudioMsSum = 0
  private consecutiveOverloadWindows = 0
  private readonly recentDecodeTimesMs: number[] = []

  reset(): void {
    this.windowChunks = 0
    this.windowDecodeMsSum = 0
    this.windowAudioMsSum = 0
    this.consecutiveOverloadWindows = 0
    this.recentDecodeTimesMs.length = 0
  }

  record(decodeMs: number, audioMs: number, queuedAudioMs = 0): StudioOverloadPayload | null {
    this.windowChunks++
    this.windowDecodeMsSum += decodeMs
    this.windowAudioMsSum += Math.max(1, audioMs)
    this.recentDecodeTimesMs.push(decodeMs)
    if (this.recentDecodeTimesMs.length > STUDIO_OVERLOAD_WINDOW_CHUNKS) {
      this.recentDecodeTimesMs.shift()
    }

    if (queuedAudioMs > STUDIO_OVERLOAD_MAX_QUEUE_MS) {
      const sorted = [...this.recentDecodeTimesMs].sort((a, b) => a - b)
      const p95 =
        sorted[Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)))] ?? decodeMs
      const rollingRtf =
        this.windowAudioMsSum > 0 ? this.windowDecodeMsSum / this.windowAudioMsSum : 0
      this.reset()
      return { rollingRtf, p95DecodeMs: p95, queuedAudioMs }
    }

    if (this.windowChunks >= STUDIO_OVERLOAD_WINDOW_CHUNKS) {
      const rollingRtf =
        this.windowAudioMsSum > 0 ? this.windowDecodeMsSum / this.windowAudioMsSum : 0
      let payload: StudioOverloadPayload | null = null
      if (rollingRtf > STUDIO_OVERLOAD_RTF_THRESHOLD) {
        this.consecutiveOverloadWindows++
        if (this.consecutiveOverloadWindows >= STUDIO_OVERLOAD_SUSTAINED_WINDOWS) {
          const sorted = [...this.recentDecodeTimesMs].sort((a, b) => a - b)
          const p95 =
            sorted[Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)))] ?? decodeMs
          payload = { rollingRtf, p95DecodeMs: p95, queuedAudioMs }
          this.consecutiveOverloadWindows = 0
        }
      } else {
        this.consecutiveOverloadWindows = 0
      }
      this.windowChunks = 0
      this.windowDecodeMsSum = 0
      this.windowAudioMsSum = 0
      return payload
    }

    return null
  }
}

