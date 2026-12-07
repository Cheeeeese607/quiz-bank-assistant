import * as pdfjsLib from 'pdfjs-dist';
import type { ParseOptions, ParsedPage } from '../types/index.js';

interface PositionedText {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface VisualLine {
  y: number;
  height: number;
  items: PositionedText[];
}

function reconstructLinesFromItems(rawItems: unknown[]): string {
  const items: PositionedText[] = [];

  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as {
      str?: string;
      transform?: number[];
      width?: number;
      height?: number;
    };
    if (typeof item.str !== 'string' || item.str.length === 0) continue;

    const transform = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
    const x = transform[4] ?? 0;
    const y = transform[5] ?? 0;
    const height = Math.max(
      8,
      item.height || Math.abs(transform[3]) || Math.abs(transform[0]) || 12
    );
    const width = Math.max(0, item.width ?? item.str.length * height * 0.5);

    items.push({ str: item.str, x, y, width, height });
  }

  if (items.length === 0) return '';

  // Sort top-to-bottom (higher Y is higher up in PDF coordinate space)
  items.sort((a, b) => b.y - a.y || a.x - b.x);

  const lines: VisualLine[] = [];
  for (const item of items) {
    let targetLine: VisualLine | undefined;
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) {
      const candidate = lines[i];
      const tol = Math.max(3, Math.min(candidate.height, item.height) * 0.45);
      if (Math.abs(candidate.y - item.y) <= tol) {
        targetLine = candidate;
        break;
      }
    }
    if (!targetLine) {
      lines.push({ y: item.y, height: item.height, items: [item] });
    } else {
      targetLine.items.push(item);
    }
  }

  lines.sort((a, b) => b.y - a.y);

  const lineStrings: string[] = [];
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    let lineText = '';
    let prevEndX = 0;
    let prevCharWidth = 6;

    for (let i = 0; i < line.items.length; i++) {
      const it = line.items[i];
      const cleanStr = it.str;
      if (!cleanStr) continue;

      if (i > 0) {
        const gap = it.x - prevEndX;
        const spaceThreshold = Math.max(2.5, prevCharWidth * 0.42);
        if (gap > spaceThreshold && !lineText.endsWith(' ') && !cleanStr.startsWith(' ')) {
          lineText += ' ';
        }
      }

      lineText += cleanStr;
      prevEndX = it.x + it.width;
      const len = Math.max(1, cleanStr.trim().length);
      prevCharWidth = Math.max(4, it.width / len || it.height * 0.5);
    }

    const trimmed = lineText.trim();
    if (trimmed) {
      lineStrings.push(trimmed);
    }
  }

  return lineStrings.join('\n');
}

function isBrowserExtensionContext(): boolean {
  return (
    typeof document !== 'undefined' &&
    typeof chrome !== 'undefined' &&
    Boolean(chrome.runtime?.getURL)
  );
}

export async function parsePdf(
  buffer: ArrayBuffer,
  options: ParseOptions = {}
): Promise<{ pages: ParsedPage[]; usedOcr: boolean; warnings: string[] }> {
  const isExt = isBrowserExtensionContext();
  if (isExt) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('pdf.worker.min.mjs');
  }

  const data = new Uint8Array(buffer);
  const loadingTask = pdfjsLib.getDocument({
    data,
    verbosity: pdfjsLib.VerbosityLevel?.ERRORS ?? 0,
    ...(isExt
      ? {
          cMapUrl: chrome.runtime.getURL('cmaps/'),
          cMapPacked: true
        }
      : {
          useWorkerFetch: false,
          isEvalSupported: false
        })
  });

  const pdfDoc = await loadingTask.promise;
  const totalPages = pdfDoc.numPages;
  const pages: ParsedPage[] = [];
  const warnings: string[] = [];
  const scannedPageNumbers: number[] = [];

  try {
    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      options.onProgress?.({
        stage: 'parsing',
        message: `正在解析 PDF 第 ${pageNum} / ${totalPages} 页...`,
        percent: Math.round((pageNum / Math.max(1, totalPages)) * 80)
      });

      const page = await pdfDoc.getPage(pageNum);
      const textContent = await page.getTextContent();
      const pageText = reconstructLinesFromItems(textContent.items);

      if (pageText.replace(/\s+/g, '').length < 15) {
        scannedPageNumbers.push(pageNum);
      }

      pages.push({
        text: pageText,
        pageNumber: pageNum
      });

      page.cleanup();
    }
  } finally {
    await pdfDoc.destroy();
  }

  if (scannedPageNumbers.length > 0) {
    const preview = scannedPageNumbers.slice(0, 8).join('、');
    const suffix =
      scannedPageNumbers.length > 8 ? ` 等共 ${scannedPageNumbers.length} 页` : '';
    warnings.push(
      `第 ${preview}${suffix} 几乎无可选文字（疑似扫描图片页）。轻量化版本不含离线 OCR，建议先用 WPS/OCR 工具转为可复制文字 PDF 或 TXT/DOCX 后导入。`
    );
  }

  return { pages, usedOcr: false, warnings };
}
