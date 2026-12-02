/**
 * hotwords.ts — Script-conditioned hotword extraction & sherpa-onnx token encoding.
 *
 * Extracts domain vocabulary (proper nouns, acronyms, mixed-case identifiers,
 * and technical/rare long words) from the active teleprompter script, stripped
 * of Markdown syntax and deduplicated up to `maxTerms`.
 *
 * Encodes words against Kroko's SentencePiece `tokens.txt` into plain subword
 * pieces compatible with sherpa-onnx `cjkchar` hotword parsing (where `\u2581`
 * stays separated from ASCII subword pieces so 0 tokens fail lookup).
 */

const STOPWORDS = new Set([
  'about', 'above', 'after', 'again', 'against', 'almost', 'alone', 'along',
  'already', 'always', 'among', 'another', 'anyone', 'anything', 'around',
  'because', 'before', 'behind', 'below', 'between', 'beyond', 'both', 'bring',
  'called', 'cannot', 'coming', 'could', 'course', 'different', 'during',
  'either', 'enough', 'every', 'everyone', 'everything', 'example', 'first',
  'following', 'found', 'further', 'getting', 'going', 'great', 'having',
  'however', 'important', 'including', 'instead', 'into', 'itself', 'large',
  'later', 'little', 'making', 'maybe', 'might', 'moreover', 'mostly', 'never',
  'nothing', 'often', 'other', 'others', 'otherwise', 'outside', 'people',
  'perhaps', 'please', 'possible', 'probably', 'rather', 'really', 'several',
  'should', 'since', 'something', 'sometimes', 'still', 'such', 'taking',
  'thank', 'thanks', 'their', 'theirs', 'there', 'therefore', 'these', 'thing',
  'things', 'think', 'third', 'those', 'though', 'through', 'throughout',
  'today', 'together', 'toward', 'towards', 'under', 'until', 'using', 'usually',
  'welcome', 'whatever', 'whether', 'which', 'while', 'within', 'without',
  'would', 'youre', 'yours', 'yourself'
])

const EDGE_STRIP_RE = /^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g
const MARKDOWN_URL_RE = /\[([^\]]+)\]\([^)]+\)/g
const CODE_FENCE_RE = /```[a-zA-Z0-9_-]*/g

/**
 * Extract up to `maxTerms` high-signal hotwords from a teleprompter script:
 *   1. Mixed-case / CamelCase / PascalCase terms (e.g., OnAir, AudioWorklet, iOS)
 *   2. ALL-CAPS acronyms of length >= 2 (e.g., WASAPI, WASM, API)
 *   3. Capitalized mid-sentence proper nouns / technical words
 *   4. Hyphenated/alphanumeric identifiers or rare long words (>= 8 letters)
 */
export function extractScriptHotwords(text: string, maxTerms = 40): string[] {
  if (!text || maxTerms <= 0) return []

  const cleaned = text
    .replace(CODE_FENCE_RE, ' ')
    .replace(MARKDOWN_URL_RE, '$1')

  const seenLower = new Set<string>()
  const scored: Array<{ term: string; priority: number; order: number }> = []
  let order = 0

  const lines = cleaned.split(/\r?\n/)
  for (const rawLine of lines) {
    // Strip leading markdown header/blockquote/list prefixes
    const line = rawLine.replace(/^\s*(?:#{1,6}\s+|[-*+•>]\s+|\d+[.)]\s+)/, '')
    const rawTokens = line.split(/\s+/)

    for (let idx = 0; idx < rawTokens.length; idx++) {
      const stripped = rawTokens[idx].replace(EDGE_STRIP_RE, '')
      if (!stripped || stripped.length < 2) continue
      // Keep ASCII words / tech terms only (numbers are ignored as hotwords)
      if (!/^[A-Za-z][A-Za-z0-9'-]*$/.test(stripped)) continue
      if (stripped.length > 32) continue

      const lower = stripped.toLowerCase()
      if (STOPWORDS.has(lower)) continue

      const isAllCaps = stripped.length >= 2 && /^[A-Z0-9]{2,}$/.test(stripped)
      const isMixedCase = /[a-z]/.test(stripped) && /[A-Z]/.test(stripped.slice(1))
      const isTitleCase = /^[A-Z][a-z]/.test(stripped)
      const isSentenceStart =
        idx === 0 || /[.!?]["'”’)\]]*$/.test(rawTokens[idx - 1] ?? '')
      const isTechCompound = /[-']/.test(stripped) || /\d/.test(stripped)
      const isLongRare = stripped.length >= 8

      let priority = 0
      if (isMixedCase || isTechCompound) {
        priority = 4
      } else if (isAllCaps) {
        priority = 3
      } else if (isTitleCase && !isSentenceStart) {
        priority = 3
      } else if (isLongRare) {
        priority = 2
      } else if (isTitleCase && stripped.length >= 5) {
        priority = 1
      } else {
        continue
      }

      if (seenLower.has(lower)) continue
      seenLower.add(lower)
      scored.push({ term: stripped, priority, order: order++ })
    }
  }

  scored.sort((a, b) => b.priority - a.priority || a.order - b.order)
  return scored.slice(0, maxTerms).map((s) => s.term)
}

/**
 * Parse a `tokens.txt` vocabulary and encode hotword terms into space-separated
 * subword pieces compatible with sherpa-onnx `cjkchar` hotword lookup.
 */
export function encodeHotwordsForTokensTxt(
  terms: readonly string[],
  tokensTxt: Uint8Array | string
): string {
  if (terms.length === 0) return ''

  const text =
    typeof tokensTxt === 'string' ? tokensTxt : new TextDecoder().decode(tokensTxt)
  const vocabSet = new Set<string>()
  const plainVocabSet = new Set<string>()
  let hasLowerAscii = false
  let hasUpperAscii = false

  for (const line of text.split(/\r?\n/)) {
    const piece = line.split(/\s+/)[0]
    if (!piece || piece.startsWith('<')) continue
    vocabSet.add(piece)
    if (!piece.startsWith('\u2581')) {
      plainVocabSet.add(piece)
    }
    if (!hasLowerAscii && /[a-z]/.test(piece)) hasLowerAscii = true
    if (!hasUpperAscii && /[A-Z]/.test(piece)) hasUpperAscii = true
  }

  if (plainVocabSet.size === 0) return ''
  const hasWordBoundary = vocabSet.has('\u2581')
  const uppercaseOnly = hasUpperAscii && !hasLowerAscii
  const encodedLines: string[] = []

  for (const term of terms) {
    let clean = term.replace(/[^A-Za-z0-9']/g, '')
    if (!clean) continue
    if (uppercaseOnly) {
      clean = clean.toUpperCase()
    }
    const pieces: string[] = hasWordBoundary ? ['\u2581'] : []
    let i = 0
    let ok = true

    while (i < clean.length) {
      let matched = ''
      let matchedLength = 0
      for (let end = Math.min(clean.length, i + 16); end > i; end--) {
        const sub = clean.slice(i, end)
        if (i === 0 && !hasWordBoundary && vocabSet.has('\u2581' + sub)) {
          matched = '\u2581' + sub
          matchedLength = sub.length
          break
        }
        if (plainVocabSet.has(sub)) {
          matched = sub
          matchedLength = sub.length
          break
        }
      }
      if (!matched) {
        ok = false
        break
      }
      pieces.push(matched)
      i += matchedLength
    }

    if (ok && pieces.length > (hasWordBoundary ? 1 : 0)) {
      encodedLines.push(pieces.join(' '))
    }
  }

  return encodedLines.length > 0 ? encodedLines.join('\n') + '\n' : ''
}

