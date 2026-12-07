import * as CFB from 'cfb';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { parseFile } from '../src/parsers/index.js';

function strToBuf(str: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(str);
  const out = new Uint8Array(bytes.length);
  out.set(bytes);
  return out.buffer;
}

/**
 * Build a minimal genuine OLE2/CFB binary `.doc` file with FIB + 1Table Clx/PlcPcd
 * containing both uncompressed UTF-16LE Chinese text and compressed CP1252 ASCII text.
 */
function buildGenuineOle2Doc(chineseText: string, asciiText: string): ArrayBuffer {
  const cfb = CFB.utils.cfb_new();

  // Encode piece 1 (UTF-16LE Chinese) at WordDocument offset 0x400
  const utf16Bytes = new Uint8Array(chineseText.length * 2);
  for (let i = 0; i < chineseText.length; i++) {
    const code = chineseText.charCodeAt(i);
    utf16Bytes[i * 2] = code & 0xff;
    utf16Bytes[i * 2 + 1] = (code >> 8) & 0xff;
  }

  // Encode piece 2 (compressed CP1252) at WordDocument offset 0x800 (fc = 0x800 * 2 | 0x40000000)
  const asciiBytes = new TextEncoder().encode(asciiText);

  const wordDoc = new Uint8Array(0x800 + asciiBytes.length + 32);
  const wdView = new DataView(wordDoc.buffer);
  // FIB wIdent & flags (fWhichTblStm = 0x0200 -> 1Table)
  wdView.setUint16(0x0000, 0xa5ec, true);
  wdView.setUint16(0x000a, 0x0200, true);
  // Standard FIB lengths: csw=14 at 0x0020, cslw=22 at 0x003E, cbRgFcLcb=93 at 0x0098
  wdView.setUint16(0x0020, 14, true);
  wdView.setUint16(0x003e, 22, true);
  // ccpText at 0x004C
  const totalChars = chineseText.length + asciiText.length;
  wdView.setUint32(0x004c, totalChars, true);
  wdView.setUint16(0x0098, 93, true);

  wordDoc.set(utf16Bytes, 0x400);
  wordDoc.set(asciiBytes, 0x800);

  // Build 1Table Clx -> 0x02 Pcdt -> PlcPcd with 2 pieces
  // PlcPcd size = 4*(2+1) + 8*2 = 12 + 16 = 28 bytes
  const lcbPlcPcd = 28;
  const tableStream = new Uint8Array(5 + lcbPlcPcd);
  const tblView = new DataView(tableStream.buffer);
  tableStream[0] = 0x02; // clxt = Pcdt
  tblView.setUint32(1, lcbPlcPcd, true);
  // CPs: 0, chineseText.length, totalChars
  tblView.setUint32(5, 0, true);
  tblView.setUint32(9, chineseText.length, true);
  tblView.setUint32(13, totalChars, true);
  // Pcd 0 (8 bytes at offset 17): fc at +2 = 0x400 (uncompressed)
  tblView.setUint32(17 + 2, 0x0400, true);
  // Pcd 1 (8 bytes at offset 25): fc at +2 = (0x800 * 2) | 0x40000000 (compressed)
  tblView.setUint32(25 + 2, (0x0800 * 2) | 0x40000000, true);

  // Point FIB (fcClx, lcbClx) at 0x01A2, 0x01A6
  wdView.setUint32(0x01a2, 0, true);
  wdView.setUint32(0x01a6, tableStream.length, true);

  CFB.utils.cfb_add(cfb, 'WordDocument', Array.from(wordDoc));
  CFB.utils.cfb_add(cfb, '1Table', Array.from(tableStream));

  const out = CFB.write(cfb, { type: 'array' }) as number[] | Uint8Array;
  const u8 = out instanceof Uint8Array ? out : new Uint8Array(out);
  const copy = new Uint8Array(u8.length);
  copy.set(u8);
  return copy.buffer;
}

/**
 * Build a minimal valid PDF 1.4 buffer containing real selectable text.
 */
function buildMinimalPdf(lines: string[]): ArrayBuffer {
  const streamLines = ['BT', '/F1 12 Tf', '50 750 Td', '16 TL'];
  for (const line of lines) {
    const escaped = line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    streamLines.push(`(${escaped}) Tj T*`);
  }
  streamLines.push('ET');
  const streamBody = streamLines.join('\n');

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${streamBody.length} >>\nstream\n${streamBody}\nendstream\nendobj\n`
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

  return strToBuf(pdf);
}

describe('multi-format parsers', () => {
  it('parses UTF-8 and GBK encoded TXT files', async () => {
    const utf8 = await parseFile(
      'utf8.txt',
      strToBuf('1. 我国最高权力机关是（ ）。\nA. 国务院\nB. 全国人大\n答案：B\n\n2. 第二题测试\n答案：A'),
      'd_utf8'
    );
    expect(utf8.chunks.length).toBe(2);
    expect(utf8.chunks[0].answer).toBe('B');

    // GBK bytes for "1. 中国测试\n答案：A\n2. 题目二\n答案：B"
    const gbkBytes = new Uint8Array([
      0x31, 0x2e, 0x20, 0xd6, 0xd0, 0xb9, 0xfa, 0xb2, 0xe2, 0xca, 0xd4, 0x0a,
      0xb4, 0xf0, 0xb0, 0xb8, 0xa3, 0xba, 0x41, 0x0a,
      0x32, 0x2e, 0x20, 0xcc, 0xe2, 0xc4, 0xbf, 0xb6, 0xfe, 0x0a,
      0xb4, 0xf0, 0xb0, 0xb8, 0xa3, 0xba, 0x42
    ]);
    const gbkCopy = new Uint8Array(gbkBytes.length);
    gbkCopy.set(gbkBytes);
    const gbk = await parseFile('gbk.txt', gbkCopy.buffer, 'd_gbk');
    expect(gbk.chunks.length).toBe(2);
    expect(gbk.chunks[0].stem).toContain('中国测试');
    expect(gbk.chunks[0].answer).toBe('A');
  });

  it('parses CSV with quoted multiline cells and maps headers', async () => {
    const csvContent = [
      '题号,题型,题目,选项A,选项B,答案,解析',
      '1,单选,"第一行内容\n第二行补充",北京,上海,A,"北京是首都"'
    ].join('\n');
    const res = await parseFile('bank.csv', strToBuf(csvContent), 'd_csv');
    expect(res.chunks.length).toBe(1);
    expect(res.chunks[0].questionNumber).toBe('1');
    expect(res.chunks[0].stem).toContain('第二行补充');
    expect(res.chunks[0].options).toEqual(['A. 北京', 'B. 上海']);
    expect(res.chunks[0].answer).toBe('A');
    expect(res.chunks[0].analysis).toBe('北京是首都');
  });

  it('parses JSON quiz arrays', async () => {
    const json = JSON.stringify({
      questions: [
        {
          id: '10',
          type: '单选题',
          question: '水的化学式是？',
          options: ['H2O', 'CO2'],
          answer: 'A'
        }
      ]
    });
    const res = await parseFile('quiz.json', strToBuf(json), 'd_json');
    expect(res.chunks.length).toBe(1);
    expect(res.chunks[0].stem).toBe('水的化学式是？');
    expect(res.chunks[0].options).toEqual(['A. H2O', 'B. CO2']);
    expect(res.chunks[0].answer).toBe('A');
  });

  it('parses RTF with Unicode escapes and GBK hex escapes', async () => {
    // \u23466? = 宪, \u27861? = 法; \'d6\'d0\'b9\'fa = 中国
    const rtf = String.raw`{\rtf1\ansi\ansicpg936{\fonttbl{\f0 SimSun;}}\uc1 1. \'d6\'d0\'b9\'fa\u23466?\u27861?\par 答案：A\par 2. 第二题\par 答案：B}`;
    const res = await parseFile('bank.rtf', strToBuf(rtf), 'd_rtf');
    expect(res.chunks.length).toBe(2);
    expect(res.chunks[0].stem).toContain('中国宪法');
    expect(res.chunks[0].answer).toBe('A');
  });

  it('parses DOCX paragraphs and Word tables', async () => {
    const zip = new JSZip();
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:r><w:t>1. DOCX 段落测试题目</w:t></w:r></w:p>
          <w:p><w:r><w:t>答案：C</w:t></w:r></w:p>
          <w:tbl>
            <w:tr>
              <w:tc><w:p><w:r><w:t>2. 表格题目</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>答案：D</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
        </w:body>
      </w:document>`
    );
    const buf = await zip.generateAsync({ type: 'arraybuffer' });
    const res = await parseFile('word.docx', buf, 'd_docx');
    expect(res.chunks.length).toBe(2);
    expect(res.chunks[0].stem).toContain('DOCX 段落测试题目');
    expect(res.chunks[0].answer).toBe('C');
    expect(res.chunks[1].rawText).toContain('表格题目 | 答案：D');
  });

  it('reconstructs Word automatic numbering lists from word/numbering.xml', async () => {
    const zip = new JSZip();
    zip.file(
      'word/numbering.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:abstractNum w:abstractNumId="10">
          <w:lvl w:ilvl="0">
            <w:start w:val="1"/>
            <w:numFmt w:val="decimal"/>
            <w:lvlText w:val="%1."/>
          </w:lvl>
          <w:lvl w:ilvl="1">
            <w:start w:val="1"/>
            <w:numFmt w:val="upperLetter"/>
            <w:lvlText w:val="%2."/>
          </w:lvl>
        </w:abstractNum>
        <w:num w:numId="5">
          <w:abstractNumId w:val="10"/>
        </w:num>
      </w:numbering>`
    );
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p>
            <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr>
            <w:r><w:t>自动编号第一题题目内容？</w:t></w:r>
          </w:p>
          <w:p>
            <w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="5"/></w:numPr></w:pPr>
            <w:r><w:t>选项甲</w:t></w:r>
          </w:p>
          <w:p>
            <w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="5"/></w:numPr></w:pPr>
            <w:r><w:t>选项乙</w:t></w:r>
          </w:p>
          <w:p><w:r><w:t>答案：B</w:t></w:r></w:p>
          <w:p>
            <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr>
            <w:r><w:t>自动编号第二题题目内容？</w:t></w:r>
          </w:p>
          <w:p><w:r><w:t>答案：对</w:t></w:r></w:p>
        </w:body>
      </w:document>`
    );

    const buf = await zip.generateAsync({ type: 'arraybuffer' });
    const res = await parseFile('autonum.docx', buf, 'd_docx_num');
    expect(res.chunks.length).toBe(2);
    expect(res.numberedCount).toBe(2);
    expect(res.coveragePercent).toBe(100);
    expect(res.chunks[0].questionNumber).toBe('1');
    expect(res.chunks[0].options).toEqual(['A. 选项甲', 'B. 选项乙']);
    expect(res.chunks[0].answer).toBe('B');
    expect(res.chunks[1].questionNumber).toBe('2');
    expect(res.chunks[1].answer).toBe('对');
  });

  it('parses XLSX spreadsheets with sharedStrings and sheet names', async () => {
    const zip = new JSZip();
    zip.file(
      'xl/workbook.xml',
      `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <sheets><sheet name="党史竞赛" sheetId="1" r:id="rId1"/></sheets>
      </workbook>`
    );
    zip.file(
      'xl/_rels/workbook.xml.rels',
      `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`
    );
    zip.file(
      'xl/sharedStrings.xml',
      `<sst>
        <si><t>题目</t></si>
        <si><t>答案</t></si>
        <si><t>五四运动爆发于哪一年？</t></si>
        <si><t>1919年</t></si>
      </sst>`
    );
    zip.file(
      'xl/worksheets/sheet1.xml',
      `<worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row>
      </sheetData></worksheet>`
    );

    const buf = await zip.generateAsync({ type: 'arraybuffer' });
    const res = await parseFile('sheet.xlsx', buf, 'd_xlsx');
    expect(res.chunks.length).toBe(1);
    expect(res.chunks[0].sheetName).toBe('党史竞赛');
    expect(res.chunks[0].stem).toBe('五四运动爆发于哪一年？');
    expect(res.chunks[0].answer).toBe('1919年');
  });

  it('parses genuine OLE2 binary .doc as well as disguised HTML/RTF .doc files', async () => {
    const oleBuf = buildGenuineOle2Doc(
      '1. 二进制Word中文题目测试\r答案：B\r2. 另一道题目\r',
      'Answer: C'
    );
    const oleRes = await parseFile('legacy.doc', oleBuf, 'd_doc_ole');
    expect(oleRes.chunks.length).toBe(2);
    expect(oleRes.chunks[0].stem).toContain('二进制Word中文题目测试');
    expect(oleRes.chunks[0].answer).toBe('B');
    expect(oleRes.chunks[1].rawText).toContain('Answer: C');

    const htmlDoc = await parseFile(
      'export.doc',
      strToBuf('<html><body><p>1. HTML伪装DOC测试</p><p>答案：A</p><p>2. 第二题</p><p>答案：B</p></body></html>'),
      'd_doc_html'
    );
    expect(htmlDoc.chunks.length).toBe(2);
    expect(htmlDoc.chunks[0].stem).toContain('HTML伪装DOC测试');

    const rtfDoc = await parseFile(
      'wps.doc',
      strToBuf(String.raw`{\rtf1\ansi 1. RTF Doc Test\par Answer: B\par 2. Second Q\par Answer: C}`),
      'd_doc_rtf'
    );
    expect(rtfDoc.chunks.length).toBe(2);
    expect(rtfDoc.chunks[0].stem).toContain('RTF Doc Test');
  });

  it('parses real PDF buffers through pdfjs-dist', async () => {
    const pdfBuf = buildMinimalPdf([
      '1. Which protocol runs at the application layer?',
      'A. IP  B. TCP  C. HTTP  D. ARP',
      'Answer: C',
      '2. What is the default port for HTTPS?',
      'Answer: 443'
    ]);

    const res = await parseFile('quiz.pdf', pdfBuf, 'd_pdf');
    expect(res.pageCount).toBe(1);
    expect(res.usedOcr).toBe(false);
    expect(res.chunks.length).toBe(2);
    expect(res.chunks[0].pageNumber).toBe(1);
    expect(res.chunks[0].stem).toContain('Which protocol runs at the application layer');
    expect(res.chunks[0].options.length).toBe(4);
    expect(res.chunks[1].stem).toContain('HTTPS');

    const emptyPdf = buildMinimalPdf([]);
    const emptyRes = await parseFile('scanned.pdf', emptyPdf, 'd_pdf_empty');
    expect(emptyRes.warnings.some((w) => w.includes('疑似扫描图片页'))).toBe(true);
  });
});
