import { segmentDocument } from '../core/segmenter.js';
import type { DocFormat, ParseOptions, ParsedDocument, ParsedPage } from '../types/index.js';
import { parseDoc } from './docParser.js';
import { parseDocx } from './docxParser.js';
import { parsePdf } from './pdfParser.js';
import {
  parseCsv,
  parseHtml,
  parsePlainText,
  parseQuizJson,
  parseRtf
} from './textParser.js';
import { parseXlsx } from './xlsxParser.js';

export const SUPPORTED_EXTENSIONS = [
  '.txt',
  '.md',
  '.markdown',
  '.doc',
  '.docx',
  '.pdf',
  '.xlsx',
  '.csv',
  '.tsv',
  '.rtf',
  '.json',
  '.html',
  '.htm'
] as const;

export function detectFormatFromFileName(fileName: string): DocFormat {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'txt':
      return 'txt';
    case 'md':
    case 'markdown':
      return 'md';
    case 'doc':
      return 'doc';
    case 'docx':
      return 'docx';
    case 'pdf':
      return 'pdf';
    case 'xlsx':
      return 'xlsx';
    case 'csv':
      return 'csv';
    case 'tsv':
      return 'tsv';
    case 'rtf':
      return 'rtf';
    case 'json':
      return 'json';
    case 'html':
    case 'htm':
      return 'html';
    default:
      throw new Error(`暂不支持的文件格式：.${ext || '未知'}（支持 TXT/MD/DOC/DOCX/PDF/XLSX/CSV/TSV/RTF/JSON/HTML）`);
  }
}

export async function parseFile(
  fileName: string,
  buffer: ArrayBuffer,
  docId: string,
  options: ParseOptions = {}
): Promise<ParsedDocument> {
  const format = detectFormatFromFileName(fileName);
  let pages: ParsedPage[] = [];
  let usedOcr = false;
  let warnings: string[] = [];

  options.onProgress?.({
    stage: 'parsing',
    message: `正在读取 ${fileName} (${format.toUpperCase()})...`,
    percent: 15
  });

  switch (format) {
    case 'txt':
    case 'md':
      pages = parsePlainText(buffer);
      break;
    case 'html':
      pages = parseHtml(buffer);
      break;
    case 'rtf':
      pages = parseRtf(buffer);
      break;
    case 'csv':
      pages = parseCsv(buffer, ',');
      break;
    case 'tsv':
      pages = parseCsv(buffer, '\t');
      break;
    case 'json':
      pages = parseQuizJson(buffer);
      break;
    case 'docx':
      pages = await parseDocx(buffer);
      break;
    case 'doc':
      pages = await parseDoc(buffer);
      break;
    case 'xlsx':
      pages = await parseXlsx(buffer);
      break;
    case 'pdf': {
      const pdfRes = await parsePdf(buffer, options);
      pages = pdfRes.pages;
      usedOcr = pdfRes.usedOcr;
      warnings = pdfRes.warnings;
      break;
    }
  }

  options.onProgress?.({
    stage: 'segmenting',
    message: '正在智能切分题目与匹配答案...',
    percent: 85
  });

  const chunks = segmentDocument(docId, fileName, pages);
  const charCount = pages.reduce((acc, p) => acc + p.text.length, 0);
  const numberedCount = chunks.filter((c) => Boolean(c.questionNumber)).length;
  const answeredCount = chunks.filter((c) => Boolean(c.answer)).length;

  const sourceNonSpace = pages.reduce(
    (acc, p) => acc + p.text.replace(/\s+/g, '').length,
    0
  );
  const chunkNonSpace = chunks.reduce((acc, c) => {
    let extraAns = 0;
    if (c.answer && !c.rawText.includes(c.answer)) {
      extraAns = c.answer.replace(/\s+/g, '').length + 4;
    }
    return acc + c.rawText.replace(/\s+/g, '').length + extraAns;
  }, 0);
  const coveragePercent =
    sourceNonSpace === 0
      ? 100
      : Math.min(100, Math.round((chunkNonSpace / sourceNonSpace) * 100));

  if (chunks.length === 0) {
    warnings.push('未能从文件中提取到有效文本内容，请确认文件未加密或包含可识别文字。');
  }

  options.onProgress?.({
    stage: 'saving',
    message: `已识别 ${chunks.length} 个题块，正在写入本地索引...`,
    percent: 95
  });

  return {
    format,
    pages,
    chunks,
    usedOcr,
    charCount,
    numberedCount,
    answeredCount,
    coveragePercent,
    pageCount: format === 'pdf' ? pages.length : undefined,
    warnings
  };
}
