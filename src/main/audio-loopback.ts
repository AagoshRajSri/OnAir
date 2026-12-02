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
    session.defaultSession.setDisplayMediaRequestHandler(null)
    return false
  }

  loopbackArmed = true
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: 0, height: 0 }
      })
      if (!sources || sources.length === 0) {
        callback({})
        return
      }
      callback({ video: sources[0], audio: 'loopback' })
    } catch {
      callback({})
    }
  })

  return true
}

