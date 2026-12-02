import { desktopCapturer, session } from 'electron'

let loopbackArmed = false

export function isVoiceLoopbackArmed(): boolean {
  return loopbackArmed
}

/**
 * Lazily arms or disarms the main-process WASAPI loopback display-media handler.
 * When armed, `getDisplayMedia` requests from the renderer resolve with the
 * primary screen source (zero-size thumbnail) and `audio: 'loopback'`.
 */
export function armVoiceLoopback(armed: boolean): boolean {
  if (!armed) {
    loopbackArmed = false
    try {
      session.defaultSession.setDisplayMediaRequestHandler(null)
    } catch {
      /* ignore during app shutdown */
    }
    return false
  }

  loopbackArmed = true
  try {
    session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
      if (!loopbackArmed) {
        callback({})
        return
      }
      try {
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 0, height: 0 }
        })
        if (!loopbackArmed || !sources || sources.length === 0) {
          callback({})
          return
        }
        callback({ video: sources[0], audio: 'loopback' })
      } catch (err) {
        console.warn('[OnAir] Loopback desktopCapturer failed:', err)
        callback({})
      }
    })
  } catch (err) {
    loopbackArmed = false
    console.warn('[OnAir] Failed to arm loopback handler:', err)
    return false
  }

  return true
}

