export interface NormalizedText {
  /** Compact lowercase NFKC string containing only letters & digits (no whitespace/punctuation/blanks) */
  compact: string;
  /** map[compactIdx] = exact UTF-16 code unit index in original raw text */
  map: number[];
  /** Human-readable NFKC whitespace-collapsed string */
  clean: string;
}

const KEEP_CHAR_RE = /[\p{L}\p{N}]/u;

/**
 * Normalize raw text using NFKC + lowercase while keeping an exact character-index
 * mapping from every character in `compact` back to its start offset in `raw`.
 */
export function normalizeWithMap(raw: string): NormalizedText {
  if (!raw) {
    return { compact: '', map: [], clean: '' };
  }

  let compact = '';
  const map: number[] = [];

  for (let i = 0; i < raw.length; i++) {
    const cp = raw.codePointAt(i);
    if (cp === undefined) continue;
    const step = cp > 0xffff ? 2 : 1;
    const slice = raw.slice(i, i + step);
    const nfkc = slice.normalize('NFKC').toLowerCase();

    for (let j = 0; j < nfkc.length; j++) {
      const ch = nfkc[j];
      if (KEEP_CHAR_RE.test(ch)) {
        compact += ch;
        map.push(i);
      }
    }

    if (step === 2) {
      i++;
    }
  }

  const clean = raw
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return { compact, map, clean };
}

/**
 * Map a compact substring range [cStart, cEnd) back to [rawStart, rawEnd) in the raw text.
 */
export function mapCompactRangeToRaw(
  raw: string,
  map: number[],
  cStart: number,
  cEnd: number
): { start: number; end: number } | null {
  if (map.length === 0 || cStart < 0 || cEnd <= cStart || cStart >= map.length) {
    return null;
  }
  const safeEndIdx = Math.min(cEnd - 1, map.length - 1);
  const start = map[cStart];
  let end = map[safeEndIdx] + 1;

  // Include low surrogate if the last matched code unit is a high surrogate
  if (end < raw.length) {
    const code = raw.charCodeAt(end - 1);
    const nextCode = raw.charCodeAt(end);
    if (code >= 0xd800 && code <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      end += 1;
    }
  }

  return { start, end };
}

const LEADING_PREFIX_PATTERNS: RegExp[] = [
  // Leading question type bracket e.g. 【单选题】 [多选] (判断) （填空题）
  /^\s*(?:【[^】]{1,12}】|\[[^\]]{1,12}\]|[（(]\s*(?:单选|多选|不定项|判断|填空|简答|论述|问答|名词解释|计算|案例)题?\s*[)）])\s*/,
  // Leading question number e.g. 第12题、 / 12. / 12、 / （12） / Q12:
  /^\s*(?:第\s*\d{1,5}\s*题\s*[.、:：．]?|Q\s*\d{1,5}\s*[.、:：．]?|\d{1,5}\s*[.、．)）:：]|[（(]\s*\d{1,5}\s*[)）]\s*[.、:：]?)\s*/i,
  // Trailing question type bracket immediately after number e.g. 12. 【单选题】
  /^\s*(?:【[^】]{1,12}】|\[[^\]]{1,12}\]|[（(]\s*(?:单选|多选|不定项|判断|填空|简答|论述|问答|名词解释|计算|案例)题?\s*[)）])\s*/
];

/**
 * Strip leading question numbers and type tags (e.g. "12. 【单选】") from user-selected query
 * so mismatched question numbering between an online test and local bank still matches cleanly.
 */
export function stripLeadingQuestionPrefix(query: string): string {
  let current = query.normalize('NFKC').trim();
  let changed = true;
  let guard = 0;

  while (changed && guard < 4) {
    changed = false;
    guard++;
    for (const re of LEADING_PREFIX_PATTERNS) {
      const next = current.replace(re, '');
      if (next !== current && normalizeWithMap(next).compact.length >= 2) {
        current = next;
        changed = true;
      }
    }
  }

  return current.trim();
}

const ASCII_TOKEN_RE = /[a-z0-9]{2,}/g;

/**
 * Extract unique 2-grams and contiguous ASCII alphanumeric tokens from normalized compact text.
 */
export function extractBigramsAndTokens(compact: string): string[] {
  if (!compact) return [];
  const seen = new Set<string>();

  if (compact.length === 1) {
    seen.add(compact);
    return [compact];
  }

  for (let i = 0; i <= compact.length - 2; i++) {
    seen.add(compact.slice(i, i + 2));
  }

  ASCII_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ASCII_TOKEN_RE.exec(compact)) !== null) {
    if (m[0].length >= 2) {
      seen.add(`w:${m[0]}`);
    }
  }

  return Array.from(seen);
}

/**
 * Split a raw query into clean content segments separated by blank placeholders or punctuation gaps
 * (e.g. "下列属于____的是" -> ["下列属于", "的是"]) for multi-segment anchor matching.
 */
export function splitQuerySegments(rawQuery: string): string[] {
  const cleaned = rawQuery
    .normalize('NFKC')
    .replace(/[_＿]{2,}/g, '\n')
    .replace(/[（(]\s*[)）]/g, '\n')
    .replace(/[\r\n]+/g, '\n');

  const rawParts = cleaned
    .split(/[\n\t,;，；。！？!?：:]+/)
    .map((p) => normalizeWithMap(p).compact)
    .filter((p) => p.length >= 2);

  return rawParts;
}
