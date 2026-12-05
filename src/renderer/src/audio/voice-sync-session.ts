/**
 * voice-sync-session.ts - Lazy orchestrator connecting:
 *   VoiceCaptureController (M2) -> CrosstalkGate (M1/M2) -> Silero VAD Worker + RingBuffer/Hangover -> ASR Backend (WASM Worker or Studio Sidecar) -> VoiceAligner (M1).
 *
 * Zero allocation when Voice-Sync is OFF. Full teardown on stop() or beforeunload.
 */

import type {
  AsrAssetsPayload,
  StudioOverloadPayload,
  StudioPaths,
  StudioSessionStartResult,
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

export interface StudioPortLike {
  onmessage: ((ev: MessageEvent) => void) | null
  onmessageerror?: ((ev: MessageEvent) => void) | null
  postMessage(message: unknown): void
  start?: () => void
  close?: () => void
}

export interface AsrBackendEvent {
  type: 'partial' | 'endpoint' | 'error'
  text?: string
  error?: string
  epoch?: number
}

export interface AsrBackend {
  readonly supportsHotwords: boolean
  boot(
    bootTimeoutMs: number,
    initEpoch: number,
    onEvent: (ev: AsrBackendEvent) => void,
    onFatal: (error: string) => void
  ): Promise<void>
  sendAudio(samples: Float32Array, recycle?: (buf: Float32Array) => void): void
  flush(epoch: number): void
  reset(epoch: number): void
  setHotwords?(hotwords: string[], epoch: number): void
  dispose(): Promise<void>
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
  onOverload?: (payload: StudioOverloadPayload) => void
  onError?: (error: string) => void
  bootTimeoutMs?: number
  createWorker?: () => WorkerLike
  createVadWorker?: () => VadWorkerLike
  createCapture?: () => CaptureControllerLike
  createStudioBackend?: () => AsrBackend
  startStudioSession?: () => Promise<StudioSessionStartResult>
  stopStudioSession?: () => Promise<void>
  loadAssets?: (modelTier?: VoiceModelTier) => Promise<
    | {
        ok: true
        assets?: AsrAssetsPayload
        vadAssets?: VadAssetsPayload
        studioPaths?: StudioPaths
      }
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
const DEFAULT_WASM_BOOT_TIMEOUT_MS = 8000
const DEFAULT_STUDIO_BOOT_TIMEOUT_MS = 25000
const STUDIO_COAST_CAP_MS = 650

class WasmWorkerBackend implements AsrBackend {
  readonly supportsHotwords = true
  private worker: WorkerLike | null = null
  private abortBoot: (() => void) | null = null

  constructor(
    private readonly workerFactory: () => WorkerLike,
    private readonly assets: AsrAssetsPayload,
    private readonly hotwords: string[]
  ) {}

  boot(
    bootTimeoutMs: number,
    initEpoch: number,
    onEvent: (ev: AsrBackendEvent) => void,
    onFatal: (error: string) => void
  ): Promise<void> {
    const worker = this.workerFactory()
    this.worker = worker

    return new Promise<void>((resolve, reject) => {
      let settled = false
      const bootTimer = setTimeout(() => {
        if (!settled) {
          settled = true
          this.abortBoot = null
          reject(new Error(`ASR worker boot timed out after ${(bootTimeoutMs / 1000).toFixed(1)}s`))
        }
      }, bootTimeoutMs)

      const finishResolve = (): void => {
        if (settled) return
        settled = true
        this.abortBoot = null
        clearTimeout(bootTimer)
        resolve()
      }

      const finishReject = (err: Error): void => {
        if (settled) return
        settled = true
        this.abortBoot = null
        clearTimeout(bootTimer)
        reject(err)
      }

      this.abortBoot = () => finishReject(new Error('ASR worker boot cancelled'))

      worker.onmessage = (ev: MessageEvent<AsrWorkerOutMessage>) => {
        const msg = ev.data
        if (!msg) return
        if (msg.type === 'ready') {
          finishResolve()
          return
        }
        if (msg.type === 'error') {
          if (!settled) {
            finishReject(new Error(msg.error))
          } else {
            onEvent({ type: 'error', error: msg.error, epoch: msg.epoch })
          }
          return
        }
        if (msg.type === 'partial' || msg.type === 'endpoint') {
          onEvent({ type: msg.type, text: msg.text, epoch: msg.epoch })
        }
      }

      worker.onerror = (err: ErrorEvent) => {
        const message = err?.message || 'ASR worker crashed'
        if (!settled) finishReject(new Error(message))
        else onFatal(message)
      }

      worker.onmessageerror = () => {
        const message = 'ASR worker message deserialization failed'
        if (!settled) finishReject(new Error(message))
        else onFatal(message)
      }

      const transfer: Transferable[] = [
        this.assets.glueJs.buffer,
        this.assets.wasmBinary.buffer,
        this.assets.encoder.buffer,
        this.assets.decoder.buffer,
        this.assets.joiner.buffer,
        this.assets.tokens.buffer
      ]
      try {
        worker.postMessage(
          { type: 'init', assets: this.assets, hotwords: this.hotwords, epoch: initEpoch },
          transfer
        )
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error('Failed to post ASR worker init'))
      }
    })
  }

  sendAudio(samples: Float32Array): void {
    this.worker?.postMessage({ type: 'audio', samples }, [samples.buffer])
  }

  flush(epoch: number): void {
    this.worker?.postMessage({ type: 'flush', epoch })
  }

  reset(epoch: number): void {
    this.worker?.postMessage({ type: 'reset', epoch })
  }

  setHotwords(hotwords: string[], epoch: number): void {
    this.worker?.postMessage({ type: 'set_hotwords', hotwords, epoch })
  }

  async dispose(): Promise<void> {
    this.abortBoot?.()
    this.abortBoot = null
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
  }
}

export class StudioSidecarBackend implements AsrBackend {
  readonly supportsHotwords = false
  private port: StudioPortLike | null = null
  private abortBoot: (() => void) | null = null
  private offOverload: (() => void) | null = null
  private disposed = false

  constructor(
    private readonly startSession: () => Promise<StudioSessionStartResult>,
    private readonly stopSession: () => Promise<void>,
    private readonly onOverload?: (payload: StudioOverloadPayload) => void,
    private readonly subscribeOverload?: (cb: (payload: StudioOverloadPayload) => void) => () => void
  ) {}

  async boot(
    bootTimeoutMs: number,
    initEpoch: number,
    onEvent: (ev: AsrBackendEvent) => void,
    onFatal: (error: string) => void
  ): Promise<void> {
    this.disposed = false
    const bufferedPorts = new Map<string, StudioPortLike>()
    let expectedToken: string | null = null
    let portListener: ((ev: MessageEvent) => void) | null = null
    let resolvePort!: (port: StudioPortLike) => void
    let rejectPort!: (err: Error) => void

    const portPromise = new Promise<StudioPortLike>((res, rej) => {
      resolvePort = res
      rejectPort = rej
    })

    const cleanupPortWaiter = (): void => {
      if (portListener && typeof window !== 'undefined') {
        window.removeEventListener('message', portListener)
      }
      portListener = null
      for (const unused of bufferedPorts.values()) {
        try { unused.close?.() } catch { /* ignore */ }
      }
      bufferedPorts.clear()
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      portListener = (ev: MessageEvent) => {
        if (ev.source !== window) return
        const data = ev.data as { type?: unknown; token?: unknown } | null
        if (!data || data.type !== 'onair:studio-port' || typeof data.token !== 'string') return
        const incoming = ev.ports?.[0] as unknown as StudioPortLike | undefined
        if (!incoming) return
        if (expectedToken && data.token === expectedToken) {
          cleanupPortWaiter()
          resolvePort(incoming)
        } else {
          bufferedPorts.set(data.token, incoming)
        }
      }
      window.addEventListener('message', portListener)
    }

    if (this.subscribeOverload && this.onOverload) {
      this.offOverload = this.subscribeOverload((payload) => {
        if (!this.disposed) this.onOverload?.(payload)
      })
    }

    let bootTimer: ReturnType<typeof setTimeout> | null = null
    let settled = false

    const finishFail = (err: Error): void => {
      if (settled) return
      settled = true
      this.abortBoot = null
      if (bootTimer) clearTimeout(bootTimer)
      cleanupPortWaiter()
      rejectPort(err)
    }

    this.abortBoot = () => finishFail(new Error('Studio engine boot cancelled'))
    bootTimer = setTimeout(() => {
      finishFail(new Error(`Studio engine boot timed out after ${(bootTimeoutMs / 1000).toFixed(1)}s`))
    }, bootTimeoutMs)

    try {
      const started = await this.startSession()
      if (this.disposed) {
        const err = new Error('Studio engine boot cancelled')
        finishFail(err)
        await portPromise.catch(() => {})
        throw err
      }
      if (!started.ok) {
        const err = new Error(started.error)
        finishFail(err)
        await portPromise.catch(() => {})
        throw err
      }

      expectedToken = started.token
      const alreadyBuffered = bufferedPorts.get(started.token)
      if (alreadyBuffered) {
        bufferedPorts.delete(started.token)
        cleanupPortWaiter()
        settled = true
        clearTimeout(bootTimer)
        resolvePort(alreadyBuffered)
      }

      const port = await portPromise
      settled = true
      this.abortBoot = null
      clearTimeout(bootTimer)
      if (this.disposed) {
        try { port.close?.() } catch { /* ignore */ }
        throw new Error('Studio engine boot cancelled')
      }

      this.port = port
      port.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as
          | {
              type?: string
              text?: string
              error?: string
              epoch?: number
              rollingRtf?: number
              p95DecodeMs?: number
              queuedAudioMs?: number
            }
          | null
        if (!msg || this.disposed) return
        if (msg.type === 'partial' || msg.type === 'endpoint') {
          onEvent({ type: msg.type, text: msg.text ?? '', epoch: msg.epoch })
        } else if (msg.type === 'overload') {
          this.onOverload?.({
            rollingRtf: msg.rollingRtf ?? 0,
            p95DecodeMs: msg.p95DecodeMs ?? 0,
            queuedAudioMs: msg.queuedAudioMs ?? 0
          })
        } else if (msg.type === 'error') {
          onFatal(msg.error || 'Studio inference error')
        }
      }
      port.onmessageerror = () => {
        onFatal('Studio MessagePort deserialization failed')
      }
      port.start?.()
      port.postMessage({ type: 'reset', epoch: initEpoch })
    } catch (err) {
      finishFail(err instanceof Error ? err : new Error('Failed to start Studio engine'))
      throw err
    }
  }

  sendAudio(samples: Float32Array, recycle?: (buf: Float32Array) => void): void {
    try {
      this.port?.postMessage({ type: 'audio', samples })
    } finally {
      // Cross-process MessagePort clones rather than detaches; always recycle pooled buffer back to AudioWorklet
      recycle?.(samples)
    }
  }

  flush(epoch: number): void {
    this.port?.postMessage({ type: 'flush', epoch })
  }

  reset(epoch: number): void {
    this.port?.postMessage({ type: 'reset', epoch })
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.abortBoot?.()
    this.abortBoot = null
    this.offOverload?.()
    this.offOverload = null
    if (this.port) {
      try {
        this.port.postMessage({ type: 'dispose' })
      } catch {
        /* ignore */
      }
      this.port.onmessage = null
      this.port.onmessageerror = null
      try {
        this.port.close?.()
      } catch {
        /* ignore */
      }
      this.port = null
    }
    await this.stopSession().catch(() => {})
  }
}

export class VoiceSyncSession {
  private active = false
  private backendReady = false
  private vadReady = false
  private capture: CaptureControllerLike | null = null
  private backend: AsrBackend | null = null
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
  private activeVadBootAbort: (() => void) | null = null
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

    const tier: VoiceModelTier = options.modelTier ?? 'standard'
    const loadAssetsFn =
      options.loadAssets ?? ((t) => window.api.asrLoadAssets(t ?? 'standard'))
    const assetsResult = await loadAssetsFn(tier)
    if (myEpoch !== this.epoch) {
      return { loopbackActive: false }
    }
    if (!assetsResult.ok) {
      throw new Error(assetsResult.error)
    }

    const acousticMode = options.acousticMode ?? 'auto'
    const aligner = new VoiceAligner({
      acousticMode,
      lookaheadWords: options.lookaheadWords ?? 16,
      ...(tier === 'studio' ? { coastCapMs: STUDIO_COAST_CAP_MS } : {})
    })
    aligner.setScript(options.scriptText)
    this.aligner = aligner

    let backend: AsrBackend
    let initialHotwords: string[] = []
    if (tier === 'studio') {
      backend = (options.createStudioBackend ??
        (() =>
          new StudioSidecarBackend(
            options.startStudioSession ?? (() => window.api.studioSessionStart()),
            options.stopStudioSession ?? (() => window.api.studioSessionStop()),
            options.onOverload,
            (cb) => window.api?.onStudioOverload?.(cb) ?? (() => {})
          )))()
      this.currentHotwordsKey = ''
    } else {
      if (!assetsResult.assets) {
        throw new Error('WASM ASR assets unavailable')
      }
      initialHotwords = extractScriptHotwords(options.scriptText)
      this.currentHotwordsKey = initialHotwords.join('\n')
      backend = new WasmWorkerBackend(
        options.createWorker ?? defaultCreateWorker,
        assetsResult.assets,
        initialHotwords
      )
    }

    this.backend = backend
    this.lastVadSpeaking = false
    this.wasCoasting = false

    const bootTimeoutMs =
      options.bootTimeoutMs ??
      (tier === 'studio' ? DEFAULT_STUDIO_BOOT_TIMEOUT_MS : DEFAULT_WASM_BOOT_TIMEOUT_MS)
    const initEpoch = ++this.asrEpoch

    try {
      await backend.boot(
        bootTimeoutMs,
        initEpoch,
        (msg) => {
          if (
            typeof msg.epoch === 'number' &&
            msg.epoch !== this.asrEpoch
          ) {
            return
          }
          if (msg.type === 'error') {
            this.backendReady = false
            this.options?.onError?.(msg.error || 'ASR engine error')
            return
          }
          if (!this.active || !this.aligner) return
          if (msg.type === 'partial' && msg.text) {
            this.options?.onPartial?.(msg.text)
            const prev = this.aligner.getAnchorWordIndex()
            this.aligner.processPartial(msg.text)
            const next = this.aligner.getAnchorWordIndex()
            if (next !== prev) {
              this.wasCoasting = false
              this.options?.onAnchorChange?.(next, this.aligner.getScriptWordCount())
            }
          } else if (msg.type === 'endpoint' && msg.text) {
            this.options?.onPartial?.(msg.text)
            const prev = this.aligner.getAnchorWordIndex()
            this.aligner.processEndpoint(msg.text)
            const next = this.aligner.getAnchorWordIndex()
            if (next !== prev) {
              this.wasCoasting = false
              this.options?.onAnchorChange?.(next, this.aligner.getScriptWordCount())
            }
          }
        },
        (fatalErr) => {
          this.backendReady = false
          this.options?.onError?.(fatalErr)
        }
      )

      if (myEpoch !== this.epoch) {
        await this.stop()
        return { loopbackActive: false }
      }
      this.backendReady = true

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
          if (!this.active || myEpoch !== this.epoch || !this.backendReady || !this.backend) return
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
            this.backend.sendAudio(pcm16k, (buf) => this.capture?.recycleFrameBuffer?.(buf))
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
          this.activeVadBootAbort = null
          reject(new Error(`VAD worker boot timed out after ${(bootTimeoutMs / 1000).toFixed(1)}s`))
        }
      }, bootTimeoutMs)

      const finishResolve = (): void => {
        if (settled) return
        settled = true
        this.activeVadBootAbort = null
        clearTimeout(bootTimer)
        resolve()
      }

      const finishReject = (err: Error): void => {
        if (settled) return
        settled = true
        this.activeVadBootAbort = null
        clearTimeout(bootTimer)
        reject(err)
      }

      this.activeVadBootAbort = () => {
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

        if (!this.active || !this.backendReady || !this.backend) return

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
              // Not in an utterance, feed false so pre-speech ring buffer stays silent
              this.vadHangover.processFrame(samples, false)
              this.pausedGateFrames = 0
            } else {
              // Mid-utterance gate dip: pause forwarding without flushing ASR unless sustained
              this.pausedGateFrames++
              if (this.pausedGateFrames >= GATE_SUSTAINED_FLUSH_WINDOWS) {
                this.vadHangover.reset()
                this.pausedGateFrames = 0
                this.backend.flush(this.asrEpoch)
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
            this.backend.sendAudio(frame, (buf) => this.capture?.recycleFrameBuffer?.(buf))
          }
          if (step.endpoint) {
            this.backend.flush(this.asrEpoch)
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
    if (!this.backend) return

    if (this.backend.supportsHotwords && this.backend.setHotwords) {
      const hotwords = extractScriptHotwords(text)
      const key = hotwords.join('\n')
      if (key !== this.currentHotwordsKey) {
        this.currentHotwordsKey = key
        this.backend.setHotwords(hotwords, msgEpoch)
        return
      }
    }
    this.backend.reset(msgEpoch)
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
    this.backend?.reset(msgEpoch)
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

    this.activeVadBootAbort?.()
    this.activeVadBootAbort = null

    this.active = false
    this.backendReady = false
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

    if (this.backend) {
      await this.backend.dispose().catch(() => {})
      this.backend = null
    }

    this.aligner = null
    this.options = null
  }
}
