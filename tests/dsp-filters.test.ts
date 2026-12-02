import { describe, expect, it } from 'vitest'
import {
  ButterworthDecimator,
  PolyphaseDecimator,
  getDspFiltersSource
} from '../src/renderer/src/audio/dsp-filters'

function generateSine(freqHz: number, sampleRateHz: number, durationSec: number): Float32Array {
  const n = Math.round(sampleRateHz * durationSec)
  const buf = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    buf[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRateHz)
  }
  return buf
}

function rmsDb(samples: Float32Array, skipSamples: number): number {
  let sumSq = 0
  let count = 0
  for (let i = skipSamples; i < samples.length; i++) {
    sumSq += samples[i] * samples[i]
    count++
  }
  const rms = Math.sqrt(sumSq / Math.max(1, count))
  return 20 * Math.log10(Math.max(rms, 1e-12))
}

describe('Anti-aliasing decimators (dsp-filters)', () => {
  const passFreqs = [1000, 3000]
  const aliasFreqs = [11000, 12000, 14000, 15000]

  it('48 kHz -> 16 kHz Polyphase FIR: passband ±1 dB, stopband >= 40 dB attenuation', () => {
    // Reference 1 kHz input RMS in dB (-3.01 dB for unit-amplitude sine)
    const refIn = generateSine(1000, 48000, 0.25)
    const refInDb = rmsDb(refIn, 0)

    for (const freq of passFreqs) {
      const dec = new PolyphaseDecimator()
      const input = generateSine(freq, 48000, 0.25)
      const out = dec.process(input)
      const outDb = rmsDb(out, 200) // skip warm-up
      const gainDb = outDb - refInDb
      expect(gainDb).toBeGreaterThanOrEqual(-1.0)
      expect(gainDb).toBeLessThanOrEqual(1.0)
    }

    for (const freq of aliasFreqs) {
      const dec = new PolyphaseDecimator()
      const input = generateSine(freq, 48000, 0.25)
      const out = dec.process(input)
      const outDb = rmsDb(out, 200) // skip warm-up
      const attenDb = refInDb - outDb
      expect(attenDb).toBeGreaterThanOrEqual(40.0)
    }
  })

  it('44.1 kHz -> 16 kHz 8th-order Butterworth fallback: passband ±1 dB, stopband >= 30 dB attenuation', () => {
    const refIn = generateSine(1000, 44100, 0.3)
    const refInDb = rmsDb(refIn, 0)

    for (const freq of passFreqs) {
      const dec = new ButterworthDecimator(44100, 16000)
      const input = generateSine(freq, 44100, 0.3)
      const out = dec.process(input)
      const outDb = rmsDb(out, 400) // skip IIR warm-up
      const gainDb = outDb - refInDb
      expect(gainDb).toBeGreaterThanOrEqual(-1.0)
      expect(gainDb).toBeLessThanOrEqual(1.0)
    }

    for (const freq of aliasFreqs) {
      const dec = new ButterworthDecimator(44100, 16000)
      const input = generateSine(freq, 44100, 0.3)
      const out = dec.process(input)
      const outDb = rmsDb(out, 400) // skip IIR warm-up
      const attenDb = refInDb - outDb
      expect(attenDb).toBeGreaterThanOrEqual(30.0)
    }
  })

  it('getDspFiltersSource() executes identically to the TypeScript module (single source of truth)', () => {
    const src = getDspFiltersSource()
    // Execute inside an isolated scope and verify globalThis.OnAirDsp matches TS PolyphaseDecimator
    const fn = new Function(src)
    fn()
    const dsp = (globalThis as unknown as { OnAirDsp: { PolyphaseDecimator: new () => { process(x: Float32Array): Float32Array } } }).OnAirDsp
    expect(dsp).toBeDefined()

    const tsDec = new PolyphaseDecimator()
    const blobDec = new dsp.PolyphaseDecimator()

    const sig = generateSine(14000, 48000, 0.05)
    const outTs = tsDec.process(sig)
    const outBlob = blobDec.process(sig)

    expect(outBlob.length).toBe(outTs.length)
    for (let i = 0; i < outTs.length; i++) {
      expect(outBlob[i]).toBeCloseTo(outTs[i], 6)
    }
  })

  it('ButterworthDecimator handles chunked 128-sample blocks smoothly, guards empty buffers, and clamps low-rate cutoffs', () => {
    const sig = generateSine(1000, 44100, 0.1)
    const mono = new ButterworthDecimator(44100, 16000)
    const monoOut = mono.process(sig)

    const chunked = new ButterworthDecimator(44100, 16000)
    const pieces: number[] = []
    for (let i = 0; i < sig.length; i += 128) {
      const part = chunked.process(sig.subarray(i, Math.min(sig.length, i + 128)))
      for (let j = 0; j < part.length; j++) pieces.push(part[j])
    }

    // Empty input returns empty without poisoning state with NaN
    expect(chunked.process(new Float32Array(0)).length).toBe(0)
    const afterEmpty = chunked.process(generateSine(1000, 44100, 0.01))
    expect(afterEmpty.every((v) => Number.isFinite(v))).toBe(true)

    expect(pieces.length).toBe(monoOut.length)
    for (let i = 0; i < monoOut.length; i++) {
      expect(pieces[i]).toBeCloseTo(monoOut[i], 5)
    }

    // 8 kHz Bluetooth headset mic does not destabilize IIR poles
    const btDec = new ButterworthDecimator(8000, 16000, 6500)
    const btOut = btDec.process(generateSine(1000, 8000, 0.05))
    expect(btOut.length).toBeGreaterThan(0)
    expect(btOut.every((v) => Number.isFinite(v) && Math.abs(v) < 2)).toBe(true)
  })
})

