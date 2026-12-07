import type { RuntimeMessage, SelectionRect } from '../types/index.js';
import { ExtensionBridge, isExtensionContextAlive } from './bridge.js';
import { QuickWindow } from './quickWindow.js';

const INSTANCE_ID = `qa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const SUPERSEDE_EVENT = '__quiz_assistant_supersede__';
const CLEANUP_KEY = '__QUIZ_ASSISTANT_CLEANUP__';

let debounceTimer: number | null = null;
let lastQuery = '';
let lastQueryTime = 0;
let lastRect: SelectionRect | undefined;
let isPointerDown = false;
let lastPointerX = 0;
let lastPointerY = 0;
let isDestroyed = false;

function isTopFrame(): boolean {
  try {
    return window.self === window.top;
  } catch {
    return false;
  }
}

let bridge: ExtensionBridge;
let quickWindow: QuickWindow;
let cleanupFn: () => void = () => {};

function isExtensionActiveOnSite(): boolean {
  const s = bridge.getSettings();
  if (!s.enabled) return false;
  const host = window.location.hostname;
  if (host && s.disabledDomains.includes(host)) return false;
  return true;
}

function pointerFallbackRect(): SelectionRect | undefined {
  if (lastPointerX <= 0 && lastPointerY <= 0) return undefined;
  return {
    left: lastPointerX,
    top: lastPointerY,
    right: lastPointerX,
    bottom: lastPointerY,
    width: 1,
    height: 1
  };
}

function getDeepActiveElement(root: Document | ShadowRoot = document): Element | null {
  let active = root.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) {
    if (quickWindow.isNodeInside(active)) return null;
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function extractSelectionFromInput(el: Element | null): { text: string; rect?: SelectionRect } | null {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    const start = el.selectionStart;
    const end = el.selectionEnd;
    if (start !== null && end !== null && end > start) {
      const text = el.value.slice(start, end).trim();
      if (text) {
        const r = el.getBoundingClientRect();
        const rect =
          pointerFallbackRect() ??
          (r.width > 0 || r.height > 0
            ? {
                left: r.left,
                top: r.top,
                right: r.right,
                bottom: r.bottom,
                width: r.width,
                height: r.height
              }
            : undefined);
        return { text, rect };
      }
    }
  }
  return null;
}

function readSelectionRect(sel: Selection): SelectionRect | undefined {
  if (sel.rangeCount > 0) {
    const r = sel.getRangeAt(0).getBoundingClientRect();
    if (r.width > 0 || r.height > 0) {
      return {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height
      };
    }
  }
  return pointerFallbackRect();
}

function getSelectionDetails(): { text: string; rect?: SelectionRect } | null {
  const deepActive = getDeepActiveElement();
  const inputSel = extractSelectionFromInput(deepActive);
  if (inputSel) return inputSel;

  let cur: Element | null = document.activeElement;
  while (cur && cur.shadowRoot) {
    if (quickWindow.isNodeInside(cur)) return null;
    const sr = cur.shadowRoot as ShadowRoot & { getSelection?: () => Selection | null };
    if (typeof sr.getSelection === 'function') {
      const sSel = sr.getSelection();
      if (sSel && !sSel.isCollapsed) {
        const txt = sSel.toString().trim();
        if (txt) {
          return { text: txt, rect: readSelectionRect(sSel) };
        }
      }
    }
    cur = cur.shadowRoot.activeElement;
  }

  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return null;

  if (quickWindow.isNodeInside(sel.anchorNode) || quickWindow.isNodeInside(sel.focusNode)) {
    return null;
  }

  const text = sel.toString().trim();
  if (!text) return null;

  return { text, rect: readSelectionRect(sel) };
}

async function performSearch(
  query: string,
  rect?: SelectionRect,
  forceShow = false
): Promise<void> {
  if (isDestroyed || !isExtensionContextAlive()) {
    cleanupFn();
    return;
  }

  const s = bridge.getSettings();
  const cleanCompactLen = query.replace(/[\s\p{P}\p{S}]/gu, '').length;
  if (!forceShow && cleanCompactLen < s.minSelectionLength) {
    return;
  }

  const now = Date.now();
  if (!forceShow && quickWindow.isVisible() && query === lastQuery && now - lastQueryTime < 420) {
    return;
  }
  lastQuery = query;
  lastQueryTime = now;
  lastRect = rect;

  const topFrame = isTopFrame();
  const res = await bridge.search(query, topFrame, rect);

  if (res.status === 'invalidated' || isDestroyed) {
    cleanupFn();
    return;
  }

  const shouldDisplay = forceShow || bridge.getSettings().triggerMode === 'overlay';
  if (!shouldDisplay) return;

  if (res.status === 'error') {
    quickWindow.showError(
      `后台通信异常：${res.error}`,
      query,
      rect,
      bridge.getSettings().overlayPosition
    );
    return;
  }

  // In iframe, show locally only if relay to top frame failed
  if (!topFrame && res.relayedToTop) {
    return;
  }

  quickWindow.showResult(res.response, rect, bridge.getSettings().overlayPosition);
}

function scheduleSelectionCheck(delayMs = 70): void {
  if (isDestroyed || !isExtensionContextAlive()) {
    cleanupFn();
    return;
  }
  if (!isExtensionActiveOnSite()) return;
  if (bridge.getSettings().triggerMode === 'manual') return;

  if (debounceTimer !== null) {
    window.clearTimeout(debounceTimer);
  }

  debounceTimer = window.setTimeout(() => {
    debounceTimer = null;
    if (isDestroyed || !isExtensionContextAlive()) {
      cleanupFn();
      return;
    }
    const info = getSelectionDetails();
    if (!info) return;
    void performSearch(info.text, info.rect, false);
  }, delayMs);
}

quickWindow = new QuickWindow({
  onLocate: (match, query) => {
    void bridge.openLocate({
      docId: match.chunk.docId,
      chunkId: match.chunk.id,
      query,
      highlights: match.highlights,
      timestamp: Date.now()
    });
  },
  onPauseDomain: (hostname) => {
    const nextDomains = Array.from(new Set([...bridge.getSettings().disabledDomains, hostname]));
    void bridge.updateSettings({ disabledDomains: nextDomains });
  },
  onOpenSidePanel: (query) => {
    void bridge.openLocate({
      docId: '',
      chunkId: '',
      query,
      highlights: [],
      timestamp: Date.now()
    });
  },
  onSearchQuery: (query) => {
    void performSearch(query, lastRect, true);
  },
  onRetryLast: () => {
    if (lastQuery) {
      void performSearch(lastQuery, lastRect, true);
    }
  }
});

bridge = new ExtensionBridge({
  onSettingsChanged: (next) => {
    if (!next.enabled || (window.location.hostname && next.disabledDomains.includes(window.location.hostname))) {
      quickWindow.hide(true);
    }
  },
  onInvalidated: () => {
    cleanupFn();
  }
});

const onPointerDown = (ev: Event) => {
  if (isDestroyed || !isExtensionContextAlive()) {
    cleanupFn();
    return;
  }
  if (quickWindow.isEventInside(ev)) return;

  isPointerDown = true;
  if (ev instanceof MouseEvent) {
    lastPointerX = ev.clientX;
    lastPointerY = ev.clientY;
  }
  if (quickWindow.isVisible() && !getSelectionDetails()) {
    quickWindow.hide(false);
  }
};

const onPointerUp = (ev: Event) => {
  if (isDestroyed || !isExtensionContextAlive()) {
    cleanupFn();
    return;
  }
  if (quickWindow.isEventInside(ev)) return;

  isPointerDown = false;
  if (ev instanceof MouseEvent) {
    lastPointerX = ev.clientX;
    lastPointerY = ev.clientY;
  }
  const details = getSelectionDetails();
  if (quickWindow.isVisible() && !details) {
    quickWindow.hide(false);
  }
  scheduleSelectionCheck(60);
};

const onDblClick = (ev: MouseEvent) => {
  if (isDestroyed || !isExtensionContextAlive()) {
    cleanupFn();
    return;
  }
  if (quickWindow.isEventInside(ev)) return;
  isPointerDown = false;
  lastPointerX = ev.clientX;
  lastPointerY = ev.clientY;
  scheduleSelectionCheck(60);
};

const onWindowBlur = () => {
  isPointerDown = false;
};

const onSelectionChange = () => {
  if (isDestroyed || !isExtensionContextAlive()) {
    cleanupFn();
    return;
  }
  if (isPointerDown) return;
  if (!getSelectionDetails()) return;
  scheduleSelectionCheck(180);
};

const onKeyUp = (ev: KeyboardEvent) => {
  if (isDestroyed || !isExtensionContextAlive()) {
    cleanupFn();
    return;
  }
  if (quickWindow.isEventInside(ev)) return;

  if (ev.key === 'Escape') {
    quickWindow.hide(true);
    return;
  }
  if (
    ev.shiftKey ||
    ev.key.startsWith('Arrow') ||
    ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'a')
  ) {
    scheduleSelectionCheck(100);
  }
};

const onRuntimeMessage = (rawMsg: unknown) => {
  if (isDestroyed || !isExtensionContextAlive()) {
    cleanupFn();
    return;
  }
  const msg = rawMsg as RuntimeMessage | undefined;
  if (!msg) return;

  if (msg.type === 'SETTINGS_UPDATED') {
    bridge.applyRemoteSettings(msg.settings);
    if (!isExtensionActiveOnSite()) {
      quickWindow.hide(true);
    }
  } else if (msg.type === 'SHOW_OVERLAY_FROM_IFRAME' && isTopFrame()) {
    if (msg.force || (isExtensionActiveOnSite() && bridge.getSettings().triggerMode === 'overlay')) {
      quickWindow.showResult(
        msg.response,
        pointerFallbackRect(),
        bridge.getSettings().overlayPosition
      );
    }
  } else if (msg.type === 'TRIGGER_MANUAL_SEARCH') {
    const info = getSelectionDetails();
    const query = (msg.query ?? info?.text ?? '').trim();
    if (query) {
      void performSearch(query, info?.rect ?? pointerFallbackRect(), true);
    }
  }
};

const onSupersede = (ev: Event) => {
  const detail = (ev as CustomEvent<{ instanceId?: string }>).detail;
  if (detail?.instanceId && detail.instanceId !== INSTANCE_ID) {
    cleanupFn();
  }
};

cleanupFn = () => {
  if (isDestroyed) return;
  isDestroyed = true;
  if (debounceTimer !== null) {
    window.clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  window.removeEventListener('pointerdown', onPointerDown, true);
  window.removeEventListener('mousedown', onPointerDown, true);
  window.removeEventListener('pointerup', onPointerUp, true);
  window.removeEventListener('mouseup', onPointerUp, true);
  window.removeEventListener('dblclick', onDblClick, true);
  window.removeEventListener('blur', onWindowBlur, true);
  document.removeEventListener('selectionchange', onSelectionChange, true);
  document.removeEventListener('keyup', onKeyUp, true);
  document.removeEventListener(SUPERSEDE_EVENT, onSupersede);
  try {
    chrome.runtime.onMessage.removeListener(onRuntimeMessage);
  } catch {
    // Context already invalidated
  }
  bridge.destroy();
  quickWindow.destroy();
};

// Tear down any previous instance in the same OR previous Chrome Isolated World
const winRecord = window as unknown as Record<string, unknown>;
if (typeof winRecord[CLEANUP_KEY] === 'function') {
  try {
    (winRecord[CLEANUP_KEY] as () => void)();
  } catch {
    // Ignore stale cleanup failure
  }
}
document.dispatchEvent(
  new CustomEvent(SUPERSEDE_EVENT, { detail: { instanceId: INSTANCE_ID } })
);
winRecord[CLEANUP_KEY] = cleanupFn;

window.addEventListener('pointerdown', onPointerDown, true);
window.addEventListener('mousedown', onPointerDown, true);
window.addEventListener('pointerup', onPointerUp, true);
window.addEventListener('mouseup', onPointerUp, true);
window.addEventListener('dblclick', onDblClick, true);
window.addEventListener('blur', onWindowBlur, true);
document.addEventListener('selectionchange', onSelectionChange, true);
document.addEventListener('keyup', onKeyUp, true);
document.addEventListener(SUPERSEDE_EVENT, onSupersede);
chrome.runtime.onMessage.addListener(onRuntimeMessage);
