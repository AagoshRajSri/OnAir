import { app } from 'electron'
import { execFile } from 'child_process'
import { createHash } from 'crypto'
import { createWriteStream, promises as fs } from 'fs'
import * as path from 'path'
import { Readable } from 'stream'
import type { ReadableStream as NodeReadableStream } from 'stream/web'
import { promisify } from 'util'
import {
  IPC,
  type AsrAssetsPayload,
  type VadAssetsPayload,
  type AsrCacheStatus,
  type AsrDownloadProgress,
  type AsrLoadAssetsResult,
  type AsrTierStatus,
  type VoiceModelTier
} from '../shared/types'
import { getMainWindow } from './window'

const execFileAsync = promisify(execFile)

export const ASR_MODEL_VERSIONS: Record<VoiceModelTier, string> = {
  standard: 'zipformer-en-kroko-2025-08-06',
  'high-accuracy': 'zipformer-en-2023-06-21-int8'
}

export const ASR_MODEL_VERSION = ASR_MODEL_VERSIONS.standard

export type AsrAssetKey =
  | 'encoder' | 'decoder' | 'joiner' | 'tokens' | 'wasmGlue' | 'asrWrapper' | 'wasmBinary'
  | 'vadGlue' | 'vadWrapper' | 'vadWasmBinary' | 'vadModel'

export interface AsrAssetEntry {
  key: AsrAssetKey
  fileName: string
  url: string
  sizeBytes: number
  sha256: string
}

const SHARED_ASR_WASM_RUNTIME: readonly AsrAssetEntry[] = [
  {
    key: 'wasmGlue',
    fileName: 'sherpa-onnx-wasm-main-asr.js',
    url: 'https://huggingface.co/trysem/sherpa-v1.13.6-wasm/resolve/main/sherpa-onnx-wasm-main-asr.js',
    sizeBytes: 82690,
    sha256: '864bd45b63586a752c2d26a02dfb3e40d4f2e15839aa85b7e84af0ccc1b5619e'
  },
  {
    key: 'asrWrapper',
    fileName: 'sherpa-onnx-asr.js',
    url: 'https://huggingface.co/trysem/sherpa-v1.13.6-wasm/resolve/main/sherpa-onnx-asr.js',
    sizeBytes: 53867,
    sha256: 'd51ae8e8b756ee5e53423ffada0c9702973f154f561aca7984fe0b12f4060178'
  },
  {
    key: 'wasmBinary',
    fileName: 'sherpa-onnx-wasm-main-asr.wasm',
    url: 'https://huggingface.co/trysem/sherpa-v1.13.6-wasm/resolve/main/sherpa-onnx-wasm-main-asr.wasm',
    sizeBytes: 13148431,
    sha256: '49d1a11fb0c582b93e2b5bcd4fdfacb9b50614c1d4f3edc8648b20bcebb99cd0'
  }
] as const

export const ASR_TIER_MANIFESTS: Record<VoiceModelTier, readonly AsrAssetEntry[]> = {
  standard: [
    {
      key: 'encoder',
      fileName: 'encoder.onnx',
      url: 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06/resolve/main/encoder.onnx',
      sizeBytes: 70092599,
      sha256: 'd4881c57449d581e0770fd53fa66c2fdc6cd167d92ece7c715e603defc96d9d4'
    },
    {
      key: 'decoder',
      fileName: 'decoder.onnx',
      url: 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06/resolve/main/decoder.onnx',
      sizeBytes: 617488,
      sha256: '455ba38466fce8d5a57e7db68a323b684079ca4d9e1dd93a740d9b2429aae3b1'
    },
    {
      key: 'joiner',
      fileName: 'joiner.onnx',
      url: 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06/resolve/main/joiner.onnx',
      sizeBytes: 336817,
      sha256: 'd406f616736350e2a7df3e39398b78eb2fc1a2ca6973a19d3853fa3227e25b52'
    },
    {
      key: 'tokens',
      fileName: 'tokens.txt',
      url: 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06/resolve/main/tokens.txt',
      sizeBytes: 6310,
      sha256: '396dbeb5f4858875690716084f54e90d339679d0ba3e6b5b584f3d7589254d2d'
    },
    ...SHARED_ASR_WASM_RUNTIME
  ],
  'high-accuracy': [
    {
      key: 'encoder',
      fileName: 'encoder-epoch-99-avg-1.int8.onnx',
      url: 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-21/resolve/main/encoder-epoch-99-avg-1.int8.onnx',
      sizeBytes: 187823992,
      sha256: '32c98281c7bd8b63e3e142d007251b37f120572e8fdea9a4f5a79ce22b10ec4f'
    },
    {
      key: 'decoder',
      fileName: 'decoder-epoch-99-avg-1.int8.onnx',
      url: 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-21/resolve/main/decoder-epoch-99-avg-1.int8.onnx',
      sizeBytes: 539246,
      sha256: '093e23c90869898f761f60aa3363f96d43b9c6e5c06a57860c3a5b3407ab8320'
    },
    {
      key: 'joiner',
      fileName: 'joiner-epoch-99-avg-1.int8.onnx',
      url: 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-21/resolve/main/joiner-epoch-99-avg-1.int8.onnx',
      sizeBytes: 259335,
      sha256: '831477d390e59a61f1b6a6f763b9903e6c6366ff6034f1ddba613be82637122f'
    },
    {
      key: 'tokens',
      fileName: 'tokens.txt',
      url: 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-21/resolve/main/tokens.txt',
      sizeBytes: 5048,
      sha256: '49e3c2646595fd907228b3c6787069658f67b17377c60aeb8619c4551b2316fb'
    },
    ...SHARED_ASR_WASM_RUNTIME
  ]
} as const

export const ASR_ASSET_MANIFEST: readonly AsrAssetEntry[] = ASR_TIER_MANIFESTS.standard

export const ASR_TIER_TOTAL_BYTES: Record<VoiceModelTier, number> = {
  standard: ASR_TIER_MANIFESTS.standard.reduce((sum, item) => sum + item.sizeBytes, 0),
  'high-accuracy': ASR_TIER_MANIFESTS['high-accuracy'].reduce((sum, item) => sum + item.sizeBytes, 0)
}

// VAD asset model version (Silero VAD v5 verified with v1.13.6 WASM)
export const VAD_MODEL_VERSION = 'silero-vad-v5-v1.13.6'

/**
 * sherpa-onnx WASM VAD v1.13.6 runtime + Silero VAD v5 ONNX model.
 * SHA-256 and byte sizes verified directly from downloaded files (2026-12-01).
 */
export const VAD_ASSET_MANIFEST: readonly AsrAssetEntry[] = [
  {
    key: 'vadGlue',
    fileName: 'sherpa-onnx-wasm-main-vad.js',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.6/sherpa-onnx-wasm-simd-v1.13.6-vad.tar.bz2',
    sizeBytes: 82635,
    sha256: '1ed010ce588c56281b393dd70410024ffd11e34db0b7562aca97a32eb79ab876'
  },
  {
    key: 'vadWrapper',
    fileName: 'sherpa-onnx-vad.js',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.6/sherpa-onnx-wasm-simd-v1.13.6-vad.tar.bz2',
    sizeBytes: 7772,
    sha256: '893f01168d529add8318c0a6055cf725e788585fda9b81722564a8c3c3f60e34'
  },
  {
    key: 'vadWasmBinary',
    fileName: 'sherpa-onnx-wasm-main-vad.wasm',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.6/sherpa-onnx-wasm-simd-v1.13.6-vad.tar.bz2',
    sizeBytes: 12300640,
    sha256: '16983d6f32bd50ce09bb623488a03c4e19d0326a9b49895e386031292cbb6da8'
  },
  {
    key: 'vadModel',
    fileName: 'silero_vad_v5.onnx',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad_v5.onnx',
    sizeBytes: 2313101,
    sha256: '6b99cbfd39246b6706f98ec13c7c50c6b299181f2474fa05cbc8046acc274396'
  }
] as const

export const VAD_TOTAL_MANIFEST_BYTES = VAD_ASSET_MANIFEST.reduce(
  (sum, item) => sum + item.sizeBytes,
  0
)

const KNOWN_CACHE_DIRS = new Set<string>([
  ASR_MODEL_VERSIONS.standard,
  ASR_MODEL_VERSIONS['high-accuracy'],
  VAD_MODEL_VERSION
])

let activeAbortController: AbortController | null = null
let activeDownloadPromise: Promise<AsrCacheStatus> | null = null
let activeDownloadTier: VoiceModelTier | null = null
const tierErrors: Partial<Record<VoiceModelTier, string>> = {}

export function getAsrModelsRootDir(): string {
  return path.join(app.getPath('userData'), 'asr-models')
}

export function getAsrCacheDir(tier: VoiceModelTier = 'standard'): string {
  return path.join(getAsrModelsRootDir(), ASR_MODEL_VERSIONS[tier])
}

export async function listLegacyAsrDirs(): Promise<string[]> {
  try {
    const entries = await fs.readdir(getAsrModelsRootDir(), { withFileTypes: true })
    return entries
      .filter((entry) => entry.isDirectory() && !KNOWN_CACHE_DIRS.has(entry.name))
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

export async function cleanupLegacyAsrDirs(): Promise<void> {
  const root = getAsrModelsRootDir()
  const legacy = await listLegacyAsrDirs()
  await Promise.all(
    legacy.map((dirName) =>
      fs.rm(path.join(root, dirName), { recursive: true, force: true })
    )
  )
}

function emitProgress(progress: AsrDownloadProgress): void {
  const win = getMainWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send(IPC.asrDownloadProgress, progress)
  }
}

async function fileExistsWithSize(filePath: string): Promise<number | null> {
  try {
    const stat = await fs.stat(filePath)
    return stat.isFile() && stat.size > 0 ? stat.size : null
  } catch {
    return null
  }
}

async function inspectTierAsrFiles(
  tier: VoiceModelTier
): Promise<{ installed: boolean; totalBytes: number }> {
  const dir = getAsrCacheDir(tier)
  let installed = true
  let totalBytes = 0

  for (const entry of ASR_TIER_MANIFESTS[tier]) {
    const size = await fileExistsWithSize(path.join(dir, entry.fileName))
    if (size === null) {
      installed = false
    } else {
      totalBytes += size
    }
  }

  return { installed, totalBytes }
}

export async function getAsrStatus(tier: VoiceModelTier = 'standard'): Promise<AsrCacheStatus> {
  const [standardFiles, highAccFiles, vadStatus, legacyVersions] = await Promise.all([
    inspectTierAsrFiles('standard'),
    inspectTierAsrFiles('high-accuracy'),
    getVadStatus(),
    listLegacyAsrDirs()
  ])

  const makeTierStatus = (t: VoiceModelTier, files: { installed: boolean; totalBytes: number }): AsrTierStatus => {
    const installed = files.installed && vadStatus.installed
    const err = tierErrors[t]
    return {
      tier: t,
      installed,
      version: ASR_MODEL_VERSIONS[t],
      totalBytes: files.installed ? files.totalBytes : ASR_TIER_TOTAL_BYTES[t],
      downloading: activeDownloadPromise !== null && activeDownloadTier === t,
      ...(err ? { error: err } : {})
    }
  }

  const tiers: Record<VoiceModelTier, AsrTierStatus> = {
    standard: makeTierStatus('standard', standardFiles),
    'high-accuracy': makeTierStatus('high-accuracy', highAccFiles)
  }

  const activeTierStatus = tiers[tier]
  const hasLegacyCache = legacyVersions.length > 0

  return {
    installed: activeTierStatus.installed,
    vadInstalled: vadStatus.installed,
    hasLegacyCache,
    ...(hasLegacyCache ? { legacyVersions } : {}),
    version: activeTierStatus.version,
    tier,
    totalBytes: activeTierStatus.installed
      ? activeTierStatus.totalBytes + vadStatus.totalBytes
      : activeTierStatus.totalBytes,
    vadBytes: vadStatus.installed ? vadStatus.totalBytes : VAD_TOTAL_MANIFEST_BYTES,
    tiers,
    downloading: activeDownloadPromise !== null,
    downloadingTier: activeDownloadTier,
    ...(activeTierStatus.error ? { error: activeTierStatus.error } : {})
  }
}

async function cleanupTmpFile(tmpPath: string): Promise<void> {
  try {
    await fs.rm(tmpPath, { force: true })
  } catch {
    /* ignore */
  }
}

async function readOwnFileBytes(filePath: string): Promise<Uint8Array> {
  const buf = await fs.readFile(filePath)
  if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength) {
    return new Uint8Array(buf.buffer)
  }
  return new Uint8Array(buf)
}

async function streamBodyToTmpFile(
  body: NodeReadableStream,
  tmpPath: string,
  totalBytes: number,
  fileName: string,
  baseDownloadedBytes: number,
  maxFileBytes: number,
  signal?: AbortSignal,
  onProgress?: (p: AsrDownloadProgress) => void,
  tier?: VoiceModelTier
): Promise<{ fileBytes: number; digest: string }> {
  const hash = createHash('sha256')
  const writeStream = createWriteStream(tmpPath)
  let streamError: Error | null = null
  let rejectPendingWait: ((err: Error) => void) | null = null
  let fileBytes = 0
  let nodeStream: Readable | null = null

  writeStream.on('error', (err) => {
    streamError = err instanceof Error ? err : new Error(String(err))
    if (rejectPendingWait) {
      const rej = rejectPendingWait
      rejectPendingWait = null
      rej(streamError)
    }
  })

  const onAbort = (): void => {
    const cancelErr = new Error('Download cancelled')
    streamError = cancelErr
    if (rejectPendingWait) {
      const rej = rejectPendingWait
      rejectPendingWait = null
      rej(cancelErr)
    }
    try {
      nodeStream?.destroy(cancelErr)
    } catch {
      /* ignore */
    }
    try {
      writeStream.destroy()
    } catch {
      /* ignore */
    }
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    nodeStream = Readable.fromWeb(body)
    for await (const chunk of nodeStream) {
      if (signal?.aborted) {
        throw new Error('Download cancelled')
      }
      if (streamError) {
        throw streamError
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      fileBytes += buf.length
      if (maxFileBytes > 0 && fileBytes > maxFileBytes) {
        throw new Error(`${fileName} exceeded expected size (${fileBytes} > ${maxFileBytes} bytes)`)
      }
      hash.update(buf)

      await new Promise<void>((resolve, reject) => {
        if (streamError) {
          reject(streamError)
          return
        }
        let settled = false
        const fail = (err: Error): void => {
          if (settled) return
          settled = true
          rejectPendingWait = null
          reject(err)
        }
        rejectPendingWait = fail
        const ok = writeStream.write(buf, (err) => {
          if (err) fail(err)
        })
        if (ok) {
          settled = true
          rejectPendingWait = null
          resolve()
        } else {
          writeStream.once('drain', () => {
            if (settled) return
            settled = true
            rejectPendingWait = null
            resolve()
          })
        }
      })

      const downloadedBytes = baseDownloadedBytes + fileBytes
      const percent = Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
      const progress: AsrDownloadProgress = {
        state: 'downloading',
        ...(tier ? { tier } : {}),
        file: fileName,
        downloadedBytes,
        totalBytes,
        percent
      }
      emitProgress(progress)
      onProgress?.(progress)
    }

    await new Promise<void>((resolve, reject) => {
      if (streamError) {
        reject(streamError)
        return
      }
      rejectPendingWait = reject
      writeStream.end(() => {
        rejectPendingWait = null
        resolve()
      })
    })

    const verifyingProgress: AsrDownloadProgress = {
      state: 'verifying',
      ...(tier ? { tier } : {}),
      file: fileName,
      downloadedBytes: baseDownloadedBytes + fileBytes,
      totalBytes,
      percent: Math.min(100, Math.round(((baseDownloadedBytes + fileBytes) / totalBytes) * 100))
    }
    emitProgress(verifyingProgress)
    onProgress?.(verifyingProgress)

    return { fileBytes, digest: hash.digest('hex') }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (!writeStream.closed) {
      await new Promise<void>((resolve) => {
        writeStream.once('close', resolve)
        writeStream.destroy()
      })
    }
  }
}

async function downloadSingleAsset(
  entry: AsrAssetEntry,
  dir: string,
  baseDownloadedBytes: number,
  totalBytes: number,
  signal: AbortSignal,
  onProgress?: (p: AsrDownloadProgress) => void,
  tier?: VoiceModelTier
): Promise<number> {
  const finalPath = path.join(dir, entry.fileName)
  const existingSize = await fileExistsWithSize(finalPath)
  if (existingSize === entry.sizeBytes) {
    return existingSize
  }

  const tmpPath = `${finalPath}.tmp`
  await cleanupTmpFile(tmpPath)

  const res = await fetch(entry.url, { redirect: 'follow', signal })
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download ${entry.fileName}: HTTP ${res.status}`)
  }

  try {
    const { fileBytes, digest } = await streamBodyToTmpFile(
      res.body as unknown as NodeReadableStream,
      tmpPath,
      totalBytes,
      entry.fileName,
      baseDownloadedBytes,
      entry.sizeBytes,
      signal,
      onProgress,
      tier
    )
    if (digest !== entry.sha256) {
      throw new Error(`SHA-256 mismatch for ${entry.fileName}`)
    }

    await fs.rename(tmpPath, finalPath)
    return fileBytes
  } catch (err) {
    await cleanupTmpFile(tmpPath)
    throw err
  }
}

export async function startAsrDownload(
  tierOrOnProgress: VoiceModelTier | ((progress: AsrDownloadProgress) => void) = 'standard',
  maybeOnProgress?: (progress: AsrDownloadProgress) => void
): Promise<AsrCacheStatus> {
  const tier: VoiceModelTier = typeof tierOrOnProgress === 'string' ? tierOrOnProgress : 'standard'
  const onProgress = typeof tierOrOnProgress === 'function' ? tierOrOnProgress : maybeOnProgress

  if (activeDownloadPromise) {
    if (activeDownloadTier === tier) {
      return activeDownloadPromise
    }
    cancelAsrDownload()
    await activeDownloadPromise.catch(() => {})
  }

  delete tierErrors[tier]
  const controller = new AbortController()
  activeAbortController = controller
  activeDownloadTier = tier
  const manifest = ASR_TIER_MANIFESTS[tier]
  const vadInitial = await getVadStatus()
  const vadDownloadBytes = vadInitial.installed
    ? 0
    : VAD_TAR_SIZE_BYTES +
      VAD_ASSET_MANIFEST.filter((e) => e.url !== VAD_TAR_URL).reduce((s, e) => s + e.sizeBytes, 0)
  const overallTotalBytes = ASR_TIER_TOTAL_BYTES[tier] + vadDownloadBytes

  activeDownloadPromise = (async () => {
    const dir = getAsrCacheDir(tier)
    await fs.mkdir(dir, { recursive: true })
    let completedBytes = 0

    try {
      for (const entry of manifest) {
        if (controller.signal.aborted) {
          throw new Error('Download cancelled')
        }
        const bytes = await downloadSingleAsset(
          entry,
          dir,
          completedBytes,
          overallTotalBytes,
          controller.signal,
          onProgress,
          tier
        )
        completedBytes += bytes
      }

      const vadStatus = await getVadStatus()
      if (!vadStatus.installed) {
        if (controller.signal.aborted) {
          throw new Error('Download cancelled')
        }
        await startVadDownload(onProgress, controller.signal, tier, completedBytes, overallTotalBytes)
        completedBytes += vadDownloadBytes
      }

      // Remove superseded older model directories once the updated pack is verified
      await cleanupLegacyAsrDirs()

      const doneProgress: AsrDownloadProgress = {
        state: 'completed',
        tier,
        file: '',
        downloadedBytes: overallTotalBytes,
        totalBytes: overallTotalBytes,
        percent: 100
      }
      emitProgress(doneProgress)
      onProgress?.(doneProgress)
    } catch (err) {
      const cancelled = controller.signal.aborted
      const msg = cancelled
        ? 'Download cancelled'
        : err instanceof Error
          ? err.message
          : 'ASR download failed'
      if (!cancelled) {
        tierErrors[tier] = msg
      }
      const failProgress: AsrDownloadProgress = {
        state: cancelled ? 'cancelled' : 'error',
        tier,
        file: '',
        downloadedBytes: completedBytes,
        totalBytes: overallTotalBytes,
        percent: Math.min(100, Math.round((completedBytes / overallTotalBytes) * 100)),
        error: msg
      }
      emitProgress(failProgress)
      onProgress?.(failProgress)
    } finally {
      activeAbortController = null
      activeDownloadPromise = null
      activeDownloadTier = null
    }
    return getAsrStatus(tier)
  })()

  return activeDownloadPromise
}

export function cancelAsrDownload(): boolean {
  if (!activeAbortController) return false
  activeAbortController.abort()
  return true
}

export async function deleteAsrCache(tier: VoiceModelTier = 'standard'): Promise<AsrCacheStatus> {
  if (activeDownloadTier === tier || !activeDownloadTier) {
    cancelAsrDownload()
    if (activeDownloadPromise) {
      await activeDownloadPromise.catch(() => { })
    }
  }
  delete tierErrors[tier]
  await fs.rm(getAsrCacheDir(tier), { recursive: true, force: true })

  // Preserve shared Silero VAD v5 if the other tier is still installed or actively downloading.
  const otherTier: VoiceModelTier = tier === 'standard' ? 'high-accuracy' : 'standard'
  const otherFiles = await inspectTierAsrFiles(otherTier)
  if (!otherFiles.installed && !activeDownloadPromise) {
    await fs.rm(getVadCacheDir(), { recursive: true, force: true })
  }

  await cleanupLegacyAsrDirs()
  return getAsrStatus(tier)
}

export async function loadAsrAssets(tier: VoiceModelTier = 'standard'): Promise<AsrLoadAssetsResult> {
  const status = await getAsrStatus(tier)
  if (!status.installed) {
    const label = tier === 'high-accuracy' ? 'High-Accuracy Voice Model' : 'Standard (Beta) voice model'
    return { ok: false, error: `${label} is not downloaded yet.` }
  }

  const dir = getAsrCacheDir(tier)
  const manifest = ASR_TIER_MANIFESTS[tier]
  const fileFor = (key: AsrAssetKey): string => {
    const entry = manifest.find((item) => item.key === key)
    if (!entry) throw new Error(`Missing manifest entry for ${key}`)
    return entry.fileName
  }

  try {
    const [wasmGlue, asrWrapper, wasmBinary, encoder, decoder, joiner, tokens] =
      await Promise.all([
        readOwnFileBytes(path.join(dir, fileFor('wasmGlue'))),
        readOwnFileBytes(path.join(dir, fileFor('asrWrapper'))),
        readOwnFileBytes(path.join(dir, fileFor('wasmBinary'))),
        readOwnFileBytes(path.join(dir, fileFor('encoder'))),
        readOwnFileBytes(path.join(dir, fileFor('decoder'))),
        readOwnFileBytes(path.join(dir, fileFor('joiner'))),
        readOwnFileBytes(path.join(dir, fileFor('tokens')))
      ])

    // Combine Emscripten WASM glue + sherpa-onnx OnlineRecognizer wrapper into a single Blob-ready script
    const sep = new Uint8Array([10]) // '\n'
    const glueJs = new Uint8Array(wasmGlue.length + sep.length + asrWrapper.length)
    glueJs.set(wasmGlue, 0)
    glueJs.set(sep, wasmGlue.length)
    glueJs.set(asrWrapper, wasmGlue.length + sep.length)

    const assets: AsrAssetsPayload = {
      glueJs,
      wasmBinary,
      encoder,
      decoder,
      joiner,
      tokens
    }

    // Also try to load VAD assets (optional — VoiceSyncSession degrades gracefully without them)
    let vadAssets: VadAssetsPayload | undefined
    try {
      vadAssets = await loadVadAssets()
    } catch {
      // VAD not downloaded — VoiceSyncSession will skip VAD gating
    }

    return { ok: true, assets, vadAssets }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to load cached ASR assets.'
    }
  }
}

// ─── VAD asset management ──────────────────────────────────────────────────────

export const VAD_TAR_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.6/sherpa-onnx-wasm-simd-v1.13.6-vad.tar.bz2'
export const VAD_TAR_SIZE_BYTES = 3472999
export const VAD_TAR_SHA256 = '6cb5b79f03eba1c09f3546409bf4fb5cc98e1ecac202edcd3bb0e878f4de9631'
const VAD_TAR_PREFIX = 'sherpa-onnx-wasm-simd-v1.13.6-vad'

export function getVadCacheDir(): string {
  return path.join(app.getPath('userData'), 'asr-models', VAD_MODEL_VERSION)
}

export async function getVadStatus(): Promise<{ installed: boolean; totalBytes: number }> {
  const dir = getVadCacheDir()
  let totalBytes = 0
  for (const entry of VAD_ASSET_MANIFEST) {
    const size = await fileExistsWithSize(path.join(dir, entry.fileName))
    if (size === null) return { installed: false, totalBytes: 0 }
    totalBytes += size
  }
  return { installed: true, totalBytes }
}

/** Verify a single file against its expected SHA-256. */
async function verifySha256(filePath: string, expected: string): Promise<void> {
  const buf = await fs.readFile(filePath)
  const hash = createHash('sha256').update(buf).digest('hex')
  if (hash !== expected) {
    throw new Error(`SHA-256 mismatch for ${path.basename(filePath)}: got ${hash}, expected ${expected}`)
  }
}

let activeVadDownloadPromise: Promise<void> | null = null

/**
 * Download the VAD tarball from GitHub and extract files into VAD cache dir.
 * Verifies tarball SHA-256 and individual extracted file SHA-256s.
 */
export async function startVadDownload(
  onProgress?: (p: AsrDownloadProgress) => void,
  signal?: AbortSignal,
  tier?: VoiceModelTier,
  baseDownloadedBytes = 0,
  overallTotalBytes = VAD_TAR_SIZE_BYTES
): Promise<void> {
  if (activeVadDownloadPromise) return activeVadDownloadPromise

  activeVadDownloadPromise = (async () => {
    const dir = getVadCacheDir()
    await fs.mkdir(dir, { recursive: true })

    const tmpTar = path.join(dir, 'vad.tar.bz2.tmp')
    const stageDir = path.join(dir, '.vad-extract.tmp')
    await cleanupTmpFile(tmpTar)
    await fs.rm(stageDir, { recursive: true, force: true })

    const res = await fetch(VAD_TAR_URL, { redirect: 'follow', signal })
    if (!res.ok || !res.body) {
      throw new Error(`VAD download failed: HTTP ${res.status}`)
    }

    try {
      const { fileBytes: tarBytes, digest: tarDigest } = await streamBodyToTmpFile(
        res.body as unknown as NodeReadableStream,
        tmpTar,
        overallTotalBytes,
        'sherpa-onnx-wasm-simd-v1.13.6-vad.tar.bz2',
        baseDownloadedBytes,
        VAD_TAR_SIZE_BYTES,
        signal,
        onProgress,
        tier
      )

      if (tarDigest !== VAD_TAR_SHA256) {
        throw new Error(`SHA-256 mismatch for vad.tar.bz2`)
      }

      const tarEntries = VAD_ASSET_MANIFEST.filter((e) => e.url === VAD_TAR_URL)
      const tarMembers = tarEntries.map((e) => `${VAD_TAR_PREFIX}/${e.fileName}`)
      await fs.mkdir(stageDir, { recursive: true })
      await execFileAsync('tar', ['-xjf', tmpTar, '-C', stageDir, ...tarMembers], {
        windowsHide: true,
        signal
      })

      // Verify SHA-256 of ALL staged files before moving any into final VAD cache dir
      for (const entry of tarEntries) {
        const extractedPath = path.join(stageDir, VAD_TAR_PREFIX, entry.fileName)
        await verifySha256(extractedPath, entry.sha256)
      }
      for (const entry of tarEntries) {
        const extractedPath = path.join(stageDir, VAD_TAR_PREFIX, entry.fileName)
        await fs.rename(extractedPath, path.join(dir, entry.fileName))
      }

      // Download standalone Silero VAD v5 ONNX model
      const vadModelEntries = VAD_ASSET_MANIFEST.filter((e) => e.url !== VAD_TAR_URL)
      const abortSig = signal ?? new AbortController().signal
      let vadBase = baseDownloadedBytes + tarBytes
      for (const entry of vadModelEntries) {
        const bytes = await downloadSingleAsset(
          entry,
          dir,
          vadBase,
          overallTotalBytes,
          abortSig,
          onProgress,
          tier
        )
        vadBase += bytes
      }
    } finally {
      await cleanupTmpFile(tmpTar)
      await fs.rm(stageDir, { recursive: true, force: true })
    }
  })()

  try {
    await activeVadDownloadPromise
  } finally {
    activeVadDownloadPromise = null
  }
}

/**
 * Load VAD v5 assets from cache. Throws if not installed.
 */
export async function loadVadAssets(): Promise<VadAssetsPayload> {
  const dir = getVadCacheDir()
  const [vadGlueJs, vadWrapperJs, vadWasmBinary, vadModel] = await Promise.all([
    readOwnFileBytes(path.join(dir, 'sherpa-onnx-wasm-main-vad.js')),
    readOwnFileBytes(path.join(dir, 'sherpa-onnx-vad.js')),
    readOwnFileBytes(path.join(dir, 'sherpa-onnx-wasm-main-vad.wasm')),
    readOwnFileBytes(path.join(dir, 'silero_vad_v5.onnx'))
  ])

  return { vadGlueJs, vadWrapperJs, vadWasmBinary, vadModel }
}
