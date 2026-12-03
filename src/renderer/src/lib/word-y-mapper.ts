/**
 * word-y-mapper.ts - Zero-DOM-bloat word-index <-> scrollTop resolver.
 *
 * Resolves `anchorWordIndex -> targetScrollTop` (aligned to the .reading-guide-band
 * focus line at 39% viewport height) and `scrollTop -> nearestWordIndex` (via binary
 * search) using existing DOM Text nodes + Range.getBoundingClientRect().
 * Never wraps words in <span> elements, keeping 50k/100k char rendering fast.
 */

export const FOCUS_FRACTION = 0.39
export const VOICE_HIGHLIGHT_NAME = 'onair-voice-word'
export const VOICE_READ_HIGHLIGHT_NAME = 'onair-voice-read'

export interface WordSpan {
  start: number
  end: number
}

const LEAD_NON_ALNUM_RE = /^[^\p{L}\p{N}]+/u
const TRAIL_NON_ALNUM_RE = /[^\p{L}\p{N}]+$/u
const MD_LINK_TAIL_RE = /\]\((?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"]*")?\)[^\p{L}\p{N}]*$/u
const MD_IMAGE_SPAN_RE = /!\[[^\]]*\]\((?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"]*")?\)/g

function trimMarkdownAndPunctuation(
  chunk: string,
  baseStart: number
): WordSpan | null {
  const leadMatch = LEAD_NON_ALNUM_RE.exec(chunk)
  const leadLen = leadMatch ? leadMatch[0].length : 0
  if (leadLen >= chunk.length) return null

  let rest = chunk.slice(leadLen)
  // Strip trailing Markdown `[label](url)` link target while keeping exact char offsets
  const linkTail = MD_LINK_TAIL_RE.exec(rest)
  if (linkTail) {
    if (linkTail.index === 0) return null
    rest = rest.slice(0, linkTail.index)
  }

  const trailMatch = TRAIL_NON_ALNUM_RE.exec(rest)
  const trailLen = trailMatch ? trailMatch[0].length : 0
  const coreLen = rest.length - trailLen
  if (coreLen <= 0) return null

  return {
    start: baseStart + leadLen,
    end: baseStart + leadLen + coreLen
  }
}

/**
 * Scan `text` for visible spoken word spans (ignoring pure Markdown syntax like
 * `##`, `**`, `-`, `---` and pure punctuation tokens). Matches VoiceAligner's
 * `sourceWordIndex` 1:1. O(N) single pass, zero DOM allocations.
 */
function buildWordSpans(text: string): WordSpan[] {
  if (!text) return []
  const imageRanges: Array<[number, number]> = []
  if (text.includes('![')) {
    MD_IMAGE_SPAN_RE.lastIndex = 0
    let imgMatch: RegExpExecArray | null
    while ((imgMatch = MD_IMAGE_SPAN_RE.exec(text)) !== null) {
      imageRanges.push([imgMatch.index, imgMatch.index + imgMatch[0].length])
    }
  }

  const spans: WordSpan[] = []
  const re = /\S+/g
  let imgCursor = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const start = match.index
    const end = start + match[0].length
    while (imgCursor < imageRanges.length && imageRanges[imgCursor][1] <= start) {
      imgCursor++
    }
    if (
      imgCursor < imageRanges.length &&
      start >= imageRanges[imgCursor][0] &&
      end <= imageRanges[imgCursor][1]
    ) {
      continue
    }
    const span = trimMarkdownAndPunctuation(match[0], start)
    if (span) {
      spans.push(span)
    }
  }
  return spans
}

/**
 * Scan `text` for visible word starting character offsets.
 */
export function buildWordOffsets(text: string): number[] {
  return buildWordSpans(text).map((s) => s.start)
}

const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG',
  'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HGROUP', 'HR', 'LI',
  'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TR', 'UL'
])

function getNearestBlockAncestor(node: Node, root: HTMLElement): Element | null {
  let el = node.parentElement
  while (el && el !== root) {
    if (BLOCK_TAGS.has(el.tagName)) return el
    el = el.parentElement
  }
  return root
}

/**
 * Build word spans directly from rendered DOM Text nodes inside `.reader-content`,
 * ignoring raw Markdown syntax (`**`, `##`, `-`) and handling inline split text
 * nodes (e.g. BionicText `<strong>`/`<span>`) as well as block elements without
 * injecting any DOM spans.
 */
export function buildDomWordSpans(root: HTMLElement): WordSpan[] {
  const first = root.firstChild
  if (first && first.nodeType === Node.TEXT_NODE && root.childNodes.length === 1) {
    return buildWordSpans(first.nodeValue ?? '')
  }

  if (typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') {
    return buildWordSpans(root.textContent ?? '')
  }

  const spans: WordSpan[] = []
  const fullText = root.textContent ?? ''
  const imageRanges: Array<[number, number]> = []
  if (fullText.includes('![')) {
    MD_IMAGE_SPAN_RE.lastIndex = 0
    let imgMatch: RegExpExecArray | null
    while ((imgMatch = MD_IMAGE_SPAN_RE.exec(fullText)) !== null) {
      imageRanges.push([imgMatch.index, imgMatch.index + imgMatch[0].length])
    }
  }
  let imgCursor = 0

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode() as Text | null

  let accumulated = 0
  let prevBlock: Element | null = null
  let tokenChunks: string[] = []
  let tokenStart = -1

  const flushToken = (tokenEnd: number): void => {
    if (tokenStart < 0 || tokenChunks.length === 0) {
      tokenChunks = []
      tokenStart = -1
      return
    }
    while (imgCursor < imageRanges.length && imageRanges[imgCursor][1] <= tokenStart) {
      imgCursor++
    }
    if (
      imgCursor < imageRanges.length &&
      tokenStart >= imageRanges[imgCursor][0] &&
      tokenEnd <= imageRanges[imgCursor][1]
    ) {
      tokenChunks = []
      tokenStart = -1
      return
    }
    const raw = tokenChunks.join('')
    const span = trimMarkdownAndPunctuation(raw, tokenStart)
    if (span) spans.push(span)
    tokenChunks = []
    tokenStart = -1
  }

  while (current) {
    const val = current.nodeValue ?? ''
    if (val.length > 0) {
      const block = getNearestBlockAncestor(current, root)
      if (prevBlock !== null && block !== prevBlock) {
        flushToken(accumulated)
      }
      prevBlock = block

      let i = 0
      while (i < val.length) {
        if (/\s/.test(val[i])) {
          flushToken(accumulated + i)
          while (i < val.length && /\s/.test(val[i])) i++
        } else {
          const runStart = i
          while (i < val.length && !/\s/.test(val[i])) i++
          if (tokenStart < 0) {
            tokenStart = accumulated + runStart
          }
          tokenChunks.push(val.slice(runStart, i))
        }
      }
      accumulated += val.length
    }
    current = walker.nextNode() as Text | null
  }
  flushToken(accumulated)

  return spans
}

interface TextNodeLocation {
  node: Text
  localOffset: number
}

interface TextNodeSpan {
  node: Text
  start: number
  end: number
}

const domTextIndexCache = new WeakMap<
  readonly (number | WordSpan)[],
  { root: HTMLElement; nodes: TextNodeSpan[] }
>()

function getIndexedTextNodes(
  root: HTMLElement,
  wordOffsets?: readonly (number | WordSpan)[]
): TextNodeSpan[] | null {
  if (!wordOffsets || typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') {
    return null
  }
  const cached = domTextIndexCache.get(wordOffsets)
  if (
    cached &&
    cached.root === root &&
    (cached.nodes.length === 0 ||
      (root.contains(cached.nodes[0].node) &&
        root.contains(cached.nodes[cached.nodes.length - 1].node)))
  ) {
    return cached.nodes
  }

  const nodes: TextNodeSpan[] = []
  let accumulated = 0
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode() as Text | null
  while (current) {
    const len = current.length
    if (len > 0) {
      nodes.push({ node: current, start: accumulated, end: accumulated + len })
      accumulated += len
    }
    current = walker.nextNode() as Text | null
  }
  domTextIndexCache.set(wordOffsets, { root, nodes })
  return nodes
}

function findTextNodeAtCharOffset(
  root: HTMLElement,
  targetOffset: number,
  isEnd = false,
  wordOffsets?: readonly (number | WordSpan)[]
): TextNodeLocation | null {
  const first = root.firstChild
  if (first && first.nodeType === Node.TEXT_NODE && root.childNodes.length === 1) {
    const textNode = first as Text
    const maxOff = isEnd ? textNode.length : Math.max(0, textNode.length - 1)
    const clamped = Math.max(0, Math.min(targetOffset, maxOff))
    return { node: textNode, localOffset: clamped }
  }

  const indexed = getIndexedTextNodes(root, wordOffsets)
  if (indexed) {
    if (indexed.length === 0) return null
    let lo = 0
    let hi = indexed.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      const hit = isEnd ? indexed[mid].end >= targetOffset : indexed[mid].end > targetOffset
      if (hit) {
        hi = mid
      } else {
        lo = mid + 1
      }
    }
    const chosen = indexed[lo]
    const len = chosen.end - chosen.start
    const local = Math.max(0, Math.min(targetOffset - chosen.start, isEnd ? len : len - 1))
    return { node: chosen.node, localOffset: local }
  }

  let accumulated = 0
  let lastText: Text | null = null
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode() as Text | null

  while (current) {
    const len = current.length
    if (len > 0) {
      lastText = current
      if (isEnd ? accumulated + len >= targetOffset : accumulated + len > targetOffset) {
        const local = Math.max(0, Math.min(targetOffset - accumulated, isEnd ? len : len - 1))
        return { node: current, localOffset: local }
      }
      accumulated += len
    }
    current = walker.nextNode() as Text | null
  }

  if (lastText && lastText.length > 0) {
    return { node: lastText, localOffset: isEnd ? lastText.length : lastText.length - 1 }
  }
  return null
}

function getStartOffset(entry: number | WordSpan): number {
  return typeof entry === 'number' ? entry : entry.start
}

/**
 * Measure the content-relative Y center (in px from top of scroll content) of
 * the word at `wordIndex`. Falls back to proportional height if Range rects are
 * unavailable (e.g. in headless jsdom).
 */
interface MeasureContext {
  containerRectTop: number
  scrollTop: number
  isFlippedY: boolean
  originIsTop: boolean
  contentRect: DOMRect | null
}

function readMeasureContext(
  container: HTMLElement,
  contentEl: HTMLElement,
  mirroredY?: boolean
): MeasureContext {
  const containerRectTop = container.getBoundingClientRect().top
  const scrollTop = container.scrollTop
  let isFlippedY = false
  let originIsTop = false
  let contentRect: DOMRect | null = null

  if (mirroredY === true) {
    isFlippedY = true
    originIsTop = true
  } else if (mirroredY === undefined && typeof getComputedStyle === 'function') {
    const cs = getComputedStyle(contentEl)
    const tf = cs?.transform ?? ''
    if (tf && tf !== 'none') {
      const mat = /^matrix\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([^,]+),/.exec(tf)
      if (mat && Number(mat[1]) < 0) {
        isFlippedY = true
      } else if (/scaleY\(\s*-/i.test(tf) || /scale\(\s*[^,]+,\s*-/i.test(tf)) {
        isFlippedY = true
      }
    }
    if (isFlippedY) {
      const origin = cs?.transformOrigin ?? ''
      originIsTop = /\btop\b|\b0(?:px|%)?\s*$/i.test(origin)
    }
  }

  if (isFlippedY) {
    contentRect = contentEl.getBoundingClientRect()
  }

  return { containerRectTop, scrollTop, isFlippedY, originIsTop, contentRect }
}

function measureWordContentYWithCtx(
  container: HTMLElement,
  contentEl: HTMLElement,
  wordIndex: number,
  wordOffsets: readonly (number | WordSpan)[],
  ctx?: MeasureContext,
  mirroredY?: boolean
): number {
  const count = wordOffsets.length
  const clampedIdx = Math.max(0, Math.min(wordIndex, Math.max(0, count - 1)))
  const charOffset = count > 0 ? getStartOffset(wordOffsets[clampedIdx]) : 0

  if (typeof document !== 'undefined' && typeof document.createRange === 'function') {
    const loc = findTextNodeAtCharOffset(contentEl, charOffset, false, wordOffsets)
    if (loc) {
      try {
        const range = document.createRange()
        const nodeText = loc.node.nodeValue ?? ''
        const cp = nodeText.codePointAt(loc.localOffset)
        const charLen = cp !== undefined && cp > 0xffff ? 2 : 1
        range.setStart(loc.node, loc.localOffset)
        range.setEnd(loc.node, Math.min(loc.node.length, loc.localOffset + charLen))
        const rect = range.getBoundingClientRect()
        if (rect && rect.height > 0) {
          const resolvedCtx = ctx ?? readMeasureContext(container, contentEl, mirroredY)
          const rectCenterY = rect.top + rect.height * 0.5
          if (resolvedCtx.isFlippedY && resolvedCtx.contentRect) {
            const cRect = resolvedCtx.contentRect
            const unflippedTop = resolvedCtx.originIsTop ? cRect.bottom : cRect.top
            return (
              unflippedTop - resolvedCtx.containerRectTop + resolvedCtx.scrollTop + (cRect.bottom - rectCenterY)
            )
          }
          return rectCenterY - resolvedCtx.containerRectTop + resolvedCtx.scrollTop
        }
      } catch {
        /* fallback below */
      }
    }
  }

  // Proportional fallback
  const fraction = count > 1 ? clampedIdx / (count - 1) : 0
  const contentHeight = Math.max(container.scrollHeight, container.clientHeight)
  return fraction * contentHeight
}

/**
 * Measure the content-relative Y offset of `wordIndex` within `container`.
 */
export function measureWordContentY(
  container: HTMLElement,
  contentEl: HTMLElement,
  wordIndex: number,
  wordOffsets: readonly (number | WordSpan)[],
  mirroredY?: boolean
): number {
  return measureWordContentYWithCtx(container, contentEl, wordIndex, wordOffsets, undefined, mirroredY)
}

/**
 * Resolve `anchorWordIndex` (integer or fractional interpolated index) to a clamped
 * `targetScrollTop` aligned to the `.reading-guide-band` focus line (`FOCUS_FRACTION`).
 */
export function resolveTargetScrollTop(
  container: HTMLElement,
  contentEl: HTMLElement,
  wordIndex: number,
  wordOffsets: readonly (number | WordSpan)[],
  mirroredY?: boolean
): number {
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight)
  if (maxScroll === 0 || wordOffsets.length === 0) return 0

  const maxIdx = wordOffsets.length - 1
  const clamped = Math.max(0, Math.min(wordIndex, maxIdx))
  const lo = Math.floor(clamped)
  const hi = Math.min(maxIdx, lo + 1)
  const frac = clamped - lo

  const ctx = readMeasureContext(container, contentEl, mirroredY)
  const y0 = measureWordContentYWithCtx(container, contentEl, lo, wordOffsets, ctx, mirroredY)
  const wordY =
    frac > 0 && hi > lo
      ? y0 + (measureWordContentYWithCtx(container, contentEl, hi, wordOffsets, ctx, mirroredY) - y0) * frac
      : y0

  return Math.max(0, Math.min(maxScroll, wordY - container.clientHeight * FOCUS_FRACTION))
}

/**
 * Binary-search `wordOffsets` to find the word index nearest to the focus line
 * at `scrollTop` (used after manual-scroll cooldown to re-anchor VoiceAligner).
 */
export function resolveNearestWordIndex(
  container: HTMLElement,
  contentEl: HTMLElement,
  scrollTop: number,
  wordOffsets: readonly (number | WordSpan)[],
  mirroredY?: boolean
): number {
  const count = wordOffsets.length
  if (count <= 1) return 0

  const targetY = scrollTop + container.clientHeight * FOCUS_FRACTION
  const ctx = readMeasureContext(container, contentEl, mirroredY)
  let lo = 0
  let hi = count - 1

  while (lo < hi) {
    const mid = (lo + hi) >> 1
    const y = measureWordContentYWithCtx(container, contentEl, mid, wordOffsets, ctx, mirroredY)
    if (y < targetY) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }

  if (lo > 0) {
    const yCurr = measureWordContentYWithCtx(container, contentEl, lo, wordOffsets, ctx, mirroredY)
    const yPrev = measureWordContentYWithCtx(container, contentEl, lo - 1, wordOffsets, ctx, mirroredY)
    if (Math.abs(yPrev - targetY) < Math.abs(yCurr - targetY)) {
      return lo - 1
    }
  }
  return lo
}

function createSpanRange(
  contentEl: HTMLElement,
  startEntry: number | WordSpan,
  endEntry: number | WordSpan,
  wordOffsets?: readonly (number | WordSpan)[]
): Range | null {
  const startOffset = getStartOffset(startEntry)
  const startLoc = findTextNodeAtCharOffset(contentEl, startOffset, false, wordOffsets)
  if (!startLoc) return null

  let endLoc: TextNodeLocation | null = null
  if (typeof endEntry !== 'number') {
    endLoc = findTextNodeAtCharOffset(contentEl, endEntry.end, true, wordOffsets)
  } else {
    const endStartLoc = findTextNodeAtCharOffset(contentEl, endEntry, false, wordOffsets)
    if (endStartLoc) {
      const nodeText = endStartLoc.node.nodeValue ?? ''
      let endLocal = endStartLoc.localOffset
      while (endLocal < nodeText.length && !/\s/.test(nodeText[endLocal])) {
        endLocal++
      }
      if (endLocal <= endStartLoc.localOffset) {
        endLocal = Math.min(endStartLoc.node.length, endStartLoc.localOffset + 1)
      }
      endLoc = { node: endStartLoc.node, localOffset: endLocal }
    }
  }

  if (!endLoc) return null
  if (!contentEl.contains(startLoc.node) || !contentEl.contains(endLoc.node)) {
    return null
  }
  if (contentEl.isConnected && (!startLoc.node.isConnected || !endLoc.node.isConnected)) {
    return null
  }

  const range = document.createRange()
  range.setStart(startLoc.node, locClamp(startLoc.localOffset, startLoc.node.length))
  range.setEnd(endLoc.node, locClamp(endLoc.localOffset, endLoc.node.length))
  if (range.collapsed) return null
  return range
}

function locClamp(offset: number, max: number): number {
  return Math.max(0, Math.min(offset, max))
}

/**
 * Highlight the progressive read trail (`onair-voice-read`, words `0..Math.floor(wordIndex)-1`)
 * and the current spoken word (`onair-voice-word`, word `Math.floor(wordIndex)`) using Chromium's
 * native CSS Custom Highlight API. Zero DOM spans, zero layout shift.
 */
export function highlightVoiceWord(
  contentEl: HTMLElement,
  wordIndex: number,
  wordOffsets: readonly (number | WordSpan)[]
): boolean {
  if (
    typeof CSS === 'undefined' ||
    !('highlights' in CSS) ||
    typeof Highlight === 'undefined' ||
    typeof document === 'undefined' ||
    typeof document.createRange !== 'function'
  ) {
    return false
  }

  if (wordOffsets.length === 0 || !Number.isFinite(wordIndex)) {
    CSS.highlights.delete(VOICE_HIGHLIGHT_NAME)
    CSS.highlights.delete(VOICE_READ_HIGHLIGHT_NAME)
    return false
  }

  const flooredIdx = Math.floor(wordIndex)

  try {
    // Completed state: wordIndex >= wordOffsets.length dims the entire script including the final word.
    if (flooredIdx >= wordOffsets.length) {
      CSS.highlights.delete(VOICE_HIGHLIGHT_NAME)
      const fullTrailRange = createSpanRange(
        contentEl,
        wordOffsets[0],
        wordOffsets[wordOffsets.length - 1],
        wordOffsets
      )
      if (!fullTrailRange) {
        CSS.highlights.delete(VOICE_READ_HIGHLIGHT_NAME)
        return false
      }
      const readHighlight = new Highlight(fullTrailRange)
      readHighlight.priority = 1
      CSS.highlights.set(VOICE_READ_HIGHLIGHT_NAME, readHighlight)
      return true
    }

    const clampedIdx = Math.max(0, flooredIdx)

    // 1. Progressive read trail: word 0 start up to active word start (avoids bright punctuation flicker)
    if (clampedIdx > 0) {
      const trailEndSpan: WordSpan = {
        start: getStartOffset(wordOffsets[0]),
        end: getStartOffset(wordOffsets[clampedIdx])
      }
      const trailRange = createSpanRange(
        contentEl,
        trailEndSpan,
        trailEndSpan,
        wordOffsets
      )
      if (trailRange) {
        const readHighlight = new Highlight(trailRange)
        readHighlight.priority = 1
        CSS.highlights.set(VOICE_READ_HIGHLIGHT_NAME, readHighlight)
      } else {
        CSS.highlights.delete(VOICE_READ_HIGHLIGHT_NAME)
      }
    } else {
      CSS.highlights.delete(VOICE_READ_HIGHLIGHT_NAME)
    }

    // 2. Active spoken word (priority 2 always paints above the read trail)
    const activeRange = createSpanRange(
      contentEl,
      wordOffsets[clampedIdx],
      wordOffsets[clampedIdx],
      wordOffsets
    )
    if (!activeRange) {
      CSS.highlights.delete(VOICE_HIGHLIGHT_NAME)
      CSS.highlights.delete(VOICE_READ_HIGHLIGHT_NAME)
      return false
    }
    const wordHighlight = new Highlight(activeRange)
    wordHighlight.priority = 2
    CSS.highlights.set(VOICE_HIGHLIGHT_NAME, wordHighlight)
    return true
  } catch {
    CSS.highlights.delete(VOICE_HIGHLIGHT_NAME)
    CSS.highlights.delete(VOICE_READ_HIGHLIGHT_NAME)
    return false
  }
}

export function clearVoiceWordHighlight(): void {
  if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
    CSS.highlights.delete(VOICE_HIGHLIGHT_NAME)
    CSS.highlights.delete(VOICE_READ_HIGHLIGHT_NAME)
  }
}
