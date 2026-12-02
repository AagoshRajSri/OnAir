/**
 * dsp-filters.ts — Pure anti-aliasing filter math for voice-capture downsampling.
 *
 * Zero AudioWorklet globals — fully importable by Vitest.
 *
 * FIR path  (48 kHz → 16 kHz, integer 3:1 ratio):
 *   Windowed-sinc low-pass, Kaiser window, 71 taps, cutoff 7 kHz.
 *   Polyphase decimation: computes only every 3rd output sample.
 *
 * Butterworth path  (all other rates → 16 kHz):
 *   Cascaded 8th-order IIR biquads (4 sections), cutoff 6.5 kHz.
 *   Followed by a fractional linear-phase resampler.
 *   NOTE: Lower alias rejection than the FIR path (~30 dB floor).
 */

// ─── Kaiser window FIR ───────────────────────────────────────────────────────

/** Modified Bessel function I0 (zeroth order) — numerical series. */
function besselI0(x: number): number {
  let sum = 1
  let term = 1
  const halfX = x / 2
  for (let k = 1; k <= 20; k++) {
    term *= (halfX / k) ** 2
    sum += term
    if (term < 1e-14 * sum) break
  }
  return sum
}

/**
 * Design a Kaiser-windowed FIR low-pass filter.
 * @param numTaps  Filter length (must be odd for type-I linear phase)
 * @param cutoffHz Cut-off frequency in Hz (-6 dB point)
 * @param sampleRateHz Input sample rate in Hz
 * @param beta  Kaiser shape parameter (β ≈ 5.7 for ~60 dB stopband)
 */
function designKaiserFir(
  numTaps: number,
  cutoffHz: number,
  sampleRateHz: number,
  beta = 5.7
): Float32Array {
  const M = numTaps - 1
  const fc = cutoffHz / sampleRateHz // normalized cut-off [0, 0.5]
  const I0beta = besselI0(beta)
  const coeffs = new Float32Array(numTaps)
  for (let n = 0; n <= M; n++) {
    const m = n - M / 2
    // Ideal sinc
    const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m)
    // Kaiser window
    const arg = 1 - (2 * n / M - 1) ** 2
    const w = besselI0(beta * Math.sqrt(Math.max(0, arg))) / I0beta
    coeffs[n] = sinc * w
  }
  return coeffs
}

// ─── Polyphase FIR decimator (factor 3, 48 kHz → 16 kHz) ────────────────────

const FIR_NUM_TAPS = 71 // odd → type-I; 71 gives ≈ 65 dB stopband with β=5.7
const FIR_CUTOFF_HZ = 7000
export const FIR_INPUT_RATE_HZ = 48000
const FIR_DECIMATE_FACTOR = 3

const EMPTY_FLOAT32 = new Float32Array(0)

/** Singleton: computed once, shared across all Polyphase instances in the same module. */
let _kaiserCoeffs: Float32Array | null = null
function getKaiserCoeffs(): Float32Array {
  if (!_kaiserCoeffs) {
    _kaiserCoeffs = designKaiserFir(FIR_NUM_TAPS, FIR_CUTOFF_HZ, FIR_INPUT_RATE_HZ)
  }
  return _kaiserCoeffs
}

/**
 * Polyphase FIR decimator — only computes every Dth output sample.
 *
 * Usage:
 *   const dec = new PolyphaseDecimator()
 *   const out = dec.process(inputChunk)   // Float32Array of length ~N/D
 */
export class PolyphaseDecimator {
  private readonly D: number
  private readonly h: Float32Array
  private readonly delay: Float32Array // ring-buffer of h.length - 1 samples
  private delayWriteIdx: number
  private subPhase: number // counts input samples mod D
  private outScratch = EMPTY_FLOAT32

  constructor(decimateFactor = FIR_DECIMATE_FACTOR, coeffs?: Float32Array) {
    this.D = decimateFactor
    this.h = coeffs ?? getKaiserCoeffs()
    this.delay = new Float32Array(this.h.length - 1)
    this.delayWriteIdx = 0
    this.subPhase = 0
  }

  /**
   * Process an input chunk of arbitrary length.
   * Returns a view into a pre-allocated scratch Float32Array valid until the next process() call.
   */
  process(input: Float32Array): Float32Array {
    if (input.length === 0) return EMPTY_FLOAT32
    const h = this.h
    const hLen = h.length
    const D = this.D
    const delay = this.delay
    const delayLen = delay.length // = hLen - 1
    let wi = this.delayWriteIdx
    let phase = this.subPhase

    const maxOut = Math.ceil((input.length + 1) / D)
    if (this.outScratch.length < maxOut) {
      this.outScratch = new Float32Array(maxOut)
    }
    const out = this.outScratch
    let outIdx = 0

    for (let i = 0; i < input.length; i++) {
      phase++
      if (phase >= D) {
        phase = 0
        // Compute FIR dot product BEFORE overwriting the oldest delay tap delay[wi] = x[n - (hLen - 1)]
        let acc = h[0] * input[i]
        let ri = (wi - 1 + delayLen) % delayLen
        for (let k = 1; k < hLen; k++) {
          acc += h[k] * delay[ri]
          ri = (ri - 1 + delayLen) % delayLen
        }
        out[outIdx++] = acc
      }
      // Shift current sample into ring delay after reading delayed taps
      delay[wi] = input[i]
      wi = (wi + 1) % delayLen
    }

    this.delayWriteIdx = wi
    this.subPhase = phase
    return out.subarray(0, outIdx)
  }

  reset(): void {
    this.delay.fill(0)
    this.delayWriteIdx = 0
    this.subPhase = 0
  }
}

// ─── Biquad IIR helpers ───────────────────────────────────────────────────────

interface BiquadSection {
  b0: number; b1: number; b2: number
  a1: number; a2: number  // a0 normalized to 1
}

/**
 * Design cascaded 8th-order Butterworth IIR low-pass as 4 biquad sections.
 * Uses bilinear transform.  Cascaded Direct Form II Transposed.
 *
 * @param cutoffHz  -3 dB cutoff frequency
 * @param sampleRateHz  Input sample rate
 */
function computeButterworth8thOrder(
  cutoffHz: number,
  sampleRateHz: number
): BiquadSection[] {
  const order = 8
  const numSections = order / 2 // 4

  // Pre-warp cutoff
  const wc = 2 * Math.PI * cutoffHz
  const wd = 2 * sampleRateHz * Math.tan(wc / (2 * sampleRateHz))

  // Butterworth prototype poles for order 8: s_k = e^{j π(2k+N-1)/(2N)}, k=0..N-1
  // Paired as conjugates into biquads
  const sections: BiquadSection[] = []
  for (let k = 0; k < numSections; k++) {
    // Analog LHP pole pair: s = wd * e^{jθ}, θ ∈ (π/2, π)
    const theta = Math.PI / 2 + (Math.PI * (2 * k + 1)) / (2 * order)
    // Analog biquad: H(s) = wd^2 / (s^2 - 2*wd*cos(theta)*s + wd^2)
    const cosT = Math.cos(theta)

    // Bilinear transform: s = 2*fs*(z-1)/(z+1), K = wd / (2*fs)
    const K = wd / (2 * sampleRateHz)
    const K2 = K * K
    const d0 = 1 - 2 * K * cosT + K2
    const d1 = 2 * K2 - 2
    const d2 = 1 + 2 * K * cosT + K2

    sections.push({
      b0: K2 / d0,
      b1: (2 * K2) / d0,
      b2: K2 / d0,
      a1: d1 / d0,
      a2: d2 / d0
    })
  }
  return sections
}

/** State for one biquad section (Direct Form II Transposed). */
interface BiquadState {
  w1: number
  w2: number
}

/** Apply one biquad section to a sample, updating state in-place. */
function biquadProcess(
  x: number,
  sec: BiquadSection,
  st: BiquadState
): number {
  const y = sec.b0 * x + st.w1
  st.w1 = sec.b1 * x - sec.a1 * y + st.w2
  st.w2 = sec.b2 * x - sec.a2 * y
  return y
}

// ─── Butterworth + fractional resampler (non-48 kHz fallback) ────────────────

/**
 * Cascaded 8th-order Butterworth decimator + fractional resampler.
 *
 * NOTE: Lower quality than PolyphaseDecimator — use only when input rate ≠ 48 kHz.
 * The IIR filter has ~30 dB alias rejection at Nyquist of 16 kHz.
 */
export class ButterworthDecimator {
  private sections: BiquadSection[]
  private states: BiquadState[]
  private srcRate: number
  private dstRate: number
  private resamplePos: number
  private prevSample: number
  private outScratch = EMPTY_FLOAT32
  private filteredScratch = EMPTY_FLOAT32

  constructor(srcRateHz: number, dstRateHz = 16000, cutoffHz = 6500) {
    this.srcRate = srcRateHz
    this.dstRate = dstRateHz
    const safeCutoff = Math.min(cutoffHz, srcRateHz * 0.45)
    this.sections = computeButterworth8thOrder(safeCutoff, srcRateHz)
    this.states = this.sections.map(() => ({ w1: 0, w2: 0 }))
    this.resamplePos = 0
    this.prevSample = 0
  }

  process(input: Float32Array): Float32Array {
    const len = input.length
    if (len === 0) return EMPTY_FLOAT32
    const step = this.srcRate / this.dstRate
    const maxOut = Math.ceil(len / step) + 2
    if (this.outScratch.length < maxOut) {
      this.outScratch = new Float32Array(maxOut)
    }
    const out = this.outScratch
    let outIdx = 0
    let pos = this.resamplePos

    // Pre-filter into grow-on-demand scratch buffer, then resample
    if (this.filteredScratch.length < len) {
      this.filteredScratch = new Float32Array(len)
    }
    const filtered = this.filteredScratch
    for (let i = 0; i < len; i++) {
      let v = input[i]
      for (let s = 0; s < this.sections.length; s++) {
        v = biquadProcess(v, this.sections[s], this.states[s])
      }
      filtered[i] = v
    }

    while (pos < len - 1) {
      const idx0 = Math.floor(pos)
      const frac = pos - idx0
      const s0 = idx0 < 0 ? this.prevSample : filtered[idx0]
      const s1 = filtered[idx0 + 1]
      out[outIdx++] = s0 + (s1 - s0) * frac
      pos += step
    }

    this.resamplePos = pos - len
    this.prevSample = filtered[len - 1]
    return out.subarray(0, outIdx)
  }

  reset(): void {
    for (const st of this.states) { st.w1 = 0; st.w2 = 0 }
    this.resamplePos = 0
    this.prevSample = 0
  }
}

// ─── Serializable source for Blob worklet embedding ──────────────────────────

/**
 * Returns a self-contained JS source string containing all filter logic.
 * Used to embed exact same (non-diverging) filter code into the AudioWorklet blob.
 *
 * Rules: no ES `import`, no external references, pure functions only.
 */
export function getDspFiltersSource(): string {
  return `
(function(){
// besselI0
function besselI0(x) {
  var sum = 1, term = 1, halfX = x / 2;
  for (var k = 1; k <= 20; k++) {
    term *= (halfX / k) * (halfX / k);
    sum += term;
    if (term < 1e-14 * sum) break;
  }
  return sum;
}
// designKaiserFir
function designKaiserFir(numTaps, cutoffHz, sampleRateHz, beta) {
  if (beta === undefined) beta = 5.7;
  var M = numTaps - 1;
  var fc = cutoffHz / sampleRateHz;
  var I0beta = besselI0(beta);
  var coeffs = new Float32Array(numTaps);
  for (var n = 0; n <= M; n++) {
    var m = n - M / 2;
    var sinc = (m === 0) ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
    var arg = 1 - Math.pow(2 * n / M - 1, 2);
    var w = besselI0(beta * Math.sqrt(Math.max(0, arg))) / I0beta;
    coeffs[n] = sinc * w;
  }
  return coeffs;
}
// PolyphaseDecimator
var FIR_NUM_TAPS = ${FIR_NUM_TAPS};
var FIR_CUTOFF_HZ = ${FIR_CUTOFF_HZ};
var FIR_INPUT_RATE_HZ = ${FIR_INPUT_RATE_HZ};
var FIR_DECIMATE_FACTOR = ${FIR_DECIMATE_FACTOR};
var _sharedKaiserCoeffs = null;
var _emptyFloat32 = new Float32Array(0);
function getKaiserCoeffs() {
  if (!_sharedKaiserCoeffs) _sharedKaiserCoeffs = designKaiserFir(FIR_NUM_TAPS, FIR_CUTOFF_HZ, FIR_INPUT_RATE_HZ);
  return _sharedKaiserCoeffs;
}
function PolyphaseDecimator(decimateFactor, coeffs) {
  this.D = decimateFactor || FIR_DECIMATE_FACTOR;
  this.h = coeffs || getKaiserCoeffs();
  this.delay = new Float32Array(this.h.length - 1);
  this.delayWriteIdx = 0;
  this.subPhase = 0;
  this._outScratch = _emptyFloat32;
}
PolyphaseDecimator.prototype.process = function(input) {
  if (input.length === 0) return _emptyFloat32;
  var h = this.h, hLen = h.length, D = this.D;
  var delay = this.delay, delayLen = delay.length;
  var wi = this.delayWriteIdx, phase = this.subPhase;
  var maxOut = Math.ceil((input.length + 1) / D);
  if (this._outScratch.length < maxOut) this._outScratch = new Float32Array(maxOut);
  var out = this._outScratch;
  var outIdx = 0;
  for (var i = 0; i < input.length; i++) {
    phase++;
    if (phase >= D) {
      phase = 0;
      var acc = h[0] * input[i];
      var ri = (wi - 1 + delayLen) % delayLen;
      for (var k = 1; k < hLen; k++) {
        acc += h[k] * delay[ri];
        ri = (ri - 1 + delayLen) % delayLen;
      }
      out[outIdx++] = acc;
    }
    delay[wi] = input[i];
    wi = (wi + 1) % delayLen;
  }
  this.delayWriteIdx = wi;
  this.subPhase = phase;
  return out.subarray(0, outIdx);
};
PolyphaseDecimator.prototype.reset = function() {
  this.delay.fill(0); this.delayWriteIdx = 0; this.subPhase = 0;
};
// computeButterworth8thOrder
function computeButterworth8thOrder(cutoffHz, sampleRateHz) {
  var order = 8, numSections = 4;
  var wc = 2 * Math.PI * cutoffHz;
  var wd = 2 * sampleRateHz * Math.tan(wc / (2 * sampleRateHz));
  var sections = [];
  for (var k = 0; k < numSections; k++) {
    var theta = Math.PI / 2 + (Math.PI * (2 * k + 1)) / (2 * order);
    var cosT = Math.cos(theta);
    var K = wd / (2 * sampleRateHz);
    var K2 = K * K;
    var d0 = 1 - 2 * K * cosT + K2;
    var d1 = 2 * K2 - 2;
    var d2 = 1 + 2 * K * cosT + K2;
    sections.push({ b0: K2/d0, b1: 2*K2/d0, b2: K2/d0, a1: d1/d0, a2: d2/d0 });
  }
  return sections;
}
function biquadProcess(x, sec, st) {
  var y = sec.b0 * x + st.w1;
  st.w1 = sec.b1 * x - sec.a1 * y + st.w2;
  st.w2 = sec.b2 * x - sec.a2 * y;
  return y;
}
function ButterworthDecimator(srcRateHz, dstRateHz, cutoffHz) {
  if (dstRateHz === undefined) dstRateHz = 16000;
  if (cutoffHz === undefined) cutoffHz = 6500;
  var safeCutoff = Math.min(cutoffHz, srcRateHz * 0.45);
  this.srcRate = srcRateHz; this.dstRate = dstRateHz;
  this.sections = computeButterworth8thOrder(safeCutoff, srcRateHz);
  this.states = this.sections.map(function() { return { w1: 0, w2: 0 }; });
  this.resamplePos = 0; this.prevSample = 0;
  this._outScratch = _emptyFloat32;
  this._filteredScratch = _emptyFloat32;
}
ButterworthDecimator.prototype.process = function(input) {
  var len = input.length;
  if (len === 0) return _emptyFloat32;
  var step = this.srcRate / this.dstRate;
  var maxOut = Math.ceil(len / step) + 2;
  if (this._outScratch.length < maxOut) this._outScratch = new Float32Array(maxOut);
  var out = this._outScratch, outIdx = 0;
  var pos = this.resamplePos;
  if (this._filteredScratch.length < len) this._filteredScratch = new Float32Array(len);
  var filtered = this._filteredScratch;
  for (var i = 0; i < len; i++) {
    var v = input[i];
    for (var s = 0; s < this.sections.length; s++) v = biquadProcess(v, this.sections[s], this.states[s]);
    filtered[i] = v;
  }
  while (pos < len - 1) {
    var idx0 = Math.floor(pos), frac = pos - idx0;
    var s0 = idx0 < 0 ? this.prevSample : filtered[idx0];
    var s1 = filtered[idx0 + 1];
    out[outIdx++] = s0 + (s1 - s0) * frac;
    pos += step;
  }
  this.resamplePos = pos - len;
  this.prevSample = filtered[len - 1];
  return out.subarray(0, outIdx);
};
ButterworthDecimator.prototype.reset = function() {
  for (var s = 0; s < this.states.length; s++) { this.states[s].w1 = 0; this.states[s].w2 = 0; }
  this.resamplePos = 0; this.prevSample = 0;
};
// Export to surrounding scope (AudioWorklet global or test environment)
globalThis.OnAirDsp = {
  PolyphaseDecimator: PolyphaseDecimator,
  ButterworthDecimator: ButterworthDecimator,
  FIR_INPUT_RATE_HZ: FIR_INPUT_RATE_HZ,
  FIR_DECIMATE_FACTOR: FIR_DECIMATE_FACTOR
};
})();
`
}

