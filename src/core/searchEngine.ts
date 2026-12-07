import type {
  HighlightSpan,
  IndexStats,
  QuestionChunk,
  SearchMatch,
  SearchResponse
} from '../types/index.js';
import {
  extractBigramsAndTokens,
  mapCompactRangeToRaw,
  normalizeWithMap,
  splitQuerySegments,
  stripLeadingQuestionPrefix
} from './normalizer.js';

interface IndexedEntry {
  chunk: QuestionChunk;
  compact: string;
  map: number[];
  stemCompact: string;
  bigrams: string[];
  bigramSet: Set<string>;
}

export interface SearchOptions {
  maxResults?: number;
  minScore?: number;
  docIds?: string[];
}

const DIRECT_SCAN_THRESHOLD = 350;
const MAX_CANDIDATES = 80;

function mergeHighlights(spans: HighlightSpan[]): HighlightSpan[] {
  if (spans.length <= 1) return spans;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const merged: HighlightSpan[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr.start <= prev.end + 2) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

/**
 * Compute length of longest common contiguous substring between `a` (query) and `b` (chunk),
 * plus its start index in `b`. Uses rolling single-row DP in O(|a| * |b|) fast loop.
 */
function longestCommonSubstring(a: string, b: string): { length: number; bStart: number } {
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) return { length: 0, bStart: -1 };

  // Safety cap for exceptionally huge queries
  const maxQ = Math.min(m, 160);
  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  let bestLen = 0;
  let bestEndInB = -1;

  for (let i = 1; i <= maxQ; i++) {
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      if (ca === b.charCodeAt(j - 1)) {
        const val = prev[j - 1] + 1;
        curr[j] = val;
        if (val > bestLen) {
          bestLen = val;
          bestEndInB = j;
        }
      } else {
        curr[j] = 0;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }

  return {
    length: bestLen,
    bStart: bestLen > 0 ? bestEndInB - bestLen : -1
  };
}

/**
 * Locate dense matching highlight spans inside `entry` when there is no single exact substring match.
 */
function locateFuzzyHighlights(
  entry: IndexedEntry,
  qCompact: string,
  segments: string[],
  lcsResult: { length: number; bStart: number }
): HighlightSpan[] {
  const spans: HighlightSpan[] = [];

  // 1) Collect exact hits for each query segment >= 2 chars
  for (const seg of segments) {
    if (seg.length < 2) continue;
    const idx = entry.compact.indexOf(seg);
    if (idx >= 0) {
      const mapped = mapCompactRangeToRaw(entry.chunk.rawText, entry.map, idx, idx + seg.length);
      if (mapped) spans.push(mapped);
    }
  }

  // 2) Add LCS span if meaningful
  if (lcsResult.length >= 2 && lcsResult.bStart >= 0) {
    const mapped = mapCompactRangeToRaw(
      entry.chunk.rawText,
      entry.map,
      lcsResult.bStart,
      lcsResult.bStart + lcsResult.length
    );
    if (mapped) spans.push(mapped);
  }

  // 3) Fallback: sliding window over 2-gram hits if no span collected yet
  if (spans.length === 0 && qCompact.length >= 2) {
    const qBigrams = new Set<string>();
    for (let i = 0; i <= qCompact.length - 2; i++) {
      qBigrams.add(qCompact.slice(i, i + 2));
    }
    const hitIndices: number[] = [];
    for (let i = 0; i <= entry.compact.length - 2; i++) {
      if (qBigrams.has(entry.compact.slice(i, i + 2))) {
        hitIndices.push(i);
      }
    }
    if (hitIndices.length > 0) {
      // Find densest window of size max(qCompact.length + 10, 20)
      const winSize = Math.max(qCompact.length + 12, 24);
      let bestStart = hitIndices[0];
      let bestEnd = hitIndices[0] + 2;
      let bestCount = 1;
      let left = 0;
      for (let right = 0; right < hitIndices.length; right++) {
        while (hitIndices[right] - hitIndices[left] > winSize) {
          left++;
        }
        const count = right - left + 1;
        if (count > bestCount) {
          bestCount = count;
          bestStart = hitIndices[left];
          bestEnd = hitIndices[right] + 2;
        }
      }
      const mapped = mapCompactRangeToRaw(entry.chunk.rawText, entry.map, bestStart, bestEnd);
      if (mapped) spans.push(mapped);
    }
  }

  return mergeHighlights(spans);
}

/**
 * High-speed two-stage search engine:
 * Stage 1: IDF-weighted inverted bigram + ASCII token posting index for sub-millisecond candidate filtering.
 * Stage 2: Exact compact substring, multi-segment anchor coverage, LCSstr & bigram recall reranking.
 */
export class SearchEngine {
  private entries: IndexedEntry[] = [];
  private postings = new Map<string, number[]>();
  private docIds = new Set<string>();

  public clear(): void {
    this.entries = [];
    this.postings.clear();
    this.docIds.clear();
  }

  public loadChunks(chunks: QuestionChunk[]): void {
    this.clear();
    if (chunks.length === 0) return;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      this.docIds.add(chunk.docId);

      const { compact, map } = normalizeWithMap(chunk.rawText);
      const stemCompact = normalizeWithMap(chunk.stem).compact;
      const bigrams = extractBigramsAndTokens(compact);
      const bigramSet = new Set(bigrams);

      const entryIdx = this.entries.length;
      this.entries.push({
        chunk,
        compact,
        map,
        stemCompact,
        bigrams,
        bigramSet
      });

      for (const key of bigrams) {
        let list = this.postings.get(key);
        if (!list) {
          list = [];
          this.postings.set(key, list);
        }
        list.push(entryIdx);
      }
    }
  }

  public addDocChunks(docId: string, chunks: QuestionChunk[]): void {
    const retained = this.entries
      .map((e) => e.chunk)
      .filter((c) => c.docId !== docId);
    retained.push(...chunks);
    this.loadChunks(retained);
  }

  public removeDoc(docId: string): void {
    if (!this.docIds.has(docId)) return;
    const retained = this.entries
      .map((e) => e.chunk)
      .filter((c) => c.docId !== docId);
    this.loadChunks(retained);
  }

  public getStats(): IndexStats {
    return {
      totalDocs: this.docIds.size,
      enabledDocs: this.docIds.size,
      totalChunks: this.entries.length,
      totalBigrams: this.postings.size
    };
  }

  public search(rawQuery: string, options: SearchOptions = {}): SearchResponse {
    const startTime = performance.now();
    const maxResults = options.maxResults ?? 5;
    const minScore = options.minScore ?? 35;
    const allowedDocs = options.docIds && options.docIds.length > 0 ? new Set(options.docIds) : null;

    const totalIndexedChunks = this.entries.length;
    if (!rawQuery || !rawQuery.trim() || totalIndexedChunks === 0) {
      return {
        query: rawQuery,
        matches: [],
        totalCandidates: 0,
        elapsedMs: Number((performance.now() - startTime).toFixed(2)),
        totalIndexedChunks
      };
    }

    const rawNorm = normalizeWithMap(rawQuery).compact;
    const strippedQuery = stripLeadingQuestionPrefix(rawQuery);
    const strippedNorm = normalizeWithMap(strippedQuery).compact;

    // Prefer prefix-stripped query when meaningful; also check rawNorm for exact matches
    const primaryQuery = strippedNorm.length >= 2 ? strippedNorm : rawNorm;
    if (!primaryQuery) {
      return {
        query: rawQuery,
        matches: [],
        totalCandidates: 0,
        elapsedMs: Number((performance.now() - startTime).toFixed(2)),
        totalIndexedChunks
      };
    }

    const queryTokens = extractBigramsAndTokens(primaryQuery);
    const querySegments = splitQuerySegments(strippedQuery || rawQuery);

    // Stage 1: Candidate selection
    let candidateIndices: number[];

    if (totalIndexedChunks <= DIRECT_SCAN_THRESHOLD || primaryQuery.length === 1) {
      candidateIndices = [];
      for (let i = 0; i < totalIndexedChunks; i++) {
        if (!allowedDocs || allowedDocs.has(this.entries[i].chunk.docId)) {
          candidateIndices.push(i);
        }
      }
    } else {
      const scores = new Float32Array(totalIndexedChunks);
      const touched: number[] = [];
      const N = totalIndexedChunks;

      // Sort query tokens by rarity (ascending df)
      const tokenEntries: Array<{ key: string; list: number[]; idf: number }> = [];
      for (const key of queryTokens) {
        const list = this.postings.get(key);
        if (!list || list.length === 0) continue;
        const idf = Math.log(1 + N / list.length);
        tokenEntries.push({ key, list, idf });
      }
      tokenEntries.sort((a, b) => a.list.length - b.list.length);

      // Skip overly common bigrams (>65% of docs) only if we have >= 4 selective tokens
      const selectiveThreshold = Math.floor(N * 0.65);
      const selectiveCount = tokenEntries.filter((t) => t.list.length <= selectiveThreshold).length;
      const shouldSkipCommon = selectiveCount >= 4;

      for (const te of tokenEntries) {
        if (shouldSkipCommon && te.list.length > selectiveThreshold) continue;
        const weight = te.key.startsWith('w:') ? te.idf * 1.4 : te.idf;
        const list = te.list;
        for (let k = 0; k < list.length; k++) {
          const idx = list[k];
          if (allowedDocs && !allowedDocs.has(this.entries[idx].chunk.docId)) continue;
          if (scores[idx] === 0) {
            touched.push(idx);
          }
          scores[idx] += weight;
        }
      }

      touched.sort((a, b) => scores[b] - scores[a]);
      candidateIndices = touched.slice(0, MAX_CANDIDATES);
    }

    // Stage 2: Precision reranking
    const matches: SearchMatch[] = [];
    // Bigram list without w: prefix for recall scoring
    const pureBigrams = queryTokens.filter((t) => !t.startsWith('w:'));
    const pureBigramCount = Math.max(1, pureBigrams.length);
    let hasExactHit = false;

    const scoreExactEntry = (entry: IndexedEntry, exactIdx: number, activeQ: string): SearchMatch => {
      const matchedInStem = entry.stemCompact.includes(activeQ);
      const lenBonus = Math.min(4, Math.floor(activeQ.length / 8));
      const stemBonus = matchedInStem ? 4 : 0;
      const coverageBonus = activeQ.length >= entry.compact.length * 0.6 ? 2 : 0;
      const score = Math.min(100, 90 + lenBonus + stemBonus + coverageBonus);
      const mapped = mapCompactRangeToRaw(
        entry.chunk.rawText,
        entry.map,
        exactIdx,
        exactIdx + activeQ.length
      );
      return {
        chunk: entry.chunk,
        score,
        matchLevel: 'exact',
        highlights: mapped ? [mapped] : [],
        matchedInStem
      };
    };

    for (let c = 0; c < candidateIndices.length; c++) {
      const entry = this.entries[candidateIndices[c]];
      if (!entry.compact) continue;

      let score = 0;
      let matchLevel: SearchMatch['matchLevel'] = 'fuzzy';
      let highlights: HighlightSpan[] = [];
      let matchedInStem = false;

      // Check exact compact substring (first primaryQuery, then rawNorm if different)
      let exactIdx = entry.compact.indexOf(primaryQuery);
      let activeQ = primaryQuery;
      if (exactIdx < 0 && rawNorm !== primaryQuery && rawNorm.length >= 2) {
        exactIdx = entry.compact.indexOf(rawNorm);
        if (exactIdx >= 0) activeQ = rawNorm;
      }

      if (exactIdx >= 0) {
        hasExactHit = true;
        matches.push(scoreExactEntry(entry, exactIdx, activeQ));
        continue;
      } else {
        // Compute bigram recall
        let hitBigrams = 0;
        for (const bg of pureBigrams) {
          if (entry.bigramSet.has(bg)) hitBigrams++;
        }
        const bigramRecall = hitBigrams / pureBigramCount;

        // Compute segment anchor coverage (ordered/present segments)
        let segMatchedChars = 0;
        let segTotalChars = 0;
        let segHitsInStem = 0;
        for (const seg of querySegments) {
          segTotalChars += seg.length;
          if (entry.compact.includes(seg)) {
            segMatchedChars += seg.length;
            if (entry.stemCompact.includes(seg)) segHitsInStem++;
          }
        }
        const segCoverage = segTotalChars > 0 ? segMatchedChars / segTotalChars : 0;

        // Fast early gate before running O(|q|*|doc|) LCS
        if (bigramRecall < 0.2 && segCoverage < 0.35 && primaryQuery.length > 2) {
          continue;
        }

        const lcs = longestCommonSubstring(primaryQuery, entry.compact);
        const lcsRatio = lcs.length / primaryQuery.length;

        matchedInStem =
          segHitsInStem > 0 ||
          (lcs.length >= 3 && entry.stemCompact.includes(primaryQuery.slice(0, Math.min(8, primaryQuery.length)))) ||
          (lcs.bStart >= 0 && lcs.bStart < entry.stemCompact.length + 12);

        // Weighted hybrid score (0..93)
        let rawScore =
          (lcsRatio * 0.45 + bigramRecall * 0.35 + segCoverage * 0.2) * 95;

        // Boost when all multi-segments match cleanly (e.g. blank placeholder mismatch)
        if (querySegments.length >= 2 && segCoverage >= 0.92) {
          rawScore = Math.max(rawScore, 88 + (matchedInStem ? 4 : 0));
        }

        if (matchedInStem) {
          rawScore += 3;
        }

        score = Math.min(94, Math.round(rawScore));
        if (score >= 90) matchLevel = 'exact';
        else if (score >= 60) matchLevel = 'high';
        else matchLevel = 'fuzzy';

        if (score >= minScore) {
          highlights = locateFuzzyHighlights(entry, primaryQuery, querySegments, lcs);
        }
      }

      if (score >= minScore) {
        matches.push({
          chunk: entry.chunk,
          score,
          matchLevel,
          highlights,
          matchedInStem
        });
      }
    }

    // Zero-miss exact safety sweep: if Stage 1 skipped an exact substring match on large banks, catch it in <1ms
    if (!hasExactHit && primaryQuery.length >= 2 && totalIndexedChunks > DIRECT_SCAN_THRESHOLD) {
      const candidateSet = new Set(candidateIndices);
      for (let i = 0; i < totalIndexedChunks; i++) {
        if (candidateSet.has(i)) continue;
        const entry = this.entries[i];
        if (allowedDocs && !allowedDocs.has(entry.chunk.docId)) continue;
        if (!entry.compact) continue;

        let exactIdx = entry.compact.indexOf(primaryQuery);
        let activeQ = primaryQuery;
        if (exactIdx < 0 && rawNorm !== primaryQuery && rawNorm.length >= 2) {
          exactIdx = entry.compact.indexOf(rawNorm);
          if (exactIdx >= 0) activeQ = rawNorm;
        }
        if (exactIdx >= 0) {
          hasExactHit = true;
          matches.push(scoreExactEntry(entry, exactIdx, activeQ));
        }
      }
    }

    // Boundary safety sweep: if a query spans across two adjacent chunks in the same doc, still match it
    if (matches.length === 0 && primaryQuery.length >= 4) {
      const winTail = Math.min(120, primaryQuery.length + 20);
      for (let i = 0; i < totalIndexedChunks - 1; i++) {
        const left = this.entries[i];
        const right = this.entries[i + 1];
        if (left.chunk.docId !== right.chunk.docId) continue;
        if (allowedDocs && !allowedDocs.has(left.chunk.docId)) continue;

        const leftTail = left.compact.slice(-winTail);
        const rightHead = right.compact.slice(0, winTail);
        const joined = leftTail + rightHead;
        const hitIdx = joined.indexOf(primaryQuery);
        if (hitIdx >= 0 && hitIdx < leftTail.length && hitIdx + primaryQuery.length > leftTail.length) {
          const leftOverlapLen = leftTail.length - hitIdx;
          const rightOverlapLen = primaryQuery.length - leftOverlapLen;
          const useLeft = leftOverlapLen >= rightOverlapLen;
          const chosen = useLeft ? left : right;
          const cStart = useLeft ? left.compact.length - leftOverlapLen : 0;
          const cEnd = useLeft ? left.compact.length : rightOverlapLen;
          const mapped = mapCompactRangeToRaw(chosen.chunk.rawText, chosen.map, cStart, cEnd);
          const boundaryScore = Math.max(minScore, 86);
          matches.push({
            chunk: chosen.chunk,
            score: boundaryScore,
            matchLevel: 'high',
            highlights: mapped ? [mapped] : [],
            matchedInStem: true
          });
          break;
        }
      }
    }

    matches.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.matchedInStem !== b.matchedInStem) return a.matchedInStem ? -1 : 1;
      return a.chunk.rawText.length - b.chunk.rawText.length;
    });

    return {
      query: rawQuery,
      matches: matches.slice(0, maxResults),
      totalCandidates: candidateIndices.length,
      elapsedMs: Number((performance.now() - startTime).toFixed(2)),
      totalIndexedChunks
    };
  }
}
