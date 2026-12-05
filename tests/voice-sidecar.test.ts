import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'
import type { BrowserWindow } from 'electron'

let tempUserData = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => tempUserData
  },
  utilityProcess: {
    fork: vi.fn()
  },
  MessageChannelMain: vi.fn()
}))

vi.mock('../src/main/window', () => ({
  getMainWindow: () => null
}))

class MockSidecarChild extends EventEmitter {
  public posted: Array<{ message: unknown; transfer?: unknown[] }> = []
  public killed = false

  postMessage(message: unknown, transfer?: unknown[]): void {
    this.posted.push({ message, transfer })
  }

  kill(): boolean {
    this.killed = true
    this.emit('exit', 0)
    return true
  }
}

describe('Studio voice-sidecar supervisor & capability checks', () => {
  beforeEach(async () => {
    vi.resetModules()
    tempUserData = 'C:\\temp\\onair-sidecar-test'
  })

  it('evaluateStudioHardwareFit enforces x64, cores >= 8, total RAM >= 12 GB, free RAM >= 1.8 GB, disk >= 1.5 GB', async () => {
    const { evaluateStudioHardwareFit } = await import('../src/main/voice-sidecar')

    expect(
      evaluateStudioHardwareFit({
        platform: 'win32',
        arch: 'x64',
        logicalCores: 16,
        totalMemMb: 16384,
        freeMemMb: 4096,
        freeDiskMb: 5000
      })
    ).toEqual({ ok: true })

    expect(
      evaluateStudioHardwareFit({
        platform: 'win32',
        arch: 'x64',
        logicalCores: 4,
        totalMemMb: 16384,
        freeMemMb: 4096,
        freeDiskMb: 5000
      }).ok
    ).toBe(false)

    expect(
      evaluateStudioHardwareFit({
        platform: 'win32',
        arch: 'x64',
        logicalCores: 16,
        totalMemMb: 8192,
        freeMemMb: 4096,
        freeDiskMb: 5000
      }).ok
    ).toBe(false)

    expect(
      evaluateStudioHardwareFit({
        platform: 'win32',
        arch: 'x64',
        logicalCores: 16,
        totalMemMb: 16384,
        freeMemMb: 1200,
        freeDiskMb: 5000
      }).ok
    ).toBe(false)

    expect(
      evaluateStudioHardwareFit({
        platform: 'win32',
        arch: 'x64',
        logicalCores: 16,
        totalMemMb: 16384,
        freeMemMb: 4096,
        freeDiskMb: 800
      }).ok
    ).toBe(false)
  })

  it('runStudioPrecheck downloads/probes native runtime and rejects bad probes cleanly', async () => {
    const { runStudioPrecheck } = await import('../src/main/voice-sidecar')

    const okRes = await runStudioPrecheck({
      getPlatform: () => 'win32',
      getArch: () => 'x64',
      getCpuCount: () => 16,
      getTotalMemMb: () => 16384,
      getFreeMemMb: () => 5000,
      getDiskFreeMb: async () => 5000,
      ensureRuntime: async () => 'C:\\runtime',
      resolveWorkerPath: () => 'C:\\worker.js',
      forkWorker: () => {
        const child = new MockSidecarChild()
        queueMicrotask(() => {
          child.emit('message', { type: 'probe_ok' })
          child.emit('exit', 0)
        })
        return child as unknown as import('../src/main/voice-sidecar').SidecarProcessLike
      }
    })
    expect(okRes.ok).toBe(true)
    expect(okRes.runtimeReady).toBe(true)

    const failRes = await runStudioPrecheck({
      getPlatform: () => 'win32',
      getArch: () => 'x64',
      getCpuCount: () => 16,
      getTotalMemMb: () => 16384,
      getFreeMemMb: () => 5000,
      getDiskFreeMb: async () => 5000,
      ensureRuntime: async () => 'C:\\runtime',
      resolveWorkerPath: () => 'C:\\worker.js',
      forkWorker: () => {
        const child = new MockSidecarChild()
        queueMicrotask(() => {
          child.emit('message', { type: 'error', error: 'missing vcruntime' })
        })
        return child as unknown as import('../src/main/voice-sidecar').SidecarProcessLike
      }
    })
    expect(failRes.ok).toBe(false)
    expect(failRes.reason).toContain('missing vcruntime')
  })

  it('runStudioCallLoadBenchmark enforces contention cleanup in finally and checks loaded RTF/P95/RAM', async () => {
    const { runStudioCallLoadBenchmark } = await import('../src/main/voice-sidecar')
    const stopContentionSpy = vi.fn(async () => {})

    const passed = await runStudioCallLoadBenchmark({
      checkStudioInstalled: async () => true,
      getFreeMemMb: () => 4500,
      resolveWorkerPath: () => 'C:\\worker.js',
      spawnContentionWorkers: () => stopContentionSpy,
      forkWorker: () => {
        const child = new MockSidecarChild()
        queueMicrotask(() => {
          child.emit('message', { type: 'benchmark_result', rtf: 0.44, p95ChunkMs: 265 })
        })
        return child as unknown as import('../src/main/voice-sidecar').SidecarProcessLike
      }
    })
    expect(passed.passed).toBe(true)
    expect(passed.loadedRtf).toBe(0.44)
    expect(passed.freeMemMb).toBe(4500)
    expect(stopContentionSpy).toHaveBeenCalledTimes(1)

    const stopContentionFail = vi.fn(async () => {})
    const failed = await runStudioCallLoadBenchmark({
      checkStudioInstalled: async () => true,
      getFreeMemMb: () => 4500,
      resolveWorkerPath: () => 'C:\\worker.js',
      spawnContentionWorkers: () => stopContentionFail,
      forkWorker: () => {
        const child = new MockSidecarChild()
        queueMicrotask(() => {
          child.emit('message', { type: 'benchmark_result', rtf: 0.81, p95ChunkMs: 390 })
        })
        return child as unknown as import('../src/main/voice-sidecar').SidecarProcessLike
      }
    })
    expect(failed.passed).toBe(false)
    expect(stopContentionFail).toHaveBeenCalledTimes(1)
  })

  it('startStudioSession enforces singleton replacement and killStudioSidecarImmediate kills synchronously', async () => {
    const {
      isStudioSidecarRunning,
      killStudioSidecarImmediate,
      startStudioSession
    } = await import('../src/main/voice-sidecar')

    const winMessages: Array<{ channel: string; payload: unknown }> = []
    const mockWin = {
      isDestroyed: () => false,
      webContents: {
        postMessage: (channel: string, payload: unknown) => {
          winMessages.push({ channel, payload })
        },
        send: vi.fn()
      }
    } as unknown as BrowserWindow

    const spawned: MockSidecarChild[] = []
    const makeChannel = () => ({
      port1: { close: vi.fn() } as unknown as Electron.MessagePortMain,
      port2: { close: vi.fn() } as unknown as Electron.MessagePortMain
    })

    const res1 = await startStudioSession(mockWin, {
      checkStudioInstalled: async () => true,
      createChannel: makeChannel,
      resolveWorkerPath: () => 'C:\\worker.js',
      forkWorker: () => {
        const c = new MockSidecarChild()
        spawned.push(c)
        queueMicrotask(() => c.emit('message', { type: 'ready' }))
        return c as unknown as import('../src/main/voice-sidecar').SidecarProcessLike
      }
    })
    expect(res1.ok).toBe(true)
    expect(isStudioSidecarRunning()).toBe(true)

    const res2 = await startStudioSession(mockWin, {
      checkStudioInstalled: async () => true,
      createChannel: makeChannel,
      resolveWorkerPath: () => 'C:\\worker.js',
      forkWorker: () => {
        const c = new MockSidecarChild()
        spawned.push(c)
        queueMicrotask(() => c.emit('message', { type: 'ready' }))
        return c as unknown as import('../src/main/voice-sidecar').SidecarProcessLike
      }
    })
    expect(res2.ok).toBe(true)
    expect(spawned).toHaveLength(2)
    // Prior session disposed cleanly before spawning replacement
    expect(spawned[0].posted.some((p) => (p.message as { type?: string }).type === 'dispose')).toBe(true)

    killStudioSidecarImmediate()
    expect(isStudioSidecarRunning()).toBe(false)
    expect(spawned[1].killed).toBe(true)
  })
})

