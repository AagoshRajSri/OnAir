import { IPC, type BridgeMode, type Settings } from '../shared/types'
import { isMetricsEnabled } from './metrics'
import { getMainWindow, deliverContentToWindow } from './window'
import {
  getAppBridgeStatus,
  startAppBridge,
  stopAppBridge,
  updateAppBridgeConfig,
  type BridgeConfig
} from './bridge'
import {
  getAppRelayStatus,
  getCombinedBridgeStatus,
  startAppRelay,
  stopAppRelay,
  updateAppRelayConfig,
  type RelayClientConfig
} from './relay-client'
import { getRemotePairingCode } from './secrets'

export function emitCombinedBridgeStatus(mode: BridgeMode): void {
  const win = getMainWindow()
  if (!win || win.isDestroyed()) return
  const combined = getCombinedBridgeStatus(mode, getAppBridgeStatus(), getAppRelayStatus())
  win.webContents.send(IPC.bridgeStatusUpdated, combined)
}

let bridgeLifecycleQueue: Promise<void> = Promise.resolve()

function enqueueBridgeOp(fn: () => Promise<void>): Promise<void> {
  const next = bridgeLifecycleQueue.catch(() => {}).then(fn)
  bridgeLifecycleQueue = next.catch(() => {})
  return next
}

export async function startBridgeForSettings(settings: Settings): Promise<void> {
  return enqueueBridgeOp(async () => {
    if (settings.bridgeMode === 'remote') {
      await stopAppBridge()
      const pairingCode = await getRemotePairingCode()
      await startAppRelay(
        {
          relayUrl: settings.remoteRelayUrl,
          pairingCode,
          streamOnlyNew: settings.bridgeStreamOnlyNew
        },
        {
          metricsEnabled: isMetricsEnabled,
          onContent: (payload) => deliverContentToWindow(getMainWindow(), payload),
          onStatusChange: () => emitCombinedBridgeStatus('remote'),
          onToast: (msg) => {
            const w = getMainWindow()
            if (w && !w.isDestroyed()) {
              w.webContents.send(IPC.toast, msg)
            }
          }
        }
      )
      emitCombinedBridgeStatus('remote')
      return
    }

    await stopAppRelay()
    await startAppBridge(
      {
        port: settings.bridgePort,
        token: settings.bridgeToken,
        extensionId: settings.bridgeExtensionId,
        streamOnlyNew: settings.bridgeStreamOnlyNew
      },
      {
        metricsEnabled: isMetricsEnabled,
        onContent: (payload) => deliverContentToWindow(getMainWindow(), payload),
        onStatusChange: () => emitCombinedBridgeStatus('local')
      }
    )
    emitCombinedBridgeStatus('local')
  })
}

export async function updateBridgeConfigSerialized(patch: Partial<BridgeConfig>): Promise<void> {
  return enqueueBridgeOp(async () => {
    await updateAppBridgeConfig(patch)
  })
}

export async function updateRelayConfigSerialized(patch: Partial<RelayClientConfig>): Promise<void> {
  return enqueueBridgeOp(async () => {
    await updateAppRelayConfig(patch)
  })
}

export async function stopAllBridges(): Promise<void> {
  return enqueueBridgeOp(async () => {
    await Promise.all([stopAppBridge(), stopAppRelay()])
  })
}

