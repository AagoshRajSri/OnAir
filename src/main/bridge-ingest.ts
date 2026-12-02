import type { RawData } from 'ws'
import type { BridgeProvider, ContentIncomingPayload } from '../shared/types'

const MAX_TRACKED_IDS = 500
const MAX_BRIDGE_TEXT_CHARS = 500_000
const MAX_BRIDGE_ID_CHARS = 256

export function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  return data.toString('utf8')
}

export function isValidBridgeProvider(value: unknown): value is BridgeProvider {
  return value === 'chatgpt' || value === 'claude' || value === 'selection'
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface ContentIngestorHooks {
  onContent: (payload: ContentIncomingPayload) => void
  metricsEnabled?: boolean
}

/**
 * Shared monotonic-sequence validator and text normalizer used by both
 * the local 127.0.0.1 WebSocket server and the outbound E2EE relay client.
 */
export class BridgeContentIngestor {
  private readonly hooks: ContentIngestorHooks
  private readonly lastSeqById = new Map<string, number>()

  constructor(hooks: ContentIngestorHooks) {
    this.hooks = hooks
  }

  ingest(msg: Record<string, unknown>, defaultProvider: BridgeProvider): boolean {
    const { id, seq, text, final, sentAt, provider: msgProvider } = msg

    if (typeof id !== 'string') return false
    const cleanId = id.trim()
    if (cleanId.length === 0 || cleanId.length > MAX_BRIDGE_ID_CHARS) return false
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) return false
    if (typeof text !== 'string') return false
    if (typeof final !== 'boolean') return false
    if (sentAt !== undefined && (typeof sentAt !== 'number' || !Number.isFinite(sentAt))) {
      return false
    }

    const resolvedProvider = isValidBridgeProvider(msgProvider) ? msgProvider : defaultProvider

    const prevSeq = this.lastSeqById.get(cleanId) ?? -1
    if (seq <= prevSeq) return false

    this.lastSeqById.delete(cleanId)
    this.lastSeqById.set(cleanId, seq)
    if (this.lastSeqById.size > MAX_TRACKED_IDS) {
      const oldestKey = this.lastSeqById.keys().next().value
      if (oldestKey !== undefined) {
        this.lastSeqById.delete(oldestKey)
      }
    }

    const boundedText = text.length > MAX_BRIDGE_TEXT_CHARS ? text.slice(0, MAX_BRIDGE_TEXT_CHARS) : text
    const cleanText = boundedText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replaceAll('\0', '')
    this.hooks.onContent({
      text: cleanText,
      source: 'bridge',
      bridgeId: cleanId,
      provider: resolvedProvider,
      final,
      sentAt: performance.timeOrigin + performance.now(),
      bridgeSentAt:
        this.hooks.metricsEnabled && typeof sentAt === 'number' ? sentAt : undefined
    })
    return true
  }

  clear(): void {
    this.lastSeqById.clear()
  }
}

