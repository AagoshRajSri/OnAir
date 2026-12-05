/**
 * voice-aligner.ts - Pure TypeScript monotonic sliding-window word aligner.
 *
 * Receives cumulative partial ASR token streams (where the trailing 1-2 words
 * may still revise before an `endpoint` event) and advances `anchorWordIndex`
 * through a teleprompter script monotonically using fuzzy word matching.
 *
 * Zero DOM, zero audio, zero network - 100% unit-testable with Vitest.
 */

// ═══════════════════════════════════════════════════════════════════════════════
// Number expansion (English, integers up to 999 999 999, decimals, ordinals)
// ═══════════════════════════════════════════════════════════════════════════════

const ONES = [
  '', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen',
  'seventeen', 'eighteen', 'nineteen'
]
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']

function expandIntInternal(n: number): string {
  if (n === 0) return 'zero'
  if (n < 20) return ONES[n]
  if (n < 100) {
    const t = TENS[Math.floor(n / 10)]
    const o = n % 10
    return o === 0 ? t : t + ' ' + ONES[o]
  }
  if (n < 1_000) {
    const h = Math.floor(n / 100)
    const rem = n % 100
    return ONES[h] + ' hundred' + (rem > 0 ? ' ' + expandIntInternal(rem) : '')
  }
  if (n < 1_000_000) {
    const k = Math.floor(n / 1_000)
    const rem = n % 1_000
    return expandIntInternal(k) + ' thousand' + (rem > 0 ? ' ' + expandIntInternal(rem) : '')
  }
  if (n < 1_000_000_000) {
    const m = Math.floor(n / 1_000_000)
    const rem = n % 1_000_000
    return expandIntInternal(m) + ' million' + (rem > 0 ? ' ' + expandIntInternal(rem) : '')
  }
  return String(n) // too large to expand
}

const ORDINAL_IRREGULAR_ENDINGS: Record<string, string> = {
  one: 'first',
  two: 'second',
  three: 'third',
  five: 'fifth',
  eight: 'eighth',
  nine: 'ninth',
  twelve: 'twelfth'
}

function cardinalToOrdinalPhrase(phrase: string): string {
  const parts = phrase.split(' ')
  const last = parts[parts.length - 1]
  if (!last) return phrase
  const irregular = ORDINAL_IRREGULAR_ENDINGS[last]
  if (irregular) {
    parts[parts.length - 1] = irregular
  } else if (last.endsWith('y')) {
    parts[parts.length - 1] = last.slice(0, -1) + 'ieth'
  } else {
    parts[parts.length - 1] = last + 'th'
  }
  return parts.join(' ')
}

/**
 * Expand a numeric string token to its English spoken form.
 * Handles integers (100 → "one hundred"), comma-grouped integers ("1,000"),
 * ordinals (1st → "first", 3rd → "third", 21st → "twenty first"),
 * and decimals (3.5 → "three point five").
 * Returns the original token unchanged if it cannot be expanded.
 */
export function expandNumber(token: string): string {
  // Ordinals: "1st", "2nd", "3rd", "4th", "1,000th", etc.
  const ordMatch = /^(\d{1,3}(?:,\d{3})+|\d+)(st|nd|rd|th)$/i.exec(token)
  if (ordMatch) {
    const n = Number(ordMatch[1].replace(/,/g, ''))
    if (n <= 999_999_999 && Number.isInteger(n)) {
      return cardinalToOrdinalPhrase(expandIntInternal(n))
    }
    return token
  }
  // 4-digit calendar years without commas: 1900–1999 ("nineteen ...") and 2010–2099 ("twenty ...")
  if (/^\d{4}$/.test(token)) {
    const y = Number(token)
    if (y === 1900) return 'nineteen hundred'
    if (y >= 1901 && y <= 1909) return 'nineteen oh ' + expandIntInternal(y % 100)
    if (y >= 1910 && y <= 1999) return 'nineteen ' + expandIntInternal(y % 100)
    if (y >= 2010 && y <= 2099) return 'twenty ' + expandIntInternal(y % 100)
  }
  // Plain or comma-grouped integers
  if (/^(?:\d{1,3}(?:,\d{3})+|\d+)$/.test(token)) {
    const n = Number(token.replace(/,/g, ''))
    if (!Number.isFinite(n) || n > 999_999_999 || !Number.isInteger(n)) return token
    return expandIntInternal(n)
  }
  // Decimals: "3.5" or "1,000.5" → "one thousand point five"
  const decMatch = /^(\d{1,3}(?:,\d{3})+|\d+)\.(\d+)$/.exec(token)
  if (decMatch) {
    const intVal = Number(decMatch[1].replace(/,/g, ''))
    const intStr = intVal <= 999_999_999 ? expandIntInternal(intVal) : decMatch[1]
    let fracStr = ''
    for (let i = 0; i < decMatch[2].length; i++) {
      if (i > 0) fracStr += ' '
      fracStr += expandIntInternal(Number(decMatch[2][i]))
    }
    return intStr + ' point ' + fracStr
  }
  return token
}

// ═══════════════════════════════════════════════════════════════════════════════
// Unit compound expansion  "50ms" → "fifty milliseconds", "16kHz" → "sixteen kilohertz"
// ═══════════════════════════════════════════════════════════════════════════════

const UNIT_EXPANSIONS: Record<string, [singular: string, plural: string]> = {
  '%': ['percent', 'percent'],
  ms: ['millisecond', 'milliseconds'],
  us: ['microsecond', 'microseconds'],
  ns: ['nanosecond', 'nanoseconds'],
  sec: ['second', 'seconds'],
  secs: ['seconds', 'seconds'],
  min: ['minute', 'minutes'],
  mins: ['minutes', 'minutes'],
  hr: ['hour', 'hours'],
  hrs: ['hours', 'hours'],
  hz: ['hertz', 'hertz'],
  khz: ['kilohertz', 'kilohertz'],
  mhz: ['megahertz', 'megahertz'],
  ghz: ['gigahertz', 'gigahertz'],
  kb: ['kilobyte', 'kilobytes'],
  mb: ['megabyte', 'megabytes'],
  gb: ['gigabyte', 'gigabytes'],
  tb: ['terabyte', 'terabytes'],
  px: ['pixel', 'pixels'],
  fps: ['frames per second', 'frames per second'],
  db: ['decibel', 'decibels'],
  km: ['kilometer', 'kilometers'],
  cm: ['centimeter', 'centimeters'],
  mm: ['millimeter', 'millimeters'],
  kg: ['kilogram', 'kilograms'],
  mg: ['milligram', 'milligrams'],
  x: ['x', 'x'],
  k: ['k', 'k']
}

function expandUnitCompound(token: string): string {
  const m = /^(\d+(?:\.\d+)?)(%|ms|us|ns|secs?|mins?|hrs?|[kmg]?hz|[kmgt]b|px|fps|db|[kcm]m|[km]g|x|k)$/i.exec(
    token
  )
  if (!m) return token
  const numPart = expandNumber(m[1])
  if (numPart === m[1]) return token
  const forms = UNIT_EXPANSIONS[m[2].toLowerCase()]
  if (!forms) return token
  const isSingular = Number(m[1]) === 1
  return `${numPart} ${isSingular ? forms[0] : forms[1]}`
}

// ═══════════════════════════════════════════════════════════════════════════════
// Contraction expansion  "don't" → "do not", "I'm" → "i am"
// ═══════════════════════════════════════════════════════════════════════════════

const CONTRACTIONS: Record<string, string> = {
  "i'm": 'i am',
  "i've": 'i have',
  "i'll": 'i will',
  "i'd": 'i would',
  "you're": 'you are',
  "you've": 'you have',
  "you'll": 'you will',
  "you'd": 'you would',
  "he's": 'he is',
  "she's": 'she is',
  "it's": 'it is',
  "that's": 'that is',
  "there's": 'there is',
  "here's": 'here is',
  "what's": 'what is',
  "who's": 'who is',
  "where's": 'where is',
  "when's": 'when is',
  "why's": 'why is',
  "how's": 'how is',
  "we're": 'we are',
  "we've": 'we have',
  "we'll": 'we will',
  "we'd": 'we would',
  "they're": 'they are',
  "they've": 'they have',
  "they'll": 'they will',
  "they'd": 'they would',
  "isn't": 'is not',
  "aren't": 'are not',
  "wasn't": 'was not',
  "weren't": 'were not',
  "haven't": 'have not',
  "hasn't": 'has not',
  "hadn't": 'had not',
  "won't": 'will not',
  "wouldn't": 'would not',
  "don't": 'do not',
  "doesn't": 'does not',
  "didn't": 'did not',
  "can't": 'can not',
  cannot: 'can not',
  "couldn't": 'could not',
  "shouldn't": 'should not',
  "mightn't": 'might not',
  "mustn't": 'must not',
  "let's": 'let us'
}

// ═══════════════════════════════════════════════════════════════════════════════
// Acronym expansion  "API" → "a p i"  (ALL-CAPS 2–5 letters in script only)
// Longer ALL-CAPS words (e.g. "OVERVIEW") and ASR hypotheses are left unchanged.
// ═══════════════════════════════════════════════════════════════════════════════

export function expandAcronym(token: string): string {
  if (token.length >= 2 && token.length <= 5 && /^[A-Z]{2,5}$/.test(token)) {
    return token.toLowerCase().split('').join(' ')
  }
  return token
}

// ═══════════════════════════════════════════════════════════════════════════════
// Token normalization
// ═══════════════════════════════════════════════════════════════════════════════

interface ScriptToken {
  text: string
  sourceWordIndex: number
}

interface TokenizeOptions {
  /** Expand 2-5 letter ALL-CAPS tokens into spaced letters. True for script, false for ASR output. */
  expandAcronyms?: boolean
}

const EDGE_NON_ALNUM_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu
const EDGE_NON_ALNUM_KEEP_PCT_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}%]+$/gu
const MD_INLINE_IMAGE_RE = /!\[[^\]]*\]\((?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"]*")?\)/g
const MD_INLINE_LINK_RE = /\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"]*")?)\)/g

function normalizeSingleSegment(segment: string, expandAcronyms: boolean): string {
  const pctCandidate = segment.replace(EDGE_NON_ALNUM_KEEP_PCT_RE, '')
  if (/^\d+(?:\.\d+)?%$/.test(pctCandidate)) {
    const pctExpanded = expandUnitCompound(pctCandidate)
    if (pctExpanded !== pctCandidate) return pctExpanded
  }

  const stripped = segment.replace(EDGE_NON_ALNUM_RE, '')
  if (!stripped) return ''

  const contraction = CONTRACTIONS[stripped.toLowerCase()]
  if (contraction) return contraction

  const numExpanded = expandNumber(stripped)
  if (numExpanded !== stripped) return numExpanded

  const unitExpanded = expandUnitCompound(stripped)
  if (unitExpanded !== stripped) return unitExpanded

  if (expandAcronyms) {
    const acroExpanded = expandAcronym(stripped)
    if (acroExpanded !== stripped) return acroExpanded.toLowerCase()
  }

  return stripped.toLowerCase()
}

/**
 * Normalize a single raw token to a space-separated string of lowercase words.
 * Normalizes curly apostrophes, expands percentages/units/numbers/contractions,
 * splits hyphen/slash/underscore compounds, and (optionally) expands 2–5 letter
 * ALL-CAPS acronyms. Returns '' if entirely non-alphanumeric (e.g. "##", "**", "-").
 */
export function normalizeToken(raw: string, opts: TokenizeOptions = {}): string {
  if (!raw) return ''
  const expandAcronyms = opts.expandAcronyms ?? true

  // Normalize curly apostrophes and modifier-letter apostrophe to straight apostrophe
  const straight = raw.replace(/[\u2018\u2019\u02BC]/g, "'")

  // Preserve trailing '%' only for numeric percentages like "50%" when not a compound range
  if (!/[-/_–\u2014\u2010\u2011\u2212]/.test(straight)) {
    return normalizeSingleSegment(straight, expandAcronyms)
  }

  const stripped = straight.replace(EDGE_NON_ALNUM_KEEP_PCT_RE, '')
  if (!stripped) return ''

  // Split interior hyphen, slash, underscore, en-dash, em-dash compounds onto same sourceWordIndex
  const parts = stripped.split(/[-/_–\u2014\u2010\u2011\u2212]+/)
  let out = ''
  for (let i = 0; i < parts.length; i++) {
    const norm = normalizeSingleSegment(parts[i], expandAcronyms)
    if (norm) {
      out = out ? out + ' ' + norm : norm
    }
  }
  return out
}

/**
 * Tokenize a full text string into normalized tokens paired with their 0-based
 * visible source word index (ignoring pure Markdown syntax / punctuation tokens
 * and Markdown `[label](url)` link targets).
 */
export function tokenizeTextWithSource(
  text: string,
  baseSourceIndex = 0,
  opts: TokenizeOptions = {}
): { tokens: ScriptToken[]; sourceWordCount: number } {
  if (!text) return { tokens: [], sourceWordCount: 0 }
  const visibleText = text
    .replace(MD_INLINE_IMAGE_RE, '')
    .replace(MD_INLINE_LINK_RE, '$1')
  const tokens: ScriptToken[] = []
  let sourceIdx = 0

  for (const raw of visibleText.split(/\s+/)) {
    if (!raw) continue
    const normalized = normalizeToken(raw, opts)
    if (!normalized) continue
    const currentSourceIdx = baseSourceIndex + sourceIdx
    let emitted = 0
    for (const sub of normalized.split(/\s+/)) {
      if (sub) {
        tokens.push({ text: sub, sourceWordIndex: currentSourceIdx })
        emitted++
      }
    }
    if (emitted > 0) {
      sourceIdx++
    }
  }

  return { tokens, sourceWordCount: sourceIdx }
}

/**
 * Tokenize a full text string into an array of expanded lowercase word-tokens.
 * A single raw token may expand to multiple words (e.g. "100" → ["one", "hundred"]).
 */
export function tokenizeText(text: string, opts: TokenizeOptions = {}): string[] {
  return tokenizeTextWithSource(text, 0, opts).tokens.map((t) => t.text)
}

// ═══════════════════════════════════════════════════════════════════════════════
// Fuzzy matching: Levenshtein + consonant-skeleton phonetic similarity
// ═══════════════════════════════════════════════════════════════════════════════

let levScratch = new Uint16Array(64)

/** Standard Levenshtein edit distance (single-row rolling scratch buffer). */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  const bLen = b.length
  if (levScratch.length <= bLen) {
    levScratch = new Uint16Array(Math.max(64, bLen + 1))
  }
  const row = levScratch
  for (let j = 0; j <= bLen; j++) {
    row[j] = j
  }
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]
    row[0] = i
    const chA = a.charCodeAt(i - 1)
    for (let j = 1; j <= bLen; j++) {
      const temp = row[j]
      row[j] = chA === b.charCodeAt(j - 1) ? prev : 1 + Math.min(row[j], row[j - 1], prev)
      prev = temp
    }
  }
  return row[bLen]
}

/**
 * Consonant skeleton: strip interior vowels to capture phonetic shape.
 * "reading" → "rdng", "world" → "wrld"
 */
function consonantSkeleton(word: string): string {
  if (word.length <= 2) return word
  return word[0] + word.slice(1).replace(/[aeiou]/g, '')
}

/**
 * Combined fuzzy similarity score in [0, 1].
 * 1.0 = identical  |  0.0 = totally dissimilar
 * Weights: 70% normalized Levenshtein + 30% consonant-skeleton distance.
 */
export function fuzzyScore(spoken: string, script: string): number {
  if (!spoken || !script) return 0
  if (spoken === script) return 1

  const maxLen = Math.max(spoken.length, script.length)
  const levScore = 1 - levenshtein(spoken, script) / maxLen

  const spokenSkel = consonantSkeleton(spoken)
  const scriptSkel = consonantSkeleton(script)
  const skelMax = Math.max(spokenSkel.length, scriptSkel.length)
  const skelScore = skelMax > 0 ? 1 - levenshtein(spokenSkel, scriptSkel) / skelMax : 0

  return levScore * 0.7 + skelScore * 0.3
}

/** Minimum fuzzy score to count a spoken word as matching a script word. */
export const FUZZY_MATCH_THRESHOLD = 0.72
/** Similarity required for immediate 1-token partial advancement on [anchor+1, anchor+3]. */
const IMMEDIATE_TAIL_SIMILARITY = 0.85

const WPS_WINDOW_MS = 6000
const MIN_WPS = 1.2
const MAX_WPS = 4.5
const COAST_CAP_MS = 450

interface InterpolationResult {
  targetWordIndex: number
  coasting: boolean
  wps: number | null
}

// ═══════════════════════════════════════════════════════════════════════════════
// Sliding-window best-match search
// ═══════════════════════════════════════════════════════════════════════════════

interface BestMatch {
  scriptIndex: number
  score: number
}

function findWindowMatch(
  spokenToken: string,
  scriptTokens: readonly ScriptToken[],
  tokenAnchorIndex: number,
  lookahead: number
): BestMatch | null {
  if (tokenAnchorIndex >= scriptTokens.length) return null
  const start = Math.max(0, tokenAnchorIndex)
  const end = Math.min(scriptTokens.length - 1, tokenAnchorIndex + lookahead)
  const spokenLen = spokenToken.length

  let bestScore = FUZZY_MATCH_THRESHOLD - 0.001 // just below threshold = no match
  let bestIdx = -1

  for (let i = start; i <= end; i++) {
    const cand = scriptTokens[i].text
    const maxLen = Math.max(spokenLen, cand.length)
    // Length bound: 0.7 * (1 - |la-lb|/maxLen) + 0.3 < 0.72 whenever |la-lb| > 0.4 * maxLen
    if (maxLen > 0 && Math.abs(spokenLen - cand.length) > maxLen * 0.4) {
      continue
    }
    const s = fuzzyScore(spokenToken, cand)
    if (s > bestScore) {
      bestScore = s
      bestIdx = i
    }
  }

  return bestIdx >= 0 ? { scriptIndex: bestIdx, score: bestScore } : null
}

// ═══════════════════════════════════════════════════════════════════════════════
// VoiceAligner
// ═══════════════════════════════════════════════════════════════════════════════

const MISS_RESYNC_THRESHOLD = 5
const WIDE_LOOKAHEAD_WORDS = 80

interface VoiceAlignerConfig {
  /**
   * Words ahead of anchor to search.
   * Larger = more tolerant of fast reading; too large may cause wild jumps.
   * Default: 16.
   */
  lookaheadWords?: number
  /**
   * Expanded lookahead used temporarily after `missResyncThreshold` consecutive misses
   * to recover after skipping a sentence or paragraph. Default: 80.
   */
  wideLookaheadWords?: number
  /**
   * Consecutive missed spoken words before enabling wide-window recovery. Default: 5.
   */
  missResyncThreshold?: number
  /**
   * Words behind anchor to allow catch-up after a pause.
   * Default: 2.
   */
  lookbehindWords?: number
  /**
   * Acoustic mode determines multi-hit confirmation requirements.
   * 'earphones': 1 hit to advance (clean signal).
   * 'speakers':  2 hits to advance (guard against speaker bleed).
   * 'auto':      1 hit when loopback is silent, 2 hits when loopback is active.
   */
  acousticMode?: 'auto' | 'earphones' | 'speakers'
  /**
   * Initial live loopback playback state used by `'auto'` mode. Default: false.
   */
  loopbackActive?: boolean
  /**
   * Override the minimum number of consecutive window hits required before
   * advancing anchorWordIndex. Defaults: 1 for earphones/silent auto, 2 for speakers/active loopback.
   */
  minHitsToAdvance?: number
  /**
   * Maximum inter-chunk speaking-rate coast duration in milliseconds.
   * WASM tiers default to 450 ms; 560 ms Studio cadence uses 650 ms.
   */
  coastCapMs?: number
  /**
   * Number of tail tokens in a cumulative partial that may still revise before
   * the endpoint event. Immediate next words (+1..+3, >=0.85) advance smoothly;
   * larger jumps (+4..+lookahead) require >= 2 hits.
   * Default: 2.
   */
  tailUnstableTokens?: number
}

/**
 * Monotonic sliding-window word aligner for voice-synced teleprompter scrolling.
 *
 * Usage:
 * ```ts
 * const aligner = new VoiceAligner({ acousticMode: 'auto' })
 * aligner.setScript(scriptText)                      // new session / tab switch
 * aligner.processPartial('hello world')              // cumulative partial from ASR
 * aligner.processPartial('hello world how')          // grows; last 2 words may revise
 * aligner.processEndpoint('hello world how are you') // utterance finalized
 * aligner.appendScript(extraChunk)                   // live LLM streaming: extend script
 * const idx = aligner.getAnchorWordIndex()           // → drive PD scroller target Y
 * ```
 */
export class VoiceAligner {
  // Script state
  private scriptTokens: ScriptToken[] = []
  private sourceWordCount = 0
  private tokenAnchorIndex = 0
  private anchorWordIndex = 0

  // Config
  private readonly lookahead: number
  private readonly wideLookahead: number
  private readonly missResyncThreshold: number
  private acousticMode: 'auto' | 'earphones' | 'speakers'
  private loopbackActive: boolean
  private minHitsOverride: number | undefined
  private minHits: number
  private readonly tailUnstable: number
  private readonly coastCapMs: number

  // Per-utterance state, reset by processEndpoint(), NOT by appendScript()/setScript()
  private prevPartialTokens: string[] = []
  private processedCommittedCount = 0
  private pendingHitCount = 0
  private lastMatchedScriptIndex = -1
  private candidateJumpScriptIndex = -1
  private candidateJumpHitCount = 0
  private candidateJumpWide = false
  private consecutiveMisses = 0
  private consumedUtteranceTokens = new Map<number, string>() // tracks tokens consumed across an entire utterance so graduation/endpoint/revisions never double-evaluate
  private missEvaluatedTokens = new Map<number, string>() // prevents graduating tail misses from double-counting consecutiveMisses or double-decaying active streaks

  // Speaking-rate (WPS) & inter-chunk interpolation state
  private advanceHistory: Array<{ timeMs: number; sourceWordIndex: number }> = []
  private lastConfirmedAdvanceMs: number | null = null
  private coastedOffsetWords = 0
  private estimatedWps: number | null = null

  constructor(config: VoiceAlignerConfig = {}) {
    this.lookahead = config.lookaheadWords ?? 16
    this.wideLookahead = config.wideLookaheadWords ?? WIDE_LOOKAHEAD_WORDS
    this.missResyncThreshold = config.missResyncThreshold ?? MISS_RESYNC_THRESHOLD
    this.acousticMode = config.acousticMode ?? 'auto'
    this.loopbackActive = config.loopbackActive ?? false
    this.minHitsOverride = config.minHitsToAdvance
    this.minHits = this._computeMinHits()
    this.tailUnstable = config.tailUnstableTokens ?? 2
    this.coastCapMs = config.coastCapMs ?? COAST_CAP_MS
  }

  private _computeMinHits(): number {
    if (this.minHitsOverride !== undefined) return this.minHitsOverride
    if (this.acousticMode === 'earphones') return 1
    if (this.acousticMode === 'speakers') return 2
    return this.loopbackActive ? 2 : 1
  }

  // ── Script management ────────────────────────────────────────────────────────

  /**
   * Replace the entire script.
   * Resets anchorWordIndex to 0 and clears utterance state.
   * Call when a new session/tab is loaded.
   */
  setScript(text: string): void {
    const parsed = tokenizeTextWithSource(text, 0)
    this.scriptTokens = parsed.tokens
    this.sourceWordCount = parsed.sourceWordCount
    this.tokenAnchorIndex = 0
    this.anchorWordIndex = 0
    this.consecutiveMisses = 0
    this.advanceHistory = []
    this.lastConfirmedAdvanceMs = null
    this.coastedOffsetWords = 0
    this.estimatedWps = null
    this._resetUtteranceState()
  }

  /**
   * Extend the script with additional text (live LLM streaming append).
   * Preserves anchorWordIndex, does NOT reset position.
   */
  appendScript(additionalText: string): void {
    const parsed = tokenizeTextWithSource(additionalText, this.sourceWordCount)
    for (const tok of parsed.tokens) {
      this.scriptTokens.push(tok)
    }
    this.sourceWordCount += parsed.sourceWordCount
  }

  // ── Acoustic mode & loopback state ───────────────────────────────────────────

  setAcousticMode(
    mode: 'auto' | 'earphones' | 'speakers',
    minHitsOverride?: number
  ): void {
    this.acousticMode = mode
    this.minHitsOverride = minHitsOverride
    this.minHits = this._computeMinHits()
  }

  setLoopbackActive(active: boolean): void {
    if (this.loopbackActive === active) return
    this.loopbackActive = active
    this.minHits = this._computeMinHits()
  }

  // ── ASR event handlers ───────────────────────────────────────────────────────

  /**
   * Handle a cumulative partial utterance from the streaming ASR engine.
   *
   * `partial` is the FULL accumulated text of the current utterance so far.
   * Committed tokens up to `(len - tailUnstable)` are processed once; new/revised
   * tail tokens advance immediately on `[anchor+1, anchor+3]` when similarity >= 0.85
   * (and `minHits === 1`), while larger forward jumps (+4..+lookahead) still require >= 2 hits.
   */
  processPartial(partial: string, nowMs = Date.now()): void {
    const newTokens = tokenizeText(partial, { expandAcronyms: false })
    if (newTokens.length === 0) {
      this.prevPartialTokens = []
      this.processedCommittedCount = 0
      this.consumedUtteranceTokens.clear()
      this.missEvaluatedTokens.clear()
      return
    }

    // Detect modified_beam_search prefix shrink/revision before processedCommittedCount
    this._rewindCommittedOnPrefixChange(newTokens)

    // Safe committed prefix: everything except the last `tailUnstable` tokens
    const safeCommittedEnd = Math.max(0, newTokens.length - this.tailUnstable)
    if (this.processedCommittedCount > safeCommittedEnd) {
      this.processedCommittedCount = safeCommittedEnd
    }

    // Process tokens that newly became committed since last call (monotonic slice)
    if (safeCommittedEnd > this.processedCommittedCount) {
      const newlyCommitted = newTokens.slice(this.processedCommittedCount, safeCommittedEnd)
      this._matchTokens(newlyCommitted, false, nowMs, this.processedCommittedCount)
      this.processedCommittedCount = safeCommittedEnd
    }

    // Speculatively process only new/revised tail tokens so repeated partials do not double-count
    if (safeCommittedEnd < newTokens.length) {
      let firstChangedIdx = safeCommittedEnd
      while (
        firstChangedIdx < newTokens.length &&
        firstChangedIdx < this.prevPartialTokens.length &&
        newTokens[firstChangedIdx] === this.prevPartialTokens[firstChangedIdx]
      ) {
        firstChangedIdx++
      }
      if (firstChangedIdx < newTokens.length) {
        const tail = newTokens.slice(firstChangedIdx)
        this._matchTokens(tail, true, nowMs, firstChangedIdx)
      }
    }

    this.prevPartialTokens = newTokens
  }

  /**
   * Handle an ASR endpoint event (utterance fully finalized).
   *
   * Processes any remaining unmatched tokens from this utterance as fully committed,
   * then resets utterance state WITHOUT resetting anchorWordIndex.
   *
   * @param finalText If provided, overrides prevPartialTokens for final processing.
   */
  processEndpoint(finalText?: string, nowMs = Date.now()): void {
    const tokens = finalText
      ? tokenizeText(finalText, { expandAcronyms: false })
      : this.prevPartialTokens.slice()

    if (finalText) {
      this._rewindCommittedOnPrefixChange(tokens)
    }

    if (tokens.length > this.processedCommittedCount) {
      const remaining = tokens.slice(this.processedCommittedCount)
      this._matchTokens(remaining, false, nowMs, this.processedCommittedCount)
    }

    this._resetUtteranceState()
  }

  /**
   * Re-anchor the aligner to a specific visible word index (e.g. after manual scroll).
   * Clamps to valid script bounds and resets per-utterance state.
   */
  reanchor(wordIndex: number): void {
    const maxSourceIdx = Math.max(0, this.sourceWordCount - 1)
    const clamped = Math.max(0, Math.min(maxSourceIdx, Math.round(wordIndex)))
    this.anchorWordIndex = clamped

    // Lower-bound binary search over monotonic sourceWordIndex
    let lo = 0
    let hi = this.scriptTokens.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (this.scriptTokens[mid].sourceWordIndex < clamped) {
        lo = mid + 1
      } else {
        hi = mid
      }
    }
    this.tokenAnchorIndex = Math.min(lo, Math.max(0, this.scriptTokens.length - 1))
    this.consecutiveMisses = 0
    this.advanceHistory = []
    this.lastConfirmedAdvanceMs = null
    this.coastedOffsetWords = 0
    this._resetUtteranceState()
  }

  /**
   * Step inter-chunk speaking-rate coasting between confirmed ASR hits.
   * Advances at most 1 word at the rolling 6s WPS (clamped to [1.2, 4.5] WPS)
   * ONLY while `vadSpeaking && crosstalkGateOpen` and within `450 ms` of the
   * last confirmed ASR advance. Halts immediately otherwise and never moves backward.
   */
  stepInterpolation(
    vadSpeaking: boolean,
    crosstalkGateOpen: boolean,
    nowMs = Date.now()
  ): InterpolationResult {
    if (this.anchorWordIndex >= this.sourceWordCount) {
      return {
        targetWordIndex: this.sourceWordCount,
        coasting: false,
        wps: this.estimatedWps
      }
    }
    const maxIdx = Math.max(0, this.sourceWordCount - 1)

    if (
      !vadSpeaking ||
      !crosstalkGateOpen ||
      this.lastConfirmedAdvanceMs === null ||
      this.estimatedWps === null
    ) {
      return {
        targetWordIndex: Math.min(maxIdx, this.anchorWordIndex + this.coastedOffsetWords),
        coasting: false,
        wps: this.estimatedWps
      }
    }

    const elapsedMs = Math.max(0, nowMs - this.lastConfirmedAdvanceMs)
    if (elapsedMs > this.coastCapMs) {
      return {
        targetWordIndex: Math.min(maxIdx, this.anchorWordIndex + this.coastedOffsetWords),
        coasting: false,
        wps: this.estimatedWps
      }
    }

    const candidateOffset = Math.min(1, (elapsedMs / 1000) * this.estimatedWps)
    if (candidateOffset > this.coastedOffsetWords) {
      this.coastedOffsetWords = candidateOffset
    }

    return {
      targetWordIndex: Math.min(maxIdx, this.anchorWordIndex + this.coastedOffsetWords),
      coasting: true,
      wps: this.estimatedWps
    }
  }

  getEstimatedWps(): number | null {
    return this.estimatedWps
  }

  // ── Accessors ────────────────────────────────────────────────────────────────

  /** Current anchor word index (0-based) in visible DOM source words. */
  getAnchorWordIndex(): number {
    return this.anchorWordIndex
  }

  /**
   * Fraction [0, 1] of progress through the script.
   * Multiply by scrollHeight to get a proportional targetScrollTop estimate.
   */
  getAnchorFraction(): number {
    if (this.sourceWordCount <= 1) return 0
    return Math.min(1, this.anchorWordIndex / (this.sourceWordCount - 1))
  }

  /** Number of visible source words in the current script. */
  getScriptWordCount(): number {
    return this.sourceWordCount
  }

  // ── Private helpers ───────────────────────────────────────────────────────────

  private _resetUtteranceState(): void {
    this.prevPartialTokens = []
    this.processedCommittedCount = 0
    this.pendingHitCount = 0
    this.lastMatchedScriptIndex = -1
    this.candidateJumpScriptIndex = -1
    this.candidateJumpHitCount = 0
    this.candidateJumpWide = false
    this.consumedUtteranceTokens.clear()
    this.missEvaluatedTokens.clear()
  }

  private _rewindCommittedOnPrefixChange(tokens: readonly string[]): void {
    const sharedLen = Math.min(tokens.length, this.prevPartialTokens.length)
    let divergeIdx = 0
    while (divergeIdx < sharedLen && tokens[divergeIdx] === this.prevPartialTokens[divergeIdx]) {
      divergeIdx++
    }
    if (divergeIdx < this.processedCommittedCount) {
      for (const key of this.consumedUtteranceTokens.keys()) {
        if (key >= divergeIdx) {
          this.consumedUtteranceTokens.delete(key)
        }
      }
      for (const key of this.missEvaluatedTokens.keys()) {
        if (key >= divergeIdx) {
          this.missEvaluatedTokens.delete(key)
        }
      }
      this.processedCommittedCount = divergeIdx
    }
  }

  private _recordConfirmedAdvance(sourceWordIndex: number, nowMs: number): void {
    this.coastedOffsetWords = 0
    this.lastConfirmedAdvanceMs = nowMs
    this.advanceHistory.push({ timeMs: nowMs, sourceWordIndex })

    const cutoff = nowMs - WPS_WINDOW_MS
    while (this.advanceHistory.length > 2 && this.advanceHistory[0].timeMs < cutoff) {
      this.advanceHistory.shift()
    }

    if (this.advanceHistory.length >= 2) {
      const first = this.advanceHistory[0]
      const last = this.advanceHistory[this.advanceHistory.length - 1]
      const dtSec = (last.timeMs - first.timeMs) / 1000
      const dWords = last.sourceWordIndex - first.sourceWordIndex
      if (dtSec >= 0.1 && dWords > 0) {
        this.estimatedWps = Math.max(MIN_WPS, Math.min(MAX_WPS, dWords / dtSec))
      }
    }
  }

  /**
   * Feed a sequence of normalized tokens into the sliding-window matcher.
   *
   * @param tokens   Normalized tokens to match against scriptTokens.
   * @param isTail   Whether these are unstable tail tokens.
   */
  private _matchTokens(
    tokens: string[],
    isTail: boolean,
    nowMs: number,
    utteranceStartIdx = -1
  ): void {
    for (let idx = 0; idx < tokens.length; idx++) {
      const token = tokens[idx]
      const uttIdx = utteranceStartIdx >= 0 ? utteranceStartIdx + idx : -1

      // Skip re-evaluation (for both tail revisions and committed/endpoint graduation)
      // if this exact utterance slot + token string already matched earlier in the utterance.
      if (uttIdx >= 0 && this.consumedUtteranceTokens.get(uttIdx) === token) {
        continue
      }

      let match = findWindowMatch(
        token,
        this.scriptTokens,
        this.tokenAnchorIndex,
        this.lookahead
      )
      let isWideMatch = false
      let alreadyMissed = false

      if (!match) {
        alreadyMissed =
          uttIdx >= 0 && this.missEvaluatedTokens.get(uttIdx) === token
        if (!alreadyMissed) {
          if (uttIdx >= 0) {
            this.missEvaluatedTokens.set(uttIdx, token)
          }
          this.consecutiveMisses++
        }
        if (this.consecutiveMisses >= this.missResyncThreshold) {
          match = findWindowMatch(
            token,
            this.scriptTokens,
            this.tokenAnchorIndex,
            this.wideLookahead
          )
          isWideMatch = match !== null
        }
      }

      if (!match) {
        // Skip duplicate decay when an already-evaluated tail miss graduates/re-evaluates.
        if (alreadyMissed) {
          continue
        }
        // No match in window (filler word, cough, or bleed artifact).
        // Gently decay pending count so isolated mismatches don't stall advancement.
        if (this.pendingHitCount > 0) {
          this.pendingHitCount = Math.max(0, this.pendingHitCount - 1)
          if (this.pendingHitCount === 0) {
            this.lastMatchedScriptIndex = -1
          }
        }
        if (this.candidateJumpHitCount > 0) {
          this.candidateJumpHitCount = Math.max(0, this.candidateJumpHitCount - 1)
          if (this.candidateJumpHitCount === 0) {
            this.candidateJumpScriptIndex = -1
            this.candidateJumpWide = false
          }
        }
        continue
      }

      const matchIdx = match.scriptIndex

      // Ignore matches strictly behind current tokenAnchorIndex (e.g., backfill committed after tail advance)
      if (matchIdx < this.tokenAnchorIndex) {
        continue
      }

      // Determine whether this hit continues the active primary streak, or belongs to a separate candidate jump.
      // A single stray forward hit never clobbers an active confirmation streak.
      let effectiveMatchIdx = matchIdx
      let effectiveWide = isWideMatch

      const continuesPrimary =
        this.lastMatchedScriptIndex < 0 ||
        this.pendingHitCount === 0 ||
        (matchIdx >= this.lastMatchedScriptIndex &&
          matchIdx <= this.lastMatchedScriptIndex + 3)

      if (continuesPrimary) {
        this.pendingHitCount++
        this.lastMatchedScriptIndex = matchIdx
        this.candidateJumpScriptIndex = -1
        this.candidateJumpHitCount = 0
        this.candidateJumpWide = false
      } else {
        const continuesCandidate =
          this.candidateJumpScriptIndex >= 0 &&
          matchIdx >= this.candidateJumpScriptIndex &&
          matchIdx <= this.candidateJumpScriptIndex + 3

        if (continuesCandidate) {
          this.candidateJumpHitCount++
          this.candidateJumpScriptIndex = matchIdx
          this.candidateJumpWide = this.candidateJumpWide || isWideMatch
        } else {
          this.candidateJumpScriptIndex = matchIdx
          this.candidateJumpHitCount = 1
          this.candidateJumpWide = isWideMatch
        }

        if (this.candidateJumpHitCount >= 2) {
          this.lastMatchedScriptIndex = this.candidateJumpScriptIndex
          this.pendingHitCount = this.candidateJumpHitCount
          effectiveMatchIdx = this.candidateJumpScriptIndex
          effectiveWide = this.candidateJumpWide
          this.candidateJumpScriptIndex = -1
          this.candidateJumpHitCount = 0
          this.candidateJumpWide = false
        } else {
          if (uttIdx >= 0) {
            this.consumedUtteranceTokens.set(uttIdx, token)
          }
          continue
        }
      }

      // Record this utterance token as consumed so graduation/endpoint cannot double-evaluate it.
      if (uttIdx >= 0) {
        this.consumedUtteranceTokens.set(uttIdx, token)
      }

      const isNearAnchor =
        effectiveMatchIdx >= this.tokenAnchorIndex &&
        effectiveMatchIdx <= this.tokenAnchorIndex + 2
      const isImmediateTailNext =
        this.minHits === 1 && isNearAnchor && match.score >= IMMEDIATE_TAIL_SIMILARITY

      // Wide-window recovery (> lookahead) requires 2 hits in clean mode or 3 hits with loopback/speakers.
      // Normal jumps (> anchor+2) require >= 2 hits; immediate [anchor, anchor+2] uses minHits / tail rule.
      const requiredHits =
        effectiveWide || effectiveMatchIdx > this.tokenAnchorIndex + this.lookahead
          ? this.minHits >= 2
            ? 3
            : 2
          : !isNearAnchor
            ? Math.max(this.minHits, 2)
            : isTail
              ? isImmediateTailNext
                ? 1
                : Math.max(this.minHits, 2)
              : this.minHits

      if (this.pendingHitCount >= requiredHits) {
        const nextTokenAnchor = Math.min(effectiveMatchIdx + 1, this.scriptTokens.length)
        if (nextTokenAnchor > this.tokenAnchorIndex) {
          this.tokenAnchorIndex = nextTokenAnchor
        }

        const nextSourceAnchor =
          effectiveMatchIdx + 1 < this.scriptTokens.length
            ? this.scriptTokens[effectiveMatchIdx + 1].sourceWordIndex
            : this.sourceWordCount
        if (nextSourceAnchor > this.anchorWordIndex) {
          this.anchorWordIndex = nextSourceAnchor
          this._recordConfirmedAdvance(nextSourceAnchor, nowMs)
        }

        this.pendingHitCount = 0
        this.consecutiveMisses = 0
        this.candidateJumpScriptIndex = -1
        this.candidateJumpHitCount = 0
        this.candidateJumpWide = false
      }
    }
  }
}

type VoiceScriptUpdatePlan =
  | { type: 'noop'; nextPrevText: string }
  | { type: 'set'; scriptText: string; nextPrevText: string }
  | { type: 'append'; additionalText: string; nextPrevText: string }

/**
 * Decide how VoiceSync should apply a script text update while preserving
 * monotonic word indices across live LLM streaming chunks (including chunk 1)
 * and stream completion.
 */
export function computeVoiceScriptUpdate(
  prevText: string,
  nextText: string,
  isStreaming: boolean
): VoiceScriptUpdatePlan {
  if (nextText === prevText) {
    return { type: 'noop', nextPrevText: prevText }
  }
  if (isStreaming && nextText.startsWith(prevText)) {
    let safeEnd = nextText.length
    if (safeEnd > 0 && !/\s/.test(nextText[safeEnd - 1])) {
      let i = safeEnd - 1
      while (i >= prevText.length && !/\s/.test(nextText[i])) {
        i--
      }
      safeEnd = i >= prevText.length ? i + 1 : prevText.length
    }
    if (safeEnd <= prevText.length) {
      return { type: 'noop', nextPrevText: prevText }
    }
    const delta = nextText.slice(prevText.length, safeEnd)
    const committed = nextText.slice(0, safeEnd)
    return prevText.length === 0
      ? { type: 'set', scriptText: delta, nextPrevText: committed }
      : { type: 'append', additionalText: delta, nextPrevText: committed }
  }
  if (!isStreaming && prevText.length > 0 && nextText.startsWith(prevText)) {
    return {
      type: 'append',
      additionalText: nextText.slice(prevText.length),
      nextPrevText: nextText
    }
  }
  return { type: 'set', scriptText: nextText, nextPrevText: nextText }
}

