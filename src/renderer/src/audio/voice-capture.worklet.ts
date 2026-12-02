/**
 * voice-capture.worklet.ts — Self-contained AudioWorklet source & Blob URL factory.
 *
 * Loaded via Blob URL so it works identically in dev, ASAR, and file:// production
 * builds without separate worker asset path resolution.
 *
 * FIR path  (48 kHz input, 3:1 ratio):
 *   Windowed-sinc Kaiser FIR, 71 taps, cutoff 7 kHz, polyphase decimation.
 *   Alias rejection ≥ 40 dB at 11–15 kHz (output domain).
 *
 * Butterworth path  (all other input rates):
 *   8th-order cascaded biquads, cutoff 6.5 kHz, fractional resampler.
 *   Alias rejection ≥ 30 dB (lower quality, documented).
 *
 * The filter code is embedded by getDspFiltersSource() — the EXACT same math
 * tested by Vitest. No ES imports inside the blob; no two diverging copies.
 */

import { getDspFiltersSource } from './dsp-filters'

export const VOICE_CAPTURE_PROCESSOR_NAME = 'onair-voice-capture-processor'
export const VOICE_TARGET_SAMPLE_RATE = 16000
export const VOICE_FRAME_SAMPLES = 512

/** Build the AudioWorklet processor source string with DSP filters embedded. */
function buildWorkletSource(): string {
  const dspSource = getDspFiltersSource()

  return `
${dspSource}

const TARGET_SR = ${VOICE_TARGET_SAMPLE_RATE};
const FRAME_SIZE = ${VOICE_FRAME_SAMPLES};
const FIR_IN_RATE = ${48000};  // PolyphaseDecimator is designed for this exact rate

class OnAirVoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Float32Array(FRAME_SIZE);
    this._writeIdx = 0;
    this._decimator = null;   // assigned lazily on first process()
    this._srcRate = null;
  }

  _ensureDecimator(srcRate) {
    if (this._srcRate === srcRate) return;
    this._srcRate = srcRate;
    var Dsp = globalThis.OnAirDsp;
    if (srcRate === TARGET_SR) {
      this._decimator = null;  // bypass — no decimation needed
    } else if (srcRate === FIR_IN_RATE) {
      // Integer 3:1 ratio → high-quality FIR polyphase path
      this._decimator = new Dsp.PolyphaseDecimator();
    } else {
      // Arbitrary rate → Butterworth IIR + fractional resampler (lower quality)
      this._decimator = new Dsp.ButterworthDecimator(srcRate);
    }
  }

  process(inputs) {
    var input = inputs[0];
    if (!input || input.length === 0) return true;
    var channel = input[0];
    if (!channel || channel.length === 0) return true;

    var srcRate = typeof sampleRate !== 'undefined' ? sampleRate : TARGET_SR;
    this._ensureDecimator(srcRate);

    var samples;
    if (!this._decimator) {
      // Already at 16 kHz — push directly
      samples = channel;
    } else {
      samples = this._decimator.process(channel);
    }

    for (var i = 0; i < samples.length; i++) {
      this._pushSample(samples[i]);
    }
    return true;
  }

  _pushSample(sample) {
    this._buffer[this._writeIdx++] = sample;
    if (this._writeIdx >= FRAME_SIZE) {
      var sumSq = 0;
      for (var i = 0; i < FRAME_SIZE; i++) {
        var v = this._buffer[i];
        sumSq += v * v;
      }
      var rms = Math.sqrt(sumSq / FRAME_SIZE);
      var out = new Float32Array(this._buffer);
      this.port.postMessage({ type: 'frame', pcm16k: out, rms: rms }, [out.buffer]);
      this._writeIdx = 0;
    }
  }
}

registerProcessor('${VOICE_CAPTURE_PROCESSOR_NAME}', OnAirVoiceCaptureProcessor);
`
}

export const VOICE_CAPTURE_WORKLET_SOURCE: string = buildWorkletSource()

export function createVoiceCaptureWorkletBlobUrl(): string {
  const blob = new Blob([VOICE_CAPTURE_WORKLET_SOURCE], {
    type: 'application/javascript'
  })
  return URL.createObjectURL(blob)
}
