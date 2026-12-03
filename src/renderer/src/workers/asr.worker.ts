/**
 * asr.worker.ts - Offline Streaming ASR Web Worker (sherpa-onnx WASM).
 *
 * Zero-fetch Emscripten boot:
 *   1. Receives { glueJs, wasmBinary, encoder, decoder, joiner, tokens } via
 *      zero-copy Transferable postMessage.
 *   2. Writes model files into Emscripten MEMFS in onRuntimeInitialized (FS.writeFile).
 *   3. Loads glueJs via Blob URL + importScripts() and revokes the Blob URL
 *      immediately after.
 *   4. Supports script-conditioned hotwords via `modified_beam_search` + `/hotwords.txt`
 *      when encodable terms are provided, falling back cleanly to `greedy_search`.
 */

import type { AsrAssetsPayload } from '../../../shared/types'
import { encodeHotwordsForTokensTxt } from '../lib/hotwords'

interface SherpaOnlineStream {
  acceptWaveform(sampleRate: number, samples: Float32Array): void
  inputFinished?(): void
  free(): void
}

interface SherpaOnlineRecognizer {
  createStream(): SherpaOnlineStream
  isReady(stream: SherpaOnlineStream): boolean
  decode(stream: SherpaOnlineStream): void
  isEndpoint(stream: SherpaOnlineStream): boolean
  reset(stream: SherpaOnlineStream): void
  getResult(stream: SherpaOnlineStream): { text?: string }
  free(): void
}

interface SherpaModule {
  wasmBinary?: Uint8Array
  getPreloadedPackage?: (name: string, size: number) => ArrayBuffer
  preRun?: Array<() => void>
  onRuntimeInitialized?: () => void
  onAbort?: (what: unknown) => void
  FS?: {
    writeFile(path: string, data: Uint8Array | string): void
    unlink?(path: string): void
  }
}

type WorkerGlobal = typeof globalThis & {
  Module?: SherpaModule
  FS?: {
    writeFile(path: string, data: Uint8Array | string): void
    unlink?(path: string): void
  }
  createOnlineRecognizer?: (
    module: SherpaModule,
    config: Record<string, unknown>
  ) => SherpaOnlineRecognizer
  importScripts?: (...urls: string[]) => void
  postMessage: (message: unknown, transfer?: Transferable[]) => void
}

export type AsrWorkerInMessage =
  | { type: 'init'; assets: AsrAssetsPayload; hotwords?: string[]; epoch?: number }
  | { type: 'set_hotwords'; hotwords: string[]; epoch?: number }
  | { type: 'audio'; samples: Float32Array }
  | { type: 'benchmark'; audioDurationSec?: number }
  | { type: 'flush'; epoch?: number }
  | { type: 'reset'; epoch?: number }
  | { type: 'dispose' }

export type AsrWorkerOutMessage =
  | { type: 'ready'; epoch?: number }
  | { type: 'partial'; text: string; epoch?: number }
  | { type: 'endpoint'; text: string; epoch?: number }
  | { type: 'benchmark_result'; rtf: number; p95ChunkMs: number }
  | { type: 'error'; error: string; epoch?: number }
  | { type: 'disposed' }

const workerGlobal = globalThis as WorkerGlobal

let recognizer: SherpaOnlineRecognizer | null = null
let stream: SherpaOnlineStream | null = null
let cachedModule: SherpaModule | null = null
let cachedTokensText = ''
let currentHotwordsEncoded = ''
let lastPartialText = ''
let currentEpoch = 0
// Kept at 700 ms: real Node.js WASM decode check on both models showed en-2023-06-21-int8
// passes at >=350 ms, whereas zipformer-en-kroko-2025-08-06 clips final words even at 500 ms.
const FLUSH_ZERO_SAMPLES = Math.round(16000 * 0.7)
const FLUSH_ZEROS = new Float32Array(FLUSH_ZERO_SAMPLES)

function postOut(msg: AsrWorkerOutMessage): void {
  if (
    msg.type === 'ready' ||
    msg.type === 'partial' ||
    msg.type === 'endpoint' ||
    msg.type === 'error'
  ) {
    workerGlobal.postMessage({ ...msg, epoch: currentEpoch })
  } else {
    workerGlobal.postMessage(msg)
  }
}

function disposeRecognizer(): void {
  if (stream) {
    try {
      stream.free()
    } catch {
      /* ignore */
    }
    stream = null
  }
  if (recognizer) {
    try {
      recognizer.free()
    } catch {
      /* ignore */
    }
    recognizer = null
  }
  lastPartialText = ''
}

function buildRecognizer(hotwords?: string[]): void {
  if (!cachedModule) {
    throw new Error('ASR runtime is not initialized')
  }
  const fsApi = cachedModule.FS ?? workerGlobal.FS
  const createFn = workerGlobal.createOnlineRecognizer
  if (typeof createFn !== 'function') {
    throw new Error('createOnlineRecognizer missing from ASR WASM glue')
  }

  const encoded =
    hotwords && hotwords.length > 0 && cachedTokensText
      ? encodeHotwordsForTokensTxt(hotwords, cachedTokensText)
      : ''

  if (recognizer && stream && encoded === currentHotwordsEncoded) {
    recognizer.reset(stream)
    lastPartialText = ''
    return
  }

  disposeRecognizer()
  currentHotwordsEncoded = encoded

  const useHotwords = Boolean(encoded && fsApi)
  if (useHotwords && fsApi) {
    fsApi.writeFile('/hotwords.txt', new TextEncoder().encode(encoded))
  }

  recognizer = createFn(cachedModule, {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: '/encoder.onnx',
        decoder: '/decoder.onnx',
        joiner: '/joiner.onnx'
      },
      tokens: '/tokens.txt',
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
      modelType: ''
    },
    decodingMethod: useHotwords ? 'modified_beam_search' : 'greedy_search',
    ...(useHotwords
      ? {
          maxActivePaths: 4,
          hotwordsFile: '/hotwords.txt',
          hotwordsScore: 1.5
        }
      : {}),
    enableEndpoint: 1
  })
  try {
    stream = recognizer.createStream()
  } catch (err) {
    disposeRecognizer()
    throw err
  }
}

function handleInit(assets: AsrAssetsPayload, hotwords?: string[]): void {
  disposeRecognizer()
  cachedModule = null
  cachedTokensText = ''
  currentHotwordsEncoded = ''

  let wasmBinary: Uint8Array | null = assets.wasmBinary
  let encoder: Uint8Array | null = assets.encoder
  let decoder: Uint8Array | null = assets.decoder
  let joiner: Uint8Array | null = assets.joiner
  let tokens: Uint8Array | null = assets.tokens
  let glueJs: Uint8Array | null = assets.glueJs

  const moduleObj: SherpaModule = {
    wasmBinary,
    // Bypass Emscripten --preload-file data-package request inside Blob worker
    getPreloadedPackage: () => new ArrayBuffer(0),
    onAbort: (what: unknown) => {
      postOut({
        type: 'error',
        error: `ASR WASM aborted: ${String(what ?? 'unknown error')}`
      })
    },
    onRuntimeInitialized: () => {
      try {
        const fsApi = moduleObj.FS ?? workerGlobal.FS
        if (!fsApi) {
          throw new Error('Emscripten MEMFS is unavailable')
        }
        if (!encoder || !decoder || !joiner || !tokens) {
          throw new Error('ASR model asset payload unavailable')
        }
        fsApi.writeFile('/encoder.onnx', encoder)
        fsApi.writeFile('/decoder.onnx', decoder)
        fsApi.writeFile('/joiner.onnx', joiner)
        fsApi.writeFile('/tokens.txt', tokens)

        cachedTokensText = new TextDecoder().decode(tokens)
        // Release raw JS asset views once copied into Emscripten MEMFS (~84-202 MB saved)
        encoder = null
        decoder = null
        joiner = null
        tokens = null
        wasmBinary = null
        delete moduleObj.wasmBinary
        delete moduleObj.onRuntimeInitialized

        cachedModule = moduleObj
        buildRecognizer(hotwords)
        postOut({ type: 'ready' })
      } catch (err) {
        encoder = null
        decoder = null
        joiner = null
        tokens = null
        wasmBinary = null
        disposeRecognizer()
        cachedModule = null
        cachedTokensText = ''
        currentHotwordsEncoded = ''
        delete moduleObj.wasmBinary
        delete moduleObj.onRuntimeInitialized
        workerGlobal.Module = undefined
        postOut({
          type: 'error',
          error: err instanceof Error ? err.message : 'Failed to initialize ASR recognizer'
        })
      }
    }
  }

  workerGlobal.Module = moduleObj

  const glueCopy = new Uint8Array(glueJs.byteLength)
  glueCopy.set(glueJs)
  glueJs = null
  const blobUrl = URL.createObjectURL(
    new Blob([glueCopy], { type: 'application/javascript' })
  )
  try {
    workerGlobal.importScripts?.(blobUrl)
  } catch (err) {
    encoder = null
    decoder = null
    joiner = null
    tokens = null
    wasmBinary = null
    delete moduleObj.wasmBinary
    delete moduleObj.onRuntimeInitialized
    workerGlobal.Module = undefined
    postOut({
      type: 'error',
      error: err instanceof Error ? err.message : 'Failed to load ASR WASM glue script'
    })
  } finally {
    URL.revokeObjectURL(blobUrl)
  }
}

function handleAudio(samples: Float32Array): void {
  if (!recognizer || !stream || samples.length === 0) return

  stream.acceptWaveform(16000, samples)
  while (recognizer.isReady(stream)) {
    recognizer.decode(stream)
  }

  const res = recognizer.getResult(stream)
  const text = (res?.text ?? '').trim()

  if (text && text !== lastPartialText) {
    lastPartialText = text
    postOut({ type: 'partial', text })
  }

  if (recognizer.isEndpoint(stream)) {
    const finalText = text || lastPartialText
    if (finalText) {
      postOut({ type: 'endpoint', text: finalText })
    }
    recognizer.reset(stream)
    lastPartialText = ''
  }
}

function handleBenchmark(audioDurationSec = 5): void {
  if (!recognizer || !stream) {
    postOut({ type: 'error', error: 'ASR runtime is not initialized for benchmark' })
    return
  }

  const clampedSec = Math.max(1, Math.min(10, Number.isFinite(audioDurationSec) ? audioDurationSec : 5))
  const chunkSize = 512
  const totalChunks = Math.max(1, Math.round((clampedSec * 16000) / chunkSize))
  const actualSec = (totalChunks * chunkSize) / 16000

  recognizer.reset(stream)
  lastPartialText = ''

  const chunk = new Float32Array(chunkSize)
  const chunkTimesMs: number[] = []
  const tStart = performance.now()

  for (let c = 0; c < totalChunks; c++) {
    const baseSample = c * chunkSize
    for (let i = 0; i < chunkSize; i++) {
      const t = (baseSample + i) / 16000
      chunk[i] = 0.08 * Math.sin(2 * Math.PI * 180 * t) + 0.04 * Math.sin(2 * Math.PI * 520 * t)
    }
    const tChunk0 = performance.now()
    stream.acceptWaveform(16000, chunk)
    while (recognizer.isReady(stream)) {
      recognizer.decode(stream)
    }
    chunkTimesMs.push(performance.now() - tChunk0)
  }

  const totalElapsedMs = performance.now() - tStart
  recognizer.reset(stream)
  lastPartialText = ''

  chunkTimesMs.sort((a, b) => a - b)
  const p95Idx = Math.min(
    chunkTimesMs.length - 1,
    Math.floor(0.95 * (chunkTimesMs.length - 1))
  )
  const p95ChunkMs = chunkTimesMs[p95Idx] ?? 0
  const rtf = (totalElapsedMs / 1000) / actualSec

  postOut({ type: 'benchmark_result', rtf, p95ChunkMs })
}

function handleFlush(): void {
  if (!recognizer || !stream) return

  stream.acceptWaveform(16000, FLUSH_ZEROS)
  stream.inputFinished?.()

  while (recognizer.isReady(stream)) {
    recognizer.decode(stream)
  }

  const res = recognizer.getResult(stream)
  const text = (res?.text ?? '').trim()
  const finalText = text || lastPartialText
  if (finalText) {
    postOut({ type: 'endpoint', text: finalText })
  }
  recognizer.reset(stream)
  lastPartialText = ''
}

workerGlobal.addEventListener('error', (ev: ErrorEvent) => {
  postOut({
    type: 'error',
    error: ev?.message || 'Uncaught ASR worker error'
  })
})

workerGlobal.addEventListener('unhandledrejection', (ev: PromiseRejectionEvent) => {
  const reason = ev?.reason
  postOut({
    type: 'error',
    error: reason instanceof Error ? reason.message : String(reason || 'Unhandled ASR worker rejection')
  })
})

workerGlobal.addEventListener('message', (ev: MessageEvent<AsrWorkerInMessage>) => {
  const msg = ev.data
  if (!msg) return

  switch (msg.type) {
    case 'init':
      if (typeof msg.epoch === 'number') currentEpoch = msg.epoch
      handleInit(msg.assets, msg.hotwords)
      break
    case 'set_hotwords':
      if (typeof msg.epoch === 'number') currentEpoch = msg.epoch
      if (cachedModule) {
        try {
          buildRecognizer(msg.hotwords)
        } catch (err) {
          postOut({
            type: 'error',
            error: err instanceof Error ? err.message : 'Failed to update ASR hotwords'
          })
        }
      }
      break
    case 'audio':
      handleAudio(msg.samples)
      break
    case 'benchmark':
      handleBenchmark(msg.audioDurationSec)
      break
    case 'flush':
      if (typeof msg.epoch === 'number') currentEpoch = msg.epoch
      handleFlush()
      break
    case 'reset':
      if (typeof msg.epoch === 'number') currentEpoch = msg.epoch
      if (recognizer && stream) {
        recognizer.reset(stream)
        lastPartialText = ''
      }
      break
    case 'dispose': {
      const fsApi = cachedModule?.FS ?? workerGlobal.FS
      disposeRecognizer()
      if (fsApi?.unlink) {
        for (const p of ['/encoder.onnx', '/decoder.onnx', '/joiner.onnx', '/tokens.txt', '/hotwords.txt']) {
          try {
            fsApi.unlink(p)
          } catch {
            /* ignore if absent */
          }
        }
      }
      cachedModule = null
      cachedTokensText = ''
      currentHotwordsEncoded = ''
      workerGlobal.Module = undefined
      workerGlobal.createOnlineRecognizer = undefined
      postOut({ type: 'disposed' })
      break
    }
  }
})
