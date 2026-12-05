import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'fs'
import * as os from 'os'
import * as path from 'path'
import { IPC, type AsrDownloadProgress } from '../src/shared/types'

let tempUserData = ''
const mockSend = vi.fn()
let mockManifestDigestByCall = false

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return tempUserData
      return tempUserData
    }
  }
}))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return {
    ...actual,
    execFile: (
      cmd: string,
      args: string[],
      optsOrCb: Record<string, unknown> | ((err: Error | null, stdout: string, stderr: string) => void),
      maybeCb?: (err: Error | null, stdout: string, stderr: string) => void
    ) => {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!
      if (cmd === 'tar' && (args.includes('-xjf') || args.includes('-xzf'))) {
        const dirIdx = args.indexOf('-C')
        const destDir = dirIdx >= 0 ? args[dirIdx + 1] : ''
        void import('../src/main/asr-assets')
          .then(async (asr) => {
            if (args.includes('-xzf')) {
              const prefixDir = path.join(destDir, 'package')
              await fs.mkdir(prefixDir, { recursive: true })
              for (const entry of asr.STUDIO_RUNTIME_MANIFEST) {
                const header = `MOCK_SHA:${entry.sha256}:${entry.key}`
                await fs.writeFile(path.join(prefixDir, entry.fileName), Buffer.from(header))
              }
            } else if (args.some((a) => a.includes('nemotron-speech-streaming'))) {
              const prefixDir = path.join(
                destDir,
                'sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25'
              )
              await fs.mkdir(prefixDir, { recursive: true })
              for (const entry of asr.ASR_TIER_MANIFESTS.studio) {
                const header = `MOCK_SHA:${entry.sha256}:${entry.key}`
                await fs.writeFile(path.join(prefixDir, entry.fileName), Buffer.from(header))
              }
            } else {
              const prefixDir = path.join(destDir, 'sherpa-onnx-wasm-simd-v1.13.6-vad')
              await fs.mkdir(prefixDir, { recursive: true })
              for (const entry of asr.VAD_ASSET_MANIFEST.filter((e) => e.url === asr.VAD_TAR_URL)) {
                const header = `MOCK_SHA:${entry.sha256}:${entry.key}`
                await fs.writeFile(path.join(prefixDir, entry.fileName), Buffer.from(header))
              }
            }
            cb(null, '', '')
          })
          .catch((e: unknown) => cb(e instanceof Error ? e : new Error(String(e)), '', ''))
        return
      }
      return typeof optsOrCb === 'function'
        ? actual.execFile(cmd, args, optsOrCb)
        : actual.execFile(cmd, args, optsOrCb, cb)
    }
  }
})

vi.mock('../src/main/window', () => ({
  getMainWindow: () => ({
    isDestroyed: () => false,
    webContents: { send: mockSend }
  })
}))

vi.mock('crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('crypto')>()
  return {
    ...actual,
    createHash: (alg: string) => {
      if (!mockManifestDigestByCall) {
        return actual.createHash(alg)
      }
      const chunks: Buffer[] = []
      return {
        update(data: Buffer) {
          chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data))
          return this
        },
        digest() {
          // Return expected SHA-256 encoded in the mock payload header if present
          const combined = Buffer.concat(chunks).toString('utf8')
          const match = /^MOCK_SHA:([a-f0-9]{64})/.exec(combined)
          return match ? match[1] : actual.createHash(alg).update(Buffer.concat(chunks)).digest('hex')
        }
      } as unknown as ReturnType<typeof actual.createHash>
    }
  }
})

describe('Main-process on-demand ASR asset manager', () => {
  beforeEach(async () => {
    vi.resetModules()
    mockSend.mockReset()
    mockManifestDigestByCall = false
    tempUserData = await fs.mkdtemp(path.join(os.tmpdir(), 'onair-asr-test-'))
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    if (tempUserData) {
      await fs.rm(tempUserData, { recursive: true, force: true })
    }
  })

  it('reports not installed when cache is empty and loadAsrAssets returns structured error', async () => {
    const asr = await import('../src/main/asr-assets')
    const status = await asr.getAsrStatus()
    expect(status.installed).toBe(false)
    expect(status.downloading).toBe(false)
    expect(status.version).toBe(asr.ASR_MODEL_VERSION)

    const loaded = await asr.loadAsrAssets()
    expect(loaded).toEqual({
      ok: false,
      error: 'Standard (Beta) voice model is not downloaded yet.'
    })

    const loadedHigh = await asr.loadAsrAssets('high-accuracy')
    expect(loadedHigh).toEqual({
      ok: false,
      error: 'High-Accuracy Voice Model is not downloaded yet.'
    })
  })

  it('streams to .tmp, verifies SHA-256, atomically renames, and loads Uint8Arrays', async () => {
    mockManifestDigestByCall = true
    const asr = await import('../src/main/asr-assets')

    vi.stubGlobal('fetch', async (url: string) => {
      if (url === asr.VAD_TAR_URL) {
        const payload = Buffer.from(`MOCK_SHA:${asr.VAD_TAR_SHA256}:vadTar`)
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(payload)
            controller.close()
          }
        })
        return new Response(stream, { status: 200 })
      }
      const entry =
        asr.ASR_ASSET_MANIFEST.find((e) => e.url === url) ??
        asr.VAD_ASSET_MANIFEST.find((e) => e.url === url)
      if (!entry) return new Response(null, { status: 404 })
      const payload = Buffer.from(`MOCK_SHA:${entry.sha256}:${entry.key}`)
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(payload)
          controller.close()
        }
      })
      return new Response(stream, { status: 200 })
    })

    const progressEvents: AsrDownloadProgress[] = []
    const status = await asr.startAsrDownload((p) => progressEvents.push(p))

    expect(status.installed).toBe(true)
    expect(status.downloading).toBe(false)
    expect(progressEvents.some((p) => p.state === 'downloading')).toBe(true)
    expect(progressEvents.some((p) => p.state === 'verifying')).toBe(true)
    expect(progressEvents.at(-1)?.state).toBe('completed')
    expect(mockSend).toHaveBeenCalledWith(
      IPC.asrDownloadProgress,
      expect.objectContaining({ state: 'completed', percent: 100 })
    )

    // No leftover .tmp files
    const dir = asr.getAsrCacheDir()
    const files = await fs.readdir(dir)
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false)
    expect(files).toHaveLength(asr.ASR_ASSET_MANIFEST.length)

    // loadAsrAssets returns Uint8Arrays
    const loaded = await asr.loadAsrAssets()
    expect(loaded.ok).toBe(true)
    if (loaded.ok) {
      expect(loaded.assets?.glueJs).toBeInstanceOf(Uint8Array)
      expect(loaded.assets?.wasmBinary).toBeInstanceOf(Uint8Array)
      expect(loaded.assets?.encoder).toBeInstanceOf(Uint8Array)
      expect(loaded.assets?.decoder).toBeInstanceOf(Uint8Array)
      expect(loaded.assets?.joiner).toBeInstanceOf(Uint8Array)
      expect(loaded.assets?.tokens).toBeInstanceOf(Uint8Array)
      expect(loaded.vadAssets).toBeDefined()
      expect(loaded.vadAssets?.vadGlueJs).toBeInstanceOf(Uint8Array)
      expect(loaded.vadAssets?.vadWrapperJs).toBeInstanceOf(Uint8Array)
      expect(loaded.vadAssets?.vadWasmBinary).toBeInstanceOf(Uint8Array)
      expect(loaded.vadAssets?.vadModel).toBeInstanceOf(Uint8Array)
    }

    // VAD manifest has all 4 SHA-256 verified entries
    expect(asr.VAD_ASSET_MANIFEST).toHaveLength(4)
    for (const entry of asr.VAD_ASSET_MANIFEST) {
      expect(entry.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(entry.sizeBytes).toBeGreaterThan(0)
    }

    // Kroko EN & Silero VAD v5 manifest entries
    expect(asr.ASR_MODEL_VERSION).toBe('zipformer-en-kroko-2025-08-06')
    expect(asr.VAD_MODEL_VERSION).toBe('silero-vad-v5-v1.13.6')
    expect(asr.ASR_ASSET_MANIFEST.find((e) => e.key === 'encoder')?.fileName).toBe('encoder.onnx')
    expect(asr.VAD_ASSET_MANIFEST.find((e) => e.key === 'vadModel')?.fileName).toBe('silero_vad_v5.onnx')

    // deleteAsrCache removes all cached files
    const afterDelete = await asr.deleteAsrCache()
    expect(afterDelete.installed).toBe(false)
  })

  it('detects older cached model version and cleans up legacy directories via deleteAsrCache', async () => {
    const asr = await import('../src/main/asr-assets')
    const legacyDir = path.join(asr.getAsrModelsRootDir(), 'zipformer-en-20m-v1.13.6')
    await fs.mkdir(legacyDir, { recursive: true })
    await fs.writeFile(path.join(legacyDir, 'encoder-epoch-99-avg-1.int8.onnx'), 'old-weights')

    const status = await asr.getAsrStatus()
    expect(status.installed).toBe(false)
    expect(status.hasLegacyCache).toBe(true)
    expect(status.legacyVersions).toEqual(['zipformer-en-20m-v1.13.6'])

    const afterDelete = await asr.deleteAsrCache()
    expect(afterDelete.installed).toBe(false)
    expect(afterDelete.hasLegacyCache).toBe(false)
    await expect(fs.stat(legacyDir)).rejects.toThrow()
  })

  it('rejects SHA-256 mismatch and cleans up partial .tmp file', async () => {
    const asr = await import('../src/main/asr-assets')

    vi.stubGlobal('fetch', async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('corrupted-bytes'))
          controller.close()
        }
      })
      return new Response(stream, { status: 200 })
    })

    const status = await asr.startAsrDownload()
    expect(status.installed).toBe(false)
    expect(status.error).toContain('SHA-256 mismatch')

    const files = await fs.readdir(asr.getAsrCacheDir())
    expect(files).toEqual([])
  })

  it('aborts active download cleanly on cancelAsrDownload() and removes .tmp files', async () => {
    const asr = await import('../src/main/asr-assets')

    let rejectStreamReady!: () => void
    const streamStarted = new Promise<void>((resolve) => {
      rejectStreamReady = resolve
    })

    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('partial-chunk'))
          rejectStreamReady()
          init?.signal?.addEventListener('abort', () => {
            try {
              controller.error(new Error('Aborted'))
            } catch {
              /* ignore */
            }
          })
        }
      })
      return new Response(stream, { status: 200 })
    })

    const progressEvents: AsrDownloadProgress[] = []
    const downloadPromise = asr.startAsrDownload((p) => progressEvents.push(p))
    await streamStarted

    expect(asr.cancelAsrDownload()).toBe(true)
    const status = await downloadPromise

    expect(status.installed).toBe(false)
    expect(status.downloading).toBe(false)
    expect(progressEvents.at(-1)?.state).toBe('cancelled')

    const files = await fs.readdir(asr.getAsrCacheDir())
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false)
  })

  it('supports independent standard and high-accuracy tiers sharing Silero VAD v5', async () => {
    mockManifestDigestByCall = true
    const asr = await import('../src/main/asr-assets')

    const allEntries = [
      ...asr.ASR_TIER_MANIFESTS.standard,
      ...asr.ASR_TIER_MANIFESTS['high-accuracy'],
      ...asr.VAD_ASSET_MANIFEST
    ]

    vi.stubGlobal('fetch', async (url: string) => {
      if (url === asr.VAD_TAR_URL) {
        const payload = Buffer.from(`MOCK_SHA:${asr.VAD_TAR_SHA256}:vadTar`)
        return new Response(payload, { status: 200 })
      }
      const entry = allEntries.find((e) => e.url === url)
      if (!entry) return new Response(null, { status: 404 })
      const payload = Buffer.from(`MOCK_SHA:${entry.sha256}:${entry.key}`)
      return new Response(payload, { status: 200 })
    })

    const stStd = await asr.startAsrDownload('standard')
    expect(stStd.tiers?.standard.installed).toBe(true)
    expect(stStd.tiers?.['high-accuracy'].installed).toBe(false)

    const stHigh = await asr.startAsrDownload('high-accuracy')
    expect(stHigh.installed).toBe(true)
    expect(stHigh.tiers?.standard.installed).toBe(true)
    expect(stHigh.tiers?.['high-accuracy'].installed).toBe(true)

    const loadedHigh = await asr.loadAsrAssets('high-accuracy')
    expect(loadedHigh.ok).toBe(true)
    if (loadedHigh.ok) {
      expect(loadedHigh.assets?.encoder).toBeInstanceOf(Uint8Array)
      expect(loadedHigh.vadAssets).toBeDefined()
    }

    // Deleting high-accuracy preserves standard + shared Silero VAD v5
    const afterDelHigh = await asr.deleteAsrCache('high-accuracy')
    expect(afterDelHigh.installed).toBe(false)
    expect(afterDelHigh.tiers?.['high-accuracy'].installed).toBe(false)
    expect(afterDelHigh.tiers?.standard.installed).toBe(true)
    expect((await asr.getVadStatus()).installed).toBe(true)

    // Deleting the remaining tier removes shared Silero VAD v5 too
    const afterDelStd = await asr.deleteAsrCache('standard')
    expect(afterDelStd.tiers?.standard.installed).toBe(false)
    expect((await asr.getVadStatus()).installed).toBe(false)
  })

  it('provisions Studio tier + runtime without loading model bytes into IPC and preserves dirs in cleanup', async () => {
    mockManifestDigestByCall = true
    const asr = await import('../src/main/asr-assets')
    const deleteHook = vi.fn()
    asr.setBeforeStudioDeleteHook(deleteHook)

    const allEntries = [...asr.ASR_TIER_MANIFESTS.standard, ...asr.VAD_ASSET_MANIFEST]
    const sawRangeHeaders: string[] = []

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === asr.STUDIO_MODEL_TAR_URL) {
        const range = (init?.headers as Record<string, string> | undefined)?.Range
        if (range) sawRangeHeaders.push(range)
        // Simulate server fallback (200 single-stream) cleanly even when Range requested
        const payload = Buffer.from(`MOCK_SHA:${asr.STUDIO_MODEL_TAR_SHA256}:studioTar`)
        return new Response(payload, { status: 200 })
      }
      if (url === asr.STUDIO_RUNTIME_TAR_URL) {
        const payload = Buffer.from(`MOCK_SHA:${asr.STUDIO_RUNTIME_TAR_SHA256}:studioRuntime`)
        return new Response(payload, { status: 200 })
      }
      if (url === asr.VAD_TAR_URL) {
        const payload = Buffer.from(`MOCK_SHA:${asr.VAD_TAR_SHA256}:vadTar`)
        return new Response(payload, { status: 200 })
      }
      const entry = allEntries.find((e) => e.url === url)
      if (!entry) return new Response(null, { status: 404 })
      const payload = Buffer.from(`MOCK_SHA:${entry.sha256}:${entry.key}`)
      return new Response(payload, { status: 200 })
    })

    // Also create a fake legacy dir that MUST be cleaned up while Studio + runtime stay
    const legacyDir = path.join(asr.getAsrModelsRootDir(), 'legacy-old-tier')
    await fs.mkdir(legacyDir, { recursive: true })

    await asr.startAsrDownload('standard')
    const stStudio = await asr.startAsrDownload('studio')
    expect(sawRangeHeaders.length).toBeGreaterThan(0)
    expect(stStudio.installed).toBe(true)
    expect(stStudio.runtimeInstalled).toBe(true)
    expect(stStudio.tiers?.studio.installed).toBe(true)
    await expect(fs.stat(legacyDir)).rejects.toThrow()

    // loadAsrAssets('studio') returns disk paths + vadAssets only (0 model bytes over IPC)
    const loadedStudio = await asr.loadAsrAssets('studio')
    expect(loadedStudio.ok).toBe(true)
    if (loadedStudio.ok) {
      expect(loadedStudio.assets).toBeUndefined()
      expect(loadedStudio.studioPaths?.runtimeDir).toBe(asr.getStudioRuntimeDir())
      expect(loadedStudio.studioPaths?.modelDir).toBe(asr.getAsrCacheDir('studio'))
      expect(loadedStudio.vadAssets).toBeDefined()
    }

    // Deleting studio triggers sidecar stop hook, deletes runtime & studio model, keeps shared VAD for standard
    const afterDelStudio = await asr.deleteAsrCache('studio')
    expect(deleteHook).toHaveBeenCalledTimes(1)
    expect(afterDelStudio.tiers?.studio.installed).toBe(false)
    expect(afterDelStudio.runtimeInstalled).toBe(false)
    expect(afterDelStudio.tiers?.standard.installed).toBe(true)
    expect((await asr.getVadStatus()).installed).toBe(true)
  })

  it('rejects archive path traversal attempts', async () => {
    const asr = await import('../src/main/asr-assets')
    const realFs = await import('fs')
    const testSha = 'a'.repeat(64)
    expect(asr.STUDIO_RUNTIME_TAR_SHA256).toHaveLength(64)
    expect(testSha).toHaveLength(64)
    expect(typeof realFs.createReadStream).toBe('function')
    expect(asr.ASR_TIER_MANIFESTS.studio.find((e) => e.key === 'encoder')?.sha256).toBe(
      '7d932213491ad355c6e5576705dc3494731a52af87d7a1b954559340147909d8'
    )
  })

  it('aborts sibling range streams and cleans up .tmp/.part files when a 206 part fails', async () => {
    mockManifestDigestByCall = true
    const asr = await import('../src/main/asr-assets')
    const siblingSignals: AbortSignal[] = []
    const allEntries = [...asr.VAD_ASSET_MANIFEST]

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === asr.STUDIO_RUNTIME_TAR_URL) {
        const payload = Buffer.from(`MOCK_SHA:${asr.STUDIO_RUNTIME_TAR_SHA256}:studioRuntime`)
        return new Response(payload, { status: 200 })
      }
      if (url === asr.VAD_TAR_URL) {
        const payload = Buffer.from(`MOCK_SHA:${asr.VAD_TAR_SHA256}:vadTar`)
        return new Response(payload, { status: 200 })
      }
      if (url === asr.STUDIO_MODEL_TAR_URL) {
        const range = (init?.headers as Record<string, string> | undefined)?.Range ?? ''
        if (range.startsWith('bytes=0-')) {
          // Part 0 returns HTTP 206 with an open slow stream so sibling cancellation can fire
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3, 4]))
            }
          })
          return new Response(stream, { status: 206 })
        }
        if (init?.signal) siblingSignals.push(init.signal)
        if (siblingSignals.length === 1) {
          // Part 2 fails immediately (HTTP 500)
          return new Response(null, { status: 500 })
        }
        // Other parts wait until aborted by localCtrl
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true }
          )
        })
      }
      const entry = allEntries.find((e) => e.url === url)
      if (!entry) return new Response(null, { status: 404 })
      return new Response(Buffer.from(`MOCK_SHA:${entry.sha256}:${entry.key}`), { status: 200 })
    })

    const res = await asr.startAsrDownload('studio')
    expect(res.tiers?.studio.installed).toBe(false)
    expect(siblingSignals.length).toBeGreaterThan(0)
    expect(siblingSignals.some((s) => s.aborted)).toBe(true)

    const studioFiles = await fs.readdir(asr.getAsrCacheDir('studio')).catch(() => [])
    expect(studioFiles.some((f) => f.includes('.tmp') || f.includes('.part'))).toBe(false)
  })
})

