/**
 * audio-guard.ts — Read-only audio device inspection for Strict Isolation Guard.
 *
 * Zero DOM manipulation. Pure function that inspects MediaDeviceInfo[] for known
 * virtual loopback device labels. Used by popup.ts and testable in extension/tests/.
 */

export const VIRTUAL_CABLE_PATTERN = /cable output|voicemeeter|blackhole|stereo mix|vb-audio/i

export interface AudioDeviceCheckResult {
  hasPermission: boolean
  hasVirtualCable: boolean
  matchedDevice: string | null
}

/**
 * Inspect a list of MediaDeviceInfo objects for virtual loopback audioinput devices.
 * Returns hasPermission=false when all labels are empty (mic permission not yet granted).
 */
export function inspectAudioInputDevices(
  devices: ReadonlyArray<Pick<MediaDeviceInfo, 'kind' | 'label'>>
): AudioDeviceCheckResult {
  const inputs = devices.filter((d) => d.kind === 'audioinput')
  const labels = inputs.map((d) => d.label.trim()).filter(Boolean)
  if (labels.length === 0) {
    return { hasPermission: false, hasVirtualCable: false, matchedDevice: null }
  }
  const matched = labels.find((label) => VIRTUAL_CABLE_PATTERN.test(label)) ?? null
  return {
    hasPermission: true,
    hasVirtualCable: Boolean(matched),
    matchedDevice: matched
  }
}

