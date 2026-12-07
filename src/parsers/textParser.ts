import type { ParsedPage, StructuredRow } from '../types/index.js';
import { decodeBufferToText, decodeXmlEntities } from './encoding.js';

export function parsePlainText(buffer: ArrayBuffer): ParsedPage[] {
  const text = decodeBufferToText(buffer).replace(/\r\n?/g, '\n');
  return [{ text, pageNumber: 1 }];
}

export function parseHtmlText(html: string): ParsedPage[] {
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\s*(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/\s*(?:p|div|li|tr|h[1-6]|blockquote|section|article)\s*>/gi, '\n')
    .replace(/<\/\s*(?:td|th)\s*>/gi, ' | ')
    .replace(/<[^>]+>/g, '');

  const decoded = decodeXmlEntities(cleaned)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return [{ text: decoded, pageNumber: 1 }];
}

export function parseHtml(buffer: ArrayBuffer): ParsedPage[] {
  return parseHtmlText(decodeBufferToText(buffer));
}

const RTF_SKIP_DESTINATIONS = new Set([
  'fonttbl',
  'colortbl',
  'stylesheet',
  'pict',
  'object',
  'info',
  'header',
  'footer',
  'headerl',
  'headerr',
  'headerf',
  'footerl',
  'footerr',
  'footerf',
  'listtable',
  'listoverridetable',
  'revtbl',
  'rsidtbl',
  'themedata',
  'colorschememapping',
  'latentstyles',
  'datastore',
  'xmlnstbl',
  'fldinst'
]);

/**
 * Pure JS RTF text extractor supporting Unicode `\uN` and GBK/CP936 `\'xx` hex runs.
 */
export function parseRtfText(rtf: string): string {
  interface RtfGroupState {
    uc: number;
    skip: boolean;
  }

  const stack: RtfGroupState[] = [{ uc: 1, skip: false }];
  let out = '';
  let hexBytes: number[] = [];
  let skipFallbackChars = 0;

  let gbkDecoder: TextDecoder;
  try {
    gbkDecoder = new TextDecoder('gb18030');
  } catch {
    gbkDecoder = new TextDecoder('utf-8');
  }

  const flushHex = () => {
    if (hexBytes.length > 0) {
      out += gbkDecoder.decode(new Uint8Array(hexBytes));
      hexBytes = [];
    }
  };

  const current = () => stack[stack.length - 1];

  let i = 0;
  while (i < rtf.length) {
    const ch = rtf[i];

    if (ch === '{') {
      flushHex();
      const top = current();
      stack.push({ uc: top.uc, skip: top.skip });
      skipFallbackChars = 0;
      i++;
      continue;
    }

    if (ch === '}') {
      flushHex();
      if (stack.length > 1) stack.pop();
      skipFallbackChars = 0;
      i++;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      i++;
      continue;
    }

    if (ch === '\\') {
      i++;
      if (i >= rtf.length) break;
      const next = rtf[i];

      // Ignorable destination marker \*
      if (next === '*') {
        flushHex();
        current().skip = true;
        i++;
        continue;
      }

      // Escaped literal characters
      if (next === '\\' || next === '{' || next === '}') {
        flushHex();
        if (!current().skip) {
          if (skipFallbackChars > 0) {
            skipFallbackChars--;
          } else {
            out += next;
          }
        }
        i++;
        continue;
      }

      if (next === '~') {
        flushHex();
        if (!current().skip) out += ' ';
        i++;
        continue;
      }

      if (next === '_' || next === '-') {
        flushHex();
        if (!current().skip) out += '-';
        i++;
        continue;
      }

      // Hex escape \'xx
      if (next === "'") {
        const hex = rtf.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          if (!current().skip) {
            if (skipFallbackChars > 0) {
              skipFallbackChars--;
            } else {
              hexBytes.push(parseInt(hex, 16));
            }
          }
          i += 3;
          continue;
        }
      }

      flushHex();

      // Control word: letters + optional signed integer parameter + optional single space delimiter
      const wordMatch = /^[a-zA-Z]+/.exec(rtf.slice(i));
      if (wordMatch) {
        const word = wordMatch[0];
        i += word.length;
        const paramMatch = /^-?\d+/.exec(rtf.slice(i));
        let param: number | undefined;
        if (paramMatch) {
          param = parseInt(paramMatch[0], 10);
          i += paramMatch[0].length;
        }
        if (rtf[i] === ' ') {
          i++;
        }

        if (RTF_SKIP_DESTINATIONS.has(word)) {
          current().skip = true;
          continue;
        }

        if (current().skip) continue;

        if (word === 'uc' && param !== undefined) {
          current().uc = Math.max(0, param);
        } else if (word === 'u' && param !== undefined) {
          const code = param < 0 ? param + 65536 : param;
          out += String.fromCharCode(code);
          skipFallbackChars = current().uc;
        } else if (word === 'par' || word === 'line' || word === 'row') {
          out += '\n';
        } else if (word === 'tab' || word === 'cell') {
          out += ' | ';
        } else if (word === 'emdash') {
          out += '—';
        } else if (word === 'endash') {
          out += '–';
        } else if (word === 'lquote') {
          out += '‘';
        } else if (word === 'rquote') {
          out += '’';
        } else if (word === 'ldblquote') {
          out += '“';
        } else if (word === 'rdblquote') {
          out += '”';
        }
        continue;
      }

      // Other control symbol
      i++;
      continue;
    }

    flushHex();
    if (!current().skip) {
      if (skipFallbackChars > 0) {
        skipFallbackChars--;
      } else {
        out += ch;
      }
    }
    i++;
  }

  flushHex();
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseRtf(buffer: ArrayBuffer): ParsedPage[] {
  const raw = decodeBufferToText(buffer);
  return [{ text: parseRtfText(raw), pageNumber: 1 }];
}

/**
 * RFC-4180 compliant delimited text parser (handles quotes, escaped quotes, multiline cells).
 */
export function parseDelimitedGrid(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  const clean = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];

    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
      }
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  row.push(cell.trim());
  if (row.some((c) => c.length > 0)) {
    rows.push(row);
  }

  return rows;
}

interface ColumnMapping {
  numberIdx: number;
  typeIdx: number;
  stemIdx: number;
  optionsCombinedIdx: number;
  optionCols: Array<{ letter: string; idx: number }>;
  answerIdx: number;
  analysisIdx: number;
}

function detectHeaderColumns(headerRow: string[]): ColumnMapping | null {
  const map: ColumnMapping = {
    numberIdx: -1,
    typeIdx: -1,
    stemIdx: -1,
    optionsCombinedIdx: -1,
    optionCols: [],
    answerIdx: -1,
    analysisIdx: -1
  };

  headerRow.forEach((rawCol, idx) => {
    const col = rawCol.trim().toLowerCase();
    if (!col) return;

    if (map.numberIdx < 0 && /^(题号|序号|编号|no\.?|id|number)$/i.test(col)) {
      map.numberIdx = idx;
    } else if (map.typeIdx < 0 && /^(题型|类型|试题类型|分类|type|category)$/i.test(col)) {
      map.typeIdx = idx;
    } else if (
      map.stemIdx < 0 &&
      /(题目|题干|问题|试题内容|试题|题面|question|stem|title|subject|prompt)/i.test(col)
    ) {
      map.stemIdx = idx;
    } else if (map.optionsCombinedIdx < 0 && /^(选项|备选项|options|choices)$/i.test(col)) {
      map.optionsCombinedIdx = idx;
    } else if (/^(?:选项\s*|option\s*)?([a-f])$/i.test(col)) {
      const m = /^(?:选项\s*|option\s*)?([a-f])$/i.exec(col);
      if (m) {
        map.optionCols.push({ letter: m[1].toUpperCase(), idx });
      }
    } else if (
      map.answerIdx < 0 &&
      /(答案|参考答案|标准答案|正确答案|answer|ans|key)/i.test(col)
    ) {
      map.answerIdx = idx;
    } else if (
      map.analysisIdx < 0 &&
      /(解析|答案解析|详细解析|解题思路|说明|analysis|explanation)/i.test(col)
    ) {
      map.analysisIdx = idx;
    }
  });

  if (map.stemIdx < 0 && map.answerIdx < 0 && map.optionCols.length === 0) {
    return null;
  }

  // Sort option columns A..F
  map.optionCols.sort((a, b) => a.letter.localeCompare(b.letter));
  return map;
}

/**
 * Shared converter from a 2D table grid (CSV/TSV/XLSX) to StructuredRow[] with header inference.
 */
export function buildStructuredRowsFromGrid(grid: string[][]): StructuredRow[] {
  if (grid.length === 0) return [];

  const headerMap = detectHeaderColumns(grid[0]);
  const startRow = headerMap ? 1 : 0;
  const result: StructuredRow[] = [];

  for (let r = startRow; r < grid.length; r++) {
    const cells = grid[r];
    if (!cells || !cells.some((c) => c.trim().length > 0)) continue;

    if (headerMap) {
      const qNum = headerMap.numberIdx >= 0 ? cells[headerMap.numberIdx]?.trim() : undefined;
      const qType = headerMap.typeIdx >= 0 ? cells[headerMap.typeIdx]?.trim() : undefined;
      const stem =
        headerMap.stemIdx >= 0
          ? (cells[headerMap.stemIdx] ?? '').trim()
          : cells.filter(Boolean).join(' | ');
      const answer =
        headerMap.answerIdx >= 0 ? cells[headerMap.answerIdx]?.trim() || undefined : undefined;
      const analysis =
        headerMap.analysisIdx >= 0 ? cells[headerMap.analysisIdx]?.trim() || undefined : undefined;

      const options: string[] = [];
      for (const oc of headerMap.optionCols) {
        const val = cells[oc.idx]?.trim();
        if (val) {
          options.push(`${oc.letter}. ${val}`);
        }
      }
      if (options.length === 0 && headerMap.optionsCombinedIdx >= 0) {
        const rawOpts = cells[headerMap.optionsCombinedIdx]?.trim();
        if (rawOpts) {
          for (const line of rawOpts.split(/[\n|；;]+/)) {
            const t = line.trim();
            if (t) options.push(t);
          }
        }
      }

      if (!stem && options.length === 0 && !answer) continue;

      const parts: string[] = [];
      const prefix = [qNum ? `${qNum}.` : '', qType ? `【${qType}】` : '']
        .filter(Boolean)
        .join(' ');
      parts.push(prefix ? `${prefix} ${stem}` : stem);
      if (options.length > 0) parts.push(...options);
      if (answer) parts.push(`答案：${answer}`);
      if (analysis) parts.push(`解析：${analysis}`);

      result.push({
        questionNumber: qNum || undefined,
        questionType: qType || undefined,
        stem: stem || parts[0],
        options,
        answer,
        analysis,
        rowNumber: r + 1,
        rawText: parts.join('\n')
      });
    } else {
      const nonEmpty = cells.map((c) => c.trim()).filter(Boolean);
      const rawText = nonEmpty.join(' | ');
      result.push({
        stem: rawText,
        options: [],
        rowNumber: r + 1,
        rawText
      });
    }
  }

  return result;
}

export function parseCsv(buffer: ArrayBuffer, delimiter: ',' | '\t' = ','): ParsedPage[] {
  const text = decodeBufferToText(buffer);
  const grid = parseDelimitedGrid(text, delimiter);
  const structuredRows = buildStructuredRowsFromGrid(grid);
  return [
    {
      text: structuredRows.map((r) => r.rawText).join('\n\n'),
      pageNumber: 1,
      structuredRows
    }
  ];
}

export function parseQuizJson(buffer: ArrayBuffer): ParsedPage[] {
  const text = decodeBufferToText(buffer).trim();
  if (!text) return [];

  try {
    const parsed: unknown = JSON.parse(text);
    let items: unknown[] | null = null;

    if (Array.isArray(parsed)) {
      items = parsed;
    } else if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      for (const key of ['questions', 'items', 'data', 'list', 'rows', 'records']) {
        if (Array.isArray(obj[key])) {
          items = obj[key] as unknown[];
          break;
        }
      }
    }

    if (items && items.length > 0 && typeof items[0] === 'object' && items[0] !== null) {
      const structuredRows: StructuredRow[] = [];

      items.forEach((rawItem, idx) => {
        if (!rawItem || typeof rawItem !== 'object') return;
        const item = rawItem as Record<string, unknown>;

        const pickStr = (keys: string[]): string | undefined => {
          for (const k of keys) {
            const val = item[k];
            if (typeof val === 'string' && val.trim()) return val.trim();
            if (typeof val === 'number') return String(val);
          }
          return undefined;
        };

        const stem = pickStr(['stem', 'question', 'title', 'content', '题目', '题干', '问题', 'subject']);
        if (!stem) return;

        const qNum = pickStr(['questionNumber', 'number', 'no', 'id', '题号', '序号']);
        const qType = pickStr(['questionType', 'type', 'category', '题型', '类型']);
        const answer = pickStr(['answer', 'ans', 'correctAnswer', 'key', '答案', '参考答案', '正确答案']);
        const analysis = pickStr(['analysis', 'explanation', 'explain', '解析', '答案解析']);

        const options: string[] = [];
        const rawOptions = item.options ?? item.choices ?? item['选项'];
        if (Array.isArray(rawOptions)) {
          rawOptions.forEach((opt, optIdx) => {
            if (typeof opt === 'string' && opt.trim()) {
              const trimmed = opt.trim();
              if (/^[A-Fa-f][.、:：\s]/.test(trimmed)) {
                options.push(trimmed);
              } else {
                const letter = String.fromCharCode(65 + optIdx);
                options.push(`${letter}. ${trimmed}`);
              }
            }
          });
        } else if (rawOptions && typeof rawOptions === 'object') {
          for (const [k, v] of Object.entries(rawOptions as Record<string, unknown>)) {
            if (v !== undefined && v !== null) {
              options.push(`${k.toUpperCase()}. ${String(v).trim()}`);
            }
          }
        } else {
          // Check individual A/B/C/D keys
          for (const letter of ['A', 'B', 'C', 'D', 'E', 'F']) {
            const v = pickStr([letter, letter.toLowerCase(), `option${letter}`, `选项${letter}`]);
            if (v) options.push(`${letter}. ${v}`);
          }
        }

        const parts: string[] = [];
        const prefix = [qNum ? `${qNum}.` : '', qType ? `【${qType}】` : '']
          .filter(Boolean)
          .join(' ');
        parts.push(prefix ? `${prefix} ${stem}` : stem);
        if (options.length > 0) parts.push(...options);
        if (answer) parts.push(`答案：${answer}`);
        if (analysis) parts.push(`解析：${analysis}`);

        structuredRows.push({
          questionNumber: qNum,
          questionType: qType,
          stem,
          options,
          answer,
          analysis,
          rowNumber: idx + 1,
          rawText: parts.join('\n')
        });
      });

      if (structuredRows.length > 0) {
        return [
          {
            text: structuredRows.map((r) => r.rawText).join('\n\n'),
            pageNumber: 1,
            structuredRows
          }
        ];
      }
    }
  } catch {
    // Fall back to plain text if invalid JSON
  }

  return [{ text, pageNumber: 1 }];
}
