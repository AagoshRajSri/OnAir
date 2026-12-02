// @vitest-environment jsdom

import { act, createElement, Profiler } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/types'
import Toolbar from '../src/renderer/src/components/Toolbar'
import Reader from '../src/renderer/src/components/Reader'
import RsvpView from '../src/renderer/src/components/RsvpView'
import PromptBar from '../src/renderer/src/components/PromptBar'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const BANNED_UNICODE_GLYPHS = ['⚙', '🔒', '🔓', '⌂', '□', '─', '✕', '▶', '⏸', '←', '→', '«', '»', '−', '+', '■', '×', '↵']

let observerCallbacks: Array<(entries: Array<{ contentRect: { width: number; height: number } }>) => void> = []

class MockResizeObserver {
  private readonly cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void

  constructor(cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void) {
    this.cb = cb
    observerCallbacks.push(cb)
  }

  observe(): void {
    // Wait for explicit test width/height trigger via emitResize
  }

  unobserve(): void {}
  disconnect(): void {
    observerCallbacks = observerCallbacks.filter((fn) => fn !== this.cb)
  }
}

function emitResize(width: number, height: number): void {
  for (const cb of observerCallbacks) {
    cb([{ contentRect: { width, height } }])
  }
}

function assertNoBannedGlyphs(text: string): void {
  for (const glyph of BANNED_UNICODE_GLYPHS) {
    expect(text).not.toContain(glyph)
  }
}

describe('Compact UI icons, Ghost edge glow & left-only scrollable toolbars', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    observerCallbacks = []
    ;(globalThis as unknown as { ResizeObserver?: typeof MockResizeObserver }).ResizeObserver = MockResizeObserver
    ;(window as unknown as { api?: unknown }).api = {
      metricsMark: vi.fn()
    }
    if (!HTMLElement.prototype.scrollTo) {
      HTMLElement.prototype.scrollTo = () => {}
    }
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    host.remove()
    vi.restoreAllMocks()
  })

  it('keeps all top toolbar actions horizontally scrollable on the left with hidden scrollbar edge fades', () => {
    const noop = (): void => {}
    act(() => {
      root.render(
        createElement(Toolbar, {
          locked: false,
          isEditing: false,
          readingMode: 'bionic',
          onCycleMode: noop,
          onTogglePrompt: noop,
          onOpenFile: noop,
          onImportClipboard: noop,
          onEdit: noop,
          onSnapTopCenter: noop,
          onToggleLock: noop,
          onSettings: noop,
          onHide: noop,
          onMinimize: noop,
          onToggleMaximize: noop,
          onClose: noop
        })
      )
    })

    expect(host.querySelectorAll('button[aria-label="Settings"]')).toHaveLength(1)
    expect(host.querySelectorAll('.toolbar svg text')).toHaveLength(0)

    const scrollActions = host.querySelector('.tb-scroll-actions') as HTMLDivElement | null
    const winControls = host.querySelector('.tb-win-controls') as HTMLDivElement | null
    expect(scrollActions).not.toBeNull()
    expect(winControls).not.toBeNull()
    expect(scrollActions?.querySelectorAll('button')).toHaveLength(9)
    expect(winControls?.querySelectorAll('button')).toHaveLength(3)

    const allButtons = Array.from(host.querySelectorAll('.toolbar button'))
    expect(allButtons).toHaveLength(12)
    for (const btn of allButtons) {
      const svg = btn.querySelector('svg')
      expect(svg).not.toBeNull()
      expect(svg?.getAttribute('viewBox')).toBe('0 0 16 16')
      assertNoBannedGlyphs(btn.textContent ?? '')
    }

    // Simulate narrow toolbar overflow -> edge fade classes & vertical-wheel horizontal scrolling
    let scrollLeftVal = 0
    Object.defineProperty(scrollActions!, 'scrollWidth', { configurable: true, value: 360 })
    Object.defineProperty(scrollActions!, 'clientWidth', { configurable: true, value: 200 })
    Object.defineProperty(scrollActions!, 'scrollLeft', {
      configurable: true,
      get: () => scrollLeftVal,
      set: (v: number) => {
        scrollLeftVal = v
      }
    })

    act(() => {
      emitResize(200, 32)
    })
    expect(scrollActions?.classList.contains('can-scroll-right')).toBe(true)
    expect(scrollActions?.classList.contains('can-scroll-left')).toBe(false)

    act(() => {
      scrollActions?.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 80 }))
    })
    expect(scrollLeftVal).toBe(80)
    expect(scrollActions?.classList.contains('can-scroll-left')).toBe(true)
    expect(scrollActions?.classList.contains('can-scroll-right')).toBe(true)
  })

  it('uses crisp 16x16 SVGs in Reader and hides Scroll label below 380px width', () => {
    const settings: Settings = { ...DEFAULT_SETTINGS, readingMode: 'flow', pageMode: false }
    act(() => {
      root.render(
        createElement(Reader, {
          text: 'First line of speaker notes. Second line follows smoothly.',
          settings,
          currentSession: null,
          tabIndex: 0,
          tabCount: 2,
          isStreaming: false,
          commandEvent: null,
          onSentenceChange: () => {},
          onStepAnswer: () => {},
          onSettingsChange: () => {}
        })
      )
    })

    act(() => {
      emitResize(340, 220)
    })

    const scrollBtn = host.querySelector('.reader-nav-right button')
    expect(scrollBtn).not.toBeNull()
    expect(scrollBtn?.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 16 16')
    expect(scrollBtn?.textContent?.trim()).toBe('')

    const navButtons = Array.from(host.querySelectorAll('.reader-nav-left button'))
    expect(navButtons.length).toBe(2)
    for (const btn of navButtons) {
      expect(btn.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 16 16')
      assertNoBannedGlyphs(btn.textContent ?? '')
    }

    act(() => {
      emitResize(420, 220)
    })

    expect(host.querySelector('.reader-nav-right button')?.textContent?.trim()).toBe('Scroll')
  })

  it('renders crisp SVG icons cleanly in RsvpView and PromptBar without Unicode symbols', () => {
    act(() => {
      root.render(
        createElement(RsvpView, {
          text: 'Alpha beta gamma delta epsilon zeta',
          sessionId: 'test-rsvp',
          wpm: 300,
          baseFontSize: 28,
          responsiveScale: true,
          windowHeight: 240,
          commandEvent: null,
          onWpmChange: () => {}
        })
      )
    })

    const rsvpButtons = Array.from(host.querySelectorAll('.reader-nav-btn'))
    expect(rsvpButtons).toHaveLength(7)
    for (const btn of rsvpButtons) {
      expect(btn.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 16 16')
      assertNoBannedGlyphs(btn.textContent ?? '')
    }

    act(() => {
      root.render(
        createElement(PromptBar, {
          hasContextText: true,
          isStreaming: false,
          provider: 'openai',
          model: 'gpt-4o-mini',
          onSubmitPrompt: () => {},
          onAbort: () => {},
          onClose: () => {}
        })
      )
    })

    const promptIdleBtns = Array.from(host.querySelectorAll('.prompt-bar-btn'))
    expect(promptIdleBtns).toHaveLength(2)
    for (const btn of promptIdleBtns) {
      expect(btn.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 16 16')
      assertNoBannedGlyphs(btn.textContent ?? '')
    }

    act(() => {
      root.render(
        createElement(PromptBar, {
          hasContextText: true,
          isStreaming: true,
          provider: 'openai',
          model: 'gpt-4o-mini',
          onSubmitPrompt: () => {},
          onAbort: () => {},
          onClose: () => {}
        })
      )
    })

    const stopBtn = host.querySelector('.prompt-bar-btn.stop')
    expect(stopBtn?.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 16 16')
    assertNoBannedGlyphs(stopBtn?.textContent ?? '')
  })

  it('replaces .ghost-pill with a left-edge glow overlay consuming zero reading space', () => {
    const appSrc = readFileSync(resolve(__dirname, '../src/renderer/src/App.tsx'), 'utf8')
    const cssSrc = readFileSync(resolve(__dirname, '../src/renderer/src/styles/global.css'), 'utf8')

    expect(appSrc).not.toContain('ghost-pill')
    expect(cssSrc).not.toContain('.ghost-pill')

    expect(appSrc).toContain('className="ghost-edge-glow"')
    expect(appSrc).toContain("data-ghost={isGhostMode ? 'active' : 'inactive'}")
    expect(appSrc).toContain("${isGhostMode ? ' ghost-active' : ''}")

    expect(cssSrc).toMatch(/\.ghost-edge-glow\s*\{[\s\S]*left:\s*0;[\s\S]*width:\s*2\.5px;[\s\S]*pointer-events:\s*none;/)
    expect(cssSrc).toContain('.ghost-edge-glow[data-ghost="active"]')
    expect(cssSrc).toContain('.app-shell.ghost-active')
  })

  it('keeps only the left-side dock with invisible scroll + edge fades and larger small-window icons', () => {
    const appSrc = readFileSync(resolve(__dirname, '../src/renderer/src/App.tsx'), 'utf8')
    const cssSrc = readFileSync(resolve(__dirname, '../src/renderer/src/styles/global.css'), 'utf8')

    // Zero right-side toolbar strip or extra flex column
    expect(appSrc).not.toContain('SideToolbarStrip')
    expect(appSrc).not.toContain('app-main-col')
    expect(cssSrc).not.toContain('.side-toolbar-strip')
    expect(cssSrc).not.toContain('.app-main-col')
    expect(cssSrc).toMatch(/\.app-shell\s*\{[\s\S]*flex-direction:\s*column;/)

    // Consolidated actions in left .ext-side-dock-inner with hidden scrollbars & edge fades
    expect(appSrc).toContain('className="ext-side-dock"')
    expect(appSrc).toContain('className={`ext-side-dock-inner')
    expect(cssSrc).toMatch(/\.tb-scroll-actions[\s\S]*scrollbar-width:\s*none;/)
    expect(cssSrc).toMatch(/\.tb-scroll-actions::-webkit-scrollbar\s*\{[\s\S]*display:\s*none;/)
    expect(cssSrc).toMatch(/\.ext-side-dock-inner[\s\S]*overflow-y:\s*auto;[\s\S]*scrollbar-width:\s*none;/)
    expect(cssSrc).toMatch(/\.ext-side-dock-inner::-webkit-scrollbar\s*\{[\s\S]*display:\s*none;/)
    expect(cssSrc).toContain('.ext-side-dock-inner.can-scroll-down')
    expect(cssSrc).toContain('.ext-side-dock-inner.can-scroll-up')

    // Small-window icon sizes bumped slightly cleanly (14px dock icons inside 24px buttons; 15px narrow toolbar icons)
    expect(appSrc).toContain('<IconMaximize size={14} />')
    expect(appSrc).toContain('<IconFolder size={14} />')
    expect(appSrc).toContain('<IconDragCorner size={14} />')
    expect(cssSrc).toMatch(/\.ext-dock-btn\s*\{[\s\S]*width:\s*24px;[\s\S]*height:\s*24px;/)
    expect(cssSrc).toMatch(/\.ext-dock-btn\s+\.tb-icon\s*\{[\s\S]*width:\s*14px;[\s\S]*height:\s*14px;/)
    expect(cssSrc).toMatch(/\.toolbar\s+\.tb-icon\s*\{[\s\S]*width:\s*15px;[\s\S]*height:\s*15px;/)

    // Card viewport margins remain intact
    expect(cssSrc).toMatch(/\.app-viewport\s*\{[\s\S]*padding:\s*6px 6px 38px 38px;/)
  })

  it('keeps UI components free of native title tooltips', () => {
    const files = [
      '../src/renderer/src/components/Icons.tsx',
      '../src/renderer/src/components/Toolbar.tsx',
      '../src/renderer/src/components/Reader.tsx',
      '../src/renderer/src/components/RsvpView.tsx',
      '../src/renderer/src/components/PromptBar.tsx',
      '../src/renderer/src/App.tsx'
    ]
    for (const rel of files) {
      const content = readFileSync(resolve(__dirname, rel), 'utf8')
      expect(content).not.toMatch(/\stitle=/)
    }
  })

  it('bypasses React re-renders during 30 Hz imperative voice coasting via voiceScrollDriverRef', () => {
    const driverRef: { current: ((targetWordIndex: number | null) => void) | null } = {
      current: null
    }
    let renderCount = 0
    const noop = (): void => {}
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      voiceSyncEnabled: true,
      readingMode: 'bionic',
      pageMode: false
    }

    act(() => {
      root.render(
        createElement(
          Profiler,
          {
            id: 'reader-voice-coasting',
            onRender: () => {
              renderCount++
            }
          },
          createElement(Reader, {
            text: 'alpha bravo charlie delta echo foxtrot',
            settings,
            currentSession: null,
            tabIndex: 0,
            tabCount: 1,
            commandEvent: null,
            voiceSyncEnabled: true,
            voiceAnchorWordIndex: 0,
            voiceScrollDriverRef: driverRef,
            onSentenceChange: noop,
            onStepAnswer: noop,
            onSettingsChange: noop
          })
        )
      )
    })

    expect(typeof driverRef.current).toBe('function')
    const baselineRenders = renderCount

    for (let i = 1; i <= 30; i++) {
      driverRef.current?.(i * 0.1)
    }
    driverRef.current?.(null)

    expect(renderCount).toBe(baselineRenders)
  })

  it('rebinds AutoScroller when script arrives after Voice-Sync starts and lets bottom-right Scroll hand off from Voice-Sync', () => {
    const driverRef: { current: ((targetWordIndex: number | null) => void) | null } = {
      current: null
    }
    const rafMock = vi.fn(() => 1)
    vi.stubGlobal('requestAnimationFrame', rafMock)
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    const onSettingsChange = vi.fn()
    const onScrollingChange = vi.fn()
    const noop = (): void => {}
    let settings: Settings = {
      ...DEFAULT_SETTINGS,
      voiceSyncEnabled: true,
      readingMode: 'bionic',
      pageMode: false
    }

    // 1. Mount while empty (`text: ''`) with Voice-Sync ON
    act(() => {
      root.render(
        createElement(Reader, {
          text: '',
          settings,
          currentSession: null,
          tabIndex: 0,
          tabCount: 1,
          commandEvent: null,
          voiceSyncEnabled: true,
          voiceAnchorWordIndex: 0,
          voiceScrollDriverRef: driverRef,
          onSentenceChange: noop,
          onStepAnswer: noop,
          onSettingsChange,
          onScrollingChange
        })
      )
    })

    // 2. Load overflowing script -> Reader swaps to live .reader-container and must bind AutoScroller to it
    const longScript = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ')
    act(() => {
      root.render(
        createElement(Reader, {
          text: longScript,
          settings,
          currentSession: null,
          tabIndex: 0,
          tabCount: 1,
          commandEvent: null,
          voiceSyncEnabled: true,
          voiceAnchorWordIndex: 40,
          voiceScrollDriverRef: driverRef,
          onSentenceChange: noop,
          onStepAnswer: noop,
          onSettingsChange,
          onScrollingChange
        })
      )
    })

    const liveContainer = host.querySelector('.reader-container') as HTMLDivElement | null
    expect(liveContainer).not.toBeNull()
    Object.defineProperty(liveContainer!, 'scrollHeight', { value: 2400, configurable: true })
    Object.defineProperty(liveContainer!, 'clientHeight', { value: 400, configurable: true })

    // 3. Clicking bottom-right Scroll button while Voice-Sync is ON hands off by turning off Voice-Sync
    const scrollBtn = host.querySelector(
      'button[aria-label*="teleprompter scroll"]'
    ) as HTMLButtonElement | null
    expect(scrollBtn).not.toBeNull()
    act(() => {
      scrollBtn!.click()
    })
    expect(onSettingsChange).toHaveBeenCalledWith({ voiceSyncEnabled: false })

    // 4. Parent updates settings.voiceSyncEnabled=false -> queued manual Scroll auto-starts cleanly
    settings = { ...settings, voiceSyncEnabled: false }
    act(() => {
      root.render(
        createElement(Reader, {
          text: longScript,
          settings,
          currentSession: null,
          tabIndex: 0,
          tabCount: 1,
          commandEvent: null,
          voiceSyncEnabled: false,
          voiceAnchorWordIndex: 40,
          voiceScrollDriverRef: driverRef,
          onSentenceChange: noop,
          onStepAnswer: noop,
          onSettingsChange,
          onScrollingChange
        })
      )
    })
    expect(onScrollingChange).toHaveBeenLastCalledWith(true)
    vi.unstubAllGlobals()
  })
})
