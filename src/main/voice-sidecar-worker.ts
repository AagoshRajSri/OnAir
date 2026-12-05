import { createRequire } from 'module'
import * as path from 'path'
import { performance } from 'perf_hooks'
import { StudioOverloadTracker } from './studio-overload'

interface SherpaNativeAddon {
  version?: string
  onnxruntimeVersion?: string
  createOnlineRecognizer(config: Record<string, unknown>): unknown
  createOnlineStream(recognizer: unknown): unknown
  acceptWaveformOnline(stream: unknown, wave: { samples: Float32Array; sampleRate: number }): void
  isOnlineStreamReady(recognizer: unknown, stream: unknown): boolean
  decodeOnlineStream(recognizer: unknown, stream: unknown): void
  getOnlineStreamResultAsJson(recognizer: unknown, stream: unknown): string
  isEndpoint(recognizer: unknown, stream: unknown): boolean
  reset(recognizer: unknown, stream: unknown): void
  inputFinished(stream: unknown): void
}

interface ParentControlMessage {
  type: 'probe' | 'init' | 'benchmark' | 'dispose'
  runtimeDir?: string
  modelDir?: string
  numThreads?: number
  warmupChunks?: number
  measureChunks?: number
  epoch?: number
}

type AudioPortInMessage =
  | { type: 'audio'; samples: Float32Array }
  | { type: 'flush'; epoch?: number }
  | { type: 'reset'; epoch?: number }
  | { type: 'dispose' }

interface MessagePortLike {
  on(event: 'message', listener: (ev: { data: AudioPortInMessage }) => void): void
  on(event: 'close', listener: () => void): void
  postMessage(message: unknown): void
  start(): void
  close(): void
}

const SAMPLE_RATE = 16000

let addon: SherpaNativeAddon | null = null
let recognizer: unknown = null
let stream: unknown = null
let activePort: MessagePortLike | null = null
let currentEpoch = 0
let lastPartialText = ''
let disposed = false

// Rolling decode telemetry across 560 ms encoder steps
let pendingAudioMs = 0
const overloadTracker = new StudioOverloadTracker()

function postPort(msg: Record<string, unknown>): void {
  if (!activePort || disposed) return
  try {
    activePort.postMessage({ ...msg, epoch: currentEpoch })
  } catch {
    /* ignore closed port */
  }
}

function postParent(msg: Record<string, unknown>): void {
  try {
    process.parentPort?.postMessage(msg)
  } catch {
    /* ignore */
  }
}

function loadNativeAddon(runtimeDir: string): SherpaNativeAddon {
  const existingPath = process.env.PATH || ''
  if (!existingPath.startsWith(runtimeDir)) {
    process.env.PATH = `${runtimeDir};${existingPath}`
  }
  const req = createRequire(path.join(runtimeDir, 'sherpa-onnx.node'))
  return req(path.join(runtimeDir, 'sherpa-onnx.node')) as SherpaNativeAddon
}

function initRecognizer(runtimeDir: string, modelDir: string, numThreads = 4): void {
  addon = loadNativeAddon(runtimeDir)
  recognizer = addon.createOnlineRecognizer({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 128 },
    modelConfig: {
      transducer: {
        encoder: path.join(modelDir, 'encoder.int8.onnx'),
        decoder: path.join(modelDir, 'decoder.int8.onnx'),
        joiner: path.join(modelDir, 'joiner.int8.onnx')
      },
      tokens: path.join(modelDir, 'tokens.txt'),
      numThreads,
      provider: 'cpu',
      debug: 0,
      modelType: 'nemotron'
    },
    decodingMethod: 'greedy_search',
    enableEndpoint: 1
  })
  stream = addon.createOnlineStream(recognizer)
  lastPartialText = ''
  resetOverloadCounters()
}

function resetOverloadCounters(): void {
  pendingAudioMs = 0
  overloadTracker.reset()
}

function recordDecodeBurst(decodeMs: number, audioMs: number, queuedAudioMs = 0): void {
  const overloadPayload = overloadTracker.record(decodeMs, audioMs, queuedAudioMs)
  if (overloadPayload) {
    postPort({ type: 'overload', ...overloadPayload })
  }
}

function handleAudio(samples: Float32Array): void {
  if (!addon || !recognizer || !stream || !samples || samples.length === 0) return

  const frameMs = (samples.length / SAMPLE_RATE) * 1000
  pendingAudioMs += frameMs
  addon.acceptWaveformOnline(stream, { samples, sampleRate: SAMPLE_RATE })

  let didDecode = false
  let decodeElapsedMs = 0
  while (addon.isOnlineStreamReady(recognizer, stream)) {
    didDecode = true
    const t0 = performance.now()
    addon.decodeOnlineStream(recognizer, stream)
    decodeElapsedMs += performance.now() - t0
  }

  if (didDecode) {
    recordDecodeBurst(decodeElapsedMs, pendingAudioMs, Math.max(0, pendingAudioMs - 560))
    pendingAudioMs = 0
  }

  const parsed = JSON.parse(addon.getOnlineStreamResultAsJson(recognizer, stream)) as {
    text?: string
  }
  const text = (parsed?.text ?? '').trim()
  if (text && text !== lastPartialText) {
    lastPartialText = text
    postPort({ type: 'partial', text })
  }

  if (addon.isEndpoint(recognizer, stream)) {
    const finalText = text || lastPartialText
    if (finalText) {
      postPort({ type: 'endpoint', text: finalText })
    }
    addon.reset(recognizer, stream)
    lastPartialText = ''
  }
}

function handleFlush(): void {
  if (!addon || !recognizer || !stream) return
  addon.inputFinished(stream)
  while (addon.isOnlineStreamReady(recognizer, stream)) {
    addon.decodeOnlineStream(recognizer, stream)
  }
  const parsed = JSON.parse(addon.getOnlineStreamResultAsJson(recognizer, stream)) as {
    text?: string
  }
  const finalText = ((parsed?.text ?? '').trim()) || lastPartialText
  if (finalText) {
    postPort({ type: 'endpoint', text: finalText })
  }
  addon.reset(recognizer, stream)
  lastPartialText = ''
  pendingAudioMs = 0
}

function runSyntheticSpeechBenchmark(warmupChunks = 2, measureChunks = 12): void {
  if (!addon || !recognizer || !stream) {
    postParent({ type: 'error', error: 'Studio recognizer not initialized' })
    return
  }

  const chunkSamples = Math.round(SAMPLE_RATE * 0.56) // 560 ms encoder step (8,960 samples)
  const chunk = new Float32Array(chunkSamples)
  const totalChunks = warmupChunks + measureChunks
  const decodeTimes: number[] = []
  let measuredElapsedMs = 0

  addon.reset(recognizer, stream)
  for (let c = 0; c < totalChunks; c++) {
    // Generate modulated multi-harmonic formant bursts mimicking syllable cadences
    for (let i = 0; i < chunkSamples; i++) {
      const t = (c * chunkSamples + i) / SAMPLE_RATE
      const env = Math.sin(2 * Math.PI * 3.8 * t) > -0.2 ? 1.0 : 0.12
      chunk[i] =
        env *
        (0.11 * Math.sin(2 * Math.PI * 165 * t) +
          0.07 * Math.sin(2 * Math.PI * 540 * t) +
          0.04 * Math.sin(2 * Math.PI * 1420 * t))
    }

    const t0 = performance.now()
    addon.acceptWaveformOnline(stream, { samples: chunk, sampleRate: SAMPLE_RATE })
    while (addon.isOnlineStreamReady(recognizer, stream)) {
      addon.decodeOnlineStream(recognizer, stream)
    }
    const elapsed = performance.now() - t0
    if (c >= warmupChunks) {
      decodeTimes.push(elapsed)
      measuredElapsedMs += elapsed
    }
  }
  addon.inputFinished(stream)
  while (addon.isOnlineStreamReady(recognizer, stream)) {
    addon.decodeOnlineStream(recognizer, stream)
  }
  addon.reset(recognizer, stream)

  decodeTimes.sort((a, b) => a - b)
  const p95Idx = Math.min(decodeTimes.length - 1, Math.floor(0.95 * (decodeTimes.length - 1)))
  const p95ChunkMs = decodeTimes[p95Idx] ?? 0
  const measuredAudioSec = (measureChunks * chunkSamples) / SAMPLE_RATE
  const rtf = (measuredElapsedMs / 1000) / Math.max(0.1, measuredAudioSec)

  postParent({ type: 'benchmark_result', rtf, p95ChunkMs })
}

function cleanupAndExit(code = 0): void {
  if (disposed) return
  disposed = true
  try {
    activePort?.close()
  } catch {
    /* ignore */
  }
  activePort = null
  stream = null
  recognizer = null
  addon = null
  process.exit(code)
}

process.parentPort?.on('message', (ev) => {
  const msg = ev.data as ParentControlMessage | undefined
  if (!msg) return

  try {
    if (msg.type === 'probe') {
      if (!msg.runtimeDir) throw new Error('Missing runtimeDir for probe')
      const loaded = loadNativeAddon(msg.runtimeDir)
      postParent({
        type: 'probe_ok',
        version: loaded.version ?? 'unknown',
        ortVersion: loaded.onnxruntimeVersion ?? 'unknown'
      })
      cleanupAndExit(0)
      return
    }

    if (msg.type === 'init' || msg.type === 'benchmark') {
      if (!msg.runtimeDir || !msg.modelDir) {
        throw new Error('Missing Studio runtimeDir or modelDir')
      }
      if (typeof msg.epoch === 'number') currentEpoch = msg.epoch
      initRecognizer(msg.runtimeDir, msg.modelDir, msg.numThreads ?? 4)

      const incomingPort = (ev.ports && ev.ports[0]) as unknown as MessagePortLike | undefined
      if (incomingPort) {
        activePort = incomingPort
        incomingPort.on('message', (portEv) => {
          const cmd = portEv.data
          if (!cmd || disposed) return
          try {
            switch (cmd.type) {
              case 'audio':
                handleAudio(cmd.samples)
                break
              case 'flush':
                if (typeof cmd.epoch === 'number') currentEpoch = cmd.epoch
                handleFlush()
                break
              case 'reset':
                if (typeof cmd.epoch === 'number') currentEpoch = cmd.epoch
                if (addon && recognizer && stream) {
                  addon.reset(recognizer, stream)
                }
                lastPartialText = ''
                resetOverloadCounters()
                break
              case 'dispose':
                cleanupAndExit(0)
                break
            }
          } catch (err) {
            postPort({
              type: 'error',
              error: err instanceof Error ? err.message : 'Studio decode error'
            })
          }
        })
        incomingPort.on('close', () => cleanupAndExit(0))
        incomingPort.start()
      }

      if (msg.type === 'benchmark') {
        runSyntheticSpeechBenchmark(msg.warmupChunks ?? 2, msg.measureChunks ?? 12)
        cleanupAndExit(0)
      } else {
        postParent({ type: 'ready' })
      }
      return
    }

    if (msg.type === 'dispose') {
      cleanupAndExit(0)
    }
  } catch (err) {
    postParent({
      type: 'error',
      error: err instanceof Error ? err.message : 'Studio sidecar failure'
    })
    cleanupAndExit(1)
  }
})

