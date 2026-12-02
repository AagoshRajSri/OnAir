import { beforeEach, describe, expect, it, vi } from 'vitest'

// ── Mock electron modules ────────────────────────────────────────────────────

const mockSetDisplayMediaRequestHandler = vi.fn()
const mockGetSources = vi.fn()

vi.mock('electron', () => ({
  desktopCapturer: {
    getSources: (...args: unknown[]) => mockGetSources(...args)
  },
  session: {
    defaultSession: {
      setDisplayMediaRequestHandler: (...args: unknown[]) =>
        mockSetDisplayMediaRequestHandler(...args)
    }
  }
}))

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeSource(id = 'screen:0') {
  return { id, name: 'Screen 1', thumbnail: null }
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('audio-loopback main-process module', () => {
  beforeEach(async () => {
    vi.resetModules()
    mockSetDisplayMediaRequestHandler.mockReset()
    mockGetSources.mockReset()
  })

  it('arms the display-media handler and returns true', async () => {
    const { armVoiceLoopback, isVoiceLoopbackArmed } = await import('../src/main/audio-loopback')

    const result = armVoiceLoopback(true)
    expect(result).toBe(true)
    expect(isVoiceLoopbackArmed()).toBe(true)
    expect(mockSetDisplayMediaRequestHandler).toHaveBeenCalledOnce()
    expect(typeof mockSetDisplayMediaRequestHandler.mock.calls[0][0]).toBe('function')
  })

  it('handler resolves with video source + loopback audio when screen sources available', async () => {
    const { armVoiceLoopback } = await import('../src/main/audio-loopback')
    armVoiceLoopback(true)

    const fakeSource = makeSource()
    mockGetSources.mockResolvedValueOnce([fakeSource])

    const callback = vi.fn()
    const [handlerFn] = mockSetDisplayMediaRequestHandler.mock.calls[0]
    await handlerFn({}, callback)

    expect(mockGetSources).toHaveBeenCalledWith({
      types: ['screen'],
      thumbnailSize: { width: 0, height: 0 }
    })
    expect(callback).toHaveBeenCalledWith({ video: fakeSource, audio: 'loopback' })
  })

  it('handler calls callback({}) when no screen sources are available', async () => {
    const { armVoiceLoopback } = await import('../src/main/audio-loopback')
    armVoiceLoopback(true)

    mockGetSources.mockResolvedValueOnce([])

    const callback = vi.fn()
    const [handlerFn] = mockSetDisplayMediaRequestHandler.mock.calls[0]
    await handlerFn({}, callback)

    expect(callback).toHaveBeenCalledWith({})
  })

  it('handler calls callback({}) when desktopCapturer.getSources rejects', async () => {
    const { armVoiceLoopback } = await import('../src/main/audio-loopback')
    armVoiceLoopback(true)

    mockGetSources.mockRejectedValueOnce(new Error('Access denied'))

    const callback = vi.fn()
    const [handlerFn] = mockSetDisplayMediaRequestHandler.mock.calls[0]
    await handlerFn({}, callback)

    expect(callback).toHaveBeenCalledWith({})
  })

  it('disarms handler: sets null and returns false', async () => {
    const { armVoiceLoopback, isVoiceLoopbackArmed } = await import('../src/main/audio-loopback')

    armVoiceLoopback(true)
    expect(isVoiceLoopbackArmed()).toBe(true)

    const result = armVoiceLoopback(false)
    expect(result).toBe(false)
    expect(isVoiceLoopbackArmed()).toBe(false)

    const lastCall = mockSetDisplayMediaRequestHandler.mock.calls.at(-1)
    expect(lastCall?.[0]).toBeNull()
  })

  it('before-quit-style disarm: calling false twice is idempotent', async () => {
    const { armVoiceLoopback, isVoiceLoopbackArmed } = await import('../src/main/audio-loopback')

    armVoiceLoopback(false)
    armVoiceLoopback(false)

    expect(isVoiceLoopbackArmed()).toBe(false)
    for (const call of mockSetDisplayMediaRequestHandler.mock.calls) {
      expect(call[0]).toBeNull()
    }
  })

  it('re-arming after disarm registers a fresh handler', async () => {
    const { armVoiceLoopback } = await import('../src/main/audio-loopback')

    armVoiceLoopback(true)
    armVoiceLoopback(false)
    armVoiceLoopback(true)

    expect(mockSetDisplayMediaRequestHandler).toHaveBeenCalledTimes(3)
    const lastArg = mockSetDisplayMediaRequestHandler.mock.calls.at(-1)?.[0]
    expect(typeof lastArg).toBe('function')
  })
})
