import JSZip from 'jszip';
import type { ParsedPage } from '../types/index.js';
import { decodeXmlEntities } from './encoding.js';

interface LevelDef {
  numFmt: string;
  start: number;
  lvlText: string;
}

export interface NumberingMap {
  numToAbstract: Map<string, string>;
  abstractLevels: Map<string, Map<number, LevelDef>>;
  startOverrides: Map<string, Map<number, number>>;
}

function readAttr(attrs: string, attrName: string): string | undefined {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b${escaped}=["']([^"']*)["']`, 'i');
  const m = re.exec(attrs);
  return m ? decodeXmlEntities(m[1]) : undefined;
}

/**
 * Parse `word/numbering.xml` so Word automatic numbered lists (`<w:numPr>`) can be reconstructed.
 */
export function parseNumberingXml(xml: string): NumberingMap {
  const numToAbstract = new Map<string, string>();
  const abstractLevels = new Map<string, Map<number, LevelDef>>();
  const startOverrides = new Map<string, Map<number, number>>();

  const absRe = /<w:abstractNum\b([^>]*)>([\s\S]*?)<\/w:abstractNum>/gi;
  let absM: RegExpExecArray | null;
  while ((absM = absRe.exec(xml)) !== null) {
    const absId = readAttr(absM[1], 'w:abstractNumId');
    if (!absId) continue;

    const lvlMap = new Map<number, LevelDef>();
    const lvlRe = /<w:lvl\b([^>]*)>([\s\S]*?)<\/w:lvl>/gi;
    let lvlM: RegExpExecArray | null;
    while ((lvlM = lvlRe.exec(absM[2])) !== null) {
      const ilvlStr = readAttr(lvlM[1], 'w:ilvl') ?? '0';
      const ilvl = parseInt(ilvlStr, 10);
      if (Number.isNaN(ilvl)) continue;

      const body = lvlM[2];
      const startM = /<w:start\b([^>]+)\/?>/i.exec(body);
      const numFmtM = /<w:numFmt\b([^>]+)\/?>/i.exec(body);
      const lvlTextM = /<w:lvlText\b([^>]+)\/?>/i.exec(body);

      const start = parseInt((startM && readAttr(startM[1], 'w:val')) ?? '1', 10);
      const numFmt = (numFmtM && readAttr(numFmtM[1], 'w:val')) ?? 'decimal';
      const lvlText = (lvlTextM && readAttr(lvlTextM[1], 'w:val')) ?? `%${ilvl + 1}.`;

      lvlMap.set(ilvl, {
        numFmt,
        start: Number.isNaN(start) ? 1 : start,
        lvlText
      });
    }
    abstractLevels.set(absId, lvlMap);
  }

  const numRe = /<w:num\b([^>]*)>([\s\S]*?)<\/w:num>/gi;
  let numM: RegExpExecArray | null;
  while ((numM = numRe.exec(xml)) !== null) {
    const numId = readAttr(numM[1], 'w:numId');
    if (!numId) continue;
    const body = numM[2];
    const absRefM = /<w:abstractNumId\b([^>]+)\/?>/i.exec(body);
    const absId = absRefM ? readAttr(absRefM[1], 'w:val') : undefined;
    if (absId) {
      numToAbstract.set(numId, absId);
    }

    const ovrRe = /<w:lvlOverride\b([^>]*)>([\s\S]*?)<\/w:lvlOverride>/gi;
    let ovrM: RegExpExecArray | null;
    while ((ovrM = ovrRe.exec(body)) !== null) {
      const ilvl = parseInt(readAttr(ovrM[1], 'w:ilvl') ?? '0', 10);
      const startOvrM = /<w:startOverride\b([^>]+)\/?>/i.exec(ovrM[2]);
      const startVal = parseInt((startOvrM && readAttr(startOvrM[1], 'w:val')) ?? '', 10);
      if (!Number.isNaN(ilvl) && !Number.isNaN(startVal)) {
        let map = startOverrides.get(numId);
        if (!map) {
          map = new Map();
          startOverrides.set(numId, map);
        }
        map.set(ilvl, startVal);
      }
    }
  }

  return { numToAbstract, abstractLevels, startOverrides };
}

function formatCounterValue(value: number, numFmt: string): string {
  if (numFmt === 'upperLetter') {
    const idx = ((value - 1) % 26) + 1;
    return String.fromCharCode(64 + idx);
  }
  if (numFmt === 'lowerLetter') {
    const idx = ((value - 1) % 26) + 1;
    return String.fromCharCode(96 + idx);
  }
  return String(value);
}

interface ParaState {
  parts: string[];
  numId?: string;
  ilvl: number;
  inPPr: boolean;
  inNumPr: boolean;
}

const ALREADY_NUMBERED_RE =
  /^\s*(?:第?\s*\d{1,5}\s*[.、．)）:：\s]|[（(\[【]\s*\d{1,5}\s*[)）\]】]|[A-Fa-f][.、．)）:：\s])/;

/**
 * Pure XML text walker for WordprocessingML (`word/document.xml` & footnotes).
 * Works identically in Node, Service Workers, and DOM without relying on DOMParser.
 * Preserves paragraph breaks, table rows/cells, Word auto-numbering (`<w:numPr>`),
 * and avoids `<mc:Fallback>` duplication.
 */
export function extractWordXmlText(xml: string, numbering?: NumberingMap): string {
  // Strip <mc:Fallback>...</mc:Fallback> blocks so shape text boxes aren't read twice
  const cleanedXml = xml.replace(/<mc:Fallback[\s\S]*?<\/mc:Fallback>/gi, '');

  const out: string[] = [];
  const paraStack: ParaState[] = [];
  const counters = new Map<string, Map<number, number>>();

  let inTextNode = false;
  let inTableRow = false;
  let cellIndexInRow = 0;

  const pushText = (txt: string) => {
    const topPara = paraStack[paraStack.length - 1];
    if (topPara) {
      topPara.parts.push(txt);
    } else {
      out.push(txt);
    }
  };

  const formatAutoPrefix = (numId: string, ilvl: number): string => {
    const absId = numbering?.numToAbstract.get(numId);
    const levelDef = absId ? numbering?.abstractLevels.get(absId)?.get(ilvl) : undefined;
    const numFmt = levelDef?.numFmt ?? (ilvl === 1 ? 'upperLetter' : 'decimal');

    if (numFmt === 'bullet' || numFmt === 'none') {
      return '';
    }

    let levelCounters = counters.get(numId);
    if (!levelCounters) {
      levelCounters = new Map();
      counters.set(numId, levelCounters);
    }

    const startOverride = numbering?.startOverrides.get(numId)?.get(ilvl);
    const start = startOverride ?? levelDef?.start ?? 1;

    const prev = levelCounters.get(ilvl);
    const nextVal = prev === undefined ? start : prev + 1;
    levelCounters.set(ilvl, nextVal);

    // Reset sub-level counters when outer level advances
    for (const key of Array.from(levelCounters.keys())) {
      if (key > ilvl) {
        levelCounters.delete(key);
      }
    }

    const formatted = formatCounterValue(nextVal, numFmt);
    const lvlText = levelDef?.lvlText ?? `%${ilvl + 1}.`;
    const placeholder = `%${ilvl + 1}`;
    if (lvlText.includes(placeholder)) {
      // Replace e.g. "(%1)" -> "(1)", "%1." -> "1.", "%1、" -> "1、"
      return `${lvlText.replace(placeholder, formatted).replace(/%\d+/g, '')} `;
    }
    return `${formatted}. `;
  };

  const tagRe = /<([^>]+)>|([^<]+)/g;
  let m: RegExpExecArray | null;

  while ((m = tagRe.exec(cleanedXml)) !== null) {
    if (m[2] !== undefined) {
      if (inTextNode) {
        pushText(decodeXmlEntities(m[2]));
      }
      continue;
    }

    const rawTag = m[1].trim();
    if (!rawTag || rawTag.startsWith('?') || rawTag.startsWith('!')) continue;

    const isClosing = rawTag.startsWith('/');
    const isSelfClosing = rawTag.endsWith('/');
    const nameMatch = /^\/?([^\s/>]+)/.exec(rawTag);
    if (!nameMatch) continue;
    const tagName = nameMatch[1];
    const attrs = rawTag.slice(nameMatch[0].length, isSelfClosing ? -1 : undefined);
    const topPara = paraStack[paraStack.length - 1];

    if (tagName === 'w:t') {
      if (!isSelfClosing) {
        inTextNode = !isClosing;
      }
    } else if (tagName === 'w:tr') {
      if (!isClosing && !isSelfClosing) {
        inTableRow = true;
        cellIndexInRow = 0;
      } else if (isClosing) {
        inTableRow = false;
        out.push('\n');
      }
    } else if (tagName === 'w:tc') {
      if (!isClosing && !isSelfClosing) {
        if (inTableRow && cellIndexInRow > 0) {
          out.push(' | ');
        }
        cellIndexInRow++;
      }
    } else if (tagName === 'w:p') {
      if (!isClosing && !isSelfClosing) {
        paraStack.push({
          parts: [],
          ilvl: 0,
          inPPr: false,
          inNumPr: false
        });
      } else if (isClosing) {
        const finished = paraStack.pop();
        if (finished) {
          let pText = finished.parts.join('');
          if (
            pText.trim() &&
            finished.numId &&
            finished.numId !== '0' &&
            !ALREADY_NUMBERED_RE.test(pText)
          ) {
            const prefix = formatAutoPrefix(finished.numId, finished.ilvl);
            if (prefix) {
              pText = `${prefix}${pText.trimStart()}`;
            }
          }
          if (paraStack.length > 0) {
            // Nested paragraph (e.g. inside text box)
            paraStack[paraStack.length - 1].parts.push(`${pText}\n`);
          } else {
            out.push(pText);
            if (!inTableRow) {
              out.push('\n');
            } else {
              const last = out[out.length - 1];
              if (last && !last.endsWith('\n') && !last.endsWith(' | ') && !last.endsWith(' ')) {
                out.push(' ');
              }
            }
          }
        }
      } else if (isSelfClosing) {
        if (!inTableRow) out.push('\n');
      }
    } else if (tagName === 'w:pPr' && topPara && !isSelfClosing) {
      topPara.inPPr = !isClosing;
    } else if (tagName === 'w:numPr' && topPara && topPara.inPPr && !isSelfClosing) {
      topPara.inNumPr = !isClosing;
    } else if (tagName === 'w:numId' && topPara && topPara.inNumPr) {
      const val = readAttr(attrs, 'w:val');
      if (val !== undefined) topPara.numId = val;
    } else if (tagName === 'w:ilvl' && topPara && topPara.inNumPr) {
      const val = parseInt(readAttr(attrs, 'w:val') ?? '0', 10);
      if (!Number.isNaN(val)) topPara.ilvl = val;
    } else if (tagName === 'w:br' || tagName === 'w:cr') {
      pushText('\n');
    } else if (tagName === 'w:tab') {
      pushText(' ');
    }
  }

  return out
    .join('')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\|/g, ' |')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function parseDocx(buffer: ArrayBuffer): Promise<ParsedPage[]> {
  const zip = await JSZip.loadAsync(buffer);
  const docFile = zip.file('word/document.xml');
  if (!docFile) {
    throw new Error('无效的 DOCX 文件：缺少 word/document.xml');
  }

  const numberingFile = zip.file('word/numbering.xml');
  const numbering = numberingFile
    ? parseNumberingXml(await numberingFile.async('string'))
    : undefined;

  const parts: string[] = [];
  const mainXml = await docFile.async('string');
  const mainText = extractWordXmlText(mainXml, numbering);
  if (mainText) parts.push(mainText);

  for (const extraPath of ['word/footnotes.xml', 'word/endnotes.xml']) {
    const extraFile = zip.file(extraPath);
    if (extraFile) {
      const extraXml = await extraFile.async('string');
      const extraText = extractWordXmlText(extraXml, numbering);
      if (extraText) parts.push(extraText);
    }
  }

  const combined = parts.join('\n\n').trim();
  return combined ? [{ text: combined, pageNumber: 1 }] : [];
}
