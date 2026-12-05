import { describe, it, expect } from 'vitest'
import {
  expandNumber,
  expandAcronym,
  normalizeToken,
  tokenizeText,
  tokenizeTextWithSource,
  computeVoiceScriptUpdate,
  levenshtein,
  fuzzyScore,
  FUZZY_MATCH_THRESHOLD,
  VoiceAligner
} from '../src/renderer/src/lib/voice-aligner'
import { buildWordOffsets } from '../src/renderer/src/lib/word-y-mapper'
import { CrosstalkGate } from '../src/renderer/src/lib/crosstalk-gate'

describe('expandNumber', () => {
  it('expands 0, single digits, teens, and tens', () => {
    expect(expandNumber('0')).toBe('zero')
    expect(expandNumber('7')).toBe('seven')
    expect(expandNumber('13')).toBe('thirteen')
    expect(expandNumber('42')).toBe('forty two')
  })

  it('expands hundreds, thousands, and millions', () => {
    expect(expandNumber('100')).toBe('one hundred')
    expect(expandNumber('256')).toBe('two hundred fifty six')
    expect(expandNumber('1200')).toBe('one thousand two hundred')
    expect(expandNumber('2000000')).toBe('two million')
  })

  it('expands ordinals and comma-grouped integers', () => {
    expect(expandNumber('1st')).toBe('first')
    expect(expandNumber('2nd')).toBe('second')
    expect(expandNumber('3rd')).toBe('third')
    expect(expandNumber('10th')).toBe('tenth')
    expect(expandNumber('21st')).toBe('twenty first')
    expect(expandNumber('1,000')).toBe('one thousand')
  })

  it('expands decimals', () => {
    expect(expandNumber('3.5')).toBe('three point five')
    expect(expandNumber('12.04')).toBe('twelve point zero four')
  })

  it('returns too-large numbers (>999M) and non-numeric tokens unchanged', () => {
    expect(expandNumber('1000000000')).toBe('1000000000')
    expect(expandNumber('hello')).toBe('hello')
  })
})

describe('expandAcronym', () => {
  it('expands 2+ char ALL-CAPS tokens', () => {
    expect(expandAcronym('API')).toBe('a p i')
    expect(expandAcronym('UI')).toBe('u i')
    expect(expandAcronym('NASA')).toBe('n a s a')
  })

  it('leaves single char, mixed-case, and lowercase unchanged', () => {
    expect(expandAcronym('I')).toBe('I')
    expect(expandAcronym('Api')).toBe('Api')
    expect(expandAcronym('api')).toBe('api')
  })
})

describe('normalizeToken & tokenizeText', () => {
  it('strips punctuation, lowercases, and expands numbers/acronyms', () => {
    expect(normalizeToken('Hello,')).toBe('hello')
    expect(normalizeToken('"API!"')).toBe('a p i')
    expect(normalizeToken('100.')).toBe('one hundred')
    expect(normalizeToken('...')).toBe('')
    expect(normalizeToken('')).toBe('')
  })

  it('tokenizes text into expanded lowercase words', () => {
    expect(tokenizeText('Call the 100 API endpoints!')).toEqual([
      'call',
      'the',
      'one',
      'hundred',
      'a',
      'p',
      'i',
      'endpoints'
    ])
    expect(tokenizeText('')).toEqual([])
    expect(tokenizeText('   \t\n  ')).toEqual([])
  })
})

describe('levenshtein & fuzzyScore', () => {
  it('computes edit distance accurately', () => {
    expect(levenshtein('cat', 'cat')).toBe(0)
    expect(levenshtein('', 'abc')).toBe(3)
    expect(levenshtein('abc', '')).toBe(3)
    expect(levenshtein('kitten', 'sitting')).toBe(3)
  })

  it('scores identical, similar, and dissimilar words', () => {
    expect(fuzzyScore('world', 'world')).toBe(1)
    expect(fuzzyScore('', 'world')).toBe(0)
    expect(fuzzyScore('world', '')).toBe(0)
    expect(fuzzyScore('reading', 'readin')).toBeGreaterThan(FUZZY_MATCH_THRESHOLD)
    expect(fuzzyScore('banana', 'quantum')).toBeLessThan(FUZZY_MATCH_THRESHOLD)
  })
})

describe('VoiceAligner', () => {
  it('setScript resets anchorWordIndex to 0 and tokenizes script', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones' })
    aligner.setScript('alpha beta gamma delta')
    expect(aligner.getScriptWordCount()).toBe(4)
    expect(aligner.getAnchorWordIndex()).toBe(0)

    aligner.processEndpoint('alpha beta')
    expect(aligner.getAnchorWordIndex()).toBeGreaterThan(0)

    aligner.setScript('one two three')
    expect(aligner.getScriptWordCount()).toBe(3)
    expect(aligner.getAnchorWordIndex()).toBe(0)
  })

  it('appendScript preserves anchorWordIndex and makes new words matchable', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones' })
    aligner.setScript('one two three')
    aligner.processEndpoint('one two')
    const anchorBefore = aligner.getAnchorWordIndex()
    expect(anchorBefore).toBe(2)

    aligner.appendScript('four five six')
    expect(aligner.getScriptWordCount()).toBe(6)
    expect(aligner.getAnchorWordIndex()).toBe(anchorBefore)

    aligner.processEndpoint('three four five')
    expect(aligner.getAnchorWordIndex()).toBe(5)
  })

  it('handles cumulative partials with tailUnstable=2 and endpoint finalization', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones', tailUnstableTokens: 2 })
    aligner.setScript('hello world how are you today')

    // Immediate next word ("hello", matchIdx === tokenAnchorIndex) advances cleanly on 1 high-confidence hit
    aligner.processPartial('hello')
    expect(aligner.getAnchorWordIndex()).toBe(1)

    // Now "hello" is committed and "world how" advances forward cleanly
    aligner.processPartial('hello world how')
    expect(aligner.getAnchorWordIndex()).toBeGreaterThanOrEqual(2)

    // Endpoint finalizes remaining tokens without resetting anchorWordIndex
    aligner.processEndpoint('hello world how are you')
    expect(aligner.getAnchorWordIndex()).toBe(5)
  })

  it('enforces multi-hit confirmation in speakers mode vs 1-hit in earphones mode', () => {
    const script = 'alpha beta gamma delta epsilon zeta'

    const earphones = new VoiceAligner({ acousticMode: 'earphones' })
    earphones.setScript(script)
    earphones.processEndpoint('alpha')
    expect(earphones.getAnchorWordIndex()).toBe(1)

    const speakers = new VoiceAligner({ acousticMode: 'speakers' })
    speakers.setScript(script)
    // Single isolated word in speakers mode is not enough to advance
    speakers.processEndpoint('alpha')
    expect(speakers.getAnchorWordIndex()).toBe(0)
    // Two consecutive hits in one utterance advance
    speakers.processEndpoint('alpha beta')
    expect(speakers.getAnchorWordIndex()).toBe(2)
  })

  it('advances monotonically and never moves backward', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones' })
    aligner.setScript('one two three four five six seven eight')
    aligner.processEndpoint('one two three four five')
    const peak = aligner.getAnchorWordIndex()
    expect(peak).toBe(5)

    // Speaking earlier words inside lookbehind does not move anchor backward
    aligner.processEndpoint('three four')
    expect(aligner.getAnchorWordIndex()).toBe(peak)
  })

  it('ignores tokens outside lookahead window and off-script ad-libbing', () => {
    const aligner = new VoiceAligner({
      acousticMode: 'earphones',
      lookaheadWords: 4
    })
    aligner.setScript('w0 w1 w2 w3 w4 w5 w6 w7 w8 w9 target')

    // "target" is at index 10, outside lookaheadWords=4 from anchor 0
    aligner.processEndpoint('target')
    expect(aligner.getAnchorWordIndex()).toBe(0)

    // Off-script filler words do not advance anchor
    aligner.processEndpoint('um uh basically you know')
    expect(aligner.getAnchorWordIndex()).toBe(0)
  })

  it('processEndpoint without finalText uses prevPartialTokens', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones', tailUnstableTokens: 2 })
    aligner.setScript('first second third fourth')
    aligner.processPartial('first second third')
    aligner.processEndpoint()
    expect(aligner.getAnchorWordIndex()).toBe(3)
  })

  it('setAcousticMode updates confirmation threshold dynamically', () => {
    const aligner = new VoiceAligner({ acousticMode: 'speakers' })
    aligner.setScript('alpha beta gamma delta')
    aligner.processEndpoint('alpha')
    expect(aligner.getAnchorWordIndex()).toBe(0)

    aligner.setAcousticMode('earphones')
    aligner.processEndpoint('beta')
    expect(aligner.getAnchorWordIndex()).toBe(2)
  })

  it('getAnchorFraction returns 0 at start, proportional in middle, and 1 at end', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones' })
    expect(aligner.getAnchorFraction()).toBe(0)

    aligner.setScript('a b c d e')
    expect(aligner.getAnchorFraction()).toBe(0)

    aligner.processEndpoint('a b')
    expect(aligner.getAnchorFraction()).toBeCloseTo(2 / 4, 5)

    aligner.processEndpoint('c d e')
    expect(aligner.getAnchorFraction()).toBe(1)
  })

  it('treats empty processPartial as a safe no-op', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones' })
    aligner.setScript('hello world')
    aligner.processPartial('')
    expect(aligner.getAnchorWordIndex()).toBe(0)
  })

  it('tracks visible sourceWordIndex without drift across Markdown, numbers, and acronyms', () => {
    const aligner = new VoiceAligner({ acousticMode: 'auto' })
    // Visible words: 0:Heading, 1:bold, 2:100, 3:API, 4:2026, 5:done
    aligner.setScript('## Heading\n\n- **bold** 100 API 2026 done')
    expect(aligner.getScriptWordCount()).toBe(6)

    aligner.processEndpoint('heading')
    expect(aligner.getAnchorWordIndex()).toBe(1) // "bold"

    aligner.processEndpoint('bold')
    expect(aligner.getAnchorWordIndex()).toBe(2) // "100"

    // Saying first token "one" of "100" keeps anchor on visible word 2 ("100")
    aligner.processEndpoint('one')
    expect(aligner.getAnchorWordIndex()).toBe(2)

    // Saying "hundred" finishes "100" and advances to visible word 3 ("API")
    aligner.processEndpoint('hundred')
    expect(aligner.getAnchorWordIndex()).toBe(3)

    // Saying "a p i" advances cleanly to visible word 4 ("2026")
    aligner.processEndpoint('a p i')
    expect(aligner.getAnchorWordIndex()).toBe(4)

    // Saying "two thousand twenty six" advances to visible word 5 ("done")
    aligner.processEndpoint('two thousand twenty six')
    expect(aligner.getAnchorWordIndex()).toBe(5)
  })

  it('advances smoothly 1-word-at-a-time on immediate partial (+1..+3, >=0.85) while blocking distant jumps (+4..+lookahead)', () => {
    const aligner = new VoiceAligner({ acousticMode: 'auto', tailUnstableTokens: 2, lookaheadWords: 16 })
    aligner.setScript('zero one two three four five six seven eight nine')

    aligner.processEndpoint('zero')
    expect(aligner.getAnchorWordIndex()).toBe(1)

    // Immediate next word (+1 = "two") in a live trailing partial advances without waiting 2-3 words
    aligner.processPartial('two')
    expect(aligner.getAnchorWordIndex()).toBe(3)

    // Distant 1-token jump (+4 = "seven") on a trailing partial must NOT advance without 2nd confirmation hit
    aligner.processPartial('two seven')
    expect(aligner.getAnchorWordIndex()).toBe(3)

    // Confirming consecutive hit ("eight") advances forward
    aligner.processPartial('two seven eight')
    expect(aligner.getAnchorWordIndex()).toBe(9)
  })

  it('auto mode uses 1-hit when loopback is silent and tightens to 2-hit when loopback is active', () => {
    const aligner = new VoiceAligner({ acousticMode: 'auto', loopbackActive: false })
    aligner.setScript('alpha beta gamma delta epsilon')

    // Silent loopback -> 1 hit advances immediately
    aligner.processEndpoint('alpha')
    expect(aligner.getAnchorWordIndex()).toBe(1)

    // Loopback active -> tightens to 2 hits
    aligner.setLoopbackActive(true)
    aligner.processEndpoint('beta')
    expect(aligner.getAnchorWordIndex()).toBe(1)
    aligner.processEndpoint('beta gamma')
    expect(aligner.getAnchorWordIndex()).toBe(3)

    // Loopback silent again -> returns to 1-hit responsiveness
    aligner.setLoopbackActive(false)
    aligner.processEndpoint('delta')
    expect(aligner.getAnchorWordIndex()).toBe(4)
  })

  it('tracks rolling 6s WPS clamped to [1.2, 4.5] and interpolates cleanly between ASR hits', () => {
    const aligner = new VoiceAligner({ acousticMode: 'auto', loopbackActive: false })
    aligner.setScript('w0 w1 w2 w3 w4 w5 w6 w7 w8 w9 w10')

    // Seed steady ~2.0 WPS across 1000 ms (w0 -> anchor 1 at t=1000, w1 w2 -> anchor 3 at t=2000)
    aligner.processEndpoint('w0', 1000)
    aligner.processEndpoint('w1 w2', 2000)
    expect(aligner.getAnchorWordIndex()).toBe(3)
    expect(aligner.getEstimatedWps()).toBeCloseTo(2.0, 2)

    // Active speech (vadSpeaking && gateOpen) at +200ms -> coasts +0.4 words
    const coast1 = aligner.stepInterpolation(true, true, 2200)
    expect(coast1.coasting).toBe(true)
    expect(coast1.targetWordIndex).toBeCloseTo(3.4, 2)

    // Silence halts coasting immediately without moving backward
    const silent = aligner.stepInterpolation(false, true, 2300)
    expect(silent.coasting).toBe(false)
    expect(silent.targetWordIndex).toBeCloseTo(3.4, 2)

    // Gate block halts coasting immediately
    const gated = aligner.stepInterpolation(true, false, 2350)
    expect(gated.coasting).toBe(false)
    expect(gated.targetWordIndex).toBeCloseTo(3.4, 2)

    // Speaking off-script past 450 ms cap halts immediately (max 1 word coast, zero runaway drift)
    const expired = aligner.stepInterpolation(true, true, 2451)
    expect(expired.coasting).toBe(false)
    expect(expired.targetWordIndex).toBeLessThanOrEqual(4.0)

    const longOffScript = aligner.stepInterpolation(true, true, 12000)
    expect(longOffScript.coasting).toBe(false)
    expect(longOffScript.targetWordIndex).toBeLessThanOrEqual(4.0)
  })

  it('advances exact next spoken word (tokenAnchorIndex + 0) without 1-word lag and avoids double-counting tail->committed tokens', () => {
    // 1) Exact next word in earphones/auto-quiet advances on 1 hit
    const cleanAligner = new VoiceAligner({ acousticMode: 'earphones', tailUnstableTokens: 2 })
    cleanAligner.setScript('alpha beta gamma delta')
    cleanAligner.processPartial('alpha')
    expect(cleanAligner.getAnchorWordIndex()).toBe(1)
    cleanAligner.processPartial('alpha beta')
    expect(cleanAligner.getAnchorWordIndex()).toBe(2)

    // 2) Speakers mode (minHits=2): single word graduating from tail to committed must NOT count as 2 hits
    const speakers = new VoiceAligner({ acousticMode: 'speakers', tailUnstableTokens: 1 })
    speakers.setScript('alpha bravo charlie delta echo')
    speakers.processPartial('alpha') // 1 tail hit at idx 0
    expect(speakers.getAnchorWordIndex()).toBe(0)
    speakers.processPartial('alpha unmatchedxyz') // 'alpha' graduates to committed, still only 1 hit total
    expect(speakers.getAnchorWordIndex()).toBe(0)
    speakers.processPartial('alpha unmatchedxyz bravo charlie') // 2 fresh matching hits -> advances past charlie
    expect(speakers.getAnchorWordIndex()).toBe(3)
  })

  it('matches spoken ordinals and comma-grouped integers against script tokens', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones' })
    aligner.setScript('take 1st place with 1,000 points on the 3rd try')
    aligner.processEndpoint('take first place with one thousand points on the third try')
    expect(aligner.getAnchorWordIndex()).toBe(10)
  })

  it('P0 #1: matches ALL-CAPS ASR transcripts and 6+ char ALL-CAPS headings without shattering words', () => {
    expect(expandAcronym('API')).toBe('a p i')
    expect(expandAcronym('HTTPS')).toBe('h t t p s')
    expect(expandAcronym('OVERVIEW')).toBe('OVERVIEW')

    const aligner = new VoiceAligner({ acousticMode: 'earphones' })
    aligner.setScript('## OVERVIEW\nWelcome to the OnAir teleprompter')
    aligner.processEndpoint('OVERVIEW WELCOME TO THE ONAIR TELEPROMPTER')
    expect(aligner.getAnchorWordIndex()).toBe(6)
  })

  it('P0 #2: preserves read-trail across live stream finish and holds back chunk-1 incomplete trailing words', () => {
    // Word-only chunk 1 with no whitespace is held back completely
    expect(computeVoiceScriptUpdate('', 'Hel', true)).toEqual({
      type: 'noop',
      nextPrevText: ''
    })
    // Chunk 1 with trailing partial word holds back the incomplete word
    const p1 = computeVoiceScriptUpdate('', 'Hello wor', true)
    expect(p1).toEqual({
      type: 'set',
      scriptText: 'Hello ',
      nextPrevText: 'Hello '
    })
    // Chunk 2 completes "world " without splitting it
    const p2 = computeVoiceScriptUpdate(p1.nextPrevText, 'Hello world tai', true)
    expect(p2).toEqual({
      type: 'append',
      additionalText: 'world ',
      nextPrevText: 'Hello world '
    })
    // Stream finishes (isStreaming -> false): appends final word instead of resetting
    const p3 = computeVoiceScriptUpdate(p2.nextPrevText, 'Hello world tail', false)
    expect(p3).toEqual({
      type: 'append',
      additionalText: 'tail',
      nextPrevText: 'Hello world tail'
    })

    const aligner = new VoiceAligner({ acousticMode: 'earphones' })
    aligner.setScript('Hello ')
    aligner.processEndpoint('hello')
    expect(aligner.getAnchorWordIndex()).toBe(1)
    aligner.appendScript('world ')
    aligner.appendScript('tail')
    expect(aligner.getAnchorWordIndex()).toBe(1)
    expect(aligner.getScriptWordCount()).toBe(3)
    aligner.processEndpoint('world tail')
    expect(aligner.getAnchorWordIndex()).toBe(3)
  })

  it('P0 #3: advances anchorWordIndex to sourceWordCount when the final script token completes', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones' })
    aligner.setScript('first second final')
    aligner.processEndpoint('first second final', 1000)
    expect(aligner.getAnchorWordIndex()).toBe(3)
    expect(aligner.getAnchorFraction()).toBe(1)
    expect(aligner.stepInterpolation(true, true, 1200).targetWordIndex).toBe(3)
    // Subsequent stray words must not cause errors or wrap backwards
    aligner.processEndpoint('extra words after end', 1500)
    expect(aligner.getAnchorWordIndex()).toBe(3)
  })

  it('P0 #4: does not use lookbehind behind tokenAnchorIndex', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones', lookbehindWords: 4 })
    aligner.setScript('alpha beta gamma alpha delta')
    aligner.processEndpoint('alpha beta')
    expect(aligner.getAnchorWordIndex()).toBe(2) // at "gamma"
    // Speaking "beta" again must not stall or look behind anchor
    aligner.processEndpoint('beta gamma')
    expect(aligner.getAnchorWordIndex()).toBe(3)
  })

  it('P0 #5: requires >=2 confirmation hits for jumps beyond anchor+2 even on committed tokens', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones', lookaheadWords: 16 })
    aligner.setScript('one two three four five six the seven eight')
    // Single committed match on stopword "the" at idx 6 (> anchor + 2) must NOT teleport
    aligner.processEndpoint('the')
    expect(aligner.getAnchorWordIndex()).toBe(0)
    // Confirming two consecutive words at the jumped position ("the seven") succeeds
    aligner.processEndpoint('the seven')
    expect(aligner.getAnchorWordIndex()).toBe(8)
  })

  it('P0 #6: keeps consumed utterance indices across entire utterance so tail advances cannot double-count on graduation', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones', tailUnstableTokens: 2 })
    aligner.setScript('echo alpha echo alpha omega')
    // Tail match advances past word 0 ("echo") and word 1 ("alpha")
    aligner.processPartial('echo alpha')
    expect(aligner.getAnchorWordIndex()).toBe(2)
    // Graduation to committed with extra unrelated tail must NOT re-evaluate consumed indices 0..1
    aligner.processPartial('echo alpha ummm zzz')
    expect(aligner.getAnchorWordIndex()).toBe(2)
    aligner.processEndpoint('echo alpha ummm zzz')
    expect(aligner.getAnchorWordIndex()).toBe(2)
  })

  it('P1 tokenization: normalizes curly apostrophes, inline Markdown links, compounds, years, units, contractions, and keeps DOM parity', () => {
    expect(normalizeToken('Don’t')).toBe('do not')
    expect(normalizeToken('I’m')).toBe('i am')
    expect(normalizeToken('1999')).toBe('nineteen ninety nine')
    expect(normalizeToken('2026')).toBe('twenty twenty six')
    expect(normalizeToken('50ms')).toBe('fifty milliseconds')
    expect(normalizeToken('16kHz')).toBe('sixteen kilohertz')
    expect(normalizeToken('10x')).toBe('ten x')
    expect(normalizeToken('50%')).toBe('fifty percent')

    const compounds = tokenizeTextWithSource('voice-sync real/time snake_case')
    expect(compounds.sourceWordCount).toBe(3)
    expect(compounds.tokens).toEqual([
      { text: 'voice', sourceWordIndex: 0 },
      { text: 'sync', sourceWordIndex: 0 },
      { text: 'real', sourceWordIndex: 1 },
      { text: 'time', sourceWordIndex: 1 },
      { text: 'snake', sourceWordIndex: 2 },
      { text: 'case', sourceWordIndex: 2 }
    ])

    const mdScript =
      '## OVERVIEW\n\nI’m testing **voice-sync** ![fig 1](https://example.com/fig.png) in [OpenAI Docs](https://platform.openai.com/docs_(v1)) for 50ms latency by 2026.'
    const parsed = tokenizeTextWithSource(mdScript)
    const offsets = buildWordOffsets(mdScript)
    expect(parsed.sourceWordCount).toBe(offsets.length)

    const aligner = new VoiceAligner({ acousticMode: 'earphones' })
    aligner.setScript(mdScript)
    aligner.processEndpoint(
      'overview i am testing voice sync in openai docs for fifty milliseconds latency by twenty twenty six'
    )
    expect(aligner.getAnchorWordIndex()).toBe(parsed.sourceWordCount)
  })

  it('does not double-match an unchanged trailing tail token when an earlier tail token revises', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones', tailUnstableTokens: 2 })
    aligner.setScript('one dog sat sat finish')

    // Initial partial matches 'one' (committed) and 'sat' (idx 2 -> advances anchor to 3)
    aligner.processPartial('one qqq sat')
    expect(aligner.getAnchorWordIndex()).toBe(3)

    // Earlier tail word 'qqq' revises to 'dog', re-sending unchanged tail word 'sat' at slot 2
    aligner.processPartial('one dog sat')
    expect(aligner.getAnchorWordIndex()).toBe(3)
  })

  it('wide-window self-recovery locks back on after 5 misses (2 hits clean, 3 hits with active loopback)', () => {
    const words = Array.from({ length: 60 }, (_, i) => `seg${i}end${(i * 137) % 1000}`)
    const script = words.join(' ')

    // Earphones: 5 misses then 2 consecutive hits at +35 within the utterance/partial stream
    const clean = new VoiceAligner({ acousticMode: 'earphones', lookaheadWords: 16 })
    clean.setScript(script)
    clean.processPartial(`skipa skipb skipc skipd skipe ${words[35]}`)
    expect(clean.getAnchorWordIndex()).toBe(0) // only 1 wide hit so far
    clean.processEndpoint(`skipa skipb skipc skipd skipe ${words[35]} ${words[36]}`)
    expect(clean.getAnchorWordIndex()).toBe(37)

    // Speakers / active loopback: requires 3 consecutive wide hits
    const noisy = new VoiceAligner({ acousticMode: 'auto', loopbackActive: true, lookaheadWords: 16 })
    noisy.setScript(script)
    noisy.processPartial(`skipa skipb skipc skipd skipe ${words[35]} ${words[36]}`)
    expect(noisy.getAnchorWordIndex()).toBe(0) // 2 wide hits insufficient with loopback
    noisy.processEndpoint(`skipa skipb skipc skipd skipe ${words[35]} ${words[36]} ${words[37]}`)
    expect(noisy.getAnchorWordIndex()).toBe(38)
  })

  it('protects an active confirmation streak from a single stray hit and resets streak on endpoint', () => {
    const aligner = new VoiceAligner({ acousticMode: 'speakers' })
    aligner.setScript('w0 w1 w2 w3 w4 w5 stray w7 w8')

    // Hit 1 at idx 0
    aligner.processPartial('w0')
    expect(aligner.getAnchorWordIndex()).toBe(0)
    // Single stray hit at index 6 must NOT clobber the active streak at idx 0
    aligner.processPartial('w0 stray')
    expect(aligner.getAnchorWordIndex()).toBe(0)
    // Hit 2 at idx 1 completes the original streak cleanly
    aligner.processEndpoint('w0 stray w1')
    expect(aligner.getAnchorWordIndex()).toBe(2)

    // Utterance ended above, streak state cleared so single hit in next utterance won't advance speakers mode
    aligner.processEndpoint('w2')
    expect(aligner.getAnchorWordIndex()).toBe(2)
  })

  it('handles shrinking or revised modified_beam_search prefixes without skipping trailing words', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones', tailUnstableTokens: 2 })
    aligner.setScript('alpha bravo charlie delta echo foxtrot')

    // Initial beam output commits ['alpha', 'bravo', 'wrong'] (len 5)
    aligner.processPartial('alpha bravo wrong guess1 guess2')
    expect(aligner.getAnchorWordIndex()).toBe(2) // stops at 'charlie'

    // Beam hypothesis shrinks and revises earlier token -> endpoint finalizes cleanly without skipping
    aligner.processPartial('alpha bravo charlie')
    aligner.processEndpoint('alpha bravo charlie delta')
    expect(aligner.getAnchorWordIndex()).toBe(4)
  })
})

describe('CrosstalkGate', () => {
  it('gates below VAD floor regardless of mode', () => {
    const gate = new CrosstalkGate({ acousticMode: 'earphones', vadFloor: 0.01 })
    gate.updateMicRms(0.005)
    expect(gate.isOpen()).toBe(false)
    expect(gate.isGated()).toBe(true)
  })

  it('opens in earphones mode whenever VAD floor passes', () => {
    const gate = new CrosstalkGate({ acousticMode: 'earphones', vadFloor: 0.004, micAlpha: 1 })
    gate.updateMicRms(0.02)
    gate.updateLoopbackRms(0.5)
    expect(gate.isOpen()).toBe(true)
  })

  it('gates speaker bleed in speakers mode and opens when user dominates', () => {
    const gate = new CrosstalkGate({
      acousticMode: 'speakers',
      vadFloor: 0.004,
      bleedRatio: 1.35,
      micAlpha: 1,
      loopbackAlpha: 1
    })
    gate.updateLoopbackRms(0.1)
    gate.updateMicRms(0.1) // ratio 1.0 < 1.35
    expect(gate.isOpen()).toBe(false)

    gate.updateMicRms(0.2) // ratio 2.0 >= 1.35
    expect(gate.isOpen()).toBe(true)
  })

  it('switches behavior dynamically in auto mode based on loopback activity', () => {
    const gate = new CrosstalkGate({
      acousticMode: 'auto',
      vadFloor: 0.004,
      loopbackActiveThreshold: 0.012,
      bleedRatio: 1.35,
      micAlpha: 1,
      loopbackAlpha: 1
    })

    // Quiet loopback -> behaves like earphones
    gate.updateLoopbackRms(0.002)
    gate.updateMicRms(0.01)
    expect(gate.isOpen()).toBe(true)

    // Loud loopback -> enforces bleedRatio
    gate.updateLoopbackRms(0.05)
    gate.updateMicRms(0.04) // ratio 0.8 < 1.35
    expect(gate.isOpen()).toBe(false)

    gate.reset()
    expect(gate.getSmoothedMicRms()).toBe(0)
    expect(gate.getSmoothedLoopbackRms()).toBe(0)
  })

  it('uses faster attack vs slower release EMA and hysteresis thresholds to stop chattering', () => {
    const gate = new CrosstalkGate({
      acousticMode: 'earphones',
      vadFloor: 0.01,
      vadCloseFloor: 0.006,
      micAttackAlpha: 0.4,
      micReleaseAlpha: 0.1
    })

    // Fast attack opens within 2 frames at 0.02 (0 -> 0.008 -> 0.0128 >= 0.01)
    gate.updateMicRms(0.02)
    expect(gate.isOpen()).toBe(false)
    gate.updateMicRms(0.02)
    expect(gate.isOpen()).toBe(true)

    // Hysteresis keeps open while smoothed mic remains >= 0.006 even below 0.01 open floor
    gate.updateMicRms(0.005)
    expect(gate.getSmoothedMicRms()).toBeGreaterThan(0.006)
    expect(gate.getSmoothedMicRms()).toBeLessThan(0.013)
    expect(gate.isOpen()).toBe(true)

    // Repeated low frames drop below closeFloor (0.006) -> closes
    for (let i = 0; i < 20; i++) gate.updateMicRms(0.001)
    expect(gate.isOpen()).toBe(false)

    // Once closed, hovering inside deadband [0.006, 0.01) stays closed
    for (let i = 0; i < 15; i++) gate.updateMicRms(0.008)
    expect(gate.isOpen()).toBe(false)
  })
})

describe('Hardening regressions (ReDoS, normalization & binary-search reanchor)', () => {
  it('handles comma decimals, hyphenated percentages, and Unicode hyphens without backtracking', () => {
    expect(expandNumber('1,000.5')).toBe('one thousand point five')
    expect(normalizeToken('50%-75%')).toBe('fifty percent seventy five percent')
    expect(normalizeToken('state\u2010of\u2011the\u2010art')).toBe('state of the art')

    // Unclosed nested Markdown link must complete in well under 50 ms (no catastrophic ReDoS)
    const adversarial = `[label](https://example.com/${'segment/'.repeat(60)}(nested`
    const t0 = performance.now()
    const toks = tokenizeTextWithSource(adversarial)
    const plan = computeVoiceScriptUpdate('', adversarial + ' tail', true)
    expect(performance.now() - t0).toBeLessThan(50)
    expect(toks.tokens.length).toBeGreaterThan(0)
    expect(plan.type).toBe('set')
  })

  it('binary-search reanchor locates the exact token offset cleanly', () => {
    const aligner = new VoiceAligner({ acousticMode: 'earphones' })
    const script = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ')
    aligner.setScript(script)
    aligner.reanchor(157)
    expect(aligner.getAnchorWordIndex()).toBe(157)
    aligner.processPartial('word157 word158')
    expect(aligner.getAnchorWordIndex()).toBe(159)
  })

  it('respects configurable coastCapMs for 560 ms Studio encoder cadence vs 450 ms default', () => {
    const wasmAligner = new VoiceAligner({ acousticMode: 'earphones' })
    wasmAligner.setScript('alpha beta gamma delta epsilon zeta')
    wasmAligner.processPartial('alpha', 1000)
    wasmAligner.processPartial('alpha beta', 1400)
    expect(wasmAligner.stepInterpolation(true, true, 1980).coasting).toBe(false)

    const studioAligner = new VoiceAligner({ acousticMode: 'earphones', coastCapMs: 650 })
    studioAligner.setScript('alpha beta gamma delta epsilon zeta')
    studioAligner.processPartial('alpha', 1000)
    studioAligner.processPartial('alpha beta', 1400)
    const stepAt580 = studioAligner.stepInterpolation(true, true, 1980)
    expect(stepAt580.coasting).toBe(true)
    expect(stepAt580.targetWordIndex).toBeGreaterThan(2)
    expect(studioAligner.stepInterpolation(true, true, 2100).coasting).toBe(false)
  })
})

