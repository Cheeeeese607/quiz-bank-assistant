import type {
  ExtensionSettings,
  HighlightSpan,
  SearchMatch,
  SearchResponse,
  SelectionRect
} from '../types/index.js';
import quickWindowCss from './quickWindow.css';

export const QUICK_WINDOW_HOST_ID = 'quiz-quick-window-root';
const LEGACY_HOST_ID = 'quiz-assistant-shadow-host';

export interface QuickWindowCallbacks {
  onLocate: (match: SearchMatch, query: string) => void;
  onPauseDomain: (hostname: string) => void;
  onOpenSidePanel: (query: string) => void;
  onSearchQuery: (query: string) => void;
  onRetryLast: () => void;
}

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
    if (end > start) {
      html += `<mark class="qw-hl">${escapeHtml(text.slice(start, end))}</mark>`;
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) html += escapeHtml(text.slice(cursor));
  return html;
}

function buildLocationText(match: SearchMatch): string {
  const { chunk } = match;
  const parts: string[] = [chunk.docName];
  if (chunk.sheetName) parts.push(`工作表 ${chunk.sheetName}`);
  if (chunk.pageNumber) parts.push(`第 ${chunk.pageNumber} 页`);
  if (chunk.rowNumber) {
    parts.push(`第 ${chunk.rowNumber} 行`);
  } else if (chunk.lineStart) {
    parts.push(`第 ${chunk.lineStart} 行`);
  }
  if (chunk.questionNumber) {
    parts.push(`第 ${chunk.questionNumber} 题`);
  } else {
    parts.push(`片段 #${chunk.index + 1}/${chunk.totalInDoc}`);
  }
  return parts.join(' · ');
}

export class QuickWindow {
  private host: HTMLElement | null = null;
  private shadow: ShadowRoot | null = null;
  private cardEl: HTMLElement | null = null;

  private mode: 'result' | 'error' = 'result';
  private currentResponse: SearchResponse | null = null;
  private errorMessage = '';
  private lastQuery = '';
  private activeIdx = 0;
  private pinned = false;
  private compact = false;
  private searchBarOpen = false;
  private customPos: { left: number; top: number } | null = null;
  private lastRect: SelectionRect | undefined;
  private lastPositionMode: ExtensionSettings['overlayPosition'] = 'cursor';

  private readonly ownerId = `qw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  private readonly callbacks: QuickWindowCallbacks;
  private legacyObserver: MutationObserver | null = null;

  constructor(callbacks: QuickWindowCallbacks) {
    this.callbacks = callbacks;
    this.purgeLegacyHosts();
    this.startLegacyObserver();
  }

  private purgeLegacyHosts(): void {
    document.querySelectorAll(`#${LEGACY_HOST_ID}`).forEach((el) => el.remove());
  }

  private startLegacyObserver(): void {
    if (typeof MutationObserver === 'undefined') return;
    this.legacyObserver = new MutationObserver((mutations) => {
      for (const mut of mutations) {
        mut.addedNodes.forEach((node) => {
          if (node instanceof Element && node.id === LEGACY_HOST_ID) {
            node.remove();
          }
        });
      }
    });
    if (document.documentElement) {
      this.legacyObserver.observe(document.documentElement, { childList: true });
    }
    if (document.body) {
      this.legacyObserver.observe(document.body, { childList: true });
    }
  }

  public isVisible(): boolean {
    return Boolean(this.cardEl && this.host?.isConnected);
  }

  public isEventInside(ev: Event): boolean {
    if (!this.host) return false;
    if (typeof ev.composedPath === 'function') {
      const path = ev.composedPath();
      if (path.includes(this.host)) return true;
    }
    const target = ev.target;
    return target instanceof Node && (target === this.host || this.host.contains(target));
  }

  public isNodeInside(node: Node | null): boolean {
    if (!this.host || !node) return false;
    return node === this.host || this.host.contains(node);
  }

  public hide(force = false): void {
    if (this.pinned && !force) return;
    if (this.cardEl) {
      this.cardEl.remove();
      this.cardEl = null;
    }
  }

  public destroy(): void {
    if (this.legacyObserver) {
      this.legacyObserver.disconnect();
      this.legacyObserver = null;
    }
    this.pinned = false;
    this.hide(true);
    if (this.host) {
      if (this.host.dataset.owner === this.ownerId) {
        this.host.remove();
      }
      this.host = null;
      this.shadow = null;
    }
  }

  private ensureShadowRoot(): ShadowRoot {
    if (this.host && this.host.isConnected && this.shadow) {
      return this.shadow;
    }

    this.purgeLegacyHosts();
    document.getElementById(QUICK_WINDOW_HOST_ID)?.remove();

    const host = document.createElement('div');
    host.id = QUICK_WINDOW_HOST_ID;
    host.dataset.owner = this.ownerId;
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = quickWindowCss;
    shadow.appendChild(style);

    (document.documentElement || document.body).appendChild(host);
    this.host = host;
    this.shadow = shadow;
    return shadow;
  }

  private ensureCard(): HTMLElement {
    const shadow = this.ensureShadowRoot();
    if (!this.cardEl || !this.cardEl.isConnected) {
      this.cardEl = document.createElement('div');
      this.cardEl.className = 'qw-card';
      shadow.appendChild(this.cardEl);
    }
    return this.cardEl;
  }

  public showResult(
    response: SearchResponse,
    rect: SelectionRect | undefined,
    positionMode: ExtensionSettings['overlayPosition']
  ): void {
    this.mode = 'result';
    this.currentResponse = response;
    this.lastQuery = response.query;
    this.activeIdx = 0;
    this.lastRect = rect;
    this.lastPositionMode = positionMode;

    this.ensureCard();
    this.render();
    this.positionCard(rect, positionMode);
  }

  public showError(
    message: string,
    query: string,
    rect: SelectionRect | undefined,
    positionMode: ExtensionSettings['overlayPosition']
  ): void {
    this.mode = 'error';
    this.errorMessage = message;
    this.lastQuery = query;
    this.lastRect = rect;
    this.lastPositionMode = positionMode;

    this.ensureCard();
    this.render();
    this.positionCard(rect, positionMode);
  }

  private positionCard(
    rect: SelectionRect | undefined,
    positionMode: ExtensionSettings['overlayPosition']
  ): void {
    const card = this.cardEl;
    if (!card) return;

    if (this.pinned && this.customPos) {
      this.applyClampedPos(this.customPos.left, this.customPos.top);
      return;
    }

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cardW = card.offsetWidth || Math.min(404, vw - 24);
    const estH = Math.min(card.offsetHeight || 280, vh - 24);

    if (positionMode === 'bottom-right') {
      this.applyClampedPos(vw - cardW - 16, vh - estH - 16);
      return;
    }

    if (positionMode === 'top-right') {
      this.applyClampedPos(vw - cardW - 16, 16);
      return;
    }

    if (!rect || (rect.width === 0 && rect.height === 0 && rect.left === 0 && rect.top === 0)) {
      this.applyClampedPos(vw - cardW - 16, 20);
      return;
    }

    const left = rect.left;
    let top = rect.bottom + 10;
    if (top + estH > vh - 12 && rect.top - estH - 10 >= 12) {
      top = rect.top - estH - 10;
    }

    this.applyClampedPos(left, top);
  }

  private applyClampedPos(left: number, top: number): void {
    const card = this.cardEl;
    if (!card) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = card.offsetWidth || Math.min(404, vw - 24);
    const height = card.offsetHeight || 240;

    const safeLeft = Math.max(12, Math.min(left, vw - width - 12));
    const safeTop = Math.max(12, Math.min(top, vh - height - 12));

    card.style.left = `${Math.round(safeLeft)}px`;
    card.style.top = `${Math.round(safeTop)}px`;
  }

  private render(): void {
    const card = this.cardEl;
    if (!card) return;

    card.classList.toggle('is-compact', this.compact && this.mode === 'result');

    if (this.mode === 'error') {
      card.innerHTML = `
        <div class="qw-header" id="qw-drag-handle">
          <div class="qw-header-left">
            <span class="qw-title">知识竞赛小助手</span>
            <span class="qw-badge qw-badge-err">连接异常</span>
          </div>
          <div class="qw-header-actions">
            <button class="qw-icon-btn" id="qw-close-btn" title="关闭 (Esc)">✕</button>
          </div>
        </div>
        <div class="qw-body">
          <div class="qw-empty">
            <div class="qw-empty-title">${escapeHtml(this.errorMessage)}</div>
            ${this.lastQuery ? `<div class="qw-empty-query">选中文本：${escapeHtml(this.lastQuery.slice(0, 120))}</div>` : ''}
          </div>
        </div>
        <div class="qw-footer">
          <div class="qw-pager">
            <button class="qw-btn-sm" id="qw-retry-btn">重试连接</button>
          </div>
          <div class="qw-actions-right">
            <button class="qw-btn-primary" id="qw-open-panel-btn">打开侧边栏</button>
          </div>
        </div>
      `;
      this.bindEvents();
      return;
    }

    const resp = this.currentResponse;
    if (!resp) return;

    const matches = resp.matches;
    const match = matches[this.activeIdx];

    let badgeClass = 'qw-badge-fuzzy';
    let badgeText = '无匹配';
    if (match) {
      if (match.matchLevel === 'exact') {
        badgeClass = 'qw-badge-exact';
        badgeText = `${match.score}% 精准`;
      } else if (match.matchLevel === 'high') {
        badgeClass = 'qw-badge-high';
        badgeText = `${match.score}% 高匹配`;
      } else {
        badgeClass = 'qw-badge-fuzzy';
        badgeText = `${match.score}% 模糊`;
      }
    }

    const headerHtml = `
      <div class="qw-header" id="qw-drag-handle">
        <div class="qw-header-left">
          <span class="qw-title">题库助手</span>
          <span class="qw-badge ${badgeClass}">${badgeText}</span>
          <span class="qw-latency">${resp.elapsedMs.toFixed(1)} ms</span>
        </div>
        <div class="qw-header-actions">
          <button class="qw-icon-btn ${this.searchBarOpen ? 'active' : ''}" id="qw-search-toggle-btn" title="手动改词检索">搜</button>
          <button class="qw-icon-btn ${this.compact ? 'active' : ''}" id="qw-compact-btn" title="${this.compact ? '展开详情' : '精简模式'}">${this.compact ? '展开' : '精简'}</button>
          <button class="qw-icon-btn ${this.pinned ? 'active' : ''}" id="qw-pin-btn" title="${this.pinned ? '取消固定' : '固定位置'}">📌</button>
          <button class="qw-icon-btn" id="qw-close-btn" title="关闭 (Esc)">✕</button>
        </div>
      </div>
    `;

    const searchBarHtml = this.searchBarOpen
      ? `
        <div class="qw-search-bar">
          <input type="text" class="qw-search-input" id="qw-mini-input" value="${escapeHtml(this.lastQuery)}" placeholder="输入关键词按回车检索..." />
          <button class="qw-btn-primary" id="qw-mini-go">检索</button>
        </div>
      `
      : '';

    if (this.compact && match) {
      const compactAns = match.chunk.answer
        ? `答案：${escapeHtml(match.chunk.answer)}`
        : escapeHtml(match.chunk.stem.slice(0, 36));
      card.innerHTML = `
        ${headerHtml}
        ${searchBarHtml}
        <div class="qw-compact-pill">
          <div class="qw-compact-ans">${compactAns}</div>
          <div class="qw-actions-right">
            ${match.chunk.answer ? '<button class="qw-copy-btn" id="qw-copy-ans-btn">复制</button>' : ''}
            <button class="qw-btn-primary" id="qw-locate-btn">原文</button>
          </div>
        </div>
      `;
      this.bindEvents(match);
      return;
    }

    let bodyHtml = '';
    if (!match) {
      const hint =
        resp.totalIndexedChunks === 0
          ? '当前题库为空或未启用文件，请点击打开侧边栏导入题库。'
          : `已在 ${resp.totalIndexedChunks} 个题块中检索，未找到高匹配题目。`;
      bodyHtml = `
        <div class="qw-body">
          <div class="qw-empty">
            <div class="qw-empty-title">${hint}</div>
            <div class="qw-empty-query">选中文本：${escapeHtml(resp.query.slice(0, 140))}</div>
          </div>
        </div>
      `;
    } else {
      const { chunk } = match;
      const answerHtml = chunk.answer
        ? `
          <div class="qw-answer-box">
            <div class="qw-answer-main">
              <div class="qw-answer-label">参考答案</div>
              <div class="qw-answer-value">${escapeHtml(chunk.answer)}</div>
            </div>
            <button class="qw-copy-btn" id="qw-copy-ans-btn">复制答案</button>
          </div>
        `
        : '';

      const metaTags: string[] = [
        `<span class="qw-meta-tag">${escapeHtml(buildLocationText(match))}</span>`
      ];
      if (chunk.questionType) {
        metaTags.push(`<span class="qw-meta-tag">${escapeHtml(chunk.questionType)}</span>`);
      }

      const highlightedContent = renderHighlightedHtml(chunk.rawText, match.highlights);
      bodyHtml = `
        <div class="qw-body">
          ${answerHtml}
          <div class="qw-meta-row">${metaTags.join('')}</div>
          <div class="qw-content-box">${highlightedContent}</div>
        </div>
      `;
    }

    const hostname = window.location.hostname;
    const footerHtml = match
      ? `
        <div class="qw-footer">
          <div class="qw-pager">
            <button class="qw-btn-sm" id="qw-prev-btn" ${this.activeIdx <= 0 ? 'disabled' : ''}>‹</button>
            <span>${this.activeIdx + 1} / ${matches.length}</span>
            <button class="qw-btn-sm" id="qw-next-btn" ${this.activeIdx >= matches.length - 1 ? 'disabled' : ''}>›</button>
          </div>
          <div class="qw-actions-right">
            ${hostname ? `<button class="qw-btn-ghost" id="qw-pause-site-btn" title="在 ${escapeHtml(hostname)} 暂停划词">暂停本站</button>` : ''}
            <button class="qw-btn-primary" id="qw-locate-btn">定位原文</button>
          </div>
        </div>
      `
      : `
        <div class="qw-footer">
          <div class="qw-pager">0 条匹配</div>
          <div class="qw-actions-right">
            <button class="qw-btn-primary" id="qw-open-panel-btn">打开侧边栏</button>
          </div>
        </div>
      `;

    card.innerHTML = `${headerHtml}${searchBarHtml}${bodyHtml}${footerHtml}`;
    this.bindEvents(match);
  }

  private bindEvents(match?: SearchMatch): void {
    const card = this.cardEl;
    if (!card) return;

    card.querySelector('#qw-close-btn')?.addEventListener('click', () => {
      this.pinned = false;
      this.hide(true);
    });

    card.querySelector('#qw-pin-btn')?.addEventListener('click', () => {
      this.pinned = !this.pinned;
      if (this.pinned) {
        const rect = card.getBoundingClientRect();
        this.customPos = { left: rect.left, top: rect.top };
      } else {
        this.customPos = null;
      }
      this.render();
    });

    card.querySelector('#qw-compact-btn')?.addEventListener('click', () => {
      this.compact = !this.compact;
      this.render();
      this.positionCard(this.lastRect, this.lastPositionMode);
    });

    card.querySelector('#qw-search-toggle-btn')?.addEventListener('click', () => {
      this.searchBarOpen = !this.searchBarOpen;
      this.render();
      if (this.searchBarOpen) {
        const input = card.querySelector('#qw-mini-input') as HTMLInputElement | null;
        input?.focus();
        input?.select();
      }
    });

    const miniInput = card.querySelector('#qw-mini-input') as HTMLInputElement | null;
    const triggerMiniSearch = () => {
      const q = miniInput?.value.trim();
      if (q) {
        this.callbacks.onSearchQuery(q);
      }
    };
    miniInput?.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') {
        triggerMiniSearch();
      }
    });
    card.querySelector('#qw-mini-go')?.addEventListener('click', triggerMiniSearch);

    card.querySelector('#qw-prev-btn')?.addEventListener('click', () => {
      if (this.activeIdx > 0) {
        this.activeIdx--;
        this.render();
      }
    });

    card.querySelector('#qw-next-btn')?.addEventListener('click', () => {
      if (this.currentResponse && this.activeIdx < this.currentResponse.matches.length - 1) {
        this.activeIdx++;
        this.render();
      }
    });

    card.querySelector('#qw-copy-ans-btn')?.addEventListener('click', async (ev) => {
      if (!match?.chunk.answer) return;
      const btn = ev.currentTarget as HTMLButtonElement;
      const origText = btn.textContent ?? '复制答案';
      try {
        await navigator.clipboard.writeText(match.chunk.answer);
        btn.textContent = '已复制 ✓';
        setTimeout(() => {
          btn.textContent = origText;
        }, 1200);
      } catch {
        btn.textContent = '复制失败';
      }
    });

    card.querySelector('#qw-locate-btn')?.addEventListener('click', () => {
      if (match && this.currentResponse) {
        this.callbacks.onLocate(match, this.currentResponse.query);
      }
    });

    card.querySelector('#qw-open-panel-btn')?.addEventListener('click', () => {
      this.callbacks.onOpenSidePanel(this.lastQuery);
    });

    card.querySelector('#qw-retry-btn')?.addEventListener('click', () => {
      this.callbacks.onRetryLast();
    });

    card.querySelector('#qw-pause-site-btn')?.addEventListener('click', () => {
      const host = window.location.hostname;
      if (host) {
        this.pinned = false;
        this.hide(true);
        this.callbacks.onPauseDomain(host);
      }
    });

    // Header drag support
    const dragHandle = card.querySelector('#qw-drag-handle') as HTMLElement | null;
    if (dragHandle) {
      dragHandle.addEventListener('mousedown', (downEv) => {
        const targetEl = downEv.target as HTMLElement | null;
        if (targetEl?.closest('button')) return;
        downEv.preventDefault();

        const rect = card.getBoundingClientRect();
        const offsetX = downEv.clientX - rect.left;
        const offsetY = downEv.clientY - rect.top;

        const onMove = (moveEv: MouseEvent) => {
          const nextLeft = moveEv.clientX - offsetX;
          const nextTop = moveEv.clientY - offsetY;
          this.customPos = { left: nextLeft, top: nextTop };
          this.applyClampedPos(nextLeft, nextTop);
        };

        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };

        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      });
    }
  }
}
