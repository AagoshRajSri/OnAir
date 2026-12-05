import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type AsrAssetsPayload, type VadAssetsPayload } from '../src/shared/types'
import {
  AsrBenchmarkController,
  BENCHMARK_MAX_P95_CHUNK_MS,
  BENCHMARK_MAX_RTF,
  evaluateBenchmark
} from '../src/renderer/src/audio/asr-benchmark'
import {
  VoiceCaptureController,
  type VoiceCaptureOptions
} from '../src/renderer/src/audio/voice-capture'
import { VAD_HANGOVER_WINDOWS } from '../src/renderer/src/audio/vad-gate'
import {
  StudioSidecarBackend,
  VoiceSyncSession,
  type AsrBackend,
  type AsrBackendEvent,
  type CaptureControllerLike,
  type StudioPortLike,
  type VadWorkerLike,
  type WorkerLike
} from '../src/renderer/src/audio/voice-sync-session'
import type { AsrWorkerInMessage, AsrWorkerOutMessage } from '../src/renderer/src/workers/asr.worker'
import type { VadWorkerInMessage, VadWorkerOutMessage } from '../src/renderer/src/workers/vad.worker'
import {
  CrosstalkGate,
  LoopbackBleedSuppressor,
  computeRms
} from '../src/renderer/src/lib/crosstalk-gate'

function makeAssets(): AsrAssetsPayload {
  return {
    glueJs: new Uint8Array([1, 2, 3]),
    wasmBinary: new Uint8Array([4, 5, 6]),
    encoder: new Uint8Array([7, 8]),
    decoder: new Uint8Array([9, 10]),
    joiner: new Uint8Array([11, 12]),
    tokens: new Uint8Array([13, 14])
  }
}

function makeVadAssets(): VadAssetsPayload {
  return {
    vadGlueJs: new Uint8Array([1, 2]),
    vadWrapperJs: new Uint8Array([3, 4]),
    vadWasmBinary: new Uint8Array([5, 6]),
    vadModel: new Uint8Array([7, 8])
  }
}

class MockVadWorker implements VadWorkerLike {
  public onmessage: ((ev: MessageEvent<VadWorkerOutMessage>) => void) | null = null
  public onerror: ((ev: ErrorEvent) => void) | null = null
  public onmessageerror: ((ev: MessageEvent) => void) | null = null
  public posted: VadWorkerInMessage[] = []
  public terminated = false
  public nextSpeech = false

  postMessage(message: VadWorkerInMessage): void {
    this.posted.push(message)
    if (message.type === 'init') {
      queueMicrotask(() => {
        this.emit({ type: 'ready' })
      })
    } else if (message.type === 'audio') {
      this.emit({ type: this.nextSpeech ? 'speech' : 'silence' })
    }
  }

  emit(msg: VadWorkerOutMessage): void {
    this.onmessage?.({ data: msg } as MessageEvent<VadWorkerOutMessage>)
  }

  terminate(): void {
    this.terminated = true
  }
}

class MockWorker implements WorkerLike {
  public onmessage: ((ev: MessageEvent<AsrWorkerOutMessage>) => void) | null = null
  public onerror: ((ev: ErrorEvent) => void) | null = null
  public onmessageerror: ((ev: MessageEvent) => void) | null = null
  public posted: AsrWorkerInMessage[] = []
  public terminated = false
  public skipReady = false

  postMessage(message: AsrWorkerInMessage): void {
    this.posted.push(message)
    if (message.type === 'init' && !this.skipReady) {
      queueMicrotask(() => {
        this.emit({ type: 'ready' })
      })
    }
  }

  emit(msg: AsrWorkerOutMessage): void {
    this.onmessage?.({ data: msg } as MessageEvent<AsrWorkerOutMessage>)
  }

  terminate(): void {
    this.terminated = true
  }
}

class MockCapture implements CaptureControllerLike {
  public startedOpts: VoiceCaptureOptions | null = null
  public stopped = false
  private active = false

  async start(options: VoiceCaptureOptions = {}): Promise<{ loopbackActive: boolean }> {
    this.startedOpts = options
    this.active = true
    return { loopbackActive: options.acousticMode !== 'earphones' }
  }

  async stop(): Promise<void> {
    this.active = false
    this.stopped = true
  }

  isActive(): boolean {
    return this.active
  }
}

describe('VoiceSyncSession orchestrator', () => {
  it('suppresses cross-talk gated frames from ASR and routes partials/endpoints to VoiceAligner', async () => {
    const mockWorker = new MockWorker()
    const mockCapture = new MockCapture()
    const anchorChanges: Array<{ idx: number; count: number }> = []

    const session = new VoiceSyncSession()
    await session.start({
      scriptText: 'alpha beta gamma delta epsilon',
      acousticMode: 'earphones',
      loadAssets: async () => ({ ok: true, assets: makeAssets() }),
      createWorker: () => mockWorker,
      createCapture: () => mockCapture,
      onAnchorChange: (idx, count) => anchorChanges.push({ idx, count })
    })

    expect(session.isActive()).toBe(true)
    expect(mockWorker.posted[0]?.type).toBe('init')

    // Gated frame (bleed) must NOT be forwarded to ASR worker
    const gatedFrame = new Float32Array(512)
    mockCapture.startedOpts?.onFrame?.(gatedFrame, false, 0.01, 0.05)
    expect(mockWorker.posted.filter((m) => m.type === 'audio')).toHaveLength(0)

    // Un-gated frame (user speaking) MUST be forwarded to ASR worker
    const openFrame = new Float32Array(512)
    mockCapture.startedOpts?.onFrame?.(openFrame, true, 0.08, 0.01)
    expect(mockWorker.posted.filter((m) => m.type === 'audio')).toHaveLength(1)

    // Partial + endpoint advance VoiceAligner and fire onAnchorChange
    mockWorker.emit({ type: 'partial', text: 'alpha beta gamma' })
    mockWorker.emit({ type: 'endpoint', text: 'alpha beta gamma' })

    expect(session.getAnchorWordIndex()).toBe(3)
    expect(anchorChanges.at(-1)).toEqual({ idx: 3, count: 5 })

    // Full teardown
    await session.stop()
    expect(session.isActive()).toBe(false)
    expect(mockCapture.stopped).toBe(true)
    expect(mockWorker.posted.at(-1)?.type).toBe('dispose')
    expect(mockWorker.terminated).toBe(true)
  })

  it('throws cleanly when ASR assets are not downloaded yet', async () => {
    const session = new VoiceSyncSession()
    await expect(
      session.start({
        scriptText: 'hello world',
        loadAssets: async () => ({ ok: false, error: 'Offline ASR model is not downloaded yet.' })
      })
    ).rejects.toThrow('Offline ASR model is not downloaded yet.')
    expect(session.isActive()).toBe(false)
  })

  it('times out cleanly if ASR worker fails to emit ready within bootTimeoutMs', async () => {
    const stalledWorker = new MockWorker()
    stalledWorker.skipReady = true
    const session = new VoiceSyncSession()

    await expect(
      session.start({
        scriptText: 'hello world',
        bootTimeoutMs: 25,
        loadAssets: async () => ({ ok: true, assets: makeAssets() }),
        createWorker: () => stalledWorker
      })
    ).rejects.toThrow('ASR worker boot timed out')

    expect(stalledWorker.terminated).toBe(true)
    expect(session.isActive()).toBe(false)
  })

  it('forwards onPartial and opens gate for normal laptop mic speech (0.003 RMS)', async () => {
    const mockWorker = new MockWorker()
    const mockCapture = new MockCapture()
    const partials: string[] = []
    const session = new VoiceSyncSession()

    await session.start({
      scriptText: 'testing one two three',
      acousticMode: 'earphones',
      loadAssets: async () => ({ ok: true, assets: makeAssets() }),
      createWorker: () => mockWorker,
      createCapture: () => mockCapture,
      onPartial: (t) => partials.push(t)
    })

    mockWorker.emit({ type: 'partial', text: 'testing one' })
    expect(partials).toEqual(['testing one'])
    await session.stop()

    // Verify lowered vadFloor (0.0025) passes 0.003 RMS speech
    const gate = new CrosstalkGate({ acousticMode: 'earphones' })
    for (let i = 0; i < 20; i++) gate.updateMicRms(0.003)
    expect(gate.isOpen()).toBe(true)
  })

  it('LoopbackBleedSuppressor attenuates correlated Channel A speaker bleed on Channel B', () => {
    const suppressor = new LoopbackBleedSuppressor(0.5)
    const loopback = new Float32Array(512)
    const micBleed = new Float32Array(512)
    for (let i = 0; i < 512; i++) {
      const s = Math.sin(i * 0.15) * 0.2
      loopback[i] = s
      micBleed[i] = s * 0.8
    }

    let out: Float32Array = micBleed
    for (let k = 0; k < 10; k++) {
      out = suppressor.process(micBleed, loopback)
    }
    expect(computeRms(out)).toBeLessThan(computeRms(micBleed) * 0.25)
  })

  it('gates ASR with VAD worker + ring buffer + hangover flush and terminates both workers on stop()', async () => {
    const mockWorker = new MockWorker()
    const mockVadWorker = new MockVadWorker()
    const mockCapture = new MockCapture()

    const session = new VoiceSyncSession()
    await session.start({
      scriptText: 'alpha beta gamma',
      acousticMode: 'auto',
      loadAssets: async () => ({ ok: true, assets: makeAssets(), vadAssets: makeVadAssets() }),
      createWorker: () => mockWorker,
      createVadWorker: () => mockVadWorker,
      createCapture: () => mockCapture
    })

    // In 'auto' mode with default settings, nlmsEnabled must be false
    expect(mockCapture.startedOpts?.nlmsEnabled).toBe(false)

    // 4 silent frames: 0 frames forwarded to ASR (buffered in pre-speech ring)
    mockVadWorker.nextSpeech = false
    for (let i = 0; i < 4; i++) {
      mockCapture.startedOpts?.onFrame?.(new Float32Array(512), true, 0.01, 0)
    }
    expect(mockWorker.posted.filter((m) => m.type === 'audio')).toHaveLength(0)

    // Speech starts: flushes 4 pre-speech frames + 1 current = 5 frames to ASR
    mockVadWorker.nextSpeech = true
    mockCapture.startedOpts?.onFrame?.(new Float32Array(512), true, 0.08, 0)
    expect(mockWorker.posted.filter((m) => m.type === 'audio')).toHaveLength(5)

    // Speech ends: VAD_HANGOVER_WINDOWS (6) frames forwarded (~192 ms), then flush emitted on 6th
    mockVadWorker.nextSpeech = false
    for (let i = 0; i < VAD_HANGOVER_WINDOWS; i++) {
      mockCapture.startedOpts?.onFrame?.(new Float32Array(512), true, 0.01, 0)
    }
    expect(mockWorker.posted.filter((m) => m.type === 'audio')).toHaveLength(
      5 + VAD_HANGOVER_WINDOWS
    )
    expect(mockWorker.posted.filter((m) => m.type === 'flush')).toHaveLength(1)

    await session.stop()
    expect(mockWorker.terminated).toBe(true)
    expect(mockVadWorker.terminated).toBe(true)
  })

  it('tags control messages with monotonic epoch and drops stale partial/endpoint replies', async () => {
    const mockWorker = new MockWorker()
    const mockCapture = new MockCapture()
    const partials: string[] = []
    const session = new VoiceSyncSession()

    await session.start({
      scriptText: 'alpha beta gamma delta epsilon',
      acousticMode: 'earphones',
      loadAssets: async () => ({ ok: true, assets: makeAssets() }),
      createWorker: () => mockWorker,
      createCapture: () => mockCapture,
      onPartial: (t) => partials.push(t)
    })

    const initMsg = mockWorker.posted[0]
    expect(initMsg.type).toBe('init')
    const epoch1 = initMsg.type === 'init' ? initMsg.epoch! : -1
    expect(epoch1).toBeGreaterThanOrEqual(1)

    // Matching epoch advances normally
    mockWorker.emit({ type: 'partial', text: 'alpha beta', epoch: epoch1 })
    expect(session.getAnchorWordIndex()).toBe(2)

    // reanchor() increments epoch and emits reset with new epoch
    session.reanchor(0)
    const resetMsg = mockWorker.posted.at(-1)
    expect(resetMsg?.type).toBe('reset')
    const epoch2 = resetMsg?.type === 'reset' ? resetMsg.epoch! : -1
    expect(epoch2).toBeGreaterThan(epoch1)

    // Stale pre-reanchor reply with old epoch must be ignored
    mockWorker.emit({ type: 'partial', text: 'gamma delta epsilon', epoch: epoch1 })
    mockWorker.emit({ type: 'endpoint', text: 'gamma delta epsilon', epoch: epoch1 })
    expect(session.getAnchorWordIndex()).toBe(0)
    expect(partials).toEqual(['alpha beta'])

    // Fresh reply on current epoch works cleanly
    mockWorker.emit({ type: 'partial', text: 'alpha', epoch: epoch2 })
    expect(session.getAnchorWordIndex()).toBe(1)

    await session.stop()
  })

  it('pauses ASR forwarding on brief CrosstalkGate dips without resetting/flushing mid-utterance until sustained', async () => {
    const mockWorker = new MockWorker()
    const mockVadWorker = new MockVadWorker()
    const mockCapture = new MockCapture()
    const session = new VoiceSyncSession()

    await session.start({
      scriptText: 'alpha beta gamma delta',
      acousticMode: 'auto',
      loadAssets: async () => ({ ok: true, assets: makeAssets(), vadAssets: makeVadAssets() }),
      createWorker: () => mockWorker,
      createVadWorker: () => mockVadWorker,
      createCapture: () => mockCapture
    })

    // Enter active speech
    mockVadWorker.nextSpeech = true
    mockCapture.startedOpts?.onFrame?.(new Float32Array(512), true, 0.08, 0)
    expect(mockWorker.posted.filter((m) => m.type === 'flush')).toHaveLength(0)

    // Brief gate dip (12 frames = ~384 ms > VAD_HANGOVER_WINDOWS=6) must NOT flush/reset ASR
    for (let i = 0; i < 12; i++) {
      mockCapture.startedOpts?.onFrame?.(new Float32Array(512), false, 0.01, 0.08)
    }
    expect(mockWorker.posted.filter((m) => m.type === 'flush')).toHaveLength(0)

    // Gate recovers cleanly -> audio keeps flowing without resetting stream
    const audioBeforeRecover = mockWorker.posted.filter((m) => m.type === 'audio').length
    mockCapture.startedOpts?.onFrame?.(new Float32Array(512), true, 0.08, 0)
    expect(mockWorker.posted.filter((m) => m.type === 'audio').length).toBe(audioBeforeRecover + 1)

    // Sustained gate block (45+ frames) flushes cleanly once
    for (let i = 0; i < 45; i++) {
      mockCapture.startedOpts?.onFrame?.(new Float32Array(512), false, 0.005, 0.08)
    }
    expect(mockWorker.posted.filter((m) => m.type === 'flush')).toHaveLength(1)

    await session.stop()
  })

  it('extracts script hotwords on start() and updates them via set_hotwords on setScript()', async () => {
    const mockWorker = new MockWorker()
    const mockCapture = new MockCapture()

    const session = new VoiceSyncSession()
    await session.start({
      scriptText: 'Deploying OnAir with Kubernetes and WASAPI',
      acousticMode: 'earphones',
      loadAssets: async () => ({ ok: true, assets: makeAssets() }),
      createWorker: () => mockWorker,
      createCapture: () => mockCapture
    })

    const initMsg = mockWorker.posted[0]
    expect(initMsg.type).toBe('init')
    if (initMsg.type === 'init') {
      expect(initMsg.hotwords).toEqual(expect.arrayContaining(['OnAir', 'Kubernetes', 'WASAPI']))
    }

    session.setScript('Switching script to Cloudflare Workers')
    const lastMsg = mockWorker.posted.at(-1)
    expect(lastMsg?.type).toBe('set_hotwords')
    if (lastMsg?.type === 'set_hotwords') {
      expect(lastMsg.hotwords).toEqual(expect.arrayContaining(['Cloudflare', 'Workers']))
    }

    await session.stop()
  })
})

describe('VoiceCaptureController WebRTC constraints', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('enables browser noiseSuppression & autoGainControl by default and disables them when browserDspEnabled=false', async () => {
    expect(DEFAULT_SETTINGS.voiceBrowserDspEnabled).toBe(true)
    expect(DEFAULT_SETTINGS.voiceModelTier).toBe('standard')

    const getUserMediaMock = vi.fn(async () => ({
      getTracks: () => [{ stop: vi.fn() }],
      getVideoTracks: () => [],
      getAudioTracks: () => []
    }))

    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: getUserMediaMock }
    })
    vi.stubGlobal(
      'AudioContext',
      class MockAudioContext {
        audioWorklet = { addModule: vi.fn(async () => {}) }
        destination = {}
        resume = vi.fn(async () => {})
        createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }))
        createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn() }))
        close = vi.fn(async () => {})
      }
    )
    vi.stubGlobal(
      'AudioWorkletNode',
      class MockWorkletNode {
        port = { onmessage: null }
        connect = vi.fn()
        disconnect = vi.fn()
      }
    )
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:mock-worklet'),
      revokeObjectURL: vi.fn()
    })

    const ctrl = new VoiceCaptureController()
    await ctrl.start({ acousticMode: 'earphones' })
    expect(getUserMediaMock).toHaveBeenLastCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1
      },
      video: false
    })
    await ctrl.stop()

    await ctrl.start({ acousticMode: 'earphones', browserDspEnabled: false })
    expect(getUserMediaMock).toHaveBeenLastCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1
      },
      video: false
    })
    await ctrl.stop()
  })
})

describe('VoiceSyncSession model tier switching & AsrBenchmarkController', () => {
  it('passes modelTier to loadAssets and cleanly disposes/terminates old worker before starting next tier', async () => {
    const requestedTiers: Array<string | undefined> = []
    const workers: MockWorker[] = []
    const session = new VoiceSyncSession()

    await session.start({
      scriptText: 'hello world',
      modelTier: 'standard',
      loadAssets: async (tier) => {
        requestedTiers.push(tier)
        return { ok: true, assets: makeAssets() }
      },
      createWorker: () => {
        const w = new MockWorker()
        workers.push(w)
        return w
      },
      createCapture: () => new MockCapture()
    })

    await session.start({
      scriptText: 'hello world',
      modelTier: 'high-accuracy',
      loadAssets: async (tier) => {
        requestedTiers.push(tier)
        return { ok: true, assets: makeAssets() }
      },
      createWorker: () => {
        const w = new MockWorker()
        workers.push(w)
        return w
      },
      createCapture: () => new MockCapture()
    })

    expect(requestedTiers).toEqual(['standard', 'high-accuracy'])
    expect(workers).toHaveLength(2)
    expect(workers[0].terminated).toBe(true)
    expect(workers[0].posted.at(-1)?.type).toBe('dispose')
    expect(workers[1].terminated).toBe(false)

    await session.stop()
    expect(workers[1].terminated).toBe(true)
  })

  it('evaluates hardware benchmark thresholds accurately and always terminates benchmark worker', async () => {
    expect(BENCHMARK_MAX_RTF).toBe(0.55)
    expect(BENCHMARK_MAX_P95_CHUNK_MS).toBe(180)
    expect(evaluateBenchmark(0.141, 41.2, 1000)).toEqual({
      passed: true,
      rtf: 0.141,
      p95ChunkMs: 41.2,
      testedAt: 1000
    })
    expect(evaluateBenchmark(0.62, 120, 2000).passed).toBe(false)
    expect(evaluateBenchmark(0.4, 195, 3000).passed).toBe(false)

    class BenchmarkMockWorker implements WorkerLike {
      posted: AsrWorkerInMessage[] = []
      terminated = false
      onmessage: ((ev: MessageEvent<AsrWorkerOutMessage>) => void) | null = null
      onerror: ((ev: ErrorEvent) => void) | null = null
      constructor(private readonly rtf: number, private readonly p95: number) {}
      postMessage(msg: AsrWorkerInMessage): void {
        this.posted.push(msg)
        if (msg.type === 'init') {
          queueMicrotask(() => {
            this.onmessage?.({ data: { type: 'ready' } } as MessageEvent<AsrWorkerOutMessage>)
          })
        } else if (msg.type === 'benchmark') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: { type: 'benchmark_result', rtf: this.rtf, p95ChunkMs: this.p95 }
            } as MessageEvent<AsrWorkerOutMessage>)
          })
        }
      }
      terminate(): void {
        this.terminated = true
      }
    }

    const workers: BenchmarkMockWorker[] = []
    const ctrl = new AsrBenchmarkController()
    const passRes = await ctrl.run({
      tier: 'high-accuracy',
      loadAssets: async () => ({ ok: true, assets: makeAssets() }),
      createWorker: () => {
        const w = new BenchmarkMockWorker(0.15, 42.3)
        workers.push(w)
        return w
      }
    })
    expect(passRes.passed).toBe(true)
    expect(workers[0].terminated).toBe(true)
    expect(workers[0].posted.map((m) => m.type)).toEqual(['init', 'benchmark', 'dispose'])

    const warnRes = await ctrl.run({
      tier: 'high-accuracy',
      loadAssets: async () => ({ ok: true, assets: makeAssets() }),
      createWorker: () => {
        const w = new BenchmarkMockWorker(0.71, 210.5)
        workers.push(w)
        return w
      }
    })
    expect(warnRes.passed).toBe(false)
    expect(workers[1].terminated).toBe(true)
  })

  it('aborts in-flight worker boot immediately on stop() without waiting for 8s timeout', async () => {
    const hangingWorker = new MockWorker()
    hangingWorker.skipReady = true

    const session = new VoiceSyncSession()
    const t0 = performance.now()
    const startPromise = session.start({
      scriptText: 'alpha beta gamma',
      bootTimeoutMs: 8000,
      loadAssets: async () => ({ ok: true, assets: makeAssets() }),
      createWorker: () => hangingWorker,
      createCapture: () => new MockCapture()
    })

    // Yield until start() has created worker & entered bootAsrWorker
    await new Promise((r) => setTimeout(r, 15))
    await session.stop()
    await expect(startPromise).rejects.toThrow('ASR worker boot cancelled')
    expect(performance.now() - t0).toBeLessThan(500)
    expect(hangingWorker.terminated).toBe(true)
  })

  it('rejects AsrBenchmarkController.run() immediately when cancel() is called', async () => {
    const hangingWorker = new MockWorker()
    hangingWorker.skipReady = true

    const ctrl = new AsrBenchmarkController()
    const t0 = performance.now()
    const runPromise = ctrl.run({
      tier: 'high-accuracy',
      timeoutMs: 20000,
      loadAssets: async () => ({ ok: true, assets: makeAssets() }),
      createWorker: () => hangingWorker
    })

    await new Promise((r) => setTimeout(r, 15))
    ctrl.cancel()
    await expect(runPromise).rejects.toThrow('Speed test cancelled')
    expect(performance.now() - t0).toBeLessThan(500)
    expect(hangingWorker.terminated).toBe(true)
  })

  it('Studio mode skips set_hotwords, recycles pooled frame buffers after MessagePort clone, and propagates overload', async () => {
    const recycledBuffers: Float32Array[] = []
    class StudioMockCapture extends MockCapture {
      recycleFrameBuffer(pcm16k: Float32Array): void {
        recycledBuffers.push(pcm16k)
      }
    }

    const postedToPort: unknown[] = []
    let portClosed = false
    let overloadCb: ((p: { rollingRtf: number; p95DecodeMs: number; queuedAudioMs: number }) => void) | null = null
    const stopSpy = vi.fn(async () => {})
    let eventCb: ((ev: AsrBackendEvent) => void) | null = null

    const portMock: StudioPortLike = {
      onmessage: null,
      onmessageerror: null,
      postMessage(msg: unknown) {
        postedToPort.push(msg)
      },
      start: () => {},
      close: () => {
        portClosed = true
      }
    }

    const fakeBackend: AsrBackend = {
      supportsHotwords: false,
      async boot(_t, initEpoch, onEvent) {
        eventCb = onEvent
        portMock.postMessage({ type: 'reset', epoch: initEpoch })
      },
      sendAudio(samples, recycle) {
        portMock.postMessage({ type: 'audio', samples })
        recycle?.(samples)
      },
      flush(epoch) {
        portMock.postMessage({ type: 'flush', epoch })
      },
      reset(epoch) {
        portMock.postMessage({ type: 'reset', epoch })
      },
      async dispose() {
        portMock.close?.()
        await stopSpy()
      }
    }

    const capture = new StudioMockCapture()
    const overloadEvents: Array<{ rollingRtf: number; p95DecodeMs: number }> = []
    const session = new VoiceSyncSession()

    await session.start({
      modelTier: 'studio',
      scriptText: 'alpha beta gamma delta epsilon',
      acousticMode: 'earphones',
      loadAssets: async () => ({
        ok: true,
        studioPaths: { runtimeDir: 'C:\\rt', modelDir: 'C:\\model' }
      }),
      createStudioBackend: () => {
        overloadCb = (p) => overloadEvents.push(p)
        return fakeBackend
      },
      createCapture: () => capture
    })

    const frame = new Float32Array(512)
    capture.startedOpts?.onFrame?.(frame, true, 0.05, 0.001)
    expect(recycledBuffers).toHaveLength(1)
    expect(recycledBuffers[0]).toBe(frame)

    // setScript must emit 'reset' and never 'set_hotwords'
    session.setScript('OnAir AudioWorklet alpha beta')
    expect(postedToPort.some((m) => (m as { type?: string }).type === 'set_hotwords')).toBe(false)
    expect(postedToPort.filter((m) => (m as { type?: string }).type === 'reset').length).toBeGreaterThanOrEqual(2)

    // Stale epoch is ignored, current epoch advances
    const emitEvent = eventCb as ((ev: AsrBackendEvent) => void) | null
    expect(emitEvent).not.toBeNull()
    const resetMsgs = postedToPort.filter((m) => (m as { type?: string }).type === 'reset') as Array<{
      epoch?: number
    }>
    const activeEpoch = resetMsgs.at(-1)?.epoch ?? 0
    expect(activeEpoch).toBeGreaterThan(0)
    emitEvent!({ type: 'partial', text: 'alpha', epoch: activeEpoch - 1 })
    expect(session.getAnchorWordIndex()).toBe(0)
    emitEvent!({ type: 'partial', text: 'OnAir AudioWorklet', epoch: activeEpoch })
    expect(session.getAnchorWordIndex()).toBe(2)

    // Test real StudioSidecarBackend MessagePort matching & recycleFrameBuffer directly
    const overloadSpy = vi.fn()
    let registeredOverloadCb: ((p: { rollingRtf: number; p95DecodeMs: number; queuedAudioMs: number }) => void) | null = null
    const listeners = new Set<(ev: MessageEvent) => void>()
    const fakeWin = {
      addEventListener: (_type: string, fn: (ev: MessageEvent) => void) => listeners.add(fn),
      removeEventListener: (_type: string, fn: (ev: MessageEvent) => void) => listeners.delete(fn)
    }
    vi.stubGlobal('window', fakeWin)
    try {
      const sidecar = new StudioSidecarBackend(
        async () => {
          // Simulate preload posting MessagePort with matching token and wrong source/token rejection
          for (const fn of listeners) {
            fn({ source: null, data: { type: 'onair:studio-port', token: 'tok-123' }, ports: [portMock] } as unknown as MessageEvent)
            fn({ source: fakeWin, data: { type: 'onair:studio-port', token: 'tok-123' }, ports: [portMock] } as unknown as MessageEvent)
          }
          return { ok: true, token: 'tok-123' }
        },
        stopSpy,
        overloadSpy,
        (cb) => {
          registeredOverloadCb = cb
          return () => {
            registeredOverloadCb = null
          }
        }
      )
      await sidecar.boot(1000, 7, () => {}, () => {})
      const recycled2: Float32Array[] = []
      const sampleBuf = new Float32Array(512)
      sidecar.sendAudio(sampleBuf, (b) => recycled2.push(b))
      expect(recycled2).toEqual([sampleBuf])
      const triggerOverload = registeredOverloadCb as
        | ((p: { rollingRtf: number; p95DecodeMs: number; queuedAudioMs: number }) => void)
        | null
      triggerOverload?.({ rollingRtf: 0.95, p95DecodeMs: 530, queuedAudioMs: 0 })
      expect(overloadSpy).toHaveBeenCalledTimes(1)
      await sidecar.dispose()

      const failSidecar = new StudioSidecarBackend(
        async () => ({ ok: false, error: 'Sidecar boot nope' }),
        stopSpy,
        overloadSpy,
        () => () => {}
      )
      await expect(failSidecar.boot(1000, 7, () => {}, () => {})).rejects.toThrow('Sidecar boot nope')
      expect(stopSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }

    expect(overloadCb).not.toBeNull()

    await session.stop()
    expect(portClosed).toBe(true)
    expect(stopSpy).toHaveBeenCalledTimes(2)
  })
})
