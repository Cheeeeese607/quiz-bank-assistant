import JSZip from 'jszip';
import type { ParsedPage } from '../types/index.js';
import { decodeXmlEntities } from './encoding.js';
import { buildStructuredRowsFromGrid } from './textParser.js';

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
  let siMatch: RegExpExecArray | null;

  while ((siMatch = siRe.exec(xml)) !== null) {
    const inner = siMatch[1];
    // Collect all <t> elements inside <si> (handles both plain and rich-text <r><t>)
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
    let tMatch: RegExpExecArray | null;
    let text = '';
    while ((tMatch = tRe.exec(inner)) !== null) {
      text += decodeXmlEntities(tMatch[1]);
    }
    strings.push(text);
  }

  return strings;
}

function parseSheetGrid(xml: string, sharedStrings: string[]): string[][] {
  const grid: string[][] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowXml = rowMatch[1];
    const rowArr: string[] = [];
    let fallbackCol = 0;

    const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi;
    let cellMatch: RegExpExecArray | null;

    while ((cellMatch = cellRe.exec(rowXml)) !== null) {
      const attrs = cellMatch[1];
      const body = cellMatch[2];

      const refMatch = /\br=["']([A-Z]+)\d+["']/i.exec(attrs);
      const colIdx = refMatch ? colLettersToIndex(refMatch[1].toUpperCase()) : fallbackCol;
      fallbackCol = colIdx + 1;

      const typeMatch = /\bt=["']([^"']+)["']/i.exec(attrs);
      const cellType = typeMatch ? typeMatch[1] : 'n';

      let val = '';
      if (cellType === 'inlineStr') {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(body)) !== null) {
          val += decodeXmlEntities(tm[1]);
        }
      } else {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(body);
        const rawVal = vMatch ? decodeXmlEntities(vMatch[1].trim()) : '';
        if (cellType === 's') {
          const sIdx = parseInt(rawVal, 10);
          val = !Number.isNaN(sIdx) && sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : '';
        } else if (cellType === 'b') {
          val = rawVal === '1' ? 'TRUE' : 'FALSE';
        } else {
          val = rawVal;
        }
      }

      while (rowArr.length <= colIdx) {
        rowArr.push('');
      }
      rowArr[colIdx] = val.trim();
    }

    if (rowArr.some((c) => c.length > 0)) {
      grid.push(rowArr);
    }
  }

  return grid;
}

interface SheetRef {
  name: string;
  target: string;
}

async function resolveWorkbookSheets(zip: JSZip): Promise<SheetRef[]> {
  const wbFile = zip.file('xl/workbook.xml');
  const relsFile = zip.file('xl/_rels/workbook.xml.rels');

  const relMap = new Map<string, string>();
  if (relsFile) {
    const relsXml = await relsFile.async('string');
    const relRe = /<Relationship\b([^>]+)\/?>/gi;
    let m: RegExpExecArray | null;
    while ((m = relRe.exec(relsXml)) !== null) {
      const attrs = m[1];
      const idM = /\bId=["']([^"']+)["']/i.exec(attrs);
      const targetM = /\bTarget=["']([^"']+)["']/i.exec(attrs);
      if (idM && targetM) {
        let target = targetM[1].replace(/\\/g, '/');
        if (target.startsWith('/')) target = target.slice(1);
        if (!target.startsWith('xl/')) target = `xl/${target}`;
        relMap.set(idM[1], target);
      }
    }
  }

  const sheets: SheetRef[] = [];
  if (wbFile) {
    const wbXml = await wbFile.async('string');
    const sheetRe = /<sheet\b([^>]+)\/?>/gi;
    let m: RegExpExecArray | null;
    while ((m = sheetRe.exec(wbXml)) !== null) {
      const attrs = m[1];
      const nameM = /\bname=["']([^"']+)["']/i.exec(attrs);
      const rIdM = /\br:id=["']([^"']+)["']/i.exec(attrs);
      const sheetIdM = /\bsheetId=["'](\d+)["']/i.exec(attrs);
      const name = nameM ? decodeXmlEntities(nameM[1]) : `Sheet${sheets.length + 1}`;
      const target =
        (rIdM && relMap.get(rIdM[1])) ||
        (sheetIdM ? `xl/worksheets/sheet${sheetIdM[1]}.xml` : `xl/worksheets/sheet${sheets.length + 1}.xml`);
      sheets.push({ name, target });
    }
  }

  if (sheets.length > 0) return sheets;

  // Fallback: enumerate all xl/worksheets/sheet*.xml files
  const found: SheetRef[] = [];
  zip.forEach((relPath) => {
    if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(relPath)) {
      found.push({ name: relPath.split('/').pop() ?? relPath, target: relPath });
    }
  });
  found.sort((a, b) => a.target.localeCompare(b.target));
  return found;
}

export async function parseXlsx(buffer: ArrayBuffer): Promise<ParsedPage[]> {
  const zip = await JSZip.loadAsync(buffer);
  const sharedFile = zip.file('xl/sharedStrings.xml');
  const sharedStrings = sharedFile ? parseSharedStrings(await sharedFile.async('string')) : [];

  const sheets = await resolveWorkbookSheets(zip);
  const pages: ParsedPage[] = [];

  for (let i = 0; i < sheets.length; i++) {
    const sheet = sheets[i];
    const sheetFile = zip.file(sheet.target);
    if (!sheetFile) continue;

    const sheetXml = await sheetFile.async('string');
    const grid = parseSheetGrid(sheetXml, sharedStrings);
    const structuredRows = buildStructuredRowsFromGrid(grid);
    if (structuredRows.length === 0) continue;

    pages.push({
      text: structuredRows.map((r) => r.rawText).join('\n\n'),
      pageNumber: i + 1,
      sheetName: sheet.name,
      structuredRows
    });
  }

  return pages;
}
