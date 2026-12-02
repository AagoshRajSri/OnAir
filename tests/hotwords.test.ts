import { describe, expect, it } from 'vitest'
import {
  encodeHotwordsForTokensTxt,
  extractScriptHotwords
} from '../src/renderer/src/lib/hotwords'

describe('Script hotwords extractor & tokens.txt encoder', () => {
  it('strips Markdown syntax and extracts proper nouns, acronyms, and tech identifiers', () => {
    const script = [
      '## Deploying OnAir with Kubernetes',
      '',
      '- **AudioWorklet** captures WASAPI loopback at [48kHz](https://example.com/docs)',
      '- Uses `SherpaOnnx` and Cloudflare Workers with PostgreSQL.'
    ].join('\n')

    const hotwords = extractScriptHotwords(script)
    expect(hotwords).toContain('AudioWorklet')
    expect(hotwords).toContain('SherpaOnnx')
    expect(hotwords).toContain('WASAPI')
    expect(hotwords).toContain('OnAir')
    expect(hotwords).toContain('Kubernetes')
    expect(hotwords).toContain('Cloudflare')
    expect(hotwords).toContain('PostgreSQL')
    // Markdown syntax must never leak into terms
    expect(hotwords.some((w) => w.includes('#') || w.includes('*') || w.includes('['))).toBe(false)
  })

  it('deduplicates case-insensitively and enforces maxTerms cap', () => {
    const terms = Array.from({ length: 60 }, (_, i) => `CustomTerm${i} CustomTerm${i} customterm${i}`).join(' ')
    const hotwords = extractScriptHotwords(terms, 15)
    expect(hotwords).toHaveLength(15)
    expect(new Set(hotwords.map((t) => t.toLowerCase())).size).toBe(15)
  })

  it('encodes hotwords against SentencePiece tokens.txt keeping word-boundary underscore separate', () => {
    const tokensTxt = [
      '<blk> 0',
      '\u2581 13',
      '\u2581count 40',
      'O 50',
      'n 51',
      'A 52',
      'ir 53',
      'K 54',
      'ub 55',
      'er 56',
      'ne 57',
      'te 58',
      's 59'
    ].join('\n')

    const encoded = encodeHotwordsForTokensTxt(['OnAir', 'Kubernetes', '€€€'], tokensTxt)
    expect(encoded).toBe('\u2581 O n A ir\n\u2581 K ub er ne te s\n')
  })

  it('normalizes mixed-case terms to uppercase for uppercase-only Icefall BPE tokens.txt', () => {
    const tokensTxt = [
      '<blk> 0',
      '<sos/eos> 1',
      '<unk> 2',
      '\u2581THE 4',
      '\u2581ON 10',
      'O 11',
      'N 12',
      'A 13',
      'IR 14',
      '\u2581K 20',
      'UB 21',
      'ER 22',
      'NE 23',
      'TE 24',
      'S 25'
    ].join('\n')

    const encoded = encodeHotwordsForTokensTxt(['OnAir', 'Kubernetes'], tokensTxt)
    expect(encoded).toBe('\u2581ON A IR\n\u2581K UB ER NE TE S\n')
  })
})

