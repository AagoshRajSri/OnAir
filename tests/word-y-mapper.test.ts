// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import {
  FOCUS_FRACTION,
  VOICE_HIGHLIGHT_NAME,
  VOICE_READ_HIGHLIGHT_NAME,
  buildDomWordSpans,
  buildWordOffsets,
  clearVoiceWordHighlight,
  highlightVoiceWord,
  measureWordContentY,
  resolveNearestWordIndex,
  resolveTargetScrollTop
} from '../src/renderer/src/lib/word-y-mapper'

function createMockScrollContainer(opts: {
  scrollHeight: number
  clientHeight: number
  scrollTop?: number
}): HTMLElement {
  const el = document.createElement('div')
  Object.defineProperty(el, 'scrollHeight', { value: opts.scrollHeight, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: opts.clientHeight, configurable: true })
  el.scrollTop = opts.scrollTop ?? 0
  el.getBoundingClientRect = () =>
    ({
      top: 0,
      left: 0,
      right: 400,
      bottom: opts.clientHeight,
      width: 400,
      height: opts.clientHeight,
      x: 0,
      y: 0,
      toJSON: () => ({})
    }) as DOMRect
  return el
}

describe('word-y-mapper', () => {
  it('buildWordOffsets returns O(N) start offsets for non-whitespace tokens', () => {
    expect(buildWordOffsets('')).toEqual([])
    expect(buildWordOffsets('   \n\t  ')).toEqual([])
    const text = 'Hello   world\nfrom OnAir'
    const offsets = buildWordOffsets(text)
    expect(offsets).toEqual([0, 8, 14, 19])
    expect(offsets.map((i) => text.slice(i).split(/\s+/)[0])).toEqual([
      'Hello',
      'world',
      'from',
      'OnAir'
    ])
  })

  it('measureWordContentY falls back proportionally when Range rect height is 0 (jsdom)', () => {
    const container = createMockScrollContainer({ scrollHeight: 2000, clientHeight: 400 })
    const contentEl = document.createElement('div')
    contentEl.textContent = 'one two three four five'
    container.appendChild(contentEl)
    const offsets = buildWordOffsets(contentEl.textContent)

    expect(measureWordContentY(container, contentEl, 0, offsets)).toBe(0)
    expect(measureWordContentY(container, contentEl, 2, offsets)).toBe(1000)
    expect(measureWordContentY(container, contentEl, 4, offsets)).toBe(2000)
    // Clamps out-of-range indices
    expect(measureWordContentY(container, contentEl, 99, offsets)).toBe(2000)
  })

  it('measureWordContentY uses Range.getBoundingClientRect when available', () => {
    const container = createMockScrollContainer({
      scrollHeight: 2000,
      clientHeight: 400,
      scrollTop: 150
    })
    const contentEl = document.createElement('div')
    contentEl.textContent = 'alpha beta gamma'
    container.appendChild(contentEl)
    const offsets = buildWordOffsets(contentEl.textContent)

    const origCreateRange = document.createRange
    const createRangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = origCreateRange.call(document)
      range.getBoundingClientRect = () =>
        ({
          top: 200,
          left: 10,
          right: 50,
          bottom: 220,
          width: 40,
          height: 20,
          x: 10,
          y: 200,
          toJSON: () => ({})
        }) as DOMRect
      return range
    })

    try {
      // rect.top (200) - container.top (0) + scrollTop (150) + height/2 (10) = 360
      expect(measureWordContentY(container, contentEl, 1, offsets)).toBe(360)
    } finally {
      createRangeSpy.mockRestore()
    }
  })

  it('measureWordContentY advances full UTF-16 surrogate pairs and reverses Y accurately for mirrorY', () => {
    const container = createMockScrollContainer({
      scrollHeight: 1000,
      clientHeight: 400,
      scrollTop: 50
    })
    const contentEl = document.createElement('div')
    // Astral Unicode letter (U+1D407 Mathematical Bold H, 2 UTF-16 code units, matches \p{L})
    contentEl.textContent = '𝐇ello world'
    container.appendChild(contentEl)
    const offsets = buildWordOffsets(contentEl.textContent)
    expect(offsets).toEqual([0, 7])

    const endOffsets: number[] = []
    const origCreateRange = document.createRange
    const createRangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = origCreateRange.call(document)
      const origSetEnd = range.setEnd.bind(range)
      range.setEnd = (node: Node, off: number) => {
        endOffsets.push(off)
        return origSetEnd(node, off)
      }
      range.getBoundingClientRect = () =>
        ({
          top: -220, // flipped upward via mirrorY (`transform-origin: center top`, origin at bottom=100)
          left: 10,
          right: 50,
          bottom: -200,
          width: 40,
          height: 20,
          x: 10,
          y: -220,
          toJSON: () => ({})
        }) as DOMRect
      return range
    })
    contentEl.getBoundingClientRect = () =>
      ({
        top: -700,
        bottom: 100,
        left: 0,
        right: 400,
        width: 400,
        height: 800,
        x: 0,
        y: -700,
        toJSON: () => ({})
      }) as DOMRect

    const getComputedSpy = vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(
      () =>
        ({
          transform: 'matrix(1, 0, 0, -1, 0, 0)',
          transformOrigin: '200px 0px'
        }) as CSSStyleDeclaration
    )

    try {
      // Surrogate pair '🚀' (2 UTF-16 code units) must setEnd(node, 2) rather than 1
      // mirrorY: unflippedTop = contentRect.bottom (100), rectCenterY = -210 ->
      // (100 - 0 + 50) + (100 - (-210)) = 150 + 310 = 460
      const y = measureWordContentY(container, contentEl, 0, offsets)
      expect(endOffsets[0]).toBe(2)
      expect(y).toBe(460)
    } finally {
      createRangeSpy.mockRestore()
      getComputedSpy.mockRestore()
    }
  })

  it('resolveTargetScrollTop aligns word Y to FOCUS_FRACTION and clamps to [0, maxScroll]', () => {
    const container = createMockScrollContainer({ scrollHeight: 2000, clientHeight: 400 })
    const contentEl = document.createElement('div')
    contentEl.textContent = 'w0 w1 w2 w3 w4'
    container.appendChild(contentEl)
    const offsets = buildWordOffsets(contentEl.textContent)

    // word 0 -> y=0 -> 0 - 400*0.39 -> clamped to 0
    expect(resolveTargetScrollTop(container, contentEl, 0, offsets)).toBe(0)
    // word 2 -> y=1000 -> 1000 - 156 = 844
    expect(resolveTargetScrollTop(container, contentEl, 2, offsets)).toBe(
      1000 - 400 * FOCUS_FRACTION
    )
    // word 4 -> y=2000 -> clamped to maxScroll (1600)
    expect(resolveTargetScrollTop(container, contentEl, 4, offsets)).toBe(1600)
  })

  it('resolveNearestWordIndex binary-searches nearest word at focus line', () => {
    const container = createMockScrollContainer({ scrollHeight: 2000, clientHeight: 400 })
    const contentEl = document.createElement('div')
    const words = Array.from({ length: 101 }, (_, i) => `word${i}`).join(' ')
    contentEl.textContent = words
    container.appendChild(contentEl)
    const offsets = buildWordOffsets(words)

    // scrollTop = 844 => targetY = 844 + 156 = 1000 => word 50 (exactly 0.5 * 2000)
    expect(resolveNearestWordIndex(container, contentEl, 844, offsets)).toBe(50)
    // scrollTop = 0 => targetY = 156 => ~word 8 (8/100 * 2000 = 160)
    expect(resolveNearestWordIndex(container, contentEl, 0, offsets)).toBe(8)
  })

  it('highlightVoiceWord sets and clears CSS.highlights range without wrapping DOM spans', () => {
    const contentEl = document.createElement('div')
    contentEl.textContent = 'alpha beta gamma'
    const offsets = buildWordOffsets(contentEl.textContent)

    const highlightMap = new Map<string, unknown>()
    const origCSS = (globalThis as Record<string, unknown>).CSS
    const origHighlight = (globalThis as Record<string, unknown>).Highlight
    ;(globalThis as Record<string, unknown>).CSS = { highlights: highlightMap }
    ;(globalThis as Record<string, unknown>).Highlight = class MockHighlight {
      public ranges: Range[]
      constructor(...ranges: Range[]) {
        this.ranges = ranges
      }
    }

    try {
      const ok = highlightVoiceWord(contentEl, 1, offsets)
      expect(ok).toBe(true)
      expect(highlightMap.has(VOICE_HIGHLIGHT_NAME)).toBe(true)
      const entry = highlightMap.get(VOICE_HIGHLIGHT_NAME) as { ranges: Range[] }
      expect(entry.ranges[0].toString()).toBe('beta')
      expect(contentEl.querySelectorAll('span')).toHaveLength(0)

      clearVoiceWordHighlight()
      expect(highlightMap.has(VOICE_HIGHLIGHT_NAME)).toBe(false)
      expect(highlightMap.has(VOICE_READ_HIGHLIGHT_NAME)).toBe(false)
    } finally {
      ;(globalThis as Record<string, unknown>).CSS = origCSS
      ;(globalThis as Record<string, unknown>).Highlight = origHighlight
    }
  })

  it('ignores raw Markdown syntax and builds progressive read-trail + exact visible word highlight', () => {
    const contentEl = document.createElement('div')
    contentEl.textContent = '## Heading\n\n- **bold** 100 API 2026 end'
    const spans = buildDomWordSpans(contentEl)
    expect(spans).toHaveLength(6)

    const highlightMap = new Map<string, unknown>()
    const origCSS = (globalThis as Record<string, unknown>).CSS
    const origHighlight = (globalThis as Record<string, unknown>).Highlight
    ;(globalThis as Record<string, unknown>).CSS = { highlights: highlightMap }
    ;(globalThis as Record<string, unknown>).Highlight = class MockHighlight {
      public ranges: Range[]
      constructor(...ranges: Range[]) {
        this.ranges = ranges
      }
    }

    try {
      // Index 0 -> "Heading" (ignores "##"), no read trail yet
      expect(highlightVoiceWord(contentEl, 0, spans)).toBe(true)
      expect((highlightMap.get(VOICE_HIGHLIGHT_NAME) as { ranges: Range[] }).ranges[0].toString()).toBe('Heading')
      expect(highlightMap.has(VOICE_READ_HIGHLIGHT_NAME)).toBe(false)

      // Index 1 -> "bold" (ignores "-", "**"), read trail extends up to active word start ("Heading\n\n- **")
      highlightVoiceWord(contentEl, 1, spans)
      expect((highlightMap.get(VOICE_HIGHLIGHT_NAME) as { ranges: Range[] }).ranges[0].toString()).toBe('bold')
      expect((highlightMap.get(VOICE_READ_HIGHLIGHT_NAME) as { ranges: Range[] }).ranges[0].toString()).toBe('Heading\n\n- **')

      // Index 3 -> "API", read trail extends up to "API" start ("Heading\n\n- **bold** 100 ")
      highlightVoiceWord(contentEl, 3, spans)
      expect((highlightMap.get(VOICE_HIGHLIGHT_NAME) as { ranges: Range[] }).ranges[0].toString()).toBe('API')
      expect((highlightMap.get(VOICE_READ_HIGHLIGHT_NAME) as { ranges: Range[] }).ranges[0].toString()).toBe('Heading\n\n- **bold** 100 ')

      // Index 4 -> "2026"
      highlightVoiceWord(contentEl, 4, spans)
      expect((highlightMap.get(VOICE_HIGHLIGHT_NAME) as { ranges: Range[] }).ranges[0].toString()).toBe('2026')

      // Completed index >= spans.length dims the full script including final word "end" and deletes active highlight
      highlightVoiceWord(contentEl, spans.length, spans)
      expect(highlightMap.has(VOICE_HIGHLIGHT_NAME)).toBe(false)
      expect((highlightMap.get(VOICE_READ_HIGHLIGHT_NAME) as { ranges: Range[] }).ranges[0].toString()).toBe(
        'Heading\n\n- **bold** 100 API 2026 end'
      )

      clearVoiceWordHighlight()
      expect(highlightMap.has(VOICE_HIGHLIGHT_NAME)).toBe(false)
      expect(highlightMap.has(VOICE_READ_HIGHLIGHT_NAME)).toBe(false)
    } finally {
      ;(globalThis as Record<string, unknown>).CSS = origCSS
      ;(globalThis as Record<string, unknown>).Highlight = origHighlight
    }
  })

  it('buildDomWordSpans handles split inline text nodes (Bionic mode) without splitting a word', () => {
    const contentEl = document.createElement('div')
    contentEl.innerHTML = '<span><strong>bo</strong><span>ld</span> <strong>A</strong><span>PI</span></span>'
    const spans = buildDomWordSpans(contentEl)
    expect(spans).toHaveLength(2)

    const highlightMap = new Map<string, unknown>()
    const origCSS = (globalThis as Record<string, unknown>).CSS
    const origHighlight = (globalThis as Record<string, unknown>).Highlight
    ;(globalThis as Record<string, unknown>).CSS = { highlights: highlightMap }
    ;(globalThis as Record<string, unknown>).Highlight = class MockHighlight {
      public ranges: Range[]
      constructor(...ranges: Range[]) {
        this.ranges = ranges
      }
    }

    try {
      highlightVoiceWord(contentEl, 1, spans)
      expect((highlightMap.get(VOICE_HIGHLIGHT_NAME) as { ranges: Range[] }).ranges[0].toString()).toBe('API')
      expect((highlightMap.get(VOICE_READ_HIGHLIGHT_NAME) as { ranges: Range[] }).ranges[0].toString()).toBe('bold ')
    } finally {
      ;(globalThis as Record<string, unknown>).CSS = origCSS
      ;(globalThis as Record<string, unknown>).Highlight = origHighlight
    }
  })

  it('highlights multi-element Markdown DOM, floors fractional indices, sets priorities, and clears on stop', () => {
    const contentEl = document.createElement('div')
    contentEl.innerHTML = '<h2>Title</h2><p>First <strong>second</strong> third fourth fifth</p>'
    document.body.appendChild(contentEl)
    const spans = buildDomWordSpans(contentEl)
    expect(spans).toHaveLength(6)

    const highlightMap = new Map<string, { priority?: number; ranges: Range[] }>()
    const origCSS = (globalThis as Record<string, unknown>).CSS
    const origHighlight = (globalThis as Record<string, unknown>).Highlight
    ;(globalThis as Record<string, unknown>).CSS = { highlights: highlightMap }
    ;(globalThis as Record<string, unknown>).Highlight = class MockHighlight {
      public priority = 0
      public ranges: Range[]
      constructor(...ranges: Range[]) {
        this.ranges = ranges
      }
    }

    try {
      // Fractional anchorWordIndex (3.6 -> floored to word 3 "third", trail extends to "third" start)
      const ok = highlightVoiceWord(contentEl, 3.6, spans)
      expect(ok).toBe(true)

      const readEntry = highlightMap.get(VOICE_READ_HIGHLIGHT_NAME)
      const wordEntry = highlightMap.get(VOICE_HIGHLIGHT_NAME)
      expect(readEntry).toBeDefined()
      expect(wordEntry).toBeDefined()
      expect(readEntry?.priority).toBe(1)
      expect(wordEntry?.priority).toBe(2)

      const trailRange = readEntry!.ranges[0]
      expect(trailRange.collapsed).toBe(false)
      expect(trailRange.startContainer.isConnected).toBe(true)
      expect(trailRange.endContainer.isConnected).toBe(true)
      expect(trailRange.toString()).toBe('TitleFirst second ')
      expect(wordEntry!.ranges[0].toString()).toBe('third')

      // Empty wordOffsets clears stale highlights immediately
      expect(highlightVoiceWord(contentEl, 0, [])).toBe(false)
      expect(highlightMap.has(VOICE_READ_HIGHLIGHT_NAME)).toBe(false)
      expect(highlightMap.has(VOICE_HIGHLIGHT_NAME)).toBe(false)

      // Strip inline Markdown link targets and images in plain-text word offset scanning
      const mdLinkText = 'Visit [OpenAI Docs](https://example.com/a_(b)), ![my logo](https://example.com/a.png) now.'
      const mdOffsets = buildWordOffsets(mdLinkText)
      expect(mdOffsets.map((off) => mdLinkText.slice(off).split(/[,\].\s]/)[0])).toEqual([
        'Visit',
        'OpenAI',
        'Docs',
        'now'
      ])

      // Clear both highlights cleanly when Voice-Sync stops
      clearVoiceWordHighlight()
      expect(highlightMap.has(VOICE_READ_HIGHLIGHT_NAME)).toBe(false)
      expect(highlightMap.has(VOICE_HIGHLIGHT_NAME)).toBe(false)
    } finally {
      contentEl.remove()
      ;(globalThis as Record<string, unknown>).CSS = origCSS
      ;(globalThis as Record<string, unknown>).Highlight = origHighlight
    }
  })
})

