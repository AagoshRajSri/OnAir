import type { BridgeProvider, ContentIncomingPayload } from '../shared/types'

const MAX_TRACKED_IDS = 500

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

    if (typeof id !== 'string' || id.trim().length === 0) return false
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) return false
    if (typeof text !== 'string') return false
    if (typeof final !== 'boolean') return false
    if (sentAt !== undefined && (typeof sentAt !== 'number' || !Number.isFinite(sentAt))) {
      return false
    }

    const resolvedProvider = isValidBridgeProvider(msgProvider) ? msgProvider : defaultProvider

    const prevSeq = this.lastSeqById.get(id) ?? -1
    if (seq <= prevSeq) return false

    this.lastSeqById.delete(id)
    this.lastSeqById.set(id, seq)
    if (this.lastSeqById.size > MAX_TRACKED_IDS) {
      const oldestKey = this.lastSeqById.keys().next().value
      if (oldestKey !== undefined) {
        this.lastSeqById.delete(oldestKey)
      }
    }

    const cleanText = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replaceAll('\0', '')
    this.hooks.onContent({
      text: cleanText,
      source: 'bridge',
      bridgeId: id,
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

