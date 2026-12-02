/**
 * vad.worker.ts — Offline Voice Activity Detection Web Worker (sherpa-onnx Silero VAD v5 WASM).
 *
 * Classic worker (no { type: 'module' }) — importScripts() works in Electron/Chromium.
 *
 * Zero-fetch Emscripten boot (same pattern as asr.worker.ts):
 *   1. Receives { vadGlueJs, vadWrapperJs, vadWasmBinary, vadModel } via Transferable.
 *   2. Sets getPreloadedPackage bypass so Emscripten loadPackage IIFE skips fetch.
 *   3. Writes silero_vad_v5.onnx into MEMFS in onRuntimeInitialized.
 *   4. Creates Vad via createVad() from sherpa-onnx-vad.js wrapper.
 *   5. Posts { type: 'ready' } when done.
 *
 * Per-frame protocol (512-sample 16 kHz Float32Array frames):
 *   Input:  { type: 'audio', samples: Float32Array }
 *   Output: { type: 'speech' }   — VAD says speech is active this frame
 *           { type: 'silence' }  — VAD says silence / no speech
 *           { type: 'ready' }    — boot complete
 *           { type: 'error', error: string }
 */

import type { VadAssetsPayload } from '../../../shared/types'

type WorkerGlobal = typeof globalThis & {
  Module?: Record<string, unknown>
  FS?: {
    writeFile(path: string, data: Uint8Array): void
    unlink?(path: string): void
  }
  createVad?: (module: Record<string, unknown>, config: Record<string, unknown>) => SherpaVad
  importScripts?: (...urls: string[]) => void
  postMessage: (message: unknown, transfer?: Transferable[]) => void
}

interface SherpaVad {
  acceptWaveform(samples: Float32Array): void
  isDetected(): boolean
  isEmpty(): boolean
  pop(): void
  free(): void
}

export type VadWorkerInMessage =
  | { type: 'init'; assets: VadAssetsPayload }
  | { type: 'audio'; samples: Float32Array }
  | { type: 'dispose' }

export type VadWorkerOutMessage =
  | { type: 'ready' }
  | { type: 'speech'; samples?: Float32Array }
  | { type: 'silence'; samples?: Float32Array }
  | { type: 'error'; error: string }
  | { type: 'disposed' }

const workerGlobal = globalThis as WorkerGlobal

let vad: SherpaVad | null = null
let cachedModule: Record<string, unknown> | null = null

function postOut(msg: VadWorkerOutMessage, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    workerGlobal.postMessage(msg, transfer)
  } else {
    workerGlobal.postMessage(msg)
  }
}

function handleInit(assets: VadAssetsPayload): void {
  if (vad) {
    try { vad.free() } catch { /* ignore */ }
    vad = null
  }

  let vadWasmBinary: Uint8Array | null = assets.vadWasmBinary
  let vadModel: Uint8Array | null = assets.vadModel
  let vadGlueJs: Uint8Array | null = assets.vadGlueJs
  let vadWrapperJs: Uint8Array | null = assets.vadWrapperJs

  const moduleObj: Record<string, unknown> = {
    wasmBinary: vadWasmBinary,
    // Bypass Emscripten --preload-file data-package fetch inside Blob worker
    getPreloadedPackage: () => new ArrayBuffer(0),
    onAbort: (what: unknown) => {
      postOut({ type: 'error', error: `VAD WASM aborted: ${String(what ?? 'unknown')}` })
    },
    onRuntimeInitialized: () => {
      try {
        const fsApi = (moduleObj as { FS?: { writeFile(p: string, d: Uint8Array): void } }).FS
          ?? workerGlobal.FS
        if (!fsApi) throw new Error('Emscripten MEMFS unavailable in VAD worker')
        if (!vadModel) throw new Error('VAD model payload unavailable')

        // Write silero_vad_v5.onnx into MEMFS — verified compatible with v1.13.6 VAD WASM
        fsApi.writeFile('/silero_vad_v5.onnx', vadModel)
        vadModel = null
        vadWasmBinary = null
        delete moduleObj.wasmBinary
        delete moduleObj.onRuntimeInitialized

        const createFn = workerGlobal.createVad
        if (typeof createFn !== 'function') {
          throw new Error('createVad missing from VAD WASM glue — vadWrapperJs may not have loaded')
        }

        cachedModule = moduleObj
        vad = createFn(moduleObj, {
          sileroVad: {
            model: '/silero_vad_v5.onnx',
            threshold: 0.5,
            minSilenceDuration: 0.3,
            minSpeechDuration: 0.1,
            maxSpeechDuration: 20,
            windowSize: 512
          },
          sampleRate: 16000,
          numThreads: 1,
          provider: 'cpu',
          debug: 0,
          bufferSizeInSeconds: 60
        })

        postOut({ type: 'ready' })
      } catch (err) {
        vadModel = null
        vadWasmBinary = null
        cachedModule = null
        delete moduleObj.wasmBinary
        delete moduleObj.onRuntimeInitialized
        workerGlobal.Module = undefined
        postOut({
          type: 'error',
          error: err instanceof Error ? err.message : 'Failed to initialize VAD'
        })
      }
    }
  }

  workerGlobal.Module = moduleObj

  // Load WASM glue (which writes Model export) + VAD wrapper (which exports createVad / Vad)
  // Both are concatenated and loaded as one blob to avoid a second importScripts call
  const glueLen = vadGlueJs.byteLength
  const wrapLen = vadWrapperJs.byteLength
  const sep = new Uint8Array([10]) // '\n'
  const combined = new Uint8Array(glueLen + 1 + wrapLen)
  combined.set(vadGlueJs, 0)
  combined.set(sep, glueLen)
  combined.set(vadWrapperJs, glueLen + 1)
  vadGlueJs = null
  vadWrapperJs = null

  const blobUrl = URL.createObjectURL(new Blob([combined], { type: 'application/javascript' }))
  try {
    workerGlobal.importScripts?.(blobUrl)
  } catch (err) {
    vadModel = null
    vadWasmBinary = null
    cachedModule = null
    delete moduleObj.wasmBinary
    delete moduleObj.onRuntimeInitialized
    workerGlobal.Module = undefined
    postOut({
      type: 'error',
      error: err instanceof Error ? err.message : 'Failed to load VAD WASM glue script'
    })
  } finally {
    URL.revokeObjectURL(blobUrl)
  }
}

function handleAudio(samples: Float32Array): void {
  if (!vad || samples.length === 0) return
  vad.acceptWaveform(samples)
  // isDetected() returns true while speech is ongoing (real-time gate);
  // return the transferred buffer back to the main thread for zero-copy reuse.
  const isSpeech = vad.isDetected()
  // Drain completed segment vectors so WASM heap does not grow unboundedly (~3.8 MB/min of speech)
  while (!vad.isEmpty()) {
    vad.pop()
  }
  postOut({ type: isSpeech ? 'speech' : 'silence', samples }, [samples.buffer])
}

workerGlobal.addEventListener('error', (ev: ErrorEvent) => {
  postOut({ type: 'error', error: ev?.message || 'Uncaught VAD worker error' })
})

workerGlobal.addEventListener('unhandledrejection', (ev: PromiseRejectionEvent) => {
  const reason = ev?.reason
  postOut({
    type: 'error',
    error: reason instanceof Error ? reason.message : String(reason || 'Unhandled VAD worker rejection')
  })
})

workerGlobal.addEventListener('message', (ev: MessageEvent<VadWorkerInMessage>) => {
  const msg = ev.data
  if (!msg) return
  switch (msg.type) {
    case 'init':
      handleInit(msg.assets)
      break
    case 'audio':
      handleAudio(msg.samples)
      break
    case 'dispose': {
      if (vad) {
        try { vad.free() } catch { /* ignore */ }
        vad = null
      }
      const fsApi = (cachedModule as { FS?: { unlink?(p: string): void } } | null)?.FS ?? workerGlobal.FS
      if (fsApi?.unlink) {
        try { fsApi.unlink('/silero_vad_v5.onnx') } catch { /* ignore */ }
      }
      cachedModule = null
      workerGlobal.Module = undefined
      workerGlobal.createVad = undefined
      postOut({ type: 'disposed' })
      break
    }
  }
})

