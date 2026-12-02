// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { AutoScroller, VOICE_COOLDOWN_MS } from '../src/renderer/src/lib/autoscroll'

let rafCallbacks: Map<number, FrameRequestCallback>
let rafIdCounter: number
let nowMs: number

function triggerRaf(timestamp: number): void {
  nowMs = timestamp
  const callbacks = [...rafCallbacks.values()]
  rafCallbacks.clear()
  for (const cb of callbacks) cb(timestamp)
}

function makeContainer(scrollTop = 0, scrollHeight = 1200, clientHeight = 400): HTMLElement {
  return { scrollTop, scrollHeight, clientHeight } as unknown as HTMLElement
}

describe('AutoScroller Voice PD Controller', () => {
  beforeEach(() => {
    rafCallbacks = new Map()
    rafIdCounter = 0
    nowMs = 1000
    vi.stubGlobal('performance', { now: () => nowMs })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++rafIdCounter
      rafCallbacks.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafCallbacks.delete(id)
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('is inactive by default', () => {
    const scroller = new AutoScroller()
    expect(scroller.isVoiceActive()).toBe(false)
    expect(scroller.isRunning()).toBe(false)
  })

  it('startVoice() starts RAF and stopVoice() stops RAF when mainScrollActive is false', () => {
    const scroller = new AutoScroller()
    const container = makeContainer(0)

    scroller.startVoice(container)
    expect(scroller.isVoiceActive()).toBe(true)
    expect(rafCallbacks.size).toBe(1)

    scroller.stopVoice()
    expect(scroller.isVoiceActive()).toBe(false)
    expect(rafCallbacks.size).toBe(0)
  })

  it('PD controller converges toward targetScrollTop', () => {
    const scroller = new AutoScroller()
    const container = makeContainer(0)
    scroller.startVoice(container)
    scroller.setVoiceTargetScrollTop(200)

    for (let i = 1; i <= 15; i++) {
      triggerRaf(1000 + i * 16)
    }

    expect(container.scrollTop).toBeGreaterThan(20)
    expect(container.scrollTop).toBeLessThanOrEqual(200)
  })

  it('does not move when error is within deadzone (<= 1.5 px)', () => {
    const scroller = new AutoScroller()
    const container = makeContainer(100)
    scroller.startVoice(container)
    scroller.setVoiceTargetScrollTop(101.2)

    for (let i = 1; i <= 10; i++) {
      triggerRaf(1000 + i * 16)
    }

    expect(container.scrollTop).toBe(100)
  })

  it('clamps velocity to VOICE_VMAX (400 px/s)', () => {
    const scroller = new AutoScroller()
    const container = makeContainer(0, 20000, 400)
    scroller.startVoice(container)
    scroller.setVoiceTargetScrollTop(10000)

    let prev = 0
    for (let i = 1; i <= 20; i++) {
      triggerRaf(1000 + i * 50)
      const delta = container.scrollTop - prev
      // 50ms * 400 px/s = 20 px max per 50ms step
      expect(delta).toBeLessThanOrEqual(20.001)
      prev = container.scrollTop
    }
  })

  it('detects manual scroll, fires onVoiceReanchor, pauses during cooldown, and resumes after', () => {
    const scroller = new AutoScroller()
    const container = makeContainer(0)
    const onReanchor = vi.fn()

    scroller.startVoice(container, onReanchor)
    scroller.setVoiceTargetScrollTop(500)

    // External manual scroll
    container.scrollTop = 300
    triggerRaf(1016)
    expect(onReanchor).toHaveBeenCalledTimes(1)
    expect(onReanchor).toHaveBeenCalledWith(300)

    // During cooldown: velocity is 0, does not drive toward 500
    triggerRaf(1500)
    expect(container.scrollTop).toBe(300)

    // After VOICE_COOLDOWN_MS: PD resumes driving toward 500
    const afterCooldown = 1016 + VOICE_COOLDOWN_MS + 10
    triggerRaf(afterCooldown)
    triggerRaf(afterCooldown + 50)
    expect(container.scrollTop).toBeGreaterThan(300)
  })

  it('decays velocity exponentially when setVoiceTargetScrollTop(null) is called', () => {
    const scroller = new AutoScroller()
    const container = makeContainer(0)
    scroller.startVoice(container)
    scroller.setVoiceTargetScrollTop(400)

    // Build up velocity
    for (let i = 1; i <= 10; i++) {
      triggerRaf(1000 + i * 30)
    }

    const beforeNull = container.scrollTop
    scroller.setVoiceTargetScrollTop(null)

    triggerRaf(1330)
    const step1 = container.scrollTop - beforeNull

    // After ~2 seconds of decay (VOICE_DECAY_RATE = 0.05/s), velocity snaps to 0 (< VOICE_VMIN_PX_S)
    for (let i = 1; i <= 40; i++) {
      triggerRaf(1330 + i * 50)
    }
    const afterDecay = container.scrollTop
    triggerRaf(3380)
    const stepAfterDecay = container.scrollTop - afterDecay

    expect(step1).toBeGreaterThan(0)
    expect(stepAfterDecay).toBeLessThan(step1)
    expect(stepAfterDecay).toBeLessThan(0.5)
  })

  it('coexists with main constant-velocity scroll and keeps RAF alive on stop() when voice active', () => {
    const scroller = new AutoScroller()
    const container = makeContainer(0)
    const onEnd = vi.fn()

    scroller.start(container, 100, onEnd)
    scroller.startVoice(container)
    scroller.setVoiceTargetScrollTop(300)

    // Voice PD runs while both are active
    triggerRaf(1016)
    triggerRaf(1046)
    expect(container.scrollTop).toBeGreaterThan(0)

    // Calling stop() keeps RAF alive because voiceMode is still active
    scroller.stop()
    expect(scroller.isVoiceActive()).toBe(true)
    expect(scroller.isRunning()).toBe(true)
    expect(rafCallbacks.size).toBe(1)

    // Stopping voice now cancels RAF since mainScrollActive is false
    scroller.stopVoice()
    expect(scroller.isRunning()).toBe(false)
    expect(rafCallbacks.size).toBe(0)
  })

  it('resumes constant-velocity scroll when stopVoice() is called while main scroll is active', () => {
    const scroller = new AutoScroller()
    const container = makeContainer(0)
    const onEnd = vi.fn()

    scroller.start(container, 100, onEnd)
    scroller.startVoice(container)
    triggerRaf(1050)

    scroller.stopVoice()
    expect(scroller.isVoiceActive()).toBe(false)
    expect(scroller.isRunning()).toBe(true)

    const before = container.scrollTop
    triggerRaf(1100) // 50ms at 100 px/s => +5 px
    expect(container.scrollTop - before).toBeCloseTo(5, 1)
  })

  it('does not stop RAF at bottom of content in voice mode', () => {
    const scroller = new AutoScroller()
    const container = makeContainer(800, 1200, 400) // maxScroll = 800
    scroller.startVoice(container)
    scroller.setVoiceTargetScrollTop(850)

    triggerRaf(1050)
    triggerRaf(1100)

    expect(scroller.isVoiceActive()).toBe(true)
    expect(rafCallbacks.size).toBe(1)
    expect(container.scrollTop).toBe(800)
  })

  it('converges past integer scrollTop quantization via voicePos accumulator and ignores syncScrollPosition resets', () => {
    // Simulate Chromium 100% DPI integer scrollTop truncation
    let rawTop = 0
    const container = {
      scrollHeight: 2000,
      clientHeight: 400,
      get scrollTop() {
        return rawTop
      },
      set scrollTop(v: number) {
        rawTop = Math.floor(Math.max(0, Math.min(1600, v)))
      }
    } as unknown as HTMLElement

    const onReanchor = vi.fn()
    const scroller = new AutoScroller()
    scroller.startVoice(container, onReanchor)
    scroller.setVoiceTargetScrollTop(20) // initial err = 20px (< 25px where 1.2*err*0.016 < 0.5px per frame)

    let ts = 1000
    for (let i = 0; i < 180; i++) {
      ts += 16
      triggerRaf(ts)
    }
    expect(container.scrollTop).toBeGreaterThanOrEqual(16)
    expect(onReanchor).not.toHaveBeenCalled()

    // Programmatic scrollTop=0 reset paired with syncScrollPosition(0) must not trigger cooldown/reanchor
    rawTop = 0
    scroller.syncScrollPosition(0)
    scroller.setVoiceTargetScrollTop(300)
    triggerRaf(ts + 16)
    triggerRaf(ts + 48)
    expect(onReanchor).not.toHaveBeenCalled()
    expect(container.scrollTop).toBeGreaterThan(0)
  })

  it('converges kick-free with zero overshoot across both small and large setpoint steps', () => {
    for (const stepTarget of [120, 600]) {
      const scroller = new AutoScroller()
      const container = makeContainer(0, 2000, 400)
      scroller.startVoice(container)
      scroller.setVoiceTargetScrollTop(stepTarget)

      let prevTop = 0
      let maxTop = 0
      let maxSingleStep = 0
      for (let i = 1; i <= 180; i++) {
        triggerRaf(1000 + i * 16)
        const step = container.scrollTop - prevTop
        if (step > maxSingleStep) maxSingleStep = step
        if (container.scrollTop > maxTop) maxTop = container.scrollTop
        prevTop = container.scrollTop
      }

      // Zero overshoot above target and settles cleanly within deadzone
      expect(maxTop).toBeLessThanOrEqual(stepTarget + 0.001)
      expect(container.scrollTop).toBeGreaterThanOrEqual(stepTarget - 1.5)
      // Frame-to-frame delta stays capped by VOICE_VMAX (no derivative spike)
      expect(maxSingleStep).toBeLessThanOrEqual(400 * 0.016 + 0.001)
    }
  })

  it('preserves pre-set target and rebinds container when startVoice() is called with a newly mounted element', () => {
    const scroller = new AutoScroller()
    const detachedContainer = makeContainer(0, 400, 400)
    const liveContainer = makeContainer(0, 2000, 400)

    scroller.startVoice(detachedContainer)
    scroller.setVoiceTargetScrollTop(300)

    // Simulates useLayoutEffect setting target before useEffect calls startVoice(liveContainer)
    scroller.startVoice(liveContainer)
    for (let i = 1; i <= 15; i++) {
      triggerRaf(1000 + i * 16)
    }

    expect(detachedContainer.scrollTop).toBe(0)
    expect(liveContainer.scrollTop).toBeGreaterThan(20)
  })

  it('prevents duplicate RAF loops when start() is called while voiceMode is active and throttles continuous manual reanchor', () => {
    const scroller = new AutoScroller()
    const container = makeContainer(0, 2000, 400)
    const onReanchor = vi.fn()

    scroller.startVoice(container, onReanchor)
    expect(rafCallbacks.size).toBe(1)

    // Calling start() while voiceMode is active must cancel existing RAF instead of spawning two loops
    scroller.start(container, 100, () => {})
    expect(rafCallbacks.size).toBe(1)

    scroller.stop()
    // Continuous manual scroll frames within 150 ms throttle reanchor to leading + trailing edges
    container.scrollTop = 100
    triggerRaf(1016)
    expect(onReanchor).toHaveBeenCalledTimes(1)

    container.scrollTop = 200
    triggerRaf(1050)
    container.scrollTop = 300
    triggerRaf(1090)
    expect(onReanchor).toHaveBeenCalledTimes(1)

    triggerRaf(1200)
    expect(onReanchor).toHaveBeenCalledTimes(2)
    expect(onReanchor).toHaveBeenLastCalledWith(300)
  })
})

