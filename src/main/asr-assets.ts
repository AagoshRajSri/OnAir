import { app } from 'electron'
import { execFile } from 'child_process'
import { createHash } from 'crypto'
import { createReadStream, createWriteStream, promises as fs } from 'fs'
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
  type StudioPaths,
  type VoiceModelTier
} from '../shared/types'
import { getMainWindow } from './window'

const execFileAsync = promisify(execFile)

export const ASR_MODEL_VERSIONS: Record<VoiceModelTier, string> = {
  standard: 'zipformer-en-kroko-2025-08-06',
  'high-accuracy': 'zipformer-en-2023-06-21-int8',
  studio: 'nemotron-0.6b-560ms-int8-2026-04-25'
}

export const ASR_RUNTIME_VERSION = 'runtime-v2.0.3-win-x64'

export const ASR_MODEL_VERSION = ASR_MODEL_VERSIONS.standard

export type AsrAssetKey =
  | 'encoder' | 'decoder' | 'joiner' | 'tokens' | 'wasmGlue' | 'asrWrapper' | 'wasmBinary'
  | 'vadGlue' | 'vadWrapper' | 'vadWasmBinary' | 'vadModel'
  | 'runtimeNode' | 'runtimeCApiDll' | 'runtimeOrtDll' | 'runtimeOrtSharedDll'

export interface AsrAssetEntry {
  key: AsrAssetKey
  fileName: string
  url: string
  sizeBytes: number
  sha256: string
}

export const STUDIO_RUNTIME_TAR_URL =
  'https://registry.npmjs.org/sherpa-onnx-win-x64/-/sherpa-onnx-win-x64-2.0.3.tgz'
export const STUDIO_RUNTIME_TAR_SIZE_BYTES = 8958589
export const STUDIO_RUNTIME_TAR_SHA256 =
  'a965ef89c99381d99e0ae45e94021df6e2bd4db47f5cf97914dbde2507f32191'
const STUDIO_RUNTIME_TAR_PREFIX = 'package'

export const STUDIO_RUNTIME_MANIFEST: readonly AsrAssetEntry[] = [
  {
    key: 'runtimeNode',
    fileName: 'sherpa-onnx.node',
    url: STUDIO_RUNTIME_TAR_URL,
    sizeBytes: 748544,
    sha256: 'fb0d3870dc04279403c7f65de52f8ff678f78e234d82c2fa16a6ca433ee4867c'
  },
  {
    key: 'runtimeCApiDll',
    fileName: 'sherpa-onnx-c-api.dll',
    url: STUDIO_RUNTIME_TAR_URL,
    sizeBytes: 4795392,
    sha256: 'a4d006fc08fada96b0a36298ce32756109e43b64220c83feb2fe2c930ffa89f1'
  },
  {
    key: 'runtimeOrtDll',
    fileName: 'onnxruntime.dll',
    url: STUDIO_RUNTIME_TAR_URL,
    sizeBytes: 17799168,
    sha256: '7f66f939a881baf4f46a2216496798edf4a1429878b646d12674aa62f27d8a25'
  },
  {
    key: 'runtimeOrtSharedDll',
    fileName: 'onnxruntime_providers_shared.dll',
    url: STUDIO_RUNTIME_TAR_URL,
    sizeBytes: 104960,
    sha256: '551d0e1fe4c227d8542314ba718d52f4379e0c7bfe729a37c59833a884e27b4d'
  }
] as const

export const STUDIO_MODEL_TAR_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25.tar.bz2'
export const STUDIO_MODEL_TAR_SIZE_BYTES = 463945051
export const STUDIO_MODEL_TAR_SHA256 =
  '78e2b79fcf7271553a74402a76b771b09ea40117a39566a79f52235b23db6358'
const STUDIO_MODEL_TAR_PREFIX =
  'sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25'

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
  ],
  studio: [
    {
      key: 'encoder',
      fileName: 'encoder.int8.onnx',
      url: STUDIO_MODEL_TAR_URL,
      sizeBytes: 652916849,
      sha256: '7d932213491ad355c6e5576705dc3494731a52af87d7a1b954559340147909d8'
    },
    {
      key: 'decoder',
      fileName: 'decoder.int8.onnx',
      url: STUDIO_MODEL_TAR_URL,
      sizeBytes: 7257753,
      sha256: '0be9702c2f427a2b6bb241d298e0d3836a558de1f5b9fd3018f1cce6e2b3fa98'
    },
    {
      key: 'joiner',
      fileName: 'joiner.int8.onnx',
      url: STUDIO_MODEL_TAR_URL,
      sizeBytes: 1735862,
      sha256: 'a35eac38a22ebceb04d230ed7afe0d68f446ba6914a036b97f14fece95967e23'
    },
    {
      key: 'tokens',
      fileName: 'tokens.txt',
      url: STUDIO_MODEL_TAR_URL,
      sizeBytes: 8952,
      sha256: 'dc0b4584ab2e4ddbf888425c076c61b736e7356a015250db7d307e6f1a8188ff'
    }
  ]
} as const

export const ASR_ASSET_MANIFEST: readonly AsrAssetEntry[] = ASR_TIER_MANIFESTS.standard

export const ASR_TIER_TOTAL_BYTES: Record<VoiceModelTier, number> = {
  standard: ASR_TIER_MANIFESTS.standard.reduce((sum, item) => sum + item.sizeBytes, 0),
  'high-accuracy': ASR_TIER_MANIFESTS['high-accuracy'].reduce((sum, item) => sum + item.sizeBytes, 0),
  studio: STUDIO_MODEL_TAR_SIZE_BYTES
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
  ASR_MODEL_VERSIONS.studio,
  VAD_MODEL_VERSION,
  ASR_RUNTIME_VERSION
])

let activeAbortController: AbortController | null = null
let activeDownloadPromise: Promise<AsrCacheStatus> | null = null
let activeDownloadTier: VoiceModelTier | null = null
let beforeStudioDeleteHook: (() => Promise<void> | void) | null = null
const tierErrors: Partial<Record<VoiceModelTier, string>> = {}

export function setBeforeStudioDeleteHook(hook: (() => Promise<void> | void) | null): void {
  beforeStudioDeleteHook = hook
}

export function getAsrModelsRootDir(): string {
  return path.join(app.getPath('userData'), 'asr-models')
}

export function getAsrCacheDir(tier: VoiceModelTier = 'standard'): string {
  return path.join(getAsrModelsRootDir(), ASR_MODEL_VERSIONS[tier])
}

export function getStudioRuntimeDir(): string {
  return path.join(getAsrModelsRootDir(), ASR_RUNTIME_VERSION)
}

export function getStudioPaths(): StudioPaths {
  return {
    runtimeDir: getStudioRuntimeDir(),
    modelDir: getAsrCacheDir('studio')
  }
}

export async function getFreeDiskMb(): Promise<number | null> {
  const root = getAsrModelsRootDir()
  try {
    await fs.mkdir(root, { recursive: true })
    if (typeof fs.statfs !== 'function') return null
    const stats = await fs.statfs(root)
    const avail = Number(stats.bavail) * Number(stats.bsize)
    return Number.isFinite(avail) ? Math.floor(avail / (1024 * 1024)) : null
  } catch {
    return null
  }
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

export async function getStudioRuntimeStatus(): Promise<{ installed: boolean; totalBytes: number }> {
  const dir = getStudioRuntimeDir()
  let totalBytes = 0
  for (const entry of STUDIO_RUNTIME_MANIFEST) {
    const size = await fileExistsWithSize(path.join(dir, entry.fileName))
    if (size === null) return { installed: false, totalBytes: 0 }
    totalBytes += size
  }
  return { installed: true, totalBytes }
}

export async function getAsrStatus(tier: VoiceModelTier = 'standard'): Promise<AsrCacheStatus> {
  const [standardFiles, highAccFiles, studioFiles, runtimeStatus, vadStatus, legacyVersions] =
    await Promise.all([
      inspectTierAsrFiles('standard'),
      inspectTierAsrFiles('high-accuracy'),
      inspectTierAsrFiles('studio'),
      getStudioRuntimeStatus(),
      getVadStatus(),
      listLegacyAsrDirs()
    ])

  const makeTierStatus = (t: VoiceModelTier, files: { installed: boolean; totalBytes: number }): AsrTierStatus => {
    const needsRuntime = t === 'studio' ? runtimeStatus.installed : true
    const installed = files.installed && vadStatus.installed && needsRuntime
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
    'high-accuracy': makeTierStatus('high-accuracy', highAccFiles),
    studio: makeTierStatus('studio', studioFiles)
  }

  const activeTierStatus = tiers[tier]
  const hasLegacyCache = legacyVersions.length > 0

  return {
    installed: activeTierStatus.installed,
    vadInstalled: vadStatus.installed,
    runtimeInstalled: runtimeStatus.installed,
    hasLegacyCache,
    ...(hasLegacyCache ? { legacyVersions } : {}),
    version: activeTierStatus.version,
    tier,
    totalBytes: activeTierStatus.installed
      ? activeTierStatus.totalBytes +
        vadStatus.totalBytes +
        (tier === 'studio' ? runtimeStatus.totalBytes : 0)
      : activeTierStatus.totalBytes,
    vadBytes: vadStatus.installed ? vadStatus.totalBytes : VAD_TOTAL_MANIFEST_BYTES,
    runtimeBytes: runtimeStatus.installed ? runtimeStatus.totalBytes : STUDIO_RUNTIME_TAR_SIZE_BYTES,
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

async function downloadParallelArchiveToTmpFile(
  url: string,
  tmpTar: string,
  expectedSizeBytes: number,
  expectedSha256: string,
  fileName: string,
  baseDownloadedBytes: number,
  overallTotalBytes: number,
  signal: AbortSignal,
  onProgress?: (p: AsrDownloadProgress) => void,
  tier?: VoiceModelTier,
  parallelParts = 8
): Promise<number> {
  const emit = (downloadedSoFar: number, state: AsrDownloadProgress['state']): void => {
    const clamped = Math.min(overallTotalBytes, baseDownloadedBytes + downloadedSoFar)
    const percent = Math.min(100, Math.round((clamped / Math.max(1, overallTotalBytes)) * 100))
    const p: AsrDownloadProgress = {
      state,
      ...(tier ? { tier } : {}),
      file: fileName,
      downloadedBytes: clamped,
      totalBytes: overallTotalBytes,
      percent
    }
    emitProgress(p)
    onProgress?.(p)
  }

  // Probe range support via part 0 request first; if server returns 200 instead of 206, stream single response directly.
  const parts = Math.max(1, parallelParts)
  const chunkSize = Math.ceil(expectedSizeBytes / parts)
  const firstEnd = Math.min(expectedSizeBytes - 1, chunkSize - 1)
  const firstRes = await fetch(url, {
    redirect: 'follow',
    signal,
    ...(parts > 1 ? { headers: { Range: `bytes=0-${firstEnd}` } } : {})
  })
  if (!firstRes.ok || !firstRes.body) {
    throw new Error(`Failed to download ${fileName}: HTTP ${firstRes.status}`)
  }

  if (parts === 1 || firstRes.status !== 206) {
    const { fileBytes, digest } = await streamBodyToTmpFile(
      firstRes.body as unknown as NodeReadableStream,
      tmpTar,
      overallTotalBytes,
      fileName,
      baseDownloadedBytes,
      expectedSizeBytes,
      signal,
      onProgress,
      tier
    )
    if (digest !== expectedSha256) {
      throw new Error(`SHA-256 mismatch for ${fileName}`)
    }
    return fileBytes
  }

  const partBytes = new Array<number>(parts).fill(0)
  const partPaths = Array.from({ length: parts }, (_, i) => `${tmpTar}.part${i}`)
  let lastEmitMs = 0

  const reportCombinedProgress = (): void => {
    const now = Date.now()
    if (now - lastEmitMs < 60) return
    lastEmitMs = now
    const sum = partBytes.reduce((a, b) => a + b, 0)
    emit(sum, 'downloading')
  }

  const localCtrl = new AbortController()
  const onParentAbort = (): void => {
    localCtrl.abort()
  }
  if (signal.aborted) {
    localCtrl.abort()
  } else {
    signal.addEventListener('abort', onParentAbort, { once: true })
  }

  const writeResponsePart = async (idx: number, res: Response, expectedPartBytes: number): Promise<void> => {
    if (res.status !== 206 || !res.body) {
      throw new Error(`Expected HTTP 206 range for ${fileName} part ${idx}, got ${res.status}`)
    }
    const partSignal = localCtrl.signal
    const ws = createWriteStream(partPaths[idx])
    const rs = Readable.fromWeb(res.body as unknown as NodeReadableStream)
    let streamErr: Error | null = null
    ws.on('error', (e) => {
      streamErr = e instanceof Error ? e : new Error(String(e))
    })
    const onAbort = (): void => {
      const ce = new Error('Download cancelled')
      streamErr = ce
      try { rs.destroy(ce) } catch { /* ignore */ }
      try { ws.destroy() } catch { /* ignore */ }
    }
    if (partSignal.aborted) {
      onAbort()
    } else {
      partSignal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      for await (const chunk of rs) {
        if (partSignal.aborted) throw new Error('Download cancelled')
        if (streamErr) throw streamErr
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        partBytes[idx] += buf.length
        if (partBytes[idx] > expectedPartBytes) {
          throw new Error(`${fileName} part ${idx} exceeded expected size`)
        }
        if (!ws.write(buf)) {
          await new Promise<void>((resolve, reject) => {
            if (streamErr) { reject(streamErr); return }
            ws.once('drain', resolve)
            ws.once('error', reject)
          })
        }
        reportCombinedProgress()
      }
      await new Promise<void>((resolve, reject) => {
        if (streamErr) { reject(streamErr); return }
        ws.end(() => resolve())
      })
      if (partBytes[idx] !== expectedPartBytes) {
        throw new Error(`${fileName} part ${idx} truncated (${partBytes[idx]} != ${expectedPartBytes})`)
      }
    } finally {
      partSignal.removeEventListener('abort', onAbort)
      if (!ws.closed) {
        await new Promise<void>((resolve) => {
          ws.once('close', resolve)
          ws.destroy()
        })
      }
    }
  }

  try {
    const settledParts = await Promise.allSettled(
      Array.from({ length: parts }, async (_, idx) => {
        try {
          const start = idx * chunkSize
          const end = Math.min(expectedSizeBytes - 1, (idx + 1) * chunkSize - 1)
          const expectedLen = end - start + 1
          if (idx === 0) {
            await writeResponsePart(0, firstRes, expectedLen)
            return
          }
          const res = await fetch(url, {
            redirect: 'follow',
            signal: localCtrl.signal,
            headers: { Range: `bytes=${start}-${end}` }
          })
          await writeResponsePart(idx, res, expectedLen)
        } catch (err) {
          localCtrl.abort()
          throw err
        }
      })
    )
    const firstFailure = settledParts.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    )
    if (firstFailure) {
      throw firstFailure.reason
    }

    emit(expectedSizeBytes, 'verifying')

    // Assemble parts into tmpTar while computing streaming SHA-256 (0 full-file RAM buffer)
    const hash = createHash('sha256')
    const outWs = createWriteStream(tmpTar)
    let totalAssembled = 0
    try {
      for (let i = 0; i < parts; i++) {
        if (signal.aborted) throw new Error('Download cancelled')
        const rs = createReadStream(partPaths[i])
        for await (const chunk of rs) {
          if (signal.aborted) throw new Error('Download cancelled')
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          totalAssembled += buf.length
          hash.update(buf)
          if (!outWs.write(buf)) {
            await new Promise<void>((resolve, reject) => {
              outWs.once('drain', resolve)
              outWs.once('error', reject)
            })
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        outWs.once('error', reject)
        outWs.end(() => resolve())
      })
    } finally {
      if (!outWs.closed) {
        await new Promise<void>((resolve) => {
          outWs.once('close', resolve)
          outWs.destroy()
        })
      }
    }

    if (totalAssembled !== expectedSizeBytes) {
      throw new Error(`${fileName} size mismatch (${totalAssembled} != ${expectedSizeBytes})`)
    }
    const digest = hash.digest('hex')
    if (digest !== expectedSha256) {
      throw new Error(`SHA-256 mismatch for ${fileName}`)
    }
    return totalAssembled
  } finally {
    signal.removeEventListener('abort', onParentAbort)
    await Promise.all(partPaths.map((p) => cleanupTmpFile(p)))
  }
}

function assertSafeTarMember(member: string, stageDir: string): string {
  if (
    !member ||
    member.includes('..') ||
    member.includes('\\') ||
    member.startsWith('/') ||
    path.isAbsolute(member)
  ) {
    throw new Error(`Unsafe archive member path: ${member}`)
  }
  const baseResolved = path.resolve(stageDir)
  const targetResolved = path.resolve(stageDir, member)
  if (!targetResolved.startsWith(baseResolved + path.sep)) {
    throw new Error(`Archive path traversal blocked: ${member}`)
  }
  return targetResolved
}

async function extractVerifiedTarArchive(
  tmpTar: string,
  stageDir: string,
  destDir: string,
  tarFlag: '-xjf' | '-xzf',
  tarPrefix: string,
  entries: readonly AsrAssetEntry[],
  signal?: AbortSignal
): Promise<void> {
  const tarMembers = entries.map((e) => `${tarPrefix}/${e.fileName}`)
  const stagedTargets = tarMembers.map((m) => assertSafeTarMember(m, stageDir))

  await fs.mkdir(stageDir, { recursive: true })
  await execFileAsync('tar', [tarFlag, tmpTar, '-C', stageDir, ...tarMembers], {
    windowsHide: true,
    signal
  })

  for (let i = 0; i < entries.length; i++) {
    const extractedPath = stagedTargets[i]
    const st = await fs.lstat(extractedPath)
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`Unexpected archive entry type for ${entries[i].fileName}`)
    }
    await verifySha256(extractedPath, entries[i].sha256)
  }

  for (let i = 0; i < entries.length; i++) {
    await fs.rename(stagedTargets[i], path.join(destDir, entries[i].fileName))
  }
}

let activeRuntimeDownloadPromise: Promise<void> | null = null

export async function ensureStudioRuntime(
  onProgress?: (p: AsrDownloadProgress) => void,
  signal?: AbortSignal,
  baseDownloadedBytes = 0,
  overallTotalBytes = STUDIO_RUNTIME_TAR_SIZE_BYTES,
  tier: VoiceModelTier = 'studio'
): Promise<string> {
  const dir = getStudioRuntimeDir()
  const existing = await getStudioRuntimeStatus()
  if (existing.installed) {
    return dir
  }
  if (activeRuntimeDownloadPromise) {
    await activeRuntimeDownloadPromise
    return dir
  }

  activeRuntimeDownloadPromise = (async () => {
    await fs.mkdir(dir, { recursive: true })
    const tmpTar = path.join(dir, 'runtime.tgz.tmp')
    const stageDir = path.join(dir, '.runtime-extract.tmp')
    await cleanupTmpFile(tmpTar)
    await fs.rm(stageDir, { recursive: true, force: true })

    try {
      const abortSig = signal ?? new AbortController().signal
      await downloadParallelArchiveToTmpFile(
        STUDIO_RUNTIME_TAR_URL,
        tmpTar,
        STUDIO_RUNTIME_TAR_SIZE_BYTES,
        STUDIO_RUNTIME_TAR_SHA256,
        'sherpa-onnx-win-x64-2.0.3.tgz',
        baseDownloadedBytes,
        overallTotalBytes,
        abortSig,
        onProgress,
        tier,
        1
      )
      await extractVerifiedTarArchive(
        tmpTar,
        stageDir,
        dir,
        '-xzf',
        STUDIO_RUNTIME_TAR_PREFIX,
        STUDIO_RUNTIME_MANIFEST,
        signal
      )
    } finally {
      await cleanupTmpFile(tmpTar)
      await fs.rm(stageDir, { recursive: true, force: true })
    }
  })()

  try {
    await activeRuntimeDownloadPromise
    return dir
  } finally {
    activeRuntimeDownloadPromise = null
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
  const [vadInitial, runtimeInitial, studioModelFiles] = await Promise.all([
    getVadStatus(),
    tier === 'studio' ? getStudioRuntimeStatus() : Promise.resolve({ installed: true, totalBytes: 0 }),
    tier === 'studio' ? inspectTierAsrFiles('studio') : Promise.resolve({ installed: false, totalBytes: 0 })
  ])
  const vadDownloadBytes = vadInitial.installed
    ? 0
    : VAD_TAR_SIZE_BYTES +
      VAD_ASSET_MANIFEST.filter((e) => e.url !== VAD_TAR_URL).reduce((s, e) => s + e.sizeBytes, 0)
  const runtimeDownloadBytes = tier === 'studio' && !runtimeInitial.installed ? STUDIO_RUNTIME_TAR_SIZE_BYTES : 0
  const modelDownloadBytes = tier === 'studio' && studioModelFiles.installed ? 0 : ASR_TIER_TOTAL_BYTES[tier]
  const overallTotalBytes = Math.max(1, modelDownloadBytes + runtimeDownloadBytes + vadDownloadBytes)

  activeDownloadPromise = (async () => {
    const dir = getAsrCacheDir(tier)
    await fs.mkdir(dir, { recursive: true })
    let completedBytes = 0

    try {
      if (tier === 'studio') {
        if (!studioModelFiles.installed) {
          const tmpTar = path.join(dir, 'studio-model.tar.bz2.tmp')
          const stageDir = path.join(dir, '.studio-extract.tmp')
          await cleanupTmpFile(tmpTar)
          await fs.rm(stageDir, { recursive: true, force: true })
          try {
            const bytes = await downloadParallelArchiveToTmpFile(
              STUDIO_MODEL_TAR_URL,
              tmpTar,
              STUDIO_MODEL_TAR_SIZE_BYTES,
              STUDIO_MODEL_TAR_SHA256,
              'sherpa-onnx-nemotron-0.6b-560ms-int8.tar.bz2',
              completedBytes,
              overallTotalBytes,
              controller.signal,
              onProgress,
              tier,
              8
            )
            emitProgress({
              state: 'verifying',
              tier,
              file: 'Extracting Studio model...',
              downloadedBytes: completedBytes + bytes,
              totalBytes: overallTotalBytes,
              percent: Math.min(99, Math.round(((completedBytes + bytes) / overallTotalBytes) * 100))
            })
            await extractVerifiedTarArchive(
              tmpTar,
              stageDir,
              dir,
              '-xjf',
              STUDIO_MODEL_TAR_PREFIX,
              manifest,
              controller.signal
            )
            completedBytes += bytes
          } finally {
            await cleanupTmpFile(tmpTar)
            await fs.rm(stageDir, { recursive: true, force: true })
          }
        }

        if (!runtimeInitial.installed) {
          if (controller.signal.aborted) {
            throw new Error('Download cancelled')
          }
          await ensureStudioRuntime(
            onProgress,
            controller.signal,
            completedBytes,
            overallTotalBytes,
            tier
          )
          completedBytes += runtimeDownloadBytes
        }
      } else {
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
  if (tier === 'studio') {
    await beforeStudioDeleteHook?.()
    await fs.rm(getStudioRuntimeDir(), { recursive: true, force: true })
  }
  await fs.rm(getAsrCacheDir(tier), { recursive: true, force: true })

  // Preserve shared Silero VAD v5 if any remaining tier is still installed or actively downloading.
  const otherTiers = (['standard', 'high-accuracy', 'studio'] as const).filter((t) => t !== tier)
  const otherStatuses = await Promise.all(otherTiers.map((t) => inspectTierAsrFiles(t)))
  if (!otherStatuses.some((s) => s.installed) && !activeDownloadPromise) {
    await fs.rm(getVadCacheDir(), { recursive: true, force: true })
  }

  await cleanupLegacyAsrDirs()
  return getAsrStatus(tier)
}

export async function loadAsrAssets(tier: VoiceModelTier = 'standard'): Promise<AsrLoadAssetsResult> {
  const status = await getAsrStatus(tier)
  if (!status.installed) {
    const label =
      tier === 'studio'
        ? 'Studio (Nemotron)'
        : tier === 'high-accuracy'
          ? 'High-Accuracy Voice Model'
          : 'Standard (Beta) voice model'
    return { ok: false, error: `${label} is not downloaded yet.` }
  }

  // Also try to load VAD assets (optional, VoiceSyncSession degrades gracefully without them)
  let vadAssets: VadAssetsPayload | undefined
  try {
    vadAssets = await loadVadAssets()
  } catch {
    // VAD not downloaded, VoiceSyncSession will skip VAD gating
  }

  if (tier === 'studio') {
    // Never read/transfer ~631 MB Studio weights over Electron IPC; utilityProcess loads from disk.
    return {
      ok: true,
      vadAssets,
      studioPaths: getStudioPaths()
    }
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

/** Verify a single file against its expected SHA-256 using streaming chunks (no full-file RAM buffer). */
async function verifySha256(filePath: string, expected: string): Promise<void> {
  const hash = createHash('sha256')
  const rs = createReadStream(filePath)
  for await (const chunk of rs) {
    hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const digest = hash.digest('hex')
  if (digest !== expected) {
    throw new Error(`SHA-256 mismatch for ${path.basename(filePath)}: got ${digest}, expected ${expected}`)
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
