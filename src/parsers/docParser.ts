import * as CFB from 'cfb';
import type { ParsedPage } from '../types/index.js';
import { decodeBufferToText } from './encoding.js';
import { parseDocx } from './docxParser.js';
import { parseHtmlText, parseRtf } from './textParser.js';

function readU16(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readI16(bytes: Uint8Array, offset: number): number {
  const v = readU16(bytes, offset);
  return v >= 0x8000 ? v - 0x10000 : v;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function toUint8Array(content: CFB.CFB$Blob): Uint8Array {
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

function decodeCp1252(bytes: Uint8Array): string {
  try {
    return new TextDecoder('windows-1252').decode(bytes);
  } catch {
    return new TextDecoder('latin1').decode(bytes);
  }
}

/**
 * Clean Word binary control characters:
 * - Strip field instructions between 0x13 .. 0x14 while preserving field display value between 0x14 .. 0x15
 * - Convert table cell / row markers (0x07) into readable delimiters
 */
function cleanWordBinaryText(raw: string): string {
  let out = '';
  // Track field stack: false = inside instruction (skip), true = inside display result (keep)
  const fieldStack: boolean[] = [];

  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);

    if (code === 0x13) {
      fieldStack.push(false);
      continue;
    }
    if (code === 0x14) {
      if (fieldStack.length > 0) {
        fieldStack[fieldStack.length - 1] = true;
      }
      continue;
    }
    if (code === 0x15) {
      if (fieldStack.length > 0) {
        fieldStack.pop();
      }
      continue;
    }

    // Skip if any outer field is currently in its instruction phase
    if (fieldStack.some((display) => !display)) {
      continue;
    }

    if (code === 0x07) {
      // Double 0x07 marks end of table row; single 0x07 marks end of cell
      if (raw.charCodeAt(i + 1) === 0x07) {
        out += '\n';
        i++;
      } else {
        out += ' | ';
      }
    } else if (code === 0x0d || code === 0x0b || code === 0x0c) {
      out += '\n';
    } else if (code === 0x09) {
      out += ' ';
    } else if (code === 0x01 || code === 0x08 || code < 0x20) {
      if (code === 0x0a) out += '\n';
    } else {
      out += raw[i];
    }
  }

  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/ \| \n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function fallbackExtractTextFromStream(wordDoc: Uint8Array): string {
  // Scan for UTF-16LE readable CJK/ASCII spans in WordDocument stream as last resort
  const decoded16 = new TextDecoder('utf-16le').decode(wordDoc);
  const runs = decoded16.match(/[\u4e00-\u9fa5A-Za-z0-9，。、；：？！（）()【】《》“”"'.,:;?!\-+% \t\r\n]{6,}/g);
  if (runs && runs.length > 0) {
    const candidate = cleanWordBinaryText(runs.join('\n'));
    if (candidate.length >= 10) return candidate;
  }

  const fallback = decodeBufferToText(wordDoc);
  const asciiCjk = fallback.match(/[\u4e00-\u9fa5A-Za-z0-9，。、；：？！（）()【】.,:;?!\-+% \t\r\n]{8,}/g);
  return asciiCjk ? cleanWordBinaryText(asciiCjk.join('\n')) : '';
}

function extractOle2DocText(bytes: Uint8Array): string {
  const container = CFB.read(bytes, { type: 'array' });
  const wordEntry = CFB.find(container, '/WordDocument') ?? CFB.find(container, 'WordDocument');
  if (!wordEntry || !wordEntry.content) {
    throw new Error('DOC 文件缺少 WordDocument 数据流');
  }

  const wordDoc = toUint8Array(wordEntry.content);
  if (wordDoc.length < 0x1b0) {
    return fallbackExtractTextFromStream(wordDoc);
  }

  const flags = readU16(wordDoc, 0x000a);
  const useTable1 = (flags & 0x0200) !== 0;
  const primaryTableName = useTable1 ? '1Table' : '0Table';
  const secondaryTableName = useTable1 ? '0Table' : '1Table';

  const tableEntry =
    CFB.find(container, `/${primaryTableName}`) ??
    CFB.find(container, primaryTableName) ??
    CFB.find(container, `/${secondaryTableName}`) ??
    CFB.find(container, secondaryTableName);

  if (!tableEntry || !tableEntry.content) {
    return fallbackExtractTextFromStream(wordDoc);
  }
  const tableStream = toUint8Array(tableEntry.content);

  // Locate FibRgFcLcb dynamically from FIB header lengths
  const csw = readU16(wordDoc, 0x0020);
  const cslwOffset = 0x0022 + csw * 2;
  if (cslwOffset + 2 > wordDoc.length) {
    return fallbackExtractTextFromStream(wordDoc);
  }
  const cslw = readU16(wordDoc, cslwOffset);
  const ccpText = cslw >= 4 ? readU32(wordDoc, cslwOffset + 2 + 3 * 4) : 0;

  const cbRgFcLcbOffset = cslwOffset + 2 + cslw * 4;
  if (cbRgFcLcbOffset + 2 > wordDoc.length) {
    return fallbackExtractTextFromStream(wordDoc);
  }
  const cbRgFcLcb = readU16(wordDoc, cbRgFcLcbOffset);

  // Index 33 in FibRgFcLcb97 is (fcClx, lcbClx)
  const clxPairOffset = cbRgFcLcb > 33 ? cbRgFcLcbOffset + 2 + 33 * 8 : 0x01a2;
  if (clxPairOffset + 8 > wordDoc.length) {
    return fallbackExtractTextFromStream(wordDoc);
  }

  const fcClx = readU32(wordDoc, clxPairOffset);
  const lcbClx = readU32(wordDoc, clxPairOffset + 4);
  if (lcbClx === 0 || fcClx + lcbClx > tableStream.length) {
    return fallbackExtractTextFromStream(wordDoc);
  }

  // Parse Clx: skip 0x01 Prc blocks, find 0x02 Pcdt
  let pos = fcClx;
  const clxEnd = fcClx + lcbClx;
  while (pos < clxEnd && tableStream[pos] === 0x01) {
    if (pos + 3 > clxEnd) break;
    const cbGrpprl = readI16(tableStream, pos + 1);
    pos += 3 + Math.max(0, cbGrpprl);
  }

  if (pos + 5 > clxEnd || tableStream[pos] !== 0x02) {
    return fallbackExtractTextFromStream(wordDoc);
  }

  const pcdtLcb = readU32(tableStream, pos + 1);
  const plcPcdStart = pos + 5;
  if (pcdtLcb < 16 || plcPcdStart + pcdtLcb > clxEnd) {
    return fallbackExtractTextFromStream(wordDoc);
  }

  const pieceCount = Math.floor((pcdtLcb - 4) / 12);
  if (pieceCount <= 0) {
    return fallbackExtractTextFromStream(wordDoc);
  }

  const piecesText: string[] = [];
  for (let i = 0; i < pieceCount; i++) {
    const cpStart = readU32(tableStream, plcPcdStart + i * 4);
    const cpEnd = readU32(tableStream, plcPcdStart + (i + 1) * 4);
    if (cpEnd <= cpStart) continue;

    // Limit to main document body if ccpText is valid so headers/footers don't pollute chunks
    if (ccpText > 0 && cpStart >= ccpText) {
      break;
    }
    const effectiveEnd = ccpText > 0 ? Math.min(cpEnd, ccpText) : cpEnd;
    const charCount = effectiveEnd - cpStart;
    if (charCount <= 0) continue;

    const pcdOffset = plcPcdStart + (pieceCount + 1) * 4 + i * 8;
    if (pcdOffset + 8 > plcPcdStart + pcdtLcb) break;

    const fcRaw = readU32(tableStream, pcdOffset + 2);
    const isCompressed = (fcRaw & 0x40000000) !== 0;
    const fc = fcRaw & 0x3fffffff;

    if (isCompressed) {
      const byteStart = Math.floor(fc / 2);
      const byteEnd = Math.min(wordDoc.length, byteStart + charCount);
      if (byteStart < wordDoc.length && byteEnd > byteStart) {
        piecesText.push(decodeCp1252(wordDoc.subarray(byteStart, byteEnd)));
      }
    } else {
      const byteStart = fc;
      const byteEnd = Math.min(wordDoc.length, byteStart + charCount * 2);
      const validLen = byteEnd - byteStart - ((byteEnd - byteStart) % 2);
      if (byteStart < wordDoc.length && validLen > 0) {
        piecesText.push(new TextDecoder('utf-16le').decode(wordDoc.subarray(byteStart, byteStart + validLen)));
      }
    }
  }

  const joined = cleanWordBinaryText(piecesText.join(''));
  return joined || fallbackExtractTextFromStream(wordDoc);
}

function decodeQuotedPrintableUtf8(qp: string): string {
  const unfolded = qp.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(unfolded.charCodeAt(i) & 0xff);
    }
  }
  return decodeBufferToText(new Uint8Array(bytes));
}

function extractMhtmlHtml(raw: string): string {
  const boundaryMatch = /boundary=["']?([^"'\r\n;]+)["']?/i.exec(raw);
  if (!boundaryMatch) return raw;
  const parts = raw.split(`--${boundaryMatch[1]}`);
  for (const part of parts) {
    if (/Content-Type:\s*text\/html/i.test(part)) {
      const splitIdx = part.search(/\r?\n\r?\n/);
      const body = splitIdx >= 0 ? part.slice(splitIdx).trim() : part;
      if (/Content-Transfer-Encoding:\s*quoted-printable/i.test(part)) {
        return decodeQuotedPrintableUtf8(body);
      }
      return body;
    }
  }
  return raw;
}

/**
 * Smart `.doc` parser supporting:
 * - Genuine OLE2/CFB binary `.doc` (Clx/PlcPcd piece-table extraction with UTF-16LE Chinese support)
 * - Disguised `.docx` (ZIP magic bytes)
 * - Disguised RTF `.doc` (`{\rtf`)
 * - Disguised HTML / MHTML `.doc` (`<html` / `MIME-Version:`)
 */
export async function parseDoc(buffer: ArrayBuffer): Promise<ParsedPage[]> {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 4) return [];

  // 1) ZIP / DOCX disguised as .doc
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return parseDocx(buffer);
  }

  // 2) OLE2 Compound File Binary Format (D0 CF 11 E0 A1 B1 1A E1)
  if (
    bytes.length >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  ) {
    const text = extractOle2DocText(bytes);
    return text ? [{ text, pageNumber: 1 }] : [];
  }

  // 3) Text-based disguises (RTF, HTML, MHTML, or plain text saved with .doc extension)
  const headText = decodeBufferToText(bytes.subarray(0, Math.min(bytes.length, 4096))).trimStart();
  if (headText.startsWith('{\\rtf')) {
    return parseRtf(buffer);
  }
  if (/^(?:MIME-Version:|Content-Type:\s*multipart)/i.test(headText)) {
    const full = decodeBufferToText(bytes);
    return parseHtmlText(extractMhtmlHtml(full));
  }
  if (/^(?:<!doctype\s+html|<html|<head|<meta|<body)/i.test(headText)) {
    return parseHtmlText(decodeBufferToText(bytes));
  }

  const plain = decodeBufferToText(bytes).replace(/\r\n?/g, '\n').trim();
  return plain ? [{ text: plain, pageNumber: 1 }] : [];
}
