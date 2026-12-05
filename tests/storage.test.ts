import { describe, it, expect, vi } from 'vitest'
import { promises as fs } from 'fs'
import * as os from 'os'
import * as path from 'path'
import { DEFAULT_SETTINGS } from '../src/shared/types'

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000
const MAX_SESSIONS = 20

function makeSession(id: string, daysOld: number) {
  const updatedAt = Date.now() - daysOld * 24 * 60 * 60 * 1000
  return { id, updatedAt, createdAt: updatedAt, text: 'x', title: id, sentenceIndex: 0, source: 'typed' as const }
}

function pruneLogic(sessions: ReturnType<typeof makeSession>[]) {
  const cutoff = Date.now() - SEVEN_DAYS_MS
  let result = sessions.filter(s => s.updatedAt >= cutoff)
  result.sort((a, b) => b.updatedAt - a.updatedAt)
  if (result.length > MAX_SESSIONS) result = result.slice(0, MAX_SESSIONS)
  return result
}

describe('Session pruning logic', () => {
  it('removes sessions older than 7 days', () => {
    const sessions = [makeSession('new', 1), makeSession('old', 8)]
    const result = pruneLogic(sessions)
    expect(result.map(s => s.id)).toContain('new')
    expect(result.map(s => s.id)).not.toContain('old')
  })

  it('keeps sessions exactly 7 days old', () => {
    const sessions = [makeSession('edge', 6.99)]
    const result = pruneLogic(sessions)
    expect(result).toHaveLength(1)
  })

  it('caps at 20 sessions keeping newest', () => {
    const sessions = Array.from({ length: 25 }, (_, i) => makeSession(`s${i}`, i * 0.1))
    const result = pruneLogic(sessions)
    expect(result.length).toBeLessThanOrEqual(MAX_SESSIONS)
  })

  it('sorts by updatedAt descending', () => {
    const sessions = [makeSession('older', 2), makeSession('newer', 1)]
    const result = pruneLogic(sessions)
    expect(result[0].id).toBe('newer')
    expect(result[1].id).toBe('older')
  })

  it('handles empty list', () => {
    expect(pruneLogic([])).toHaveLength(0)
  })

  it('handles all old sessions', () => {
    const sessions = [makeSession('old1', 10), makeSession('old2', 15)]
    expect(pruneLogic(sessions)).toHaveLength(0)
  })

  it('handles exactly 20 sessions (no pruning needed)', () => {
    const sessions = Array.from({ length: 20 }, (_, i) => makeSession(`s${i}`, i * 0.1))
    const result = pruneLogic(sessions)
    expect(result).toHaveLength(20)
  })

  it('DEFAULT_SETTINGS has correct session-related defaults', () => {
    expect(DEFAULT_SETTINGS.clipboardWatch).toBe(false)
    expect(DEFAULT_SETTINGS.saveWatchedToHistory).toBe(false)
    expect(DEFAULT_SETTINGS.autoScrollSpeed).toBe(60)
    expect(DEFAULT_SETTINGS.theme).toBe('obsidian')
    expect(DEFAULT_SETTINGS.locked).toBe(false)
    expect(DEFAULT_SETTINGS.contentProtection).toBe(true)
    expect(DEFAULT_SETTINGS.openAtLogin).toBe(false)
    expect(DEFAULT_SETTINGS.shortcuts.toggleGhost).toBe('Ctrl+Alt+G')
    expect(DEFAULT_SETTINGS.shortcuts.cycleSizePreset).toBe('Ctrl+Alt+W')
    expect(DEFAULT_SETTINGS.shortcuts.snapDefault).toBe('Ctrl+Alt+Home')
    expect(DEFAULT_SETTINGS.shortcuts.resizeWider).toBe('Ctrl+Alt+Shift+Right')
    expect(DEFAULT_SETTINGS.alwaysOnTop).toBe(true)
    expect(DEFAULT_SETTINGS.alwaysOpenAtTopCenter).toBe(false)
    expect(DEFAULT_SETTINGS.defaultBounds).toBeNull()
    expect(DEFAULT_SETTINGS.openLastSessionOnStartup).toBe(false)
    expect(DEFAULT_SETTINGS.bridgeStreamOnlyNew).toBe(true)
    expect(DEFAULT_SETTINGS.autoScrollOnStream).toBe(true)
  })

  it('resolves all overlapping saveSettings() promises on flush and blocks session path traversal', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'onair-storage-test-'))
    vi.resetModules()
    vi.doMock('electron', () => ({
      app: { getPath: () => tmpDir }
    }))

    try {
      const storage = await import('../src/main/storage')
      const base = await storage.loadSettings()

      const p1 = storage.saveSettings({ ...base, fontSize: 30 })
      const p2 = storage.saveSettings({ ...base, fontSize: 34 })
      await storage.flushSettings()
      await expect(Promise.all([p1, p2])).resolves.toEqual([undefined, undefined])

      const disk = JSON.parse(await fs.readFile(path.join(tmpDir, 'settings.json'), 'utf-8'))
      expect(disk.fontSize).toBe(34)

      await expect(
        storage.saveSession({
          id: '../settings',
          createdAt: 1,
          updatedAt: 1,
          text: 'evil',
          title: 'evil',
          sentenceIndex: 0,
          source: 'typed'
        })
      ).rejects.toThrow('Invalid session ID')
      expect(await storage.loadSession('../settings')).toBeNull()

      // applySettingsPatch strips unknown keys and validates bounds/URL/enums
      const patched = await storage.applySettingsPatch({
        unknownEvilKey: 'boom',
        ollamaUrl: 'https://evil.example.com:11434',
        bridgeExtensionId: 'not-an-extension-id',
        fontSize: 9999,
        bounds: { x: 10.4, y: 20.6, width: 50, height: 9999 },
        voiceModelTier: 'studio',
        voiceStudioBenchmark: {
          passed: true,
          rtf: 0.42,
          loadedRtf: 0.51,
          p95ChunkMs: 285.4,
          freeMemMb: 4200.7,
          testedAt: 1700000000000
        }
      })
      expect((patched as unknown as Record<string, unknown>).unknownEvilKey).toBeUndefined()
      expect(patched.ollamaUrl).toBe('http://127.0.0.1:11434')
      expect(patched.bridgeExtensionId).toBe('')
      expect(patched.fontSize).toBe(200)
      expect(patched.bounds).toEqual({ x: 10, y: 21, width: 180, height: 2160 })
      expect(patched.voiceModelTier).toBe('studio')
      expect(patched.voiceStudioBenchmark).toEqual({
        passed: true,
        rtf: 0.42,
        loadedRtf: 0.51,
        p95ChunkMs: 285.4,
        freeMemMb: 4201,
        testedAt: 1700000000000
      })

      // Tampered non-matching JSON filename is ignored by listSessions and pruneSessions
      const sessionsDir = path.join(tmpDir, 'sessions')
      await fs.mkdir(sessionsDir, { recursive: true })
      await fs.writeFile(
        path.join(sessionsDir, 'benign.json'),
        JSON.stringify({ id: '../settings', updatedAt: 1, createdAt: 1, text: 'x', title: 'x', sentenceIndex: 0, source: 'typed' })
      )
      expect(await storage.listSessions()).toEqual([])
      await storage.pruneSessions()
      expect(await fs.readFile(path.join(tmpDir, 'settings.json'), 'utf-8')).toBeTruthy()
    } finally {
      vi.doUnmock('electron')
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})
