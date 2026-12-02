/**
 * voice-sync-session.ts — Lazy orchestrator connecting:
 *   VoiceCaptureController (M2) -> CrosstalkGate (M1/M2) -> Silero VAD Worker + RingBuffer/Hangover -> ASR Worker (M3) -> VoiceAligner (M1).
 *
 * Zero allocation when Voice-Sync is OFF. Full teardown on stop() or beforeunload.
 */

import type {
  AsrAssetsPayload,
  VadAssetsPayload,
  VoiceAcousticMode,
  VoiceModelTier
} from '../../../shared/types'
import { extractScriptHotwords } from '../lib/hotwords'
import { VoiceAligner } from '../lib/voice-aligner'
import type { AsrWorkerInMessage, AsrWorkerOutMessage } from '../workers/asr.worker'
import type { VadWorkerInMessage, VadWorkerOutMessage } from '../workers/vad.worker'
import { VadHangover } from './vad-gate'
import { VoiceCaptureController, type VoiceCaptureOptions } from './voice-capture'

export interface WorkerLike {
  postMessage(message: AsrWorkerInMessage, transfer?: Transferable[]): void
  terminate(): void
  onmessage: ((ev: MessageEvent<AsrWorkerOutMessage>) => void) | null
  onerror: ((ev: ErrorEvent) => void) | null
  onmessageerror?: ((ev: MessageEvent) => void) | null
}

export interface VadWorkerLike {
  postMessage(message: VadWorkerInMessage, transfer?: Transferable[]): void
  terminate(): void
  onmessage: ((ev: MessageEvent<VadWorkerOutMessage>) => void) | null
  onerror: ((ev: ErrorEvent) => void) | null
  onmessageerror?: ((ev: MessageEvent) => void) | null
}

export interface CaptureControllerLike {
  start(options?: VoiceCaptureOptions): Promise<{ loopbackActive: boolean }>
  stop(): Promise<void>
  recycleFrameBuffer?(pcm16k: Float32Array): void
  isActive(): boolean
}

export interface VoiceSyncSessionOptions {
  scriptText: string
  micDeviceId?: string
  acousticMode?: VoiceAcousticMode
  bleedRatio?: number
  nlmsEnabled?: boolean
  browserDspEnabled?: boolean
  lookaheadWords?: number
  modelTier?: VoiceModelTier
  onAnchorChange?: (anchorWordIndex: number, wordCount: number) => void
  onScrollTargetChange?: (targetWordIndex: number | null, coasting: boolean) => void
  onPartial?: (text: string) => void
  onLevels?: (micRms: number, loopbackRms: number, gateOpen: boolean) => void
  onLoopbackDegraded?: (reason: string) => void
  onError?: (error: string) => void
  bootTimeoutMs?: number
  createWorker?: () => WorkerLike
  createVadWorker?: () => VadWorkerLike
  createCapture?: () => CaptureControllerLike
  loadAssets?: (modelTier?: VoiceModelTier) => Promise<
    | { ok: true; assets: AsrAssetsPayload; vadAssets?: VadAssetsPayload }
    | { ok: false; error: string }
  >
}

interface PendingVadFrame {
  samples: Float32Array | null
  gateOpen: boolean
}

function defaultCreateWorker(): WorkerLike {
  // Classic worker (no { type: 'module' }) so importScripts() works in Electron/Chromium
  return new Worker(new URL('../workers/asr.worker.ts', import.meta.url)) as unknown as WorkerLike
}

function defaultCreateVadWorker(): VadWorkerLike {
  // Classic worker (no { type: 'module' }) so importScripts() works in Electron/Chromium
  return new Worker(new URL('../workers/vad.worker.ts', import.meta.url)) as unknown as VadWorkerLike
}

const SAMPLE_RATE = 16000
const DEV_LOG_EVERY_FRAMES = 160 // ~5.1 s at 512 samples/frame
const IS_DEV = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV)
// ~1.44 s at 32 ms/frame before a mid-utterance CrosstalkGate block flushes ASR
const GATE_SUSTAINED_FLUSH_WINDOWS = 45

export class VoiceSyncSession {
  private active = false
  private workerReady = false
  private vadReady = false
  private capture: CaptureControllerLike | null = null
  private worker: WorkerLike | null = null
  private vadWorker: VadWorkerLike | null = null
  private aligner: VoiceAligner | null = null
  private vadHangover = new VadHangover()
  private pendingVadFrames: PendingVadFrame[] = []
  private pendingVadHead = 0
  private capturedSamples = 0
  private forwardedSamples = 0
  private capturedFrames = 0
  private currentHotwordsKey = ''
  private lastVadSpeaking = false
  private wasCoasting = false
  private options: VoiceSyncSessionOptions | null = null
  private unloadHandler: (() => void) | null = null
  private stopInFlight: Promise<void> | null = null
  private activeBootAbort: (() => void) | null = null
  private epoch = 0
  private asrEpoch = 0
  private vadIgnoreCount = 0
  private pausedGateFrames = 0

  async start(options: VoiceSyncSessionOptions): Promise<{ loopbackActive: boolean }> {
    await this.stop()
    const myEpoch = ++this.epoch

    this.options = options
    this.vadHangover.reset()
    this.pendingVadFrames = []
    this.pendingVadHead = 0
    this.vadIgnoreCount = 0
    this.pausedGateFrames = 0
    this.capturedSamples = 0
    this.forwardedSamples = 0
    this.capturedFrames = 0

    const loadAssetsFn =
      options.loadAssets ?? ((tier) => window.api.asrLoadAssets(tier ?? 'standard'))
    const assetsResult = await loadAssetsFn(options.modelTier)
    if (myEpoch !== this.epoch) {
      return { loopbackActive: false }
    }
    if (!assetsResult.ok) {
      throw new Error(assetsResult.error)
    }

    const acousticMode = options.acousticMode ?? 'auto'
    const aligner = new VoiceAligner({
      acousticMode,
      lookaheadWords: options.lookaheadWords ?? 16
    })
    aligner.setScript(options.scriptText)
    this.aligner = aligner

    const bootTimeoutMs = options.bootTimeoutMs ?? 8000
    const worker = (options.createWorker ?? defaultCreateWorker)()
    this.worker = worker
    const initialHotwords = extractScriptHotwords(options.scriptText)
    this.currentHotwordsKey = initialHotwords.join('\n')
    this.lastVadSpeaking = false
    this.wasCoasting = false

    try {
      await this.bootAsrWorker(worker, assetsResult.assets, initialHotwords, bootTimeoutMs)
      if (myEpoch !== this.epoch) {
        await this.stop()
        return { loopbackActive: false }
      }
      if (assetsResult.vadAssets) {
        const vadWorker = (options.createVadWorker ?? defaultCreateVadWorker)()
        this.vadWorker = vadWorker
        await this.bootVadWorker(vadWorker, assetsResult.vadAssets, bootTimeoutMs)
        if (myEpoch !== this.epoch) {
          await this.stop()
          return { loopbackActive: false }
        }
      }
    } catch (err) {
      await this.stop()
      throw err
    }

    const capture = (options.createCapture ?? (() => new VoiceCaptureController()))()
    this.capture = capture
    this.active = true

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.unloadHandler = () => {
        void this.stop()
      }
      window.addEventListener('beforeunload', this.unloadHandler)
    }

    try {
      const result = await capture.start({
        micDeviceId: options.micDeviceId,
        acousticMode,
        bleedRatio: options.bleedRatio,
        nlmsEnabled: options.nlmsEnabled === true,
        browserDspEnabled: options.browserDspEnabled !== false,
        onLevels: options.onLevels,
        onLoopbackDegraded: (reason) => {
          this.aligner?.setAcousticMode('earphones')
          options.onLoopbackDegraded?.(reason)
        },
        onFrame: (pcm16k, gateOpen, _micRms, loopbackRms, loopbackActive) => {
          if (!this.active || myEpoch !== this.epoch || !this.workerReady || !this.worker) return
          const isLoopbackLive = loopbackActive ?? loopbackRms > 0.012
          this.aligner?.setLoopbackActive(isLoopbackLive)
          this.capturedSamples += pcm16k.length
          this.capturedFrames++

          if (this.vadWorker && this.vadReady) {
            // Transfer pcm16k to VAD worker without copying; vad.worker transfers the buffer back
            this.pendingVadFrames.push({ samples: pcm16k, gateOpen })
            try {
              this.vadWorker.postMessage({ type: 'audio', samples: pcm16k }, [pcm16k.buffer])
            } catch {
              this.pendingVadFrames.pop()
              this.vadReady = false
            }
          } else {
            // Fallback when VAD assets are absent (e.g. legacy tests)
            this.lastVadSpeaking = gateOpen
            this.updateInterpolation(this.lastVadSpeaking, gateOpen)
            if (!gateOpen) return
            this.forwardedSamples += pcm16k.length
            this.worker.postMessage({ type: 'audio', samples: pcm16k }, [pcm16k.buffer])
          }

          if (IS_DEV && this.capturedFrames % DEV_LOG_EVERY_FRAMES === 0) {
            console.debug(
              `[VoiceSync] captured=${(this.capturedSamples / SAMPLE_RATE).toFixed(1)}s forwarded=${(this.forwardedSamples / SAMPLE_RATE).toFixed(1)}s`
            )
          }
        }
      })
      if (myEpoch !== this.epoch) {
        await this.stop()
        return { loopbackActive: false }
      }
      return result
    } catch (err) {
      await this.stop()
      throw err
    }
  }

  private updateInterpolation(vadSpeaking: boolean, gateOpen: boolean): void {
    if (!this.aligner || !this.options?.onScrollTargetChange) return
    const res = this.aligner.stepInterpolation(vadSpeaking, gateOpen)
    if (res.coasting) {
      this.wasCoasting = true
      this.options.onScrollTargetChange(res.targetWordIndex, true)
    } else if (this.wasCoasting) {
      this.wasCoasting = false
      // Pass null so AutoScroller smoothly decays velocity to 0 px/s without reversing
      this.options.onScrollTargetChange(null, false)
    }
  }

  private bootAsrWorker(
    worker: WorkerLike,
    assets: AsrAssetsPayload,
    hotwords: string[],
    bootTimeoutMs: number
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const bootTimer = setTimeout(() => {
        if (!settled) {
          settled = true
          this.activeBootAbort = null
          reject(new Error(`ASR worker boot timed out after ${(bootTimeoutMs / 1000).toFixed(1)}s`))
        }
      }, bootTimeoutMs)

      const finishResolve = (): void => {
        if (settled) return
        settled = true
        this.activeBootAbort = null
        clearTimeout(bootTimer)
        resolve()
      }

      const finishReject = (err: Error): void => {
        if (settled) return
        settled = true
        this.activeBootAbort = null
        clearTimeout(bootTimer)
        reject(err)
      }

      this.activeBootAbort = () => {
        finishReject(new Error('ASR worker boot cancelled'))
      }

      worker.onmessage = (ev: MessageEvent<AsrWorkerOutMessage>) => {
        const msg = ev.data
        if (!msg) return
        if (
          'epoch' in msg &&
          typeof msg.epoch === 'number' &&
          msg.epoch !== this.asrEpoch
        ) {
          return
        }

        if (msg.type === 'ready') {
          this.workerReady = true
          finishResolve()
          return
        }

        if (msg.type === 'error') {
          if (!settled) {
            finishReject(new Error(msg.error))
          } else {
            this.workerReady = false
            this.options?.onError?.(msg.error)
          }
          return
        }

        if (!this.active || !this.aligner) return

        if (msg.type === 'partial') {
          this.options?.onPartial?.(msg.text)
          const prev = this.aligner.getAnchorWordIndex()
          this.aligner.processPartial(msg.text)
          const next = this.aligner.getAnchorWordIndex()
          if (next !== prev) {
            this.wasCoasting = false
            this.options?.onAnchorChange?.(next, this.aligner.getScriptWordCount())
          }
        } else if (msg.type === 'endpoint') {
          this.options?.onPartial?.(msg.text)
          const prev = this.aligner.getAnchorWordIndex()
          this.aligner.processEndpoint(msg.text)
          const next = this.aligner.getAnchorWordIndex()
          if (next !== prev) {
            this.wasCoasting = false
            this.options?.onAnchorChange?.(next, this.aligner.getScriptWordCount())
          }
        }
      }

      worker.onerror = (err: ErrorEvent) => {
        const message = err?.message || 'ASR worker crashed'
        if (!settled) {
          finishReject(new Error(message))
        } else {
          this.workerReady = false
          this.options?.onError?.(message)
        }
      }

      worker.onmessageerror = () => {
        const message = 'ASR worker message deserialization failed'
        if (!settled) {
          finishReject(new Error(message))
        } else {
          this.workerReady = false
          this.options?.onError?.(message)
        }
      }

      const transfer: Transferable[] = [
        assets.glueJs.buffer,
        assets.wasmBinary.buffer,
        assets.encoder.buffer,
        assets.decoder.buffer,
        assets.joiner.buffer,
        assets.tokens.buffer
      ]
      const initEpoch = ++this.asrEpoch
      try {
        worker.postMessage({ type: 'init', assets, hotwords, epoch: initEpoch }, transfer)
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error('Failed to post ASR worker init'))
      }
    })
  }

  private dequeueVadFrame(): PendingVadFrame | undefined {
    if (this.pendingVadHead >= this.pendingVadFrames.length) {
      return undefined
    }
    const item = this.pendingVadFrames[this.pendingVadHead++]
    if (this.pendingVadHead >= this.pendingVadFrames.length) {
      this.pendingVadFrames.length = 0
      this.pendingVadHead = 0
    } else if (this.pendingVadHead > 32 && this.pendingVadHead * 2 >= this.pendingVadFrames.length) {
      this.pendingVadFrames = this.pendingVadFrames.slice(this.pendingVadHead)
      this.pendingVadHead = 0
    }
    return item
  }

  private clearVadQueue(): void {
    this.pendingVadFrames.length = 0
    this.pendingVadHead = 0
  }

  private bootVadWorker(
    vadWorker: VadWorkerLike,
    vadAssets: VadAssetsPayload,
    bootTimeoutMs: number
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const bootTimer = setTimeout(() => {
        if (!settled) {
          settled = true
          this.activeBootAbort = null
          reject(new Error(`VAD worker boot timed out after ${(bootTimeoutMs / 1000).toFixed(1)}s`))
        }
      }, bootTimeoutMs)

      const finishResolve = (): void => {
        if (settled) return
        settled = true
        this.activeBootAbort = null
        clearTimeout(bootTimer)
        resolve()
      }

      const finishReject = (err: Error): void => {
        if (settled) return
        settled = true
        this.activeBootAbort = null
        clearTimeout(bootTimer)
        reject(err)
      }

      this.activeBootAbort = () => {
        finishReject(new Error('VAD worker boot cancelled'))
      }

      vadWorker.onmessage = (ev: MessageEvent<VadWorkerOutMessage>) => {
        const msg = ev.data
        if (!msg) return

        if (msg.type === 'ready') {
          this.vadReady = true
          finishResolve()
          return
        }

        if (msg.type === 'error') {
          if (!settled) {
            finishReject(new Error(msg.error))
          } else {
            this.vadReady = false
            this.clearVadQueue()
            this.options?.onError?.(msg.error)
          }
          return
        }

        if (!this.active || !this.workerReady || !this.worker) return

        if (msg.type === 'speech' || msg.type === 'silence') {
          if (this.vadIgnoreCount > 0) {
            this.vadIgnoreCount--
            if (msg.samples) this.capture?.recycleFrameBuffer?.(msg.samples)
            return
          }
          const item = this.dequeueVadFrame()
          if (!item) return
          const samples = msg.samples ?? item.samples
          item.samples = null
          if (!samples) return

          const rawVadSpeech = msg.type === 'speech'
          this.lastVadSpeaking = rawVadSpeech
          this.updateInterpolation(this.lastVadSpeaking, item.gateOpen)

          if (!item.gateOpen) {
            if (this.vadHangover.getState() === 'silence') {
              // Not in an utterance — feed false so pre-speech ring buffer stays silent
              this.vadHangover.processFrame(samples, false)
              this.pausedGateFrames = 0
            } else {
              // Mid-utterance gate dip: pause forwarding without flushing ASR unless sustained
              this.pausedGateFrames++
              if (this.pausedGateFrames >= GATE_SUSTAINED_FLUSH_WINDOWS) {
                this.vadHangover.reset()
                this.pausedGateFrames = 0
                this.worker.postMessage({ type: 'flush', epoch: this.asrEpoch })
              } else {
                this.capture?.recycleFrameBuffer?.(samples)
              }
            }
            return
          }

          this.pausedGateFrames = 0
          const step = this.vadHangover.processFrame(samples, rawVadSpeech)

          for (const frame of step.forward) {
            this.forwardedSamples += frame.length
            this.worker.postMessage({ type: 'audio', samples: frame }, [frame.buffer])
          }
          if (step.endpoint) {
            this.worker.postMessage({ type: 'flush', epoch: this.asrEpoch })
          }
        }
      }

      vadWorker.onerror = (err: ErrorEvent) => {
        const message = err?.message || 'VAD worker crashed'
        if (!settled) {
          finishReject(new Error(message))
        } else {
          this.vadReady = false
          this.clearVadQueue()
          this.options?.onError?.(message)
        }
      }

      vadWorker.onmessageerror = () => {
        const message = 'VAD worker message deserialization failed'
        if (!settled) {
          finishReject(new Error(message))
        } else {
          this.vadReady = false
          this.clearVadQueue()
          this.options?.onError?.(message)
        }
      }

      const transfer: Transferable[] = [
        vadAssets.vadGlueJs.buffer,
        vadAssets.vadWrapperJs.buffer,
        vadAssets.vadWasmBinary.buffer,
        vadAssets.vadModel.buffer
      ]
      try {
        vadWorker.postMessage({ type: 'init', assets: vadAssets }, transfer)
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error('Failed to post VAD worker init'))
      }
    })
  }

  setScript(text: string): void {
    this.aligner?.setScript(text)
    this.vadHangover.reset()
    this.pausedGateFrames = 0
    this.vadIgnoreCount += this.pendingVadFrames.length - this.pendingVadHead
    this.clearVadQueue()
    this.wasCoasting = false
    const msgEpoch = ++this.asrEpoch
    const hotwords = extractScriptHotwords(text)
    const key = hotwords.join('\n')
    if (key !== this.currentHotwordsKey) {
      this.currentHotwordsKey = key
      this.worker?.postMessage({ type: 'set_hotwords', hotwords, epoch: msgEpoch })
    } else {
      this.worker?.postMessage({ type: 'reset', epoch: msgEpoch })
    }
  }

  appendScript(additionalText: string): void {
    this.aligner?.appendScript(additionalText)
  }

  reanchor(wordIndex: number): void {
    this.aligner?.reanchor(wordIndex)
    this.vadHangover.reset()
    this.pausedGateFrames = 0
    // Bump ASR epoch and reset partial accumulator so pre-scroll words don't replay against the new window
    const msgEpoch = ++this.asrEpoch
    this.worker?.postMessage({ type: 'reset', epoch: msgEpoch })
  }

  getAnchorWordIndex(): number {
    return this.aligner?.getAnchorWordIndex() ?? 0
  }

  isActive(): boolean {
    return this.active
  }

  async stop(): Promise<void> {
    if (this.stopInFlight) {
      await this.stopInFlight
      return
    }
    this.stopInFlight = this.performStop()
    try {
      await this.stopInFlight
    } finally {
      this.stopInFlight = null
    }
  }

  private async performStop(): Promise<void> {
    this.epoch++
    this.asrEpoch++
    if (IS_DEV && this.capturedSamples > 0) {
      console.debug(
        `[VoiceSync] stopped: captured=${(this.capturedSamples / SAMPLE_RATE).toFixed(1)}s forwarded=${(this.forwardedSamples / SAMPLE_RATE).toFixed(1)}s`
      )
    }

    this.activeBootAbort?.()
    this.activeBootAbort = null

    this.active = false
    this.workerReady = false
    this.vadReady = false
    this.lastVadSpeaking = false
    this.wasCoasting = false
    this.currentHotwordsKey = ''
    this.clearVadQueue()
    this.vadIgnoreCount = 0
    this.pausedGateFrames = 0
    this.vadHangover.reset()

    if (
      this.unloadHandler &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('beforeunload', this.unloadHandler)
      this.unloadHandler = null
    }

    if (this.capture) {
      await this.capture.stop().catch(() => {})
      this.capture = null
    }

    if (this.vadWorker) {
      try {
        this.vadWorker.postMessage({ type: 'dispose' })
      } catch {
        /* ignore */
      }
      this.vadWorker.onmessage = null
      this.vadWorker.onerror = null
      this.vadWorker.onmessageerror = null
      this.vadWorker.terminate()
      this.vadWorker = null
    }

    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'dispose' })
      } catch {
        /* ignore */
      }
      this.worker.onmessage = null
      this.worker.onerror = null
      this.worker.onmessageerror = null
      this.worker.terminate()
      this.worker = null
    }

    this.aligner = null
    this.options = null
  }
}
