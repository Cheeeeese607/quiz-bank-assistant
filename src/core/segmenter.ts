import type { ParsedPage, QuestionChunk, StructuredRow } from '../types/index.js';

interface PageRange {
  pageNumber?: number;
  sheetName?: string;
  startOffset: number;
  endOffset: number;
  baseLine: number;
}

const MAX_SAFE_CHUNK_CHARS = 1400;

const QUESTION_TYPE_MAP: Array<[RegExp, string]> = [
  [/单选|单项选择/, '单选题'],
  [/多选|多项选择/, '多选题'],
  [/不定项/, '不定项选择题'],
  [/判断|是非/, '判断题'],
  [/填空/, '填空题'],
  [/简答/, '简答题'],
  [/论述/, '论述题'],
  [/问答/, '问答题'],
  [/计算/, '计算题'],
  [/案例/, '案例分析题']
];

// Matches start of a numbered question line across broad Chinese/English quiz formats
const QUESTION_LINE_RE =
  /^\s*(?:(?<tag>【[^】]{1,12}】|\[[^\]]{1,12}\]|[（(]\s*(?:单选|多选|不定项|判断|填空|简答|论述|问答|计算|案例)题?\s*[)）])\s*)?(?:(?:第\s*(?<numA>\d{1,5})\s*题|题(?:目)?\s*(?<numA2>\d{1,5}))\s*[.、:：．]?|(?:Q|No\.?)\s*(?<numB>\d{1,5})\s*[.、:：．\s]|(?<numC>\d{1,5})\s*[.、．)）:：\-—]|[（(\[【]\s*(?<numD>\d{1,5})\s*[)）\]】]\s*[.、:：．]?|(?<numE>[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳])\s*[.、:：]?|(?<numF>\d{1,5})[ \t]+(?=[\u4e00-\u9fa5A-Za-z【\[（(《“"]))\s*(?:(?<tagAfter>【[^】]{1,12}】|\[[^\]]{1,12}\]|[（(]\s*(?:单选|多选|不定项|判断|填空|简答|论述|问答|计算|案例)题?\s*[)）])\s*)?(?<rest>.*)$/i;

// Matches section headers like "一、单选题" or "第二部分 多选题" (distinct from answer-key headers)
const MAJOR_SECTION_HEADER_RE =
  /^\s*(?:[一二三四五六七八九十]+[、.．]\s*|第[一二三四五六七八九十\d]+[部分章篇节]\s*)/;

// Matches trailing answer-key section headers
const ANSWER_SECTION_HEADER_RE =
  /^\s*(?:[一二三四五六七八九十]+[、.．]?\s*)?(?:参考答案|标准答案|答案与解析|答案解析|答案速查|参考答案及解析|试题答案)\s*[：:]*\s*$/;

// Matches answer markers like "1.", "2、", "12（", "第3题：" (guards against decimals like 3.14)
const ANSWER_MARKER_RE =
  /(?:^|[\s,;，；|])(?:第\s*)?(\d{1,5})\s*(?:题)?\s*(?:[.、．](?!\d)|[:：)）]|(?=[（(【\[]))\s*/g;

// Matches range-style answer keys like "1-5 ACBDA" or "1~5: ABCDE"
const ANSWER_RANGE_RE =
  /(\d{1,5})\s*[-—~～至]\s*(\d{1,5})\s*[.、:：]?\s*([A-Fa-f]{2,20}|[√×对错TF]{2,20})/g;

const OPTION_LINE_RE =
  /^\s*[（(\[]?\s*([A-Fa-f])\s*[)）\]\.、．:：\s]\s*(.+)$/;

const INLINE_OPTIONS_SPLIT_RE =
  /(?:^|\s)[（(\[]?([A-Fa-f])[)）\]\.、．:：]\s*/g;

const EXPLICIT_ANSWER_LINE_RE =
  /^\s*(?:【?\s*(?:参考答案|标准答案|正确答案|答案|Correct\s*Answer|Answer|Key)\s*】?)\s*[：:\]]\s*(.*)$/i;

const EXPLICIT_ANALYSIS_LINE_RE =
  /^\s*(?:【?\s*(?:答案解析|试题解析|详细解析|解析|说明|Explanation|Analysis)\s*】?)\s*[：:\]]\s*(.*)$/i;

const INLINE_BRACKET_ANSWER_RE =
  /[（(]\s*([A-Fa-f]{1,6}|对|错|√|×|正确|错误)\s*[)）][。.?？!！:：\s]*$/;

const SPACE_NUM_REJECT_UNIT_RE =
  /^(?:年|年度|届|月|日|天|小时|分钟|秒|米|厘米|毫米|千米|公里|克|千克|公斤|吨|元|万元|亿元|倍|个|名|人|项|条|次|层|级|岁|%|％)/;

function detectQuestionType(text: string): string | undefined {
  for (const [re, label] of QUESTION_TYPE_MAP) {
    if (re.test(text)) return label;
  }
  return undefined;
}

function normalizeInlineAnswer(ans: string): string {
  return ans.replace(/\s+/g, '').trim();
}

function parseCircledNum(ch?: string): string | undefined {
  if (!ch) return undefined;
  const code = ch.charCodeAt(0);
  if (code >= 0x2460 && code <= 0x2473) {
    return String(code - 0x2460 + 1);
  }
  return undefined;
}

function parseAnswerKeyLines(
  lines: string[]
): { map: Map<string, string>; unparsedLines: string[] } {
  const map = new Map<string, string>();
  const unparsedLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let lineMatched = false;
    let hadRange = false;
    ANSWER_RANGE_RE.lastIndex = 0;
    let rm: RegExpExecArray | null;
    while ((rm = ANSWER_RANGE_RE.exec(trimmed)) !== null) {
      hadRange = true;
      lineMatched = true;
      const startNum = parseInt(rm[1], 10);
      const endNum = parseInt(rm[2], 10);
      const seq = rm[3];
      if (endNum >= startNum && endNum - startNum + 1 === seq.length) {
        for (let idx = 0; idx < seq.length; idx++) {
          map.set(String(startNum + idx), seq[idx].toUpperCase());
        }
      }
    }

    const remainderLine = hadRange ? trimmed.replace(ANSWER_RANGE_RE, ' ').trim() : trimmed;
    const markers: Array<{ qNum: string; matchStart: number; valStart: number }> = [];
    ANSWER_MARKER_RE.lastIndex = 0;
    let mm: RegExpExecArray | null;
    while ((mm = ANSWER_MARKER_RE.exec(remainderLine)) !== null) {
      markers.push({
        qNum: String(parseInt(mm[1], 10)),
        matchStart: mm.index,
        valStart: mm.index + mm[0].length
      });
    }

    if (markers.length > 0) {
      for (let i = 0; i < markers.length; i++) {
        const valEnd = i + 1 < markers.length ? markers[i + 1].matchStart : remainderLine.length;
        let val = remainderLine.slice(markers[i].valStart, valEnd).trim();
        val = val.replace(/^[（(【\[]\s*([^）)\]】]+)\s*[)）\]】]$/, '$1').trim();
        val = val.replace(/[,;，；|]+$/, '').trim();
        if (val.length > 0 && val.length <= 200) {
          map.set(markers[i].qNum, val);
          lineMatched = true;
        }
      }
    }

    if (!lineMatched) {
      unparsedLines.push(line);
    }
  }

  return { map, unparsedLines };
}

function isLikelyQuestionMarker(
  line: string,
  match: RegExpExecArray,
  ctx: {
    inAnalysisBlock: boolean;
    currentNum: number;
    analysisSubListNext: number;
    prevLineBlank: boolean;
  }
): boolean {
  const numStr =
    match.groups?.numA ??
    match.groups?.numA2 ??
    match.groups?.numB ??
    match.groups?.numC ??
    match.groups?.numD ??
    parseCircledNum(match.groups?.numE) ??
    match.groups?.numF ??
    '';
  const rest = (match.groups?.rest ?? '').trim();
  const hasExplicitTag = Boolean(match.groups?.tag || match.groups?.tagAfter);
  const isExplicitQuestionWord = Boolean(
    match.groups?.numA || match.groups?.numA2 || match.groups?.numB
  );
  const isSpaceSeparated = Boolean(match.groups?.numF);

  if (!numStr) return false;
  const num = parseInt(numStr, 10);
  if (Number.isNaN(num) || num <= 0 || num > 9999) return false;

  // Reject years like "2024. 5" or "2025年" unless explicitly "第2024题"
  if (!isExplicitQuestionWord && num >= 1900 && num <= 2100) {
    if (/^(?:年|年度|届|月|日)/.test(rest) || /^\d/.test(rest)) {
      return false;
    }
  }

  // Reject decimals like "3.14" or "1.5%" where a digit immediately follows "."
  if (/^\d+\s*\.\d/.test(line.trim())) {
    return false;
  }

  // Strict guard for space-separated numbers ("1 题目") so normal prose lines with numbers aren't over-split
  if (isSpaceSeparated) {
    if (rest.length < 4 && !hasExplicitTag) return false;
    if (SPACE_NUM_REJECT_UNIT_RE.test(rest)) return false;
    if (ctx.inAnalysisBlock && !hasExplicitTag && !ctx.prevLineBlank) return false;
    if (ctx.currentNum >= 1 && num === 1 && !hasExplicitTag) return false;
  }

  // Require at least some content on the line or tag
  if (!rest && !hasExplicitTag) {
    return false;
  }

  // Disambiguate numbered sub-items inside an analysis block from the next real question
  if (ctx.inAnalysisBlock && !hasExplicitTag && !isExplicitQuestionWord) {
    if (ctx.currentNum >= 1 && num <= ctx.currentNum && num === 1) {
      return false;
    }
    if (
      ctx.analysisSubListNext > 0 &&
      num === ctx.analysisSubListNext &&
      !ctx.prevLineBlank &&
      !/[？?（(]/.test(rest)
    ) {
      return false;
    }
  }

  return true;
}

interface BlockCandidate {
  questionNumber?: string;
  questionType?: string;
  lines: string[];
  startOffset: number;
  endOffset: number;
  lineStart: number;
  lineEnd: number;
}

function splitInlineOptions(text: string): { stemPart: string; options: string[] } {
  const matches: Array<{ letter: string; index: number; endIndex: number }> = [];
  INLINE_OPTIONS_SPLIT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_OPTIONS_SPLIT_RE.exec(text)) !== null) {
    matches.push({
      letter: m[1].toUpperCase(),
      index: m.index,
      endIndex: m.index + m[0].length
    });
  }

  if (matches.length < 2 || matches[0].letter !== 'A') {
    return { stemPart: text, options: [] };
  }

  const stemPart = text.slice(0, matches[0].index).trim();
  const options: string[] = [];
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].endIndex;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const optBody = text.slice(start, end).trim();
    if (optBody) {
      options.push(`${matches[i].letter}. ${optBody}`);
    }
  }

  return { stemPart, options };
}

function parseQuestionBlock(
  docId: string,
  docName: string,
  block: BlockCandidate,
  index: number,
  totalInDoc: number,
  pageRanges: PageRange[]
): QuestionChunk {
  const rawText = block.lines.join('\n').trim();
  const stemLines: string[] = [];
  const options: string[] = [];
  const answerLines: string[] = [];
  const analysisLines: string[] = [];

  let section: 'stem' | 'options' | 'answer' | 'analysis' = 'stem';
  let questionType = block.questionType;

  for (let i = 0; i < block.lines.length; i++) {
    const line = block.lines[i].trim();
    if (!line) continue;

    if (!questionType && i === 0) {
      questionType = detectQuestionType(line);
    }

    const analysisMatch = EXPLICIT_ANALYSIS_LINE_RE.exec(line);
    if (analysisMatch) {
      section = 'analysis';
      if (analysisMatch[1].trim()) {
        analysisLines.push(analysisMatch[1].trim());
      }
      continue;
    }

    const answerMatch = EXPLICIT_ANSWER_LINE_RE.exec(line);
    if (answerMatch) {
      section = 'answer';
      let ansVal = answerMatch[1].trim();
      const inlineAnalysisSplit = ansVal.split(/\s+(?:答案)?解析\s*[：:]/);
      if (inlineAnalysisSplit.length > 1) {
        ansVal = inlineAnalysisSplit[0].trim();
        const restAnalysis = inlineAnalysisSplit.slice(1).join(' 解析：').trim();
        if (restAnalysis) {
          analysisLines.push(restAnalysis);
          section = 'analysis';
        }
      }
      if (ansVal) answerLines.push(ansVal);
      continue;
    }

    if (section === 'analysis') {
      analysisLines.push(line);
      continue;
    }

    if (section === 'answer') {
      const optCheck = OPTION_LINE_RE.exec(line);
      if (!optCheck) {
        answerLines.push(line);
        continue;
      }
    }

    const optMatch = OPTION_LINE_RE.exec(line);
    if (optMatch) {
      const inlineSplit = splitInlineOptions(line);
      if (inlineSplit.options.length >= 2) {
        options.push(...inlineSplit.options);
      } else {
        options.push(`${optMatch[1].toUpperCase()}. ${optMatch[2].trim()}`);
      }
      section = 'options';
      continue;
    }

    if (section === 'options') {
      const inlineSplit = splitInlineOptions(line);
      if (inlineSplit.options.length >= 2) {
        options.push(...inlineSplit.options);
      } else if (options.length > 0) {
        options[options.length - 1] += ` ${line}`;
      } else {
        stemLines.push(line);
      }
      continue;
    }

    const inlineInStem = splitInlineOptions(line);
    if (inlineInStem.options.length >= 2) {
      if (inlineInStem.stemPart) stemLines.push(inlineInStem.stemPart);
      options.push(...inlineInStem.options);
      section = 'options';
    } else {
      stemLines.push(line);
    }
  }

  const stem = stemLines.join('\n').trim();
  let answer = answerLines.join(' ').trim() || undefined;
  const analysis = analysisLines.join('\n').trim() || undefined;

  if (!answer && stem) {
    const inlineAns = INLINE_BRACKET_ANSWER_RE.exec(stem);
    if (inlineAns) {
      answer = normalizeInlineAnswer(inlineAns[1]);
    }
  }

  const pageInfo = findPageInfo(block.startOffset, pageRanges);

  return {
    id: `${docId}#${index}`,
    docId,
    docName,
    index,
    totalInDoc,
    questionNumber: block.questionNumber,
    questionType,
    stem: stem || rawText,
    options,
    answer,
    analysis,
    rawText,
    startOffset: block.startOffset,
    endOffset: block.endOffset,
    pageNumber: pageInfo?.pageNumber,
    lineStart: block.lineStart,
    lineEnd: block.lineEnd,
    sheetName: pageInfo?.sheetName
  };
}

function findPageInfo(offset: number, pageRanges: PageRange[]): PageRange | undefined {
  for (const r of pageRanges) {
    if (offset >= r.startOffset && offset <= r.endOffset) {
      return r;
    }
  }
  return pageRanges[pageRanges.length - 1];
}

function segmentStructuredPages(
  docId: string,
  docName: string,
  pages: ParsedPage[]
): QuestionChunk[] {
  const rows: Array<{ row: StructuredRow; sheetName?: string; pageNumber?: number }> = [];
  for (const page of pages) {
    if (!page.structuredRows) continue;
    for (const row of page.structuredRows) {
      rows.push({
        row,
        sheetName: page.sheetName,
        pageNumber: page.pageNumber
      });
    }
  }

  const total = rows.length;
  let runningOffset = 0;

  return rows.map((entry, idx) => {
    const { row, sheetName, pageNumber } = entry;
    const startOffset = runningOffset;
    const endOffset = startOffset + row.rawText.length;
    runningOffset = endOffset + 1;

    return {
      id: `${docId}#${idx}`,
      docId,
      docName,
      index: idx,
      totalInDoc: total,
      questionNumber: row.questionNumber,
      questionType: row.questionType ?? detectQuestionType(row.stem),
      stem: row.stem,
      options: row.options,
      answer: row.answer,
      analysis: row.analysis,
      rawText: row.rawText,
      startOffset,
      endOffset,
      pageNumber,
      sheetName,
      rowNumber: row.rowNumber
    };
  });
}

function segmentUnstructuredProseSlice(
  docId: string,
  docName: string,
  lines: string[],
  lineOffsets: number[],
  startLineIdx: number,
  endLineIdx: number,
  pageRanges: PageRange[]
): QuestionChunk[] {
  const TARGET_SIZE = 420;
  const MAX_SIZE = 560;
  const OVERLAP = 80;

  interface Para {
    text: string;
    startOffset: number;
    endOffset: number;
    lineStart: number;
    lineEnd: number;
  }

  const paragraphs: Para[] = [];
  let curLines: string[] = [];
  let curStartLine = startLineIdx + 1;
  let curStartOffset = lineOffsets[startLineIdx] ?? 0;

  const flushPara = (lastIdx: number) => {
    const joined = curLines.join('\n').trim();
    if (!joined) {
      curLines = [];
      return;
    }
    const lastLineOffset = lineOffsets[lastIdx] ?? curStartOffset;
    const endOffset = lastLineOffset + (lines[lastIdx]?.length ?? 0);
    paragraphs.push({
      text: joined,
      startOffset: curStartOffset,
      endOffset,
      lineStart: curStartLine,
      lineEnd: lastIdx + 1
    });
    curLines = [];
  };

  for (let i = startLineIdx; i < endLineIdx; i++) {
    const line = lines[i];
    if (!line.trim()) {
      if (curLines.length > 0) flushPara(i - 1);
      continue;
    }
    if (curLines.length === 0) {
      curStartLine = i + 1;
      curStartOffset = lineOffsets[i];
    }
    curLines.push(line);
  }
  if (curLines.length > 0) {
    flushPara(endLineIdx - 1);
  }

  const rawChunks: Para[] = [];
  let acc: Para | null = null;

  for (const p of paragraphs) {
    if (p.text.length > MAX_SIZE) {
      if (acc) {
        rawChunks.push(acc);
        acc = null;
      }
      let cursor = 0;
      while (cursor < p.text.length) {
        const sliceEnd = Math.min(cursor + TARGET_SIZE, p.text.length);
        const subText = p.text.slice(cursor, sliceEnd).trim();
        if (subText) {
          rawChunks.push({
            text: subText,
            startOffset: p.startOffset + cursor,
            endOffset: p.startOffset + sliceEnd,
            lineStart: p.lineStart,
            lineEnd: p.lineEnd
          });
        }
        if (sliceEnd >= p.text.length) break;
        cursor = Math.max(cursor + 1, sliceEnd - OVERLAP);
      }
      continue;
    }

    if (!acc) {
      acc = { ...p };
    } else if (acc.text.length + 1 + p.text.length <= TARGET_SIZE) {
      acc = {
        text: `${acc.text}\n${p.text}`,
        startOffset: acc.startOffset,
        endOffset: p.endOffset,
        lineStart: acc.lineStart,
        lineEnd: p.lineEnd
      };
    } else {
      rawChunks.push(acc);
      acc = { ...p };
    }
  }
  if (acc) rawChunks.push(acc);

  const total = rawChunks.length;
  return rawChunks.map((rc, idx) => {
    const pageInfo = findPageInfo(rc.startOffset, pageRanges);
    return {
      id: `${docId}#${idx}`,
      docId,
      docName,
      index: idx,
      totalInDoc: total,
      stem: rc.text,
      options: [],
      rawText: rc.text,
      startOffset: rc.startOffset,
      endOffset: rc.endOffset,
      pageNumber: pageInfo?.pageNumber,
      lineStart: rc.lineStart,
      lineEnd: rc.lineEnd,
      sheetName: pageInfo?.sheetName
    };
  });
}

/**
 * Segment unnumbered Q&A text where >=2 explicit `答案：` lines serve as question separators.
 */
function segmentUnnumberedQaSlice(
  docId: string,
  docName: string,
  lines: string[],
  lineOffsets: number[],
  startLineIdx: number,
  endLineIdx: number,
  pageRanges: PageRange[]
): QuestionChunk[] {
  let answerLineCount = 0;
  for (let i = startLineIdx; i < endLineIdx; i++) {
    if (EXPLICIT_ANSWER_LINE_RE.test(lines[i].trim())) {
      answerLineCount++;
    }
  }
  if (answerLineCount < 2) {
    return segmentUnstructuredProseSlice(
      docId,
      docName,
      lines,
      lineOffsets,
      startLineIdx,
      endLineIdx,
      pageRanges
    );
  }

  const blocks: BlockCandidate[] = [];
  let curLines: string[] = [];
  let curStartIdx = -1;
  let seenAnswer = false;
  let inAnalysis = false;

  const flush = (lastLineIdx: number) => {
    const joined = curLines.join('\n').trim();
    if (!joined || curStartIdx < 0) {
      curLines = [];
      curStartIdx = -1;
      seenAnswer = false;
      inAnalysis = false;
      return;
    }
    blocks.push({
      lines: [...curLines],
      startOffset: lineOffsets[curStartIdx],
      endOffset: lineOffsets[lastLineIdx] + (lines[lastLineIdx]?.length ?? 0),
      lineStart: curStartIdx + 1,
      lineEnd: lastLineIdx + 1
    });
    curLines = [];
    curStartIdx = -1;
    seenAnswer = false;
    inAnalysis = false;
  };

  for (let i = startLineIdx; i < endLineIdx; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      if (seenAnswer) {
        flush(i - 1);
      } else if (curLines.length > 0) {
        curLines.push(line);
      }
      continue;
    }

    if (seenAnswer) {
      if (EXPLICIT_ANALYSIS_LINE_RE.test(trimmed)) {
        inAnalysis = true;
        curLines.push(line);
        continue;
      }
      if (inAnalysis && !OPTION_LINE_RE.test(trimmed) && !/[？?]$/.test(trimmed)) {
        curLines.push(line);
        continue;
      }
      flush(i - 1);
    }

    if (curStartIdx < 0) curStartIdx = i;
    curLines.push(line);

    if (EXPLICIT_ANSWER_LINE_RE.test(trimmed)) {
      seenAnswer = true;
    }
  }

  if (curLines.length > 0) {
    flush(endLineIdx - 1);
  }

  return blocks.map((b, idx) =>
    parseQuestionBlock(docId, docName, b, idx, blocks.length, pageRanges)
  );
}

function looksLikeNewUnnumberedStem(
  trimmed: string,
  lines: string[],
  lineIdx: number,
  limitIdx: number,
  prevLineBlank: boolean,
  lastAnswerLineLen: number
): boolean {
  if (trimmed.length < 5) return false;
  if (EXPLICIT_ANSWER_LINE_RE.test(trimmed) || EXPLICIT_ANALYSIS_LINE_RE.test(trimmed)) {
    return false;
  }
  if (OPTION_LINE_RE.test(trimmed) || ANSWER_SECTION_HEADER_RE.test(trimmed)) {
    return false;
  }
  // If previous answer was long multi-word text without blank line separator, don't split abruptly
  if (!prevLineBlank && lastAnswerLineLen > 24) {
    return false;
  }

  if (/[？?）)_＿]$/.test(trimmed) || /^【[^】]{1,12}】/.test(trimmed)) {
    return true;
  }

  // Look ahead up to 4 non-empty lines for an option A or explicit Answer line
  let checked = 0;
  for (let j = lineIdx + 1; j < limitIdx && checked < 4; j++) {
    const nextTrimmed = lines[j].trim();
    if (!nextTrimmed) continue;
    checked++;
    if (OPTION_LINE_RE.test(nextTrimmed) || EXPLICIT_ANSWER_LINE_RE.test(nextTrimmed)) {
      return true;
    }
  }
  return false;
}

function splitGiantChunks(
  chunks: QuestionChunk[],
  pageRanges: PageRange[]
): QuestionChunk[] {
  const result: QuestionChunk[] = [];

  for (const chunk of chunks) {
    if (chunk.rawText.length <= MAX_SAFE_CHUNK_CHARS) {
      result.push(chunk);
      continue;
    }

    // Keep well-formed questions with options intact unless extraordinarily huge (> 2800)
    if (chunk.options.length >= 2 && chunk.rawText.length <= 2800) {
      result.push(chunk);
      continue;
    }

    // Sub-split giant prose or merged unrecognized text with overlap so nothing is buried
    const text = chunk.rawText;
    const WINDOW = 500;
    const OVERLAP = 120;
    let cursor = 0;
    let partIdx = 0;

    while (cursor < text.length) {
      let end = Math.min(cursor + WINDOW, text.length);
      if (end < text.length) {
        const nlIdx = text.lastIndexOf('\n', end);
        if (nlIdx > cursor + 220) {
          end = nlIdx;
        }
      }
      const subText = text.slice(cursor, end).trim();
      if (subText) {
        const subOffset = chunk.startOffset + cursor;
        const pageInfo = findPageInfo(subOffset, pageRanges);
        result.push({
          ...chunk,
          stem: partIdx === 0 ? subText : subText,
          options: partIdx === 0 ? chunk.options : [],
          rawText: subText,
          startOffset: subOffset,
          endOffset: chunk.startOffset + end,
          pageNumber: pageInfo?.pageNumber ?? chunk.pageNumber
        });
        partIdx++;
      }
      if (end >= text.length) break;
      cursor = Math.max(cursor + 1, end - OVERLAP);
    }
  }

  return result;
}

interface AnswerKeySectionRange {
  headerIdx: number;
  endIdx: number;
  map: Map<string, string>;
  unparsedLines: string[];
}

function detectAnswerKeySections(lines: string[]): AnswerKeySectionRange[] {
  const sections: AnswerKeySectionRange[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (!ANSWER_SECTION_HEADER_RE.test(lines[i])) continue;

    // Scan forward until a clear new question section resumes or EOF
    let endIdx = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (!t) continue;
      if (ANSWER_SECTION_HEADER_RE.test(t)) {
        endIdx = j;
        break;
      }
      // If a major non-answer section header ("二、多选题") or full option line ("A. ...") appears, questions resumed
      if (
        (MAJOR_SECTION_HEADER_RE.test(t) && !ANSWER_SECTION_HEADER_RE.test(t)) ||
        OPTION_LINE_RE.test(t)
      ) {
        // Backtrack before the question stem if an option appeared
        let resumeAt = j;
        if (OPTION_LINE_RE.test(t)) {
          for (let k = j - 1; k > i; k--) {
            if (lines[k].trim()) {
              resumeAt = k;
              break;
            }
          }
        }
        endIdx = resumeAt;
        break;
      }
    }

    const slice = lines.slice(i + 1, endIdx);
    const { map, unparsedLines } = parseAnswerKeyLines(slice);
    if (map.size >= 2) {
      sections.push({
        headerIdx: i,
        endIdx,
        map,
        unparsedLines
      });
      i = endIdx - 1;
    }
  }

  return sections;
}

/**
 * Segment parsed pages (from TXT/DOC/DOCX/PDF/XLSX/CSV/etc.) into QuestionChunks,
 * guaranteeing zero-loss indexing of all text (leading/unnumbered/multi-section/giant blocks)
 * while extracting question numbers, options, answers, and analysis.
 */
export function segmentDocument(
  docId: string,
  docName: string,
  pages: ParsedPage[]
): QuestionChunk[] {
  if (pages.length === 0) return [];

  // Mode 1: Structured rows (CSV / TSV / XLSX / Quiz JSON)
  const hasStructuredRows = pages.some((p) => p.structuredRows && p.structuredRows.length > 0);
  if (hasStructuredRows) {
    return segmentStructuredPages(docId, docName, pages);
  }

  // Combine text across pages while keeping exact page offset boundaries
  const pageRanges: PageRange[] = [];
  const textParts: string[] = [];
  let cursor = 0;
  let runningLine = 1;

  for (const page of pages) {
    const cleanText = page.text.replace(/\r\n?/g, '\n');
    const startOffset = cursor;
    const endOffset = cursor + cleanText.length;
    pageRanges.push({
      pageNumber: page.pageNumber,
      sheetName: page.sheetName,
      startOffset,
      endOffset,
      baseLine: runningLine
    });
    textParts.push(cleanText);
    cursor = endOffset + 1;
    runningLine += cleanText.split('\n').length;
  }

  const fullText = textParts.join('\n');
  if (!fullText.trim()) return [];

  const lines = fullText.split('\n');
  const lineOffsets: number[] = [];
  let offsetPos = 0;
  for (const line of lines) {
    lineOffsets.push(offsetPos);
    offsetPos += line.length + 1;
  }

  // Detect any compact answer-key sections without truncating subsequent question sections
  const answerSections = detectAnswerKeySections(lines);
  const skipLineFlags = new Uint8Array(lines.length);
  for (const sec of answerSections) {
    for (let k = sec.headerIdx; k < sec.endIdx; k++) {
      skipLineFlags[k] = 1;
    }
  }

  // Mode 2: Detect numbered questions across the full document (preserving leading content & answer-section boundaries)
  const blocks: BlockCandidate[] = [];
  const blockSectionTag: number[] = []; // tracks which answer-section slot follows each block
  const preBlockChunks: Array<{ afterBlockCount: number; chunk: QuestionChunk }> = [];
  let currentBlock: BlockCandidate | null = null;
  let pendingHeadingLines: string[] = [];
  let pendingGapStartIdx = -1;
  let inAnalysisBlock = false;
  let currentHasAnswer = false;
  let lastAnswerLineLen = 0;
  let currentNum = 0;
  let analysisSubListNext = 0;
  let prevLineBlank = true;
  let firstQuestionLineIdx = lines.length;

  const getSectionIndexAt = (lineIdx: number): number => {
    for (let s = 0; s < answerSections.length; s++) {
      if (lineIdx < answerSections[s].headerIdx) return s;
    }
    return answerSections.length;
  };

  const flushPendingGapLines = (beforeNewBlock: boolean) => {
    if (pendingHeadingLines.length === 0 || pendingGapStartIdx < 0) {
      pendingHeadingLines = [];
      pendingGapStartIdx = -1;
      return;
    }
    const joined = pendingHeadingLines.join('\n').trim();
    const nonSpace = joined.replace(/\s+/g, '');
    const isShortHeading =
      beforeNewBlock &&
      nonSpace.length < 25 &&
      !/[？?]/.test(joined) &&
      !EXPLICIT_ANSWER_LINE_RE.test(joined);

    if (isShortHeading) {
      // Keep heading lines attached to the upcoming block (preserves 100% text + questionType hint without inflating count)
      return;
    }

    if (nonSpace.length > 0) {
      const gapChunks = segmentUnnumberedQaSlice(
        docId,
        docName,
        lines,
        lineOffsets,
        pendingGapStartIdx,
        pendingGapStartIdx + pendingHeadingLines.length,
        pageRanges
      );
      for (const gc of gapChunks) {
        preBlockChunks.push({ afterBlockCount: blocks.length, chunk: gc });
      }
    }
    pendingHeadingLines = [];
    pendingGapStartIdx = -1;
  };

  for (let i = 0; i < lines.length; i++) {
    if (skipLineFlags[i]) {
      if (currentBlock) {
        blocks.push(currentBlock);
        blockSectionTag.push(getSectionIndexAt(currentBlock.lineStart - 1));
        currentBlock = null;
        inAnalysisBlock = false;
        currentHasAnswer = false;
      } else {
        flushPendingGapLines(false);
      }
      prevLineBlank = true;
      continue;
    }

    const line = lines[i];
    const trimmed = line.trim();

    if (EXPLICIT_ANALYSIS_LINE_RE.test(trimmed)) {
      inAnalysisBlock = true;
      analysisSubListNext = 0;
    }

    const qMatch = QUESTION_LINE_RE.exec(line);
    if (qMatch) {
      if (
        isLikelyQuestionMarker(line, qMatch, {
          inAnalysisBlock,
          currentNum,
          analysisSubListNext,
          prevLineBlank
        })
      ) {
        if (currentBlock) {
          blocks.push(currentBlock);
          blockSectionTag.push(getSectionIndexAt(currentBlock.lineStart - 1));
        } else {
          firstQuestionLineIdx = Math.min(firstQuestionLineIdx, i);
          flushPendingGapLines(true);
        }
        const rawNum =
          qMatch.groups?.numA ??
          qMatch.groups?.numA2 ??
          qMatch.groups?.numB ??
          qMatch.groups?.numC ??
          qMatch.groups?.numD ??
          parseCircledNum(qMatch.groups?.numE) ??
          qMatch.groups?.numF ??
          '';
        const parsedNum = rawNum ? parseInt(rawNum, 10) : 0;
        const normalizedNum = parsedNum > 0 ? String(parsedNum) : undefined;
        const tagText = qMatch.groups?.tag ?? qMatch.groups?.tagAfter;
        let qType = tagText ? detectQuestionType(tagText) : undefined;

        const blockLines: string[] = [];
        let blockStartOffset = lineOffsets[i];
        let blockLineStart = i + 1;
        if (pendingHeadingLines.length > 0 && pendingGapStartIdx >= 0) {
          const headingText = pendingHeadingLines.join('\n').trim();
          if (headingText) {
            if (!qType) qType = detectQuestionType(headingText);
            blockLines.push(...pendingHeadingLines);
            blockStartOffset = lineOffsets[pendingGapStartIdx];
            blockLineStart = pendingGapStartIdx + 1;
          }
          pendingHeadingLines = [];
          pendingGapStartIdx = -1;
        }
        blockLines.push(line);

        currentBlock = {
          questionNumber: normalizedNum,
          questionType: qType,
          lines: blockLines,
          startOffset: blockStartOffset,
          endOffset: lineOffsets[i] + line.length,
          lineStart: blockLineStart,
          lineEnd: i + 1
        };
        currentNum = parsedNum;
        inAnalysisBlock = false;
        currentHasAnswer = false;
        lastAnswerLineLen = 0;
        analysisSubListNext = 0;
        prevLineBlank = false;
        continue;
      } else if (inAnalysisBlock) {
        const subNumStr = qMatch.groups?.numC ?? qMatch.groups?.numD ?? '';
        const subNum = subNumStr ? parseInt(subNumStr, 10) : 0;
        if (subNum > 0) {
          analysisSubListNext = subNum + 1;
        }
      }
    }

    // Secondary split: unnumbered question starting right after a completed question's answer
    if (
      currentBlock &&
      currentHasAnswer &&
      !inAnalysisBlock &&
      trimmed.length > 0 &&
      looksLikeNewUnnumberedStem(
        trimmed,
        lines,
        i,
        lines.length,
        prevLineBlank,
        lastAnswerLineLen
      )
    ) {
      blocks.push(currentBlock);
      blockSectionTag.push(getSectionIndexAt(currentBlock.lineStart - 1));
      currentBlock = {
        lines: [line],
        startOffset: lineOffsets[i],
        endOffset: lineOffsets[i] + line.length,
        lineStart: i + 1,
        lineEnd: i + 1
      };
      inAnalysisBlock = false;
      currentHasAnswer = false;
      lastAnswerLineLen = 0;
      analysisSubListNext = 0;
      prevLineBlank = false;
      continue;
    }

    if (currentBlock) {
      currentBlock.lines.push(line);
      currentBlock.endOffset = lineOffsets[i] + line.length;
      currentBlock.lineEnd = i + 1;

      if (EXPLICIT_ANSWER_LINE_RE.test(trimmed)) {
        currentHasAnswer = true;
        lastAnswerLineLen = trimmed.length;
      }
    } else if (trimmed.length > 0) {
      if (pendingGapStartIdx < 0) pendingGapStartIdx = i;
      pendingHeadingLines.push(line);
    } else if (pendingHeadingLines.length > 0) {
      pendingHeadingLines.push(line);
    }
    prevLineBlank = trimmed.length === 0;
  }

  if (currentBlock) {
    blocks.push(currentBlock);
    blockSectionTag.push(getSectionIndexAt(currentBlock.lineStart - 1));
  } else {
    flushPendingGapLines(false);
  }

  // Mode 3: If fewer than 2 numbered blocks, segment entire doc via unnumbered Q&A or prose chunker
  if (blocks.length < 2) {
    const chunks = segmentUnnumberedQaSlice(
      docId,
      docName,
      lines,
      lineOffsets,
      0,
      lines.length,
      pageRanges
    );
    const guarded = splitGiantChunks(chunks, pageRanges);
    return finalizeChunks(docId, guarded);
  }

  // Build QuestionChunks from numbered/unnumbered blocks
  const numberedChunks = blocks.map((b, idx) =>
    parseQuestionBlock(docId, docName, b, idx, blocks.length, pageRanges)
  );

  // Link each section's answer key to questions belonging to that section (fallback to global map)
  const extraUnparsedChunks: QuestionChunk[] = [];
  if (answerSections.length > 0) {
    for (let bIdx = 0; bIdx < numberedChunks.length; bIdx++) {
      const chunk = numberedChunks[bIdx];
      if (chunk.answer || !chunk.questionNumber) continue;

      const secIdx = blockSectionTag[bIdx];
      const sec = answerSections[secIdx] ?? answerSections[answerSections.length - 1];
      if (sec) {
        const linked = sec.map.get(chunk.questionNumber);
        if (linked) {
          chunk.answer = linked;
        }
      }
    }

    // Preserve any non-pair prose inside answer sections so zero text is ever lost
    for (const sec of answerSections) {
      if (sec.unparsedLines.length > 0) {
        const extraText = sec.unparsedLines.join('\n').trim();
        if (extraText) {
          const offset = lineOffsets[sec.headerIdx] ?? 0;
          const pageInfo = findPageInfo(offset, pageRanges);
          extraUnparsedChunks.push({
            id: `${docId}#extra`,
            docId,
            docName,
            index: 0,
            totalInDoc: 1,
            stem: extraText,
            options: [],
            rawText: extraText,
            startOffset: offset,
            endOffset: offset + extraText.length,
            pageNumber: pageInfo?.pageNumber,
            lineStart: sec.headerIdx + 1,
            lineEnd: sec.endIdx
          });
        }
      }
    }
  }

  // Interleave any substantive pre-block / gap chunks in their exact document order
  const combined: QuestionChunk[] = [];
  let gapCursor = 0;
  for (let bIdx = 0; bIdx < numberedChunks.length; bIdx++) {
    while (gapCursor < preBlockChunks.length && preBlockChunks[gapCursor].afterBlockCount <= bIdx) {
      combined.push(preBlockChunks[gapCursor].chunk);
      gapCursor++;
    }
    combined.push(numberedChunks[bIdx]);
  }
  while (gapCursor < preBlockChunks.length) {
    combined.push(preBlockChunks[gapCursor].chunk);
    gapCursor++;
  }
  combined.push(...extraUnparsedChunks);

  const guarded = splitGiantChunks(combined, pageRanges);
  return finalizeChunks(docId, guarded);
}

function finalizeChunks(docId: string, chunks: QuestionChunk[]): QuestionChunk[] {
  const total = chunks.length;
  return chunks.map((chunk, idx) => ({
    ...chunk,
    id: `${docId}#${idx}`,
    index: idx,
    totalInDoc: total
  }));
}
