/**
 * voice-capture.ts - Dual-Channel Audio Capture Controller (Channel B + Channel A).
 *
 * - Channel B (physical mic): getUserMedia with WebRTC AEC/NS/AGC, downsampled
 *   off-thread to 16 kHz mono 512-sample frames via a Blob-URL AudioWorklet.
 * - Channel A (WASAPI loopback): lazily armed via IPC (`window.api.voiceLoopbackArm`)
 *   and acquired via `getDisplayMedia({ audio: true, video: true })`, with all
 *   video tracks immediately stopped. Degrades gracefully to `'earphones'` mode
 *   if loopback acquisition fails or is denied.
 *
 * Both envelopes feed `CrosstalkGate`. Stopping performs strict lazy teardown of
 * all MediaStreamTracks, AudioContexts, Blob URL, and main-process loopback arm.
 */

import type { VoiceAcousticMode } from '../../../shared/types'
import { CrosstalkGate, LoopbackBleedSuppressor, computeRms } from '../lib/crosstalk-gate'
import {
  VOICE_CAPTURE_PROCESSOR_NAME,
  createVoiceCaptureWorkletBlobUrl
} from './voice-capture.worklet'

export interface VoiceCaptureOptions {
  micDeviceId?: string
  acousticMode?: VoiceAcousticMode
  bleedRatio?: number
  /** Opt-in experimental NLMS loopback bleed suppressor (default: false). */
  nlmsEnabled?: boolean
  /** Opt-in WebRTC noiseSuppression + autoGainControl (default: false to avoid consonant smearing). */
  browserDspEnabled?: boolean
  onFrame?: (
    pcm16k: Float32Array,
    gateOpen: boolean,
    micRms: number,
    loopbackRms: number,
    loopbackActive?: boolean
  ) => void
  onLevels?: (micRms: number, loopbackRms: number, gateOpen: boolean) => void
  onLoopbackDegraded?: (reason: string) => void
}

interface WorkletFrameMessage {
  type: 'frame'
  pcm16k: Float32Array
  rms: number
}

const LOOPBACK_POLL_MS = 32
const LOOPBACK_FFT_SIZE = 512

export class VoiceCaptureController {
  private active = false
  private loopbackActive = false
  private epoch = 0
  private micStream: MediaStream | null = null
  private loopbackStream: MediaStream | null = null
  private micCtx: AudioContext | null = null
  private loopbackCtx: AudioContext | null = null
  private micWorkletNode: AudioWorkletNode | null = null
  private loopbackPollTimer: ReturnType<typeof setInterval> | null = null
  private workletBlobUrl: string | null = null
  private gate = new CrosstalkGate()
  private nlmsSuppressor: LoopbackBleedSuppressor | null = null
  private latestLoopbackFrame: Float32Array | null = null
  private stopInFlight: Promise<void> | null = null
  private trackEndedCleanups: Array<() => void> = []
  private options: VoiceCaptureOptions = {}

  async start(options: VoiceCaptureOptions = {}): Promise<{ loopbackActive: boolean }> {
    await this.stop()
    const myEpoch = ++this.epoch

    this.options = options
    const acousticMode = options.acousticMode ?? 'auto'
    this.gate = new CrosstalkGate({
      acousticMode,
      bleedRatio: options.bleedRatio ?? 1.35
    })
    // NLMS is disabled by default; only construct when explicitly opted in
    this.nlmsSuppressor = options.nlmsEnabled === true ? new LoopbackBleedSuppressor() : null
    this.latestLoopbackFrame = null

    try {
      // ── Channel B: Physical Microphone ─────────────────────────────────────────
      // Enabled by default for built-in laptop mics; studio/USB mic users can turn it off in Settings.
      const browserDsp = options.browserDspEnabled !== false
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: browserDsp,
        autoGainControl: browserDsp,
        channelCount: 1
      }
      if (options.micDeviceId) {
        audioConstraints.deviceId = { exact: options.micDeviceId }
      }

      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: false
      })
      if (myEpoch !== this.epoch) {
        for (const t of micStream.getTracks()) t.stop()
        return { loopbackActive: false }
      }
      this.micStream = micStream

      const micCtx = new AudioContext()
      this.micCtx = micCtx
      await micCtx.resume().catch(() => {})
      if (myEpoch !== this.epoch) {
        await this.stop()
        return { loopbackActive: false }
      }

      const blobUrl = createVoiceCaptureWorkletBlobUrl()
      this.workletBlobUrl = blobUrl
      try {
        await micCtx.audioWorklet.addModule(blobUrl)
      } finally {
        if (this.workletBlobUrl === blobUrl) {
          URL.revokeObjectURL(blobUrl)
          this.workletBlobUrl = null
        }
      }
      if (myEpoch !== this.epoch) {
        await this.stop()
        return { loopbackActive: false }
      }

      const source = micCtx.createMediaStreamSource(micStream)
      const workletNode = new AudioWorkletNode(micCtx, VOICE_CAPTURE_PROCESSOR_NAME)
      this.micWorkletNode = workletNode

      // Keep graph pulled silently without routing mic to speakers
      const silentGain = micCtx.createGain()
      silentGain.gain.value = 0
      source.connect(workletNode)
      workletNode.connect(silentGain)
      silentGain.connect(micCtx.destination)

      workletNode.port.onmessage = (ev: MessageEvent<WorkletFrameMessage>) => {
        if (!this.active || myEpoch !== this.epoch) return
        const data = ev.data
        if (!data || data.type !== 'frame') return

        let pcm = data.pcm16k
        let micRms = data.rms
        if (
          this.nlmsSuppressor &&
          this.loopbackActive &&
          this.latestLoopbackFrame &&
          this.loopbackCtx?.sampleRate === 16000
        ) {
          pcm = this.nlmsSuppressor.process(pcm, this.latestLoopbackFrame, true)
          micRms = computeRms(pcm)
        }

        this.gate.updateMicRms(micRms)
        const gateOpen = this.gate.isOpen()
        const smoothMic = this.gate.getSmoothedMicRms()
        const smoothLoop = this.gate.getSmoothedLoopbackRms()
        const loopbackActive = this.loopbackActive && this.gate.isLoopbackActive()

        this.options.onFrame?.(pcm, gateOpen, smoothMic, smoothLoop, loopbackActive)
        this.options.onLevels?.(smoothMic, smoothLoop, gateOpen)
      }

      // ── Channel A: WASAPI Loopback (only when needed) ──────────────────────────
      this.loopbackActive = false
      if (acousticMode !== 'earphones') {
        await this.startLoopbackTap(myEpoch)
        if (myEpoch !== this.epoch) {
          await this.stop()
          return { loopbackActive: false }
        }
      }

      this.active = true
      return { loopbackActive: this.loopbackActive }
    } catch (err) {
      await this.stop()
      throw err
    }
  }

  private async startLoopbackTap(myEpoch: number): Promise<void> {
    let armed = false
    try {
      if (typeof window !== 'undefined' && window.api?.voiceLoopbackArm) {
        armed = await window.api.voiceLoopbackArm(true)
      }
      if (myEpoch !== this.epoch) {
        return
      }
      if (!armed) {
        this.degradeLoopback('WASAPI loopback handler unavailable')
        return
      }

      const stream = await navigator.mediaDevices.getDisplayMedia({
        audio: true,
        video: true
      })

      // Immediately release video track(s), since only system audio loopback is needed
      for (const videoTrack of stream.getVideoTracks()) {
        videoTrack.stop()
      }

      if (myEpoch !== this.epoch) {
        for (const track of stream.getTracks()) track.stop()
        return
      }

      const audioTracks = stream.getAudioTracks()
      if (audioTracks.length === 0) {
        for (const track of stream.getTracks()) track.stop()
        this.degradeLoopback('No loopback audio track returned')
        return
      }

      this.loopbackStream = stream
      for (const track of audioTracks) {
        const onEnded = (): void => {
          if (myEpoch === this.epoch && this.loopbackActive) {
            this.degradeLoopback('System loopback audio ended')
          }
        }
        track.addEventListener('ended', onEnded)
        this.trackEndedCleanups.push(() => track.removeEventListener('ended', onEnded))
      }

      let loopbackCtx: AudioContext
      try {
        loopbackCtx = new AudioContext({ sampleRate: 16000 })
      } catch {
        loopbackCtx = new AudioContext()
      }
      this.loopbackCtx = loopbackCtx
      await loopbackCtx.resume().catch(() => {})
      if (myEpoch !== this.epoch) {
        return
      }

      const source = loopbackCtx.createMediaStreamSource(stream)
      const analyser = loopbackCtx.createAnalyser()
      // 512 @ 16 kHz = exact 32 ms window; use 2048 at 44.1/48 kHz fallback so 32 ms intervals stay covered
      analyser.fftSize = loopbackCtx.sampleRate <= 16000 ? LOOPBACK_FFT_SIZE : 2048
      source.connect(analyser)

      const timeBuf = new Float32Array(analyser.fftSize)
      this.loopbackPollTimer = setInterval(() => {
        if (!this.active || myEpoch !== this.epoch) return
        analyser.getFloatTimeDomainData(timeBuf)
        if (this.nlmsSuppressor && loopbackCtx.sampleRate === 16000) {
          if (!this.latestLoopbackFrame || this.latestLoopbackFrame.length !== timeBuf.length) {
            this.latestLoopbackFrame = new Float32Array(timeBuf.length)
          }
          this.latestLoopbackFrame.set(timeBuf)
        }
        this.gate.updateLoopbackRms(computeRms(timeBuf))
      }, LOOPBACK_POLL_MS)

      this.loopbackActive = true
    } catch (err) {
      if (myEpoch === this.epoch) {
        const message = err instanceof Error ? err.message : 'Loopback acquisition failed'
        this.degradeLoopback(message)
      }
    } finally {
      // Disarm immediately after the single getDisplayMedia handshake completes or aborts
      if (armed && typeof window !== 'undefined' && window.api?.voiceLoopbackArm) {
        await window.api.voiceLoopbackArm(false).catch(() => {})
      }
    }
  }

  private degradeLoopback(reason: string): void {
    this.loopbackActive = false
    if (this.loopbackPollTimer !== null) {
      clearInterval(this.loopbackPollTimer)
      this.loopbackPollTimer = null
    }
    this.gate.setAcousticMode('earphones')
    this.options.onLoopbackDegraded?.(reason)
  }

  recycleFrameBuffer(pcm16k: Float32Array): void {
    if (!this.active || !this.micWorkletNode || pcm16k.length !== 512 || pcm16k.buffer.byteLength === 0) {
      return
    }
    try {
      this.micWorkletNode.port.postMessage({ type: 'recycle', pcm16k }, [pcm16k.buffer])
    } catch {
      /* ignore if already neutered or port closed */
    }
  }

  isActive(): boolean {
    return this.active
  }

  async stop(): Promise<void> {
    if (this.stopInFlight) {
      await this.stopInFlight
      return
    }
    this.stopInFlight = this.performStop()
    try {
      await this.stopInFlight
    } finally {
      this.stopInFlight = null
    }
  }

  private async performStop(): Promise<void> {
    this.epoch++
    this.active = false
    this.loopbackActive = false

    for (const cleanup of this.trackEndedCleanups) {
      cleanup()
    }
    this.trackEndedCleanups = []

    if (this.loopbackPollTimer !== null) {
      clearInterval(this.loopbackPollTimer)
      this.loopbackPollTimer = null
    }

    if (this.micWorkletNode) {
      this.micWorkletNode.port.onmessage = null
      try {
        this.micWorkletNode.disconnect()
      } catch {
        /* ignore */
      }
      this.micWorkletNode = null
    }

    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop()
      }
      this.micStream = null
    }

    if (this.loopbackStream) {
      for (const track of this.loopbackStream.getTracks()) {
        track.stop()
      }
      this.loopbackStream = null
    }

    if (this.micCtx) {
      await this.micCtx.close().catch(() => {})
      this.micCtx = null
    }

    if (this.loopbackCtx) {
      await this.loopbackCtx.close().catch(() => {})
      this.loopbackCtx = null
    }

    if (this.workletBlobUrl) {
      URL.revokeObjectURL(this.workletBlobUrl)
      this.workletBlobUrl = null
    }

    if (typeof window !== 'undefined' && window.api?.voiceLoopbackArm) {
      await window.api.voiceLoopbackArm(false).catch(() => {})
    }

    this.nlmsSuppressor?.reset()
    this.nlmsSuppressor = null
    this.latestLoopbackFrame = null
    this.gate.reset()
  }
}

