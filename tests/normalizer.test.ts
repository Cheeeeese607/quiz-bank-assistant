import { describe, expect, it } from 'vitest';
import {
  extractBigramsAndTokens,
  mapCompactRangeToRaw,
  normalizeWithMap,
  splitQuerySegments,
  stripLeadingQuestionPrefix
} from '../src/core/normalizer.js';

describe('normalizer', () => {
  it('normalizes full-width/uppercase text and preserves exact character mapping', () => {
    const raw = '12. 【单选题】ＨＴＴＰ协议工作在（  ）层？';
    const res = normalizeWithMap(raw);

    expect(res.compact).toBe('12单选题http协议工作在层');
    expect(res.map.length).toBe(res.compact.length);

    const httpIdx = res.compact.indexOf('http');
    expect(httpIdx).toBeGreaterThan(-1);
    const mapped = mapCompactRangeToRaw(raw, res.map, httpIdx, httpIdx + 4);
    expect(mapped).not.toBeNull();
    expect(raw.slice(mapped!.start, mapped!.end)).toBe('ＨＴＴＰ');
  });

  it('handles NFKC multi-char ligature expansion accurately in map', () => {
    const raw = 'ﬁle 系统';
    const res = normalizeWithMap(raw);
    expect(res.compact).toBe('file系统');
    expect(res.map.length).toBe(res.compact.length);
    const mapped = mapCompactRangeToRaw(raw, res.map, 0, 4);
    expect(raw.slice(mapped!.start, mapped!.end)).toBe('ﬁle');
  });

  it('strips leading question prefixes and type tags cleanly', () => {
    expect(stripLeadingQuestionPrefix('15. 【单选题】我国的根本政治制度是')).toBe(
      '我国的根本政治制度是'
    );
    expect(stripLeadingQuestionPrefix('（102）[多选题] 下列属于可再生能源的有')).toBe(
      '下列属于可再生能源的有'
    );
    expect(stripLeadingQuestionPrefix('第8题：HTML5 语义标签')).toBe('HTML5 语义标签');
    // Does not strip if stripping leaves almost nothing
    expect(stripLeadingQuestionPrefix('12. A')).toBe('12. A');
  });

  it('extracts overlapping 2-grams and ASCII tokens', () => {
    const tokens = extractBigramsAndTokens('http协议');
    expect(tokens).toContain('ht');
    expect(tokens).toContain('协议');
    expect(tokens).toContain('w:http');
  });

  it('splits queries around blank placeholders for anchor matching', () => {
    const segs = splitQuerySegments('我国的____制度是（ ）的核心。');
    expect(segs).toEqual(['我国的', '制度是', '的核心']);
  });
});
