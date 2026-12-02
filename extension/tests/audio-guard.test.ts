import { describe, expect, it } from 'vitest'
import { inspectAudioInputDevices } from '../src/audio-guard'

describe('inspectAudioInputDevices (Strict Isolation Guard)', () => {
  it('reports no permission when all labels are empty (mic permission not yet granted)', () => {
    const devices = [
      { kind: 'audioinput', label: '' },
      { kind: 'audioinput', label: '' }
    ] as MediaDeviceInfo[]
    const result = inspectAudioInputDevices(devices)
    expect(result.hasPermission).toBe(false)
    expect(result.hasVirtualCable).toBe(false)
    expect(result.matchedDevice).toBeNull()
  })

  it('detects CABLE Output as a virtual loopback', () => {
    const devices = [
      { kind: 'audioinput', label: 'MacBook Pro Microphone' },
      { kind: 'audioinput', label: 'CABLE Output (VB-Audio Virtual Cable)' }
    ] as MediaDeviceInfo[]
    const result = inspectAudioInputDevices(devices)
    expect(result.hasPermission).toBe(true)
    expect(result.hasVirtualCable).toBe(true)
    expect(result.matchedDevice).toContain('CABLE Output')
  })

  it('detects VoiceMeeter by label', () => {
    const devices = [
      { kind: 'audioinput', label: 'VoiceMeeter Output (VB-Audio VoiceMeeter)' }
    ] as MediaDeviceInfo[]
    expect(inspectAudioInputDevices(devices).hasVirtualCable).toBe(true)
  })

  it('detects BlackHole by label', () => {
    const devices = [
      { kind: 'audioinput', label: 'BlackHole 2ch' }
    ] as MediaDeviceInfo[]
    expect(inspectAudioInputDevices(devices).hasVirtualCable).toBe(true)
  })

  it('detects Stereo Mix by label', () => {
    const devices = [
      { kind: 'audioinput', label: 'Stereo Mix (Realtek High Definition Audio)' }
    ] as MediaDeviceInfo[]
    expect(inspectAudioInputDevices(devices).hasVirtualCable).toBe(true)
  })

  it('reports no virtual cable when only real hardware mics visible', () => {
    const devices = [
      { kind: 'audioinput', label: 'MacBook Pro Microphone' },
      { kind: 'audioinput', label: 'USB PnP Sound Device' }
    ] as MediaDeviceInfo[]
    const result = inspectAudioInputDevices(devices)
    expect(result.hasPermission).toBe(true)
    expect(result.hasVirtualCable).toBe(false)
    expect(result.matchedDevice).toBeNull()
  })

  it('ignores non-audioinput device kinds (videoinput / audiooutput)', () => {
    const devices = [
      { kind: 'videoinput', label: 'CABLE Output (this should be ignored)' },
      { kind: 'audiooutput', label: 'CABLE Input (also ignored)' }
    ] as MediaDeviceInfo[]
    const result = inspectAudioInputDevices(devices)
    expect(result.hasPermission).toBe(false)
    expect(result.hasVirtualCable).toBe(false)
  })

  it('handles empty device list', () => {
    const result = inspectAudioInputDevices([])
    expect(result.hasPermission).toBe(false)
    expect(result.hasVirtualCable).toBe(false)
  })
})

