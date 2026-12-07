export type DocFormat =
  | 'txt'
  | 'md'
  | 'doc'
  | 'docx'
  | 'pdf'
  | 'xlsx'
  | 'csv'
  | 'tsv'
  | 'rtf'
  | 'json'
  | 'html';

export interface DocRecord {
  id: string;
  name: string;
  format: DocFormat;
  size: number;
  enabled: boolean;
  chunkCount: number;
  numberedCount?: number;
  answeredCount?: number;
  coveragePercent?: number;
  charCount: number;
  usedOcr?: boolean;
  createdAt: number;
  updatedAt: number;
  pageCount?: number;
  warnings?: string[];
}

export interface QuestionChunk {
  id: string;
  docId: string;
  docName: string;
  index: number;
  totalInDoc: number;
  questionNumber?: string;
  questionType?: string;
  stem: string;
  options: string[];
  answer?: string;
  analysis?: string;
  rawText: string;
  startOffset: number;
  endOffset: number;
  pageNumber?: number;
  lineStart?: number;
  lineEnd?: number;
  sheetName?: string;
  rowNumber?: number;
}

export interface StructuredRow {
  questionNumber?: string;
  questionType?: string;
  stem: string;
  options: string[];
  answer?: string;
  analysis?: string;
  rowNumber: number;
  rawText: string;
}

export interface ParsedPage {
  text: string;
  pageNumber?: number;
  sheetName?: string;
  usedOcr?: boolean;
  structuredRows?: StructuredRow[];
}

export interface ParsedDocument {
  format: DocFormat;
  pages: ParsedPage[];
  chunks: QuestionChunk[];
  usedOcr: boolean;
  charCount: number;
  numberedCount: number;
  answeredCount: number;
  coveragePercent: number;
  pageCount?: number;
  warnings: string[];
}

export interface HighlightSpan {
  start: number;
  end: number;
}

export interface SearchMatch {
  chunk: QuestionChunk;
  score: number;
  matchLevel: 'exact' | 'high' | 'fuzzy';
  highlights: HighlightSpan[];
  matchedInStem: boolean;
}

export interface SearchResponse {
  query: string;
  matches: SearchMatch[];
  totalCandidates: number;
  elapsedMs: number;
  totalIndexedChunks: number;
}

export interface ExtensionSettings {
  enabled: boolean;
  triggerMode: 'overlay' | 'sidepanel' | 'manual';
  minSelectionLength: number;
  overlayPosition: 'cursor' | 'bottom-right' | 'top-right';
  maxResults: number;
  minScore: number;
  disabledDomains: string[];
}

export const SETTINGS_STORAGE_KEY = 'quiz_assistant_settings';
export const LIVE_RESULT_STORAGE_KEY = 'quiz_assistant_live_result';

export const DEFAULT_SETTINGS: ExtensionSettings = {
  enabled: true,
  triggerMode: 'overlay',
  minSelectionLength: 2,
  overlayPosition: 'cursor',
  maxResults: 5,
  minScore: 35,
  disabledDomains: []
};

export interface LiveSearchSnapshot {
  requestId?: string;
  response: SearchResponse;
  sourceUrl?: string;
  updatedAt: number;
}

export type PortRequestMessage =
  | {
      type: 'PORT_SEARCH';
      requestId: string;
      query: string;
      syncLive?: boolean;
    }
  | {
      type: 'PORT_RELAY_IFRAME';
      requestId: string;
      query: string;
      rect?: SelectionRect;
    }
  | {
      type: 'PORT_OPEN_LOCATE';
      requestId: string;
      target: LocateTarget;
    }
  | {
      type: 'PORT_UPDATE_SETTINGS';
      requestId: string;
      patch: Partial<ExtensionSettings>;
    };

export type PortResponseMessage =
  | {
      type: 'PORT_SEARCH_RESULT';
      requestId: string;
      ok: boolean;
      response?: SearchResponse;
      error?: string;
    }
  | {
      type: 'PORT_RELAY_RESULT';
      requestId: string;
      ok: boolean;
      response?: SearchResponse;
      relayedToTop?: boolean;
      error?: string;
    }
  | {
      type: 'PORT_ACK';
      requestId: string;
      ok: boolean;
      settings?: ExtensionSettings;
      error?: string;
    };

export interface LocateTarget {
  docId: string;
  chunkId: string;
  query: string;
  highlights: HighlightSpan[];
  timestamp: number;
}

export interface SelectionRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface IndexStats {
  totalDocs: number;
  enabledDocs: number;
  totalChunks: number;
  totalBigrams: number;
}

export type RuntimeMessage =
  | {
      type: 'SEARCH_QUERY';
      query: string;
      maxResults?: number;
      minScore?: number;
      docIds?: string[];
      syncLive?: boolean;
    }
  | {
      type: 'INDEX_INVALIDATE';
      docId?: string;
    }
  | {
      type: 'OPEN_LOCATE_VIEW';
      target: LocateTarget;
    }
  | {
      type: 'RELAY_IFRAME_SELECTION';
      query: string;
      rect?: SelectionRect;
    }
  | {
      type: 'SHOW_OVERLAY_FROM_IFRAME';
      query: string;
      response: SearchResponse;
      force?: boolean;
    }
  | {
      type: 'LIVE_SEARCH_UPDATE';
      response: SearchResponse;
      sourceUrl?: string;
    }
  | {
      type: 'LOCATE_CHUNK';
      target: LocateTarget;
    }
  | {
      type: 'TRIGGER_MANUAL_SEARCH';
      query?: string;
    }
  | {
      type: 'GET_SETTINGS';
    }
  | {
      type: 'UPDATE_SETTINGS';
      patch: Partial<ExtensionSettings>;
    }
  | {
      type: 'SETTINGS_UPDATED';
      settings: ExtensionSettings;
    }
  | {
      type: 'GET_INDEX_STATS';
    };

export interface ParseProgress {
  stage: 'reading' | 'parsing' | 'segmenting' | 'saving';
  message: string;
  percent: number;
}

export interface ParseOptions {
  onProgress?: (progress: ParseProgress) => void;
}
