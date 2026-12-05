import { MessageChannelMain, utilityProcess, type BrowserWindow } from 'electron'
import { randomBytes } from 'crypto'
import * as os from 'os'
import * as path from 'path'
import { Worker as NodeWorker } from 'worker_threads'
import {
  IPC,
  type AsrTierBenchmarkResult,
  type StudioPrecheckResult,
  type StudioSessionStartResult
} from '../shared/types'
import {
  ensureStudioRuntime,
  getAsrStatus,
  getFreeDiskMb,
  getStudioPaths,
  getStudioRuntimeDir,
  setBeforeStudioDeleteHook
} from './asr-assets'

export const STUDIO_MIN_CORES = 8
export const STUDIO_MIN_TOTAL_MEM_MB = 11500
export const STUDIO_MIN_FREE_MEM_MB = 1800
export const STUDIO_MIN_FREE_DISK_MB = 1500
export const STUDIO_BENCH_MAX_LOADED_RTF = 0.65
export const STUDIO_BENCH_MAX_P95_DECODE_MS = 420
export const STUDIO_COLD_BOOT_TIMEOUT_MS = 25000

const STUDIO_PRECHECK_PROBE_TIMEOUT_MS = 10000
const CONTENTION_WORKERS_COUNT = 2

// Bounded mixed FP32 + L3 buffer churn simulating call encoding overhead (~22% duty cycle per worker)
const CONTENTION_WORKER_SCRIPT = `
  const { parentPort } = require('worker_threads');
  const buf = new Float32Array(128 * 1024);
  let active = true;
  parentPort.on('message', (m) => { if (m === 'stop') { active = false; process.exit(0); } });
  function pulse() {
    if (!active) return;
    const t0 = performance.now();
    let acc = 0;
    for (let i = 0; i < buf.length; i += 4) {
      buf[i] = Math.sin(i * 0.001 + t0) * 0.5;
      acc += buf[i];
    }
    if (acc === 999999999) console.log(acc);
    if (active) setTimeout(pulse, 14);
  }
  pulse();
`

export interface SidecarProcessLike {
  postMessage(message: unknown, transfer?: Electron.MessagePortMain[]): void
  on(event: 'message', listener: (message: unknown) => void): void
  on(event: 'exit', listener: (code: number) => void): void
  kill(): boolean
}

export interface StudioSidecarDeps {
  forkWorker?: (modulePath: string) => SidecarProcessLike
  createChannel?: () => { port1: Electron.MessagePortMain; port2: Electron.MessagePortMain }
  resolveWorkerPath?: () => string
  getArch?: () => string
  getPlatform?: () => string
  getCpuCount?: () => number
  getTotalMemMb?: () => number
  getFreeMemMb?: () => number
  getDiskFreeMb?: () => Promise<number | null>
  ensureRuntime?: () => Promise<string>
  checkStudioInstalled?: () => Promise<boolean>
  spawnContentionWorkers?: (signal: AbortSignal) => () => Promise<void>
}

function defaultResolveWorkerPath(): string {
  return path.join(__dirname, 'voice-sidecar.js')
}

function defaultForkWorker(modulePath: string): SidecarProcessLike {
  return utilityProcess.fork(modulePath, [], {
    serviceName: 'onair-studio-asr'
  })
}

function defaultSpawnContentionWorkers(signal: AbortSignal): () => Promise<void> {
  const workers: NodeWorker[] = []
  let stopped = false

  const terminateAll = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    signal.removeEventListener('abort', onAbort)
    await Promise.allSettled(
      workers.map(async (w) => {
        try {
          w.postMessage('stop')
        } catch {
          /* ignore */
        }
        await w.terminate().catch(() => {})
      })
    )
    workers.length = 0
  }

  const onAbort = (): void => {
    void terminateAll()
  }
  signal.addEventListener('abort', onAbort, { once: true })

  if (!signal.aborted) {
    for (let i = 0; i < CONTENTION_WORKERS_COUNT; i++) {
      try {
        workers.push(new NodeWorker(CONTENTION_WORKER_SCRIPT, { eval: true }))
      } catch {
        /* ignore worker spawn failure in constrained environments */
      }
    }
  }

  return terminateAll
}

let activeSidecar: SidecarProcessLike | null = null
let activeSidecarGeneration = 0
let activeBenchAbort: AbortController | null = null
let activeBenchChild: SidecarProcessLike | null = null

export function isStudioSidecarRunning(): boolean {
  return activeSidecar !== null
}

/**
 * Synchronous, zero-await teardown safe for `before-quit`, `did-start-navigation`, and `destroyed`.
 */
export function killStudioSidecarImmediate(): void {
  activeSidecarGeneration++
  const child = activeSidecar
  activeSidecar = null
  if (child) {
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }
  cancelStudioCallLoadBenchmark()
}

export function stopStudioSession(): Promise<void> {
  activeSidecarGeneration++
  const child = activeSidecar
  activeSidecar = null
  if (!child) return Promise.resolve()

  return new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      finish()
    }, 300)
    timer.unref?.()

    child.on('exit', () => finish())
    try {
      child.postMessage({ type: 'dispose' })
    } catch {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      finish()
    }
  })
}

export function cancelStudioCallLoadBenchmark(): boolean {
  let cancelled = false
  if (activeBenchAbort) {
    cancelled = true
    activeBenchAbort.abort()
    activeBenchAbort = null
  }
  if (activeBenchChild) {
    cancelled = true
    const child = activeBenchChild
    activeBenchChild = null
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }
  return cancelled
}

// Keep asr-assets deletion safe against Windows DLL file locks
setBeforeStudioDeleteHook(async () => {
  await stopStudioSession()
})

export function evaluateStudioHardwareFit(params: {
  platform: string
  arch: string
  logicalCores: number
  totalMemMb: number
  freeMemMb: number
  freeDiskMb: number | null
}): { ok: boolean; reason?: string } {
  if (params.platform !== 'win32' || params.arch !== 'x64') {
    return {
      ok: false,
      reason: `Studio runtime requires Windows x64 (detected ${params.platform}/${params.arch}).`
    }
  }
  if (params.logicalCores < STUDIO_MIN_CORES) {
    return {
      ok: false,
      reason: `Studio requires at least ${STUDIO_MIN_CORES} logical CPU threads (detected ${params.logicalCores}).`
    }
  }
  if (params.totalMemMb < STUDIO_MIN_TOTAL_MEM_MB) {
    return {
      ok: false,
      reason: `Studio requires at least 12 GB system RAM (detected ${(params.totalMemMb / 1024).toFixed(1)} GB).`
    }
  }
  if (params.freeMemMb < STUDIO_MIN_FREE_MEM_MB) {
    return {
      ok: false,
      reason: `Close unused apps first: Studio needs at least ${(STUDIO_MIN_FREE_MEM_MB / 1024).toFixed(1)} GB free RAM (currently ${(params.freeMemMb / 1024).toFixed(1)} GB free).`
    }
  }
  if (params.freeDiskMb !== null && params.freeDiskMb < STUDIO_MIN_FREE_DISK_MB) {
    return {
      ok: false,
      reason: `Insufficient disk space: Studio needs at least ${(STUDIO_MIN_FREE_DISK_MB / 1024).toFixed(1)} GB free.`
    }
  }
  return { ok: true }
}

export async function runStudioPrecheck(deps: StudioSidecarDeps = {}): Promise<StudioPrecheckResult> {
  const platform = (deps.getPlatform ?? (() => process.platform))()
  const arch = (deps.getArch ?? (() => process.arch))()
  const logicalCores = (deps.getCpuCount ?? (() => os.cpus().length))()
  const totalMemMb = (deps.getTotalMemMb ?? (() => Math.round(os.totalmem() / (1024 * 1024))))()
  const freeMemMb = (deps.getFreeMemMb ?? (() => Math.round(os.freemem() / (1024 * 1024))))()
  const freeDiskMb = await (deps.getDiskFreeMb ?? getFreeDiskMb)()

  const hwCheck = evaluateStudioHardwareFit({
    platform,
    arch,
    logicalCores,
    totalMemMb,
    freeMemMb,
    freeDiskMb
  })

  if (!hwCheck.ok) {
    return {
      ok: false,
      reason: hwCheck.reason,
      arch,
      logicalCores,
      totalMemMb,
      freeMemMb,
      freeDiskMb,
      runtimeReady: false
    }
  }

  let runtimeDir: string
  try {
    runtimeDir = await (deps.ensureRuntime ?? (() => ensureStudioRuntime()))()
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'Failed to prepare Studio runtime.',
      arch,
      logicalCores,
      totalMemMb,
      freeMemMb,
      freeDiskMb,
      runtimeReady: false
    }
  }

  const workerPath = (deps.resolveWorkerPath ?? defaultResolveWorkerPath)()
  const forkFn = deps.forkWorker ?? defaultForkWorker

  try {
    await new Promise<void>((resolve, reject) => {
      const child = forkFn(workerPath)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { child.kill() } catch { /* ignore */ }
        reject(new Error('Studio native runtime probe timed out'))
      }, STUDIO_PRECHECK_PROBE_TIMEOUT_MS)

      child.on('message', (raw) => {
        const m = raw as { type?: string; error?: string } | null
        if (!m || settled) return
        if (m.type === 'probe_ok') {
          settled = true
          clearTimeout(timer)
          resolve()
        } else if (m.type === 'error') {
          settled = true
          clearTimeout(timer)
          try { child.kill() } catch { /* ignore */ }
          reject(new Error(m.error || 'Studio native runtime probe failed'))
        }
      })

      child.on('exit', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (code === 0) resolve()
        else reject(new Error(`Studio runtime probe exited with code ${code}`))
      })

      child.postMessage({ type: 'probe', runtimeDir })
    })

    return {
      ok: true,
      arch,
      logicalCores,
      totalMemMb,
      freeMemMb,
      freeDiskMb,
      runtimeReady: true
    }
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'Studio native runtime failed compatibility check.',
      arch,
      logicalCores,
      totalMemMb,
      freeMemMb,
      freeDiskMb,
      runtimeReady: false
    }
  }
}

export async function runStudioCallLoadBenchmark(
  deps: StudioSidecarDeps = {}
): Promise<AsrTierBenchmarkResult> {
  if (activeSidecar) {
    throw new Error('Pause Voice-Sync before running the Studio capability check')
  }

  cancelStudioCallLoadBenchmark()

  const installed = await (deps.checkStudioInstalled ?? (async () => (await getAsrStatus('studio')).installed))()
  if (!installed) {
    throw new Error('Download Studio (Nemotron) first before running the Call-Load check.')
  }

  const freeMemMb = (deps.getFreeMemMb ?? (() => Math.round(os.freemem() / (1024 * 1024))))()
  const { runtimeDir, modelDir } = getStudioPaths()
  const workerPath = (deps.resolveWorkerPath ?? defaultResolveWorkerPath)()
  const forkFn = deps.forkWorker ?? defaultForkWorker
  const abortController = new AbortController()
  activeBenchAbort = abortController

  const stopContention = (deps.spawnContentionWorkers ?? defaultSpawnContentionWorkers)(
    abortController.signal
  )

  try {
    const benchRes = await new Promise<{ rtf: number; p95ChunkMs: number }>((resolve, reject) => {
      const child = forkFn(workerPath)
      activeBenchChild = child
      let settled = false

      const cleanup = (): void => {
        if (activeBenchChild === child) {
          activeBenchChild = null
        }
        clearTimeout(timer)
        abortController.signal.removeEventListener('abort', onAbort)
      }

      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        try { child.kill() } catch { /* ignore */ }
        reject(new Error('Speed test cancelled'))
      }
      abortController.signal.addEventListener('abort', onAbort, { once: true })

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        try { child.kill() } catch { /* ignore */ }
        reject(new Error('Studio Call-Load capability check timed out'))
      }, STUDIO_COLD_BOOT_TIMEOUT_MS + 15000)

      child.on('message', (raw) => {
        const msg = raw as { type?: string; rtf?: number; p95ChunkMs?: number; error?: string } | null
        if (!msg || settled) return
        if (msg.type === 'benchmark_result') {
          settled = true
          cleanup()
          try { child.kill() } catch { /* ignore */ }
          resolve({
            rtf: typeof msg.rtf === 'number' ? msg.rtf : 99,
            p95ChunkMs: typeof msg.p95ChunkMs === 'number' ? msg.p95ChunkMs : 9999
          })
        } else if (msg.type === 'error') {
          settled = true
          cleanup()
          try { child.kill() } catch { /* ignore */ }
          reject(new Error(msg.error || 'Studio Call-Load check failed'))
        }
      })

      child.on('exit', (code) => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error(`Studio Call-Load check exited unexpectedly (code=${code})`))
      })

      child.postMessage({
        type: 'benchmark',
        runtimeDir,
        modelDir,
        numThreads: 4,
        warmupChunks: 2,
        measureChunks: 12
      })
    })

    const rtfRounded = Math.round(benchRes.rtf * 1000) / 1000
    const p95Rounded = Math.round(benchRes.p95ChunkMs * 10) / 10
    const passed =
      freeMemMb >= STUDIO_MIN_FREE_MEM_MB &&
      Number.isFinite(benchRes.rtf) &&
      benchRes.rtf >= 0 &&
      benchRes.rtf <= STUDIO_BENCH_MAX_LOADED_RTF &&
      Number.isFinite(benchRes.p95ChunkMs) &&
      benchRes.p95ChunkMs >= 0 &&
      benchRes.p95ChunkMs <= STUDIO_BENCH_MAX_P95_DECODE_MS

    return {
      passed,
      rtf: rtfRounded,
      loadedRtf: rtfRounded,
      p95ChunkMs: p95Rounded,
      freeMemMb,
      testedAt: Date.now()
    }
  } finally {
    await stopContention()
    if (activeBenchAbort === abortController) {
      activeBenchAbort = null
    }
  }
}

export async function startStudioSession(
  win: BrowserWindow,
  deps: StudioSidecarDeps = {}
): Promise<StudioSessionStartResult> {
  await stopStudioSession()
  cancelStudioCallLoadBenchmark()
  const gen = ++activeSidecarGeneration

  const installed = await (deps.checkStudioInstalled ?? (async () => (await getAsrStatus('studio')).installed))()
  if (!installed) {
    return { ok: false, error: 'Studio (Nemotron) is not downloaded yet.' }
  }

  const runtimeDir = getStudioRuntimeDir()
  const modelDir = getStudioPaths().modelDir
  const workerPath = (deps.resolveWorkerPath ?? defaultResolveWorkerPath)()
  const forkFn = deps.forkWorker ?? defaultForkWorker
  const createChan = deps.createChannel ?? (() => new MessageChannelMain())
  const { port1, port2 } = createChan()
  const token = randomBytes(16).toString('hex')

  try {
    await new Promise<void>((resolve, reject) => {
      const child = forkFn(workerPath)
      activeSidecar = child
      let settled = false

      const bootTimer = setTimeout(() => {
        if (settled) return
        settled = true
        if (activeSidecar === child) {
          activeSidecar = null
        }
        try { child.kill() } catch { /* ignore */ }
        reject(new Error(`Studio engine boot timed out after ${(STUDIO_COLD_BOOT_TIMEOUT_MS / 1000).toFixed(0)}s`))
      }, STUDIO_COLD_BOOT_TIMEOUT_MS)

      child.on('message', (raw) => {
        const msg = raw as { type?: string; error?: string } | null
        if (!msg || settled) return
        if (msg.type === 'ready') {
          settled = true
          clearTimeout(bootTimer)
          if (gen !== activeSidecarGeneration || win.isDestroyed()) {
            try { child.kill() } catch { /* ignore */ }
            if (activeSidecar === child) activeSidecar = null
            reject(new Error('Studio engine start cancelled'))
            return
          }
          resolve()
        } else if (msg.type === 'error') {
          settled = true
          clearTimeout(bootTimer)
          try { child.kill() } catch { /* ignore */ }
          if (activeSidecar === child) activeSidecar = null
          reject(new Error(msg.error || 'Studio engine failed to initialize'))
        }
      })

      child.on('exit', (code) => {
        if (activeSidecar === child) {
          activeSidecar = null
        }
        if (!settled) {
          settled = true
          clearTimeout(bootTimer)
          reject(new Error(`Studio engine exited during startup (code=${code})`))
        } else if (gen === activeSidecarGeneration && code !== 0 && !win.isDestroyed()) {
          win.webContents.send(IPC.toast, 'Studio voice engine stopped unexpectedly; falling back.')
          win.webContents.send(IPC.studioOverload, {
            rollingRtf: 99,
            p95DecodeMs: 9999,
            queuedAudioMs: 0
          })
        }
      })

      child.postMessage(
        {
          type: 'init',
          runtimeDir,
          modelDir,
          numThreads: 4,
          epoch: 1
        },
        [port2]
      )
    })

    if (gen !== activeSidecarGeneration || win.isDestroyed()) {
      await stopStudioSession()
      return { ok: false, error: 'Studio session cancelled' }
    }

    win.webContents.postMessage(IPC.studioPort, token, [port1])
    return { ok: true, token }
  } catch (err) {
    try { port1.close() } catch { /* ignore */ }
    await stopStudioSession()
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to start Studio engine'
    }
  }
}
