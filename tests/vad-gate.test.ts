import { describe, expect, it } from 'vitest'
import {
  RingBuffer,
  VAD_HANGOVER_WINDOWS,
  VAD_PRE_SPEECH_WINDOWS,
  VadHangover
} from '../src/renderer/src/audio/vad-gate'

function makeFrame(tag: number, len = 512): Float32Array {
  const f = new Float32Array(len)
  f[0] = tag
  return f
}

describe('VAD pre-speech ring buffer & hangover gate', () => {
  it('RingBuffer preserves insertion order and overwrites oldest when full', () => {
    const rb = new RingBuffer<number>(3)
    rb.push(1)
    rb.push(2)
    rb.push(3)
    rb.push(4)
    expect(rb.size()).toBe(3)
    expect(rb.drain()).toEqual([2, 3, 4])
    expect(rb.size()).toBe(0)
  })

  it('forwards 0 samples when VAD stays silent (no noise burst leak)', () => {
    const gate = new VadHangover()
    let totalForwarded = 0
    for (let i = 0; i < 30; i++) {
      const res = gate.processFrame(makeFrame(i), false)
      totalForwarded += res.forward.length
      expect(res.endpoint).toBe(false)
    }
    expect(totalForwarded).toBe(0)
    expect(gate.getState()).toBe('silence')
  })

  it('flushes pre-speech ring buffer on speech onset so onset is not clipped', () => {
    const gate = new VadHangover(VAD_PRE_SPEECH_WINDOWS, VAD_HANGOVER_WINDOWS)
    // Feed 15 silent frames (ring buffer keeps last 10: tags 5..14)
    for (let i = 0; i < 15; i++) {
      const res = gate.processFrame(makeFrame(i), false)
      expect(res.forward).toHaveLength(0)
    }

    // Speech begins at frame 15
    const onset = gate.processFrame(makeFrame(15), true)
    expect(gate.getState()).toBe('speech')
    expect(onset.endpoint).toBe(false)
    // 10 pre-speech frames (5120 samples = 320 ms) + 1 current frame = 11 frames
    expect(onset.forward).toHaveLength(VAD_PRE_SPEECH_WINDOWS + 1)
    expect(onset.forward.map((f) => f[0])).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
  })

  it('holds open during hangover (~192 ms = 6 frames) and emits endpoint on expiry', () => {
    expect(VAD_HANGOVER_WINDOWS).toBe(6)
    const gate = new VadHangover(VAD_PRE_SPEECH_WINDOWS, VAD_HANGOVER_WINDOWS)
    gate.processFrame(makeFrame(1), true)

    let hangoverForwarded = 0
    let endpointEmittedAt = -1
    for (let i = 0; i < VAD_HANGOVER_WINDOWS + 5; i++) {
      const res = gate.processFrame(makeFrame(100 + i), false)
      hangoverForwarded += res.forward.length
      if (res.endpoint) {
        endpointEmittedAt = i
      }
    }

    // Exactly 6 hangover frames forwarded (6 × 512 = 3072 samples = 192 ms)
    expect(hangoverForwarded).toBe(VAD_HANGOVER_WINDOWS)
    expect(endpointEmittedAt).toBe(VAD_HANGOVER_WINDOWS - 1)
    expect(gate.getState()).toBe('silence')
  })

  it('resets hangover counter if speech resumes mid-hangover without emitting endpoint', () => {
    const gate = new VadHangover(10, VAD_HANGOVER_WINDOWS)
    gate.processFrame(makeFrame(1), true)

    // 4 silent frames (hangover in progress)
    for (let i = 0; i < 4; i++) {
      const res = gate.processFrame(makeFrame(10 + i), false)
      expect(res.endpoint).toBe(false)
      expect(res.forward).toHaveLength(1)
    }
    expect(gate.getState()).toBe('hangover')

    // Speech resumes!
    const resumed = gate.processFrame(makeFrame(20), true)
    expect(gate.getState()).toBe('speech')
    expect(resumed.endpoint).toBe(false)
    expect(resumed.forward).toHaveLength(1)
  })
})

