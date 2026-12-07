import {
  deleteDocument,
  exportBackup,
  getAllDocuments,
  getDocumentChunks,
  getSettings,
  getStorageEstimate,
  importBackup,
  saveDocument,
  toggleDocumentEnabled,
  type QuizBackupPayload
} from '../core/storage.js';
import { parseFile } from '../parsers/index.js';
import {
  DEFAULT_SETTINGS,
  type DocRecord,
  type ExtensionSettings,
  type HighlightSpan,
  type IndexStats,
  type LocateTarget,
  type QuestionChunk,
  type RuntimeMessage,
  type SearchResponse
} from '../types/index.js';

const SESSION_KEY_LAST_SEARCH = 'quiz_assistant_last_search';
const SESSION_KEY_LOCATE_TARGET = 'quiz_assistant_locate_target';

// State
let currentSettings: ExtensionSettings = { ...DEFAULT_SETTINGS };
let docsCache: DocRecord[] = [];
let manualDebounce: number | null = null;
let lastResponse: SearchResponse | null = null;

// Context locator state
let locatorDoc: DocRecord | null = null;
let locatorChunks: QuestionChunk[] = [];
let locatorTargetChunkId = '';
let locatorHighlights: HighlightSpan[] = [];
let locatorWindowStart = 0;
let locatorWindowEnd = 0;
let locatorFilter: 'all' | 'unnumbered' | 'no-answer' = 'all';

// DOM Refs
const statsPill = document.getElementById('stats-pill')!;
const globalToggleBtn = document.getElementById('global-toggle-btn') as HTMLButtonElement;
const globalToggleText = document.getElementById('global-toggle-text')!;

const tabBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('.tab-btn'));
const tabPanels = {
  search: document.getElementById('panel-search')!,
  library: document.getElementById('panel-library')!,
  settings: document.getElementById('panel-settings')!
};

const searchListView = document.getElementById('search-list-view')!;
const contextLocatorView = document.getElementById('context-locator-view')!;
const manualSearchInput = document.getElementById('manual-search-input') as HTMLInputElement;
const clearSearchBtn = document.getElementById('clear-search-btn') as HTMLButtonElement;
const docFilterSelect = document.getElementById('doc-filter-select') as HTMLSelectElement;
const searchMetaInfo = document.getElementById('search-meta-info')!;
const searchResultsContainer = document.getElementById('search-results-container')!;
const gotoLibraryBtn = document.getElementById('goto-library-btn');

const locatorBackBtn = document.getElementById('locator-back-btn') as HTMLButtonElement;
const locatorDocTitle = document.getElementById('locator-doc-title')!;
const locatorInfoBar = document.getElementById('locator-info-bar')!;
const locatorFilterPills = document.getElementById('locator-filter-pills')!;
const locatorPrevBtn = document.getElementById('locator-prev-btn') as HTMLButtonElement;
const locatorNextBtn = document.getElementById('locator-next-btn') as HTMLButtonElement;
const locatorJumpTargetBtn = document.getElementById('locator-jump-target-btn') as HTMLButtonElement;
const locatorScrollContainer = document.getElementById('locator-scroll-container')!;

const uploadDropzone = document.getElementById('upload-dropzone')!;
const fileInput = document.getElementById('file-input') as HTMLInputElement;
const uploadProgressList = document.getElementById('upload-progress-list')!;
const docCountLabel = document.getElementById('doc-count-label')!;
const docListContainer = document.getElementById('doc-list-container')!;
const storageFooter = document.getElementById('storage-footer')!;
const exportBackupBtn = document.getElementById('export-backup-btn') as HTMLButtonElement;
const importBackupBtn = document.getElementById('import-backup-btn') as HTMLButtonElement;
const backupFileInput = document.getElementById('backup-file-input') as HTMLInputElement;

// Settings DOM
const setEnabled = document.getElementById('set-enabled') as HTMLInputElement;
const setTriggerMode = document.getElementById('set-trigger-mode') as HTMLSelectElement;
const setOverlayPos = document.getElementById('set-overlay-pos') as HTMLSelectElement;
const setMinLen = document.getElementById('set-min-len') as HTMLInputElement;
const setMaxResults = document.getElementById('set-max-results') as HTMLInputElement;
const setMinScore = document.getElementById('set-min-score') as HTMLInputElement;
const setMinScoreVal = document.getElementById('set-min-score-val')!;
const domainAddInput = document.getElementById('domain-add-input') as HTMLInputElement;
const domainAddCurrentBtn = document.getElementById('domain-add-current-btn') as HTMLButtonElement;
const disabledDomainsList = document.getElementById('disabled-domains-list')!;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderHighlightedHtml(text: string, spans: HighlightSpan[]): string {
  if (!spans || spans.length === 0) return escapeHtml(text);
  const valid = [...spans]
    .filter((s) => s.start >= 0 && s.end > s.start && s.start < text.length)
    .sort((a, b) => a.start - b.start);
  if (valid.length === 0) return escapeHtml(text);

  let html = '';
  let cursor = 0;
  for (const span of valid) {
    const start = Math.max(cursor, span.start);
    const end = Math.min(text.length, span.end);
    if (start > cursor) html += escapeHtml(text.slice(cursor, start));
    if (end > start) html += `<mark class="hl">${escapeHtml(text.slice(start, end))}</mark>`;
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) html += escapeHtml(text.slice(cursor));
  return html;
}

function sendMsg<T = unknown>(msg: RuntimeMessage): Promise<T | null> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve((res as T) ?? null);
    });
  });
}

function switchTab(tabName: 'search' | 'library' | 'settings'): void {
  tabBtns.forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  (Object.keys(tabPanels) as Array<keyof typeof tabPanels>).forEach((key) => {
    tabPanels[key].classList.toggle('active', key === tabName);
  });
}

tabBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    const name = btn.dataset.tab as 'search' | 'library' | 'settings';
    switchTab(name);
  });
});

gotoLibraryBtn?.addEventListener('click', () => switchTab('library'));

function formatLocation(chunk: QuestionChunk): string {
  const parts: string[] = [chunk.docName];
  if (chunk.sheetName) parts.push(`工作表 ${chunk.sheetName}`);
  if (chunk.pageNumber) parts.push(`第 ${chunk.pageNumber} 页`);
  if (chunk.rowNumber) parts.push(`第 ${chunk.rowNumber} 行`);
  else if (chunk.lineStart) parts.push(`第 ${chunk.lineStart} 行`);
  if (chunk.questionNumber) parts.push(`第 ${chunk.questionNumber} 题`);
  else parts.push(`片段 #${chunk.index + 1}`);
  return parts.join(' · ');
}

function updateTopbarStatus(): void {
  if (currentSettings.enabled) {
    globalToggleBtn.classList.remove('paused');
    globalToggleText.textContent = '运行中';
  } else {
    globalToggleBtn.classList.add('paused');
    globalToggleText.textContent = '已暂停';
  }
}

async function refreshStatsPill(): Promise<void> {
  const res = await sendMsg<{ ok: boolean; stats?: IndexStats }>({ type: 'GET_INDEX_STATS' });
  if (res?.ok && res.stats) {
    statsPill.textContent = `${res.stats.enabledDocs}/${res.stats.totalDocs} 份题库 · ${res.stats.totalChunks} 题`;
  } else {
    const enabledCount = docsCache.filter((d) => d.enabled).length;
    const totalChunks = docsCache
      .filter((d) => d.enabled)
      .reduce((acc, d) => acc + d.chunkCount, 0);
    statsPill.textContent = `${enabledCount}/${docsCache.length} 份题库 · ${totalChunks} 题`;
  }
}

function renderSearchResults(response: SearchResponse, sourceLabel: string): void {
  lastResponse = response;
  searchMetaInfo.textContent = `${sourceLabel} · ${response.elapsedMs.toFixed(1)} ms · 共 ${response.totalIndexedChunks} 题`;

  if (response.matches.length === 0) {
    searchResultsContainer.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🤔</div>
        <div class="empty-title">未找到匹配的题目</div>
        <div class="empty-desc">
          检索词：“${escapeHtml(response.query.slice(0, 80))}”<br />
          ${
            response.totalIndexedChunks === 0
              ? '当前无已启用题库，请先上传或勾选启用题库。'
              : '建议尝试缩短选中词句或仅保留关键词（系统会自动忽略标点、题号和括号）。'
          }
        </div>
      </div>
    `;
    return;
  }

  searchResultsContainer.innerHTML = response.matches
    .map((match, idx) => {
      const { chunk } = match;
      const badgeCls =
        match.matchLevel === 'exact'
          ? 'badge-exact'
          : match.matchLevel === 'high'
            ? 'badge-high'
            : 'badge-fuzzy';
      const badgeTxt =
        match.matchLevel === 'exact'
          ? `${match.score}% 精准`
          : match.matchLevel === 'high'
            ? `${match.score}% 高匹配`
            : `${match.score}% 模糊`;

      return `
        <div class="result-card" data-match-idx="${idx}">
          <div class="result-card-header">
            <div style="display:flex;gap:5px;align-items:center;">
              <span class="badge ${badgeCls}">${badgeTxt}</span>
              ${chunk.questionType ? `<span class="badge badge-neutral">${escapeHtml(chunk.questionType)}</span>` : ''}
            </div>
            <span class="result-location">${escapeHtml(formatLocation(chunk))}</span>
          </div>
          ${
            chunk.answer
              ? `
            <div class="answer-spotlight">
              <div>
                <div class="answer-label">参考答案</div>
                <div class="answer-value">${escapeHtml(chunk.answer)}</div>
              </div>
              <button class="btn-copy-xs" data-copy-idx="${idx}">复制答案</button>
            </div>
          `
              : ''
          }
          <div class="result-text">${renderHighlightedHtml(chunk.rawText, match.highlights)}</div>
          <div class="result-card-footer">
            <button class="btn-primary" data-locate-idx="${idx}">定位原文上下文</button>
          </div>
        </div>
      `;
    })
    .join('');

  searchResultsContainer.querySelectorAll<HTMLButtonElement>('[data-copy-idx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.copyIdx);
      const ans = lastResponse?.matches[idx]?.chunk.answer;
      if (!ans) return;
      await navigator.clipboard.writeText(ans);
      btn.textContent = '已复制 ✓';
      setTimeout(() => {
        btn.textContent = '复制答案';
      }, 1200);
    });
  });

  searchResultsContainer.querySelectorAll<HTMLButtonElement>('[data-locate-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.locateIdx);
      const match = lastResponse?.matches[idx];
      if (!match) return;
      void openContextLocator({
        docId: match.chunk.docId,
        chunkId: match.chunk.id,
        query: lastResponse?.query ?? '',
        highlights: match.highlights,
        timestamp: Date.now()
      });
    });
  });
}

async function runManualSearch(): Promise<void> {
  const query = manualSearchInput.value.trim();
  if (!query) {
    searchMetaInfo.textContent = '划词或输入即可毫秒检索';
    return;
  }
  const selectedDoc = docFilterSelect.value;
  const res = await sendMsg<{ ok: boolean; response?: SearchResponse }>({
    type: 'SEARCH_QUERY',
    query,
    docIds: selectedDoc ? [selectedDoc] : undefined,
    syncLive: false
  });
  if (res?.ok && res.response) {
    renderSearchResults(res.response, '手动检索');
  }
}

manualSearchInput.addEventListener('input', () => {
  if (manualDebounce !== null) window.clearTimeout(manualDebounce);
  manualDebounce = window.setTimeout(() => {
    manualDebounce = null;
    void runManualSearch();
  }, 120);
});

manualSearchInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    void runManualSearch();
  }
});

clearSearchBtn.addEventListener('click', () => {
  manualSearchInput.value = '';
  manualSearchInput.focus();
});

docFilterSelect.addEventListener('change', () => {
  if (manualSearchInput.value.trim()) {
    void runManualSearch();
  }
});

// ================= DOCUMENT CONTEXT LOCATOR =================

function closeContextLocator(): void {
  contextLocatorView.classList.add('hidden');
  searchListView.classList.remove('hidden');
}

locatorBackBtn.addEventListener('click', closeContextLocator);

function renderLocatorFilterPills(): void {
  const unnumberedCount = locatorChunks.filter((c) => !c.questionNumber).length;
  const noAnswerCount = locatorChunks.filter((c) => !c.answer).length;
  const pills: Array<{ key: 'all' | 'unnumbered' | 'no-answer'; label: string }> = [
    { key: 'all', label: `全部 (${locatorChunks.length})` },
    { key: 'unnumbered', label: `未编号片段 (${unnumberedCount})` },
    { key: 'no-answer', label: `暂无答案 (${noAnswerCount})` }
  ];

  locatorFilterPills.innerHTML = pills
    .map(
      (p) =>
        `<button class="filter-pill ${locatorFilter === p.key ? 'active' : ''}" data-loc-filter="${p.key}">${p.label}</button>`
    )
    .join('');

  locatorFilterPills.querySelectorAll<HTMLButtonElement>('[data-loc-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      locatorFilter = btn.dataset.locFilter as typeof locatorFilter;
      renderLocatorFilterPills();
      renderLocatorWindow(locatorFilter === 'all' ? locatorTargetChunkId : undefined);
    });
  });
}

function renderLocatorChunkCard(c: QuestionChunk): string {
  const isTarget = c.id === locatorTargetChunkId;
  const bodyHtml = isTarget
    ? renderHighlightedHtml(c.rawText, locatorHighlights)
    : escapeHtml(c.rawText);

  const locBadges: string[] = [`#${c.index + 1}`];
  if (c.questionNumber) locBadges.push(`第 ${c.questionNumber} 题`);
  else locBadges.push('未编号片段');
  if (c.pageNumber) locBadges.push(`P.${c.pageNumber}`);
  if (c.sheetName) locBadges.push(c.sheetName);
  if (c.rowNumber) locBadges.push(`行 ${c.rowNumber}`);
  else if (c.lineStart) locBadges.push(`行 ${c.lineStart}`);

  return `
    <div class="context-chunk ${isTarget ? 'is-target' : ''}" data-chunk-id="${escapeHtml(c.id)}">
      <div class="context-chunk-head">
        <span>${escapeHtml(locBadges.join(' · '))}</span>
        ${c.answer ? `<span class="badge badge-exact">答案: ${escapeHtml(c.answer)}</span>` : ''}
      </div>
      <div class="context-chunk-body">${bodyHtml}</div>
    </div>
  `;
}

function renderLocatorWindow(scrollToChunkId?: string): void {
  if (locatorChunks.length === 0) {
    locatorScrollContainer.innerHTML = '<div class="empty-state">该文档无内容片段</div>';
    return;
  }

  if (locatorFilter !== 'all') {
    const filtered = locatorChunks.filter((c) =>
      locatorFilter === 'unnumbered' ? !c.questionNumber : !c.answer
    );
    if (filtered.length === 0) {
      locatorScrollContainer.innerHTML =
        '<div class="empty-state">当前筛选条件下无符合条目（全部题目均已完整识别）</div>';
      return;
    }
    const capped = filtered.slice(0, 120);
    locatorScrollContainer.innerHTML =
      capped.map(renderLocatorChunkCard).join('') +
      (filtered.length > 120
        ? `<div class="meta-info" style="text-align:center;padding:6px;">仅展示前 120 条，共 ${filtered.length} 条</div>`
        : '');
    return;
  }

  const parts: string[] = [];

  if (locatorWindowStart > 0) {
    parts.push(
      `<button class="load-more-btn" id="loc-load-prev">↑ 加载上方题目（剩余 ${locatorWindowStart} 条）</button>`
    );
  }

  for (let i = locatorWindowStart; i <= locatorWindowEnd; i++) {
    const c = locatorChunks[i];
    if (!c) continue;
    parts.push(renderLocatorChunkCard(c));
  }

  if (locatorWindowEnd < locatorChunks.length - 1) {
    const remaining = locatorChunks.length - 1 - locatorWindowEnd;
    parts.push(
      `<button class="load-more-btn" id="loc-load-next">↓ 加载下方题目（剩余 ${remaining} 条）</button>`
    );
  }

  locatorScrollContainer.innerHTML = parts.join('');

  locatorScrollContainer.querySelector('#loc-load-prev')?.addEventListener('click', () => {
    locatorWindowStart = Math.max(0, locatorWindowStart - 25);
    renderLocatorWindow();
  });

  locatorScrollContainer.querySelector('#loc-load-next')?.addEventListener('click', () => {
    locatorWindowEnd = Math.min(locatorChunks.length - 1, locatorWindowEnd + 25);
    renderLocatorWindow();
  });

  if (scrollToChunkId) {
    requestAnimationFrame(() => {
      const targetEl = locatorScrollContainer.querySelector(
        `[data-chunk-id="${CSS.escape(scrollToChunkId)}"]`
      );
      targetEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }
}

async function openContextLocator(target: LocateTarget): Promise<void> {
  switchTab('search');
  if (!target.docId) {
    closeContextLocator();
    return;
  }

  const docs = docsCache.length > 0 ? docsCache : await getAllDocuments();
  locatorDoc = docs.find((d) => d.id === target.docId) ?? null;
  locatorChunks = await getDocumentChunks(target.docId);
  locatorTargetChunkId = target.chunkId;
  locatorHighlights = target.highlights ?? [];
  locatorFilter = 'all';

  let targetIdx = locatorChunks.findIndex((c) => c.id === target.chunkId);
  if (targetIdx < 0) targetIdx = 0;

  locatorWindowStart = Math.max(0, targetIdx - 18);
  locatorWindowEnd = Math.min(locatorChunks.length - 1, targetIdx + 18);

  locatorDocTitle.textContent = locatorDoc?.name ?? '原文上下文';
  const cur = locatorChunks[targetIdx];
  locatorInfoBar.textContent = cur
    ? `共 ${locatorChunks.length} 个检索块 · 当前定位：#${cur.index + 1}${cur.pageNumber ? `（第 ${cur.pageNumber} 页）` : ''}`
    : '';

  renderLocatorFilterPills();
  searchListView.classList.add('hidden');
  contextLocatorView.classList.remove('hidden');

  renderLocatorWindow(cur?.id);
}

locatorJumpTargetBtn.addEventListener('click', () => {
  const idx = locatorChunks.findIndex((c) => c.id === locatorTargetChunkId);
  if (idx >= 0) {
    locatorWindowStart = Math.max(0, idx - 18);
    locatorWindowEnd = Math.min(locatorChunks.length - 1, idx + 18);
    renderLocatorWindow(locatorTargetChunkId);
  }
});

function moveLocatorFocus(delta: number): void {
  if (locatorChunks.length === 0) return;
  const idx = locatorChunks.findIndex((c) => c.id === locatorTargetChunkId);
  const nextIdx = Math.max(0, Math.min(locatorChunks.length - 1, (idx >= 0 ? idx : 0) + delta));
  const nextChunk = locatorChunks[nextIdx];
  if (!nextChunk) return;

  locatorTargetChunkId = nextChunk.id;
  locatorHighlights = [];
  if (nextIdx < locatorWindowStart || nextIdx > locatorWindowEnd) {
    locatorWindowStart = Math.max(0, nextIdx - 15);
    locatorWindowEnd = Math.min(locatorChunks.length - 1, nextIdx + 15);
  }
  locatorInfoBar.textContent = `共 ${locatorChunks.length} 个题块 · 当前定位：#${nextChunk.index + 1}${nextChunk.pageNumber ? `（第 ${nextChunk.pageNumber} 页）` : ''}`;
  renderLocatorWindow(nextChunk.id);
}

locatorPrevBtn.addEventListener('click', () => moveLocatorFocus(-1));
locatorNextBtn.addEventListener('click', () => moveLocatorFocus(1));

// ================= LIBRARY MANAGEMENT =================

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function refreshLibrary(): Promise<void> {
  docsCache = await getAllDocuments();
  docCountLabel.textContent = String(docsCache.length);

  // Sync doc filter select
  const prevVal = docFilterSelect.value;
  docFilterSelect.innerHTML = '<option value="">全部已启用题库</option>';
  for (const doc of docsCache.filter((d) => d.enabled)) {
    const opt = document.createElement('option');
    opt.value = doc.id;
    opt.textContent = `${doc.name} (${doc.chunkCount})`;
    docFilterSelect.appendChild(opt);
  }
  docFilterSelect.value = prevVal;

  if (docsCache.length === 0) {
    docListContainer.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📚</div>
        <div class="empty-title">暂未导入任何题库</div>
        <div class="empty-desc">支持直接拖拽 TXT、Word (.doc/.docx)、PDF、Excel (.xlsx/.csv) 等竞赛题库文件</div>
      </div>
    `;
  } else {
    docListContainer.innerHTML = docsCache
      .map((doc) => {
        const warnHtml =
          doc.warnings && doc.warnings.length > 0
            ? `<div class="doc-warnings">⚠️ ${escapeHtml(doc.warnings.join('；'))}</div>`
            : '';
        return `
          <div class="doc-card ${doc.enabled ? '' : 'disabled'}" data-doc-id="${escapeHtml(doc.id)}">
            <div class="doc-card-top">
              <div class="doc-name-wrap">
                <input type="checkbox" class="doc-enable-cb" ${doc.enabled ? 'checked' : ''} title="启用/禁用该题库" />
                <span class="doc-name">${escapeHtml(doc.name)}</span>
              </div>
              <div style="display:flex;gap:4px;flex-shrink:0;">
                <span class="badge badge-coverage">原文 ${doc.coveragePercent ?? 100}% 收录</span>
                <span class="badge badge-neutral">${doc.format.toUpperCase()}</span>
                ${doc.usedOcr ? '<span class="badge badge-ocr">OCR</span>' : ''}
              </div>
            </div>
            <div class="doc-meta">
              <span>共 ${doc.chunkCount} 检索块</span>
              ${doc.numberedCount !== undefined ? `<span>识别题号 ${doc.numberedCount} 题</span>` : ''}
              ${doc.answeredCount !== undefined ? `<span>含答案 ${doc.answeredCount} 题</span>` : ''}
              <span>${doc.charCount.toLocaleString()} 字</span>
              ${doc.pageCount ? `<span>${doc.pageCount} 页</span>` : ''}
              <span>${formatBytes(doc.size)}</span>
            </div>
            ${warnHtml}
            <div class="doc-actions">
              <button class="btn-ghost-xs doc-browse-btn">浏览原文</button>
              <button class="btn-danger-xs doc-delete-btn">删除</button>
            </div>
          </div>
        `;
      })
      .join('');

    docListContainer.querySelectorAll<HTMLElement>('.doc-card').forEach((card) => {
      const docId = card.dataset.docId!;
      card.querySelector('.doc-enable-cb')?.addEventListener('change', async (ev) => {
        const checked = (ev.currentTarget as HTMLInputElement).checked;
        await toggleDocumentEnabled(docId, checked);
        await sendMsg({ type: 'INDEX_INVALIDATE', docId });
        await refreshLibrary();
        await refreshStatsPill();
      });

      card.querySelector('.doc-browse-btn')?.addEventListener('click', () => {
        void openContextLocator({
          docId,
          chunkId: `${docId}#0`,
          query: '',
          highlights: [],
          timestamp: Date.now()
        });
      });

      card.querySelector('.doc-delete-btn')?.addEventListener('click', async () => {
        await deleteDocument(docId);
        await sendMsg({ type: 'INDEX_INVALIDATE', docId });
        await refreshLibrary();
        await refreshStatsPill();
      });
    });
  }

  const est = await getStorageEstimate();
  if (est.usageBytes > 0) {
    storageFooter.textContent = `本地 IndexedDB 已占用 ${formatBytes(est.usageBytes)}`;
  }
}

async function handleFileUpload(files: FileList | File[]): Promise<void> {
  const list = Array.from(files);
  if (list.length === 0) return;

  uploadProgressList.classList.remove('hidden');
  uploadProgressList.innerHTML = '';

  for (const file of list) {
    const itemEl = document.createElement('div');
    itemEl.className = 'progress-item';
    itemEl.innerHTML = `
      <div class="progress-top">
        <span style="font-weight:600;word-break:break-all;">${escapeHtml(file.name)}</span>
        <span class="prog-status">读取中...</span>
      </div>
      <div class="progress-bar-track"><div class="progress-bar-fill" style="width:8%"></div></div>
    `;
    uploadProgressList.appendChild(itemEl);

    const statusEl = itemEl.querySelector('.prog-status')!;
    const fillEl = itemEl.querySelector('.progress-bar-fill') as HTMLElement;

    try {
      const buffer = await file.arrayBuffer();
      const docId = `doc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const parsed = await parseFile(file.name, buffer, docId, {
        onProgress: (p) => {
          statusEl.textContent = p.message;
          fillEl.style.width = `${p.percent}%`;
        }
      });

      const docRecord: DocRecord = {
        id: docId,
        name: file.name,
        format: parsed.format,
        size: file.size,
        enabled: true,
        chunkCount: parsed.chunks.length,
        numberedCount: parsed.numberedCount,
        answeredCount: parsed.answeredCount,
        coveragePercent: parsed.coveragePercent,
        charCount: parsed.charCount,
        usedOcr: parsed.usedOcr,
        pageCount: parsed.pageCount,
        warnings: parsed.warnings,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      await saveDocument(docRecord, parsed.chunks);
      statusEl.textContent = `✓ 完成（共 ${parsed.chunks.length} 块 · 原文 ${parsed.coveragePercent}% 收录）`;
      fillEl.style.width = '100%';
      fillEl.style.background = '#10b981';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      statusEl.textContent = `✕ 失败：${msg}`;
      fillEl.style.width = '100%';
      fillEl.style.background = '#ef4444';
    }
  }

  await sendMsg({ type: 'INDEX_INVALIDATE' });
  await refreshLibrary();
  await refreshStatsPill();

  setTimeout(() => {
    uploadProgressList.classList.add('hidden');
  }, 4500);
}

uploadDropzone.addEventListener('click', () => fileInput.click());
uploadDropzone.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' || ev.key === ' ') {
    ev.preventDefault();
    fileInput.click();
  }
});
fileInput.addEventListener('change', () => {
  if (fileInput.files && fileInput.files.length > 0) {
    void handleFileUpload(fileInput.files);
    fileInput.value = '';
  }
});

uploadDropzone.addEventListener('dragover', (ev) => {
  ev.preventDefault();
  uploadDropzone.classList.add('dragover');
});
uploadDropzone.addEventListener('dragleave', () => {
  uploadDropzone.classList.remove('dragover');
});
uploadDropzone.addEventListener('drop', (ev) => {
  ev.preventDefault();
  uploadDropzone.classList.remove('dragover');
  if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
    void handleFileUpload(ev.dataTransfer.files);
  }
});

exportBackupBtn.addEventListener('click', async () => {
  const payload = await exportBackup();
  const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `quizbank-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

importBackupBtn.addEventListener('click', () => backupFileInput.click());
backupFileInput.addEventListener('change', async () => {
  const file = backupFileInput.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const payload = JSON.parse(text) as QuizBackupPayload;
    await importBackup(payload);
    await sendMsg({ type: 'INDEX_INVALIDATE' });
    await refreshLibrary();
    await refreshStatsPill();
  } catch (err) {
    alert(`备份导入失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    backupFileInput.value = '';
  }
});

// ================= SETTINGS =================

function renderSettingsUI(): void {
  setEnabled.checked = currentSettings.enabled;
  setTriggerMode.value = currentSettings.triggerMode;
  setOverlayPos.value = currentSettings.overlayPosition;
  setMinLen.value = String(currentSettings.minSelectionLength);
  setMaxResults.value = String(currentSettings.maxResults);
  setMinScore.value = String(currentSettings.minScore);
  setMinScoreVal.textContent = String(currentSettings.minScore);

  disabledDomainsList.innerHTML =
    currentSettings.disabledDomains.length === 0
      ? '<span class="meta-info">暂无屏蔽域名</span>'
      : currentSettings.disabledDomains
          .map(
            (d) => `
          <span class="domain-tag">
            <span>${escapeHtml(d)}</span>
            <button data-remove-domain="${escapeHtml(d)}" title="移除">✕</button>
          </span>
        `
          )
          .join('');

  disabledDomainsList
    .querySelectorAll<HTMLButtonElement>('[data-remove-domain]')
    .forEach((btn) => {
      btn.addEventListener('click', async () => {
        const domain = btn.dataset.removeDomain!;
        const next = currentSettings.disabledDomains.filter((x) => x !== domain);
        await patchSettings({ disabledDomains: next });
      });
    });

  updateTopbarStatus();
}

async function patchSettings(patch: Partial<ExtensionSettings>): Promise<void> {
  const res = await sendMsg<{ ok: boolean; settings?: ExtensionSettings }>({
    type: 'UPDATE_SETTINGS',
    patch
  });
  if (res?.ok && res.settings) {
    currentSettings = res.settings;
    renderSettingsUI();
  }
}

globalToggleBtn.addEventListener('click', () => {
  void patchSettings({ enabled: !currentSettings.enabled });
});

setEnabled.addEventListener('change', () => {
  void patchSettings({ enabled: setEnabled.checked });
});
setTriggerMode.addEventListener('change', () => {
  void patchSettings({
    triggerMode: setTriggerMode.value as ExtensionSettings['triggerMode']
  });
});
setOverlayPos.addEventListener('change', () => {
  void patchSettings({
    overlayPosition: setOverlayPos.value as ExtensionSettings['overlayPosition']
  });
});
setMinLen.addEventListener('change', () => {
  const val = Math.max(1, Math.min(30, parseInt(setMinLen.value, 10) || 3));
  void patchSettings({ minSelectionLength: val });
});
setMaxResults.addEventListener('change', () => {
  const val = Math.max(1, Math.min(20, parseInt(setMaxResults.value, 10) || 5));
  void patchSettings({ maxResults: val });
});
setMinScore.addEventListener('input', () => {
  setMinScoreVal.textContent = setMinScore.value;
});
setMinScore.addEventListener('change', () => {
  void patchSettings({ minScore: parseInt(setMinScore.value, 10) || 35 });
});

domainAddInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    const val = domainAddInput.value.trim().toLowerCase();
    if (val) {
      domainAddInput.value = '';
      const next = Array.from(new Set([...currentSettings.disabledDomains, val]));
      void patchSettings({ disabledDomains: next });
    }
  }
});

domainAddCurrentBtn.addEventListener('click', async () => {
  const typed = domainAddInput.value.trim().toLowerCase();
  if (typed) {
    domainAddInput.value = '';
    const next = Array.from(new Set([...currentSettings.disabledDomains, typed]));
    await patchSettings({ disabledDomains: next });
    return;
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.url) {
      const host = new URL(tab.url).hostname;
      if (host) {
        const next = Array.from(new Set([...currentSettings.disabledDomains, host]));
        await patchSettings({ disabledDomains: next });
      }
    }
  } catch {
    // Ignore non-http tabs
  }
});

// ================= RUNTIME SYNC & INIT =================

chrome.runtime.onMessage.addListener((rawMsg) => {
  const msg = rawMsg as RuntimeMessage | undefined;
  if (!msg) return;

  if (msg.type === 'LIVE_SEARCH_UPDATE') {
    closeContextLocator();
    renderSearchResults(msg.response, '网页划词同步');
  } else if (msg.type === 'LOCATE_CHUNK') {
    void openContextLocator(msg.target);
  } else if (msg.type === 'SETTINGS_UPDATED') {
    currentSettings = msg.settings;
    renderSettingsUI();
  }
});

async function init(): Promise<void> {
  currentSettings = await getSettings();
  renderSettingsUI();
  await refreshLibrary();
  await refreshStatsPill();

  // Restore latest search or locate target from session storage
  try {
    const sess = await chrome.storage.session?.get([
      SESSION_KEY_LAST_SEARCH,
      SESSION_KEY_LOCATE_TARGET
    ]);

    const pendingLocate = sess?.[SESSION_KEY_LOCATE_TARGET] as LocateTarget | undefined;
    const lastLive = sess?.[SESSION_KEY_LAST_SEARCH] as
      | { response: SearchResponse; updatedAt: number }
      | undefined;

    if (pendingLocate && pendingLocate.docId && Date.now() - pendingLocate.timestamp < 15000) {
      await openContextLocator(pendingLocate);
      await chrome.storage.session?.remove(SESSION_KEY_LOCATE_TARGET);
    } else if (lastLive?.response) {
      renderSearchResults(lastLive.response, '最近划词同步');
    }
  } catch {
    // Ignore session restore failure
  }
}

void init();
