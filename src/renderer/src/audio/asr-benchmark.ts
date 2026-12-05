/**
 * asr-benchmark.ts - One-time / manual hardware speed self-test for ASR model tiers.
 *
 * Boots an isolated ASR worker, feeds 5s of 16 kHz synthetic audio in 512-sample chunks,
 * checks RTF <= 0.55 and P95 chunk latency <= 180 ms, and guarantees worker termination.
 */

import type {
  AsrAssetsPayload,
  AsrTierBenchmarkResult,
  VadAssetsPayload,
  VoiceModelTier
} from '../../../shared/types'
import type { AsrWorkerOutMessage } from '../workers/asr.worker'
import type { WorkerLike } from './voice-sync-session'

export const BENCHMARK_MAX_RTF = 0.55
export const BENCHMARK_MAX_P95_CHUNK_MS = 180

export function evaluateBenchmark(
  rtf: number,
  p95ChunkMs: number,
  testedAt = Date.now()
): AsrTierBenchmarkResult {
  const valid =
    Number.isFinite(rtf) &&
    Number.isFinite(p95ChunkMs) &&
    rtf >= 0 &&
    p95ChunkMs >= 0
  const passed = valid && rtf <= BENCHMARK_MAX_RTF && p95ChunkMs <= BENCHMARK_MAX_P95_CHUNK_MS
  return {
    passed,
    rtf: Math.round(rtf * 1000) / 1000,
    p95ChunkMs: Math.round(p95ChunkMs * 10) / 10,
    testedAt
  }
}

export interface AsrBenchmarkRunOptions {
  tier?: VoiceModelTier
  audioDurationSec?: number
  timeoutMs?: number
  createWorker?: () => WorkerLike
  runStudioBenchmark?: () => Promise<AsrTierBenchmarkResult>
  cancelStudioBenchmark?: () => Promise<boolean> | boolean
  loadAssets?: (tier?: VoiceModelTier) => Promise<
    | { ok: true; assets?: AsrAssetsPayload; vadAssets?: VadAssetsPayload }
    | { ok: false; error: string }
  >
}

function defaultCreateWorker(): WorkerLike {
  return new Worker(new URL('../workers/asr.worker.ts', import.meta.url)) as unknown as WorkerLike
}

export class AsrBenchmarkController {
  private worker: WorkerLike | null = null
  private cancelled = false
  private runSeq = 0
  private rejectInFlight: ((err: Error) => void) | null = null

  private cancelStudioFn: (() => Promise<boolean> | boolean) | null = null

  cancel(): void {
    this.runSeq++
    this.cancelled = true
    const reject = this.rejectInFlight
    this.rejectInFlight = null
    this.cleanupWorker()
    if (this.cancelStudioFn) {
      try {
        void this.cancelStudioFn()
      } catch {
        /* ignore */
      }
      this.cancelStudioFn = null
    }
    reject?.(new Error('Speed test cancelled'))
  }

  private cleanupWorker(): void {
    const w = this.worker
    if (!w) return
    this.worker = null
    try {
      w.postMessage({ type: 'dispose' })
    } catch {
      /* ignore */
    }
    w.onmessage = null
    w.onerror = null
    w.onmessageerror = null
    w.terminate()
  }

  async run(options: AsrBenchmarkRunOptions = {}): Promise<AsrTierBenchmarkResult> {
    this.cancel()
    const seq = ++this.runSeq
    this.cancelled = false

    const tier = options.tier ?? 'high-accuracy'
    if (tier === 'studio') {
      const studioRunner = options.runStudioBenchmark ?? (() => window.api.asrStudioBenchmark())
      this.cancelStudioFn =
        options.cancelStudioBenchmark ?? (() => window.api?.asrStudioBenchmarkCancel?.() ?? false)
      try {
        const res = await studioRunner()
        if (this.cancelled || seq !== this.runSeq) {
          throw new Error('Speed test cancelled')
        }
        return res
      } finally {
        if (seq === this.runSeq) {
          this.cancelStudioFn = null
        }
      }
    }

    const audioDurationSec = options.audioDurationSec ?? 5
    const timeoutMs = options.timeoutMs ?? 20000
    const loadAssetsFn = options.loadAssets ?? ((t) => window.api.asrLoadAssets(t))

    const loaded = await loadAssetsFn(tier)
    if (this.cancelled || seq !== this.runSeq) {
      throw new Error('Speed test cancelled')
    }
    if (!loaded.ok || !loaded.assets) {
      throw new Error(loaded.ok ? 'Missing WASM ASR assets' : loaded.error)
    }

    const assets = loaded.assets
    const worker = (options.createWorker ?? defaultCreateWorker)()
    this.worker = worker

    try {
      return await new Promise<AsrTierBenchmarkResult>((resolve, reject) => {
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          this.rejectInFlight = null
          reject(new Error('Hardware speed test timed out'))
        }, timeoutMs)

        const finishResolve = (res: AsrTierBenchmarkResult): void => {
          if (settled) return
          settled = true
          this.rejectInFlight = null
          clearTimeout(timer)
          resolve(res)
        }

        const finishReject = (err: Error): void => {
          if (settled) return
          settled = true
          this.rejectInFlight = null
          clearTimeout(timer)
          reject(err)
        }

        this.rejectInFlight = finishReject

        worker.onmessage = (ev: MessageEvent<AsrWorkerOutMessage>) => {
          if (this.cancelled) {
            finishReject(new Error('Speed test cancelled'))
            return
          }
          const msg = ev.data
          if (!msg) return

          if (msg.type === 'ready') {
            worker.postMessage({ type: 'benchmark', audioDurationSec })
            return
          }

          if (msg.type === 'benchmark_result') {
            finishResolve(evaluateBenchmark(msg.rtf, msg.p95ChunkMs))
            return
          }

          if (msg.type === 'error') {
            finishReject(new Error(msg.error || 'Benchmark failed in ASR worker'))
          }
        }

        worker.onerror = (err: ErrorEvent) => {
          finishReject(new Error(err?.message || 'ASR worker crashed during speed test'))
        }

        const transfer: Transferable[] = [
          assets.glueJs.buffer,
          assets.wasmBinary.buffer,
          assets.encoder.buffer,
          assets.decoder.buffer,
          assets.joiner.buffer,
          assets.tokens.buffer
        ]
        try {
          worker.postMessage({ type: 'init', assets }, transfer)
        } catch (err) {
          finishReject(err instanceof Error ? err : new Error('Failed to start ASR benchmark worker'))
        }
      })
    } finally {
      this.cleanupWorker()
    }
  }
}

