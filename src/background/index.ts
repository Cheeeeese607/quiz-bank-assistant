import { SearchEngine } from '../core/searchEngine.js';
import {
  getAllDocuments,
  getAllEnabledChunks,
  getSettings,
  saveSettings
} from '../core/storage.js';
import {
  LIVE_RESULT_STORAGE_KEY,
  type ExtensionSettings,
  type IndexStats,
  type LiveSearchSnapshot,
  type LocateTarget,
  type PortRequestMessage,
  type PortResponseMessage,
  type RuntimeMessage,
  type SearchResponse
} from '../types/index.js';

export const SESSION_KEY_LAST_SEARCH = 'quiz_assistant_last_search';
export const SESSION_KEY_LOCATE_TARGET = 'quiz_assistant_locate_target';
export const QUICK_WINDOW_PORT_NAME = 'quiz-quick-window';
const CONTEXT_MENU_ID = 'quiz-assistant-search';

const searchEngine = new SearchEngine();
let totalDocsCount = 0;
let enabledDocsCount = 0;
let isHydrated = false;
let hydratingPromise: Promise<void> | null = null;

async function reloadEngineFromDb(): Promise<void> {
  const [docs, chunks] = await Promise.all([getAllDocuments(), getAllEnabledChunks()]);
  totalDocsCount = docs.length;
  enabledDocsCount = docs.filter((d) => d.enabled).length;
  searchEngine.loadChunks(chunks);
  isHydrated = true;
}

async function ensureHydrated(): Promise<void> {
  if (isHydrated) return;
  if (!hydratingPromise) {
    hydratingPromise = reloadEngineFromDb().finally(() => {
      hydratingPromise = null;
    });
  }
  await hydratingPromise;
}

function getExtendedStats(): IndexStats {
  const stats = searchEngine.getStats();
  return {
    totalDocs: totalDocsCount,
    enabledDocs: enabledDocsCount,
    totalChunks: stats.totalChunks,
    totalBigrams: stats.totalBigrams
  };
}

function setupSidePanelAndMenus(): void {
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }

  if (chrome.contextMenus) {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create(
        {
          id: CONTEXT_MENU_ID,
          title: '检索题库匹配原题：“%s”',
          contexts: ['selection']
        },
        () => {
          // Consume optional runtime.lastError safely
          void chrome.runtime.lastError;
        }
      );
    });
  }
}

async function injectContentScriptIntoOpenTabs(): Promise<void> {
  if (!chrome.scripting?.executeScript || !chrome.tabs?.query) return;
  try {
    const tabs = await chrome.tabs.query({
      url: ['http://*/*', 'https://*/*', 'file://*/*']
    });
    for (const tab of tabs) {
      if (tab.id !== undefined) {
        chrome.scripting
          .executeScript({
            target: { tabId: tab.id, allFrames: true },
            files: ['content.js']
          })
          .catch(() => {});
      }
    }
  } catch {
    // Ignore restricted pages
  }
}

chrome.runtime.onInstalled.addListener(() => {
  setupSidePanelAndMenus();
  void ensureHydrated();
  void injectContentScriptIntoOpenTabs();
});

chrome.runtime.onStartup.addListener(() => {
  setupSidePanelAndMenus();
  void ensureHydrated();
});

chrome.contextMenus?.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID || !tab?.id) return;
  const query = (info.selectionText ?? '').trim();
  if (!query) return;

  try {
    await ensureHydrated();
    const settings = await getSettings();
    const response = searchEngine.search(query, {
      maxResults: settings.maxResults,
      minScore: settings.minScore
    });
    await persistAndSyncLiveSearch(response, tab.url);

    const showMsg: RuntimeMessage = {
      type: 'SHOW_OVERLAY_FROM_IFRAME',
      query,
      response,
      force: true
    };
    try {
      await chrome.tabs.sendMessage(tab.id, showMsg, { frameId: 0 });
    } catch {
      // Fallback if page has no content script (e.g. Chrome built-in PDF viewer)
      if (chrome.sidePanel?.open) {
        await chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
      }
    }
  } catch {
    const fallbackMsg: RuntimeMessage = {
      type: 'TRIGGER_MANUAL_SEARCH',
      query
    };
    chrome.tabs.sendMessage(tab.id, fallbackMsg, { frameId: info.frameId ?? 0 }).catch(() => {});
  }
});

async function broadcastSettingsUpdated(settings: ExtensionSettings): Promise<void> {
  const msg: RuntimeMessage = { type: 'SETTINGS_UPDATED', settings };
  chrome.runtime.sendMessage(msg).catch(() => {});
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (tab.id !== undefined) {
        chrome.tabs.sendMessage(tab.id, msg).catch(() => {});
      }
    }
  } catch {
    // Ignore tab broadcast errors
  }
}

chrome.commands?.onCommand.addListener(async (command) => {
  if (command === 'toggle-pause') {
    const current = await getSettings();
    const next = await saveSettings({ enabled: !current.enabled });
    await broadcastSettingsUpdated(next);
  } else if (command === 'open-sidepanel') {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.windowId !== undefined && chrome.sidePanel?.open) {
        await chrome.sidePanel.open({ windowId: tab.windowId });
      }
    } catch {
      // Ignore if side panel cannot be opened
    }
  }
});

async function persistAndSyncLiveSearch(
  response: SearchResponse,
  sourceUrl?: string,
  requestId?: string
): Promise<void> {
  const snapshot: LiveSearchSnapshot = {
    requestId,
    response,
    sourceUrl,
    updatedAt: Date.now()
  };

  try {
    await chrome.storage.session?.set({
      [SESSION_KEY_LAST_SEARCH]: snapshot
    });
  } catch {
    // Ignore session storage errors
  }

  try {
    await chrome.storage.local?.set({
      [LIVE_RESULT_STORAGE_KEY]: snapshot
    });
  } catch {
    // Ignore local storage errors
  }

  const updateMsg: RuntimeMessage = {
    type: 'LIVE_SEARCH_UPDATE',
    response,
    sourceUrl
  };
  chrome.runtime.sendMessage(updateMsg).catch(() => {});
}

async function handleMessage(
  msg: RuntimeMessage,
  sender: chrome.runtime.MessageSender
): Promise<unknown> {
  switch (msg.type) {
    case 'SEARCH_QUERY': {
      await ensureHydrated();
      const settings = await getSettings();
      const response = searchEngine.search(msg.query, {
        maxResults: msg.maxResults ?? settings.maxResults,
        minScore: msg.minScore ?? settings.minScore,
        docIds: msg.docIds
      });
      if (msg.syncLive !== false) {
        void persistAndSyncLiveSearch(response, sender.tab?.url);
      }
      return { ok: true, response };
    }

    case 'RELAY_IFRAME_SELECTION': {
      await ensureHydrated();
      const settings = await getSettings();
      const response = searchEngine.search(msg.query, {
        maxResults: settings.maxResults,
        minScore: settings.minScore
      });
      void persistAndSyncLiveSearch(response, sender.tab?.url);

      let relayedToTop = false;
      if (sender.tab?.id !== undefined && settings.triggerMode === 'overlay') {
        const showMsg: RuntimeMessage = {
          type: 'SHOW_OVERLAY_FROM_IFRAME',
          query: msg.query,
          response
        };
        try {
          await chrome.tabs.sendMessage(sender.tab.id, showMsg, { frameId: 0 });
          relayedToTop = true;
        } catch {
          relayedToTop = false;
        }
      }
      return { ok: true, response, relayedToTop };
    }

    case 'INDEX_INVALIDATE': {
      isHydrated = false;
      await reloadEngineFromDb();
      return { ok: true, stats: getExtendedStats() };
    }

    case 'GET_INDEX_STATS': {
      await ensureHydrated();
      return { ok: true, stats: getExtendedStats() };
    }

    case 'OPEN_LOCATE_VIEW': {
      const target: LocateTarget = msg.target;
      if (sender.tab?.id !== undefined && chrome.sidePanel?.open) {
        try {
          await chrome.sidePanel.open({ tabId: sender.tab.id });
        } catch {
          if (sender.tab.windowId !== undefined) {
            await chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
          }
        }
      }
      await chrome.storage.session?.set({ [SESSION_KEY_LOCATE_TARGET]: target }).catch(() => {});
      const locateMsg: RuntimeMessage = { type: 'LOCATE_CHUNK', target };
      chrome.runtime.sendMessage(locateMsg).catch(() => {});
      return { ok: true };
    }

    case 'GET_SETTINGS': {
      const settings = await getSettings();
      return { ok: true, settings };
    }

    case 'UPDATE_SETTINGS': {
      const settings = await saveSettings(msg.patch);
      await broadcastSettingsUpdated(settings);
      return { ok: true, settings };
    }

    default:
      return { ok: false, error: 'Unknown message type' };
  }
}

chrome.runtime.onMessage.addListener((rawMsg, sender, sendResponse) => {
  const msg = rawMsg as RuntimeMessage | undefined;
  if (!msg || typeof msg.type !== 'string') {
    return false;
  }

  // Handle sidePanel.open synchronously in the event turn when possible before async session storage writes
  if (msg.type === 'OPEN_LOCATE_VIEW' && sender.tab?.id !== undefined && chrome.sidePanel?.open) {
    chrome.sidePanel.open({ tabId: sender.tab.id }).catch(() => {
      if (sender.tab?.windowId !== undefined) {
        chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
      }
    });
  }

  handleMessage(msg, sender)
    .then((res) => sendResponse(res))
    .catch((err) => {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    });

  return true;
});

function safePortPost(port: chrome.runtime.Port, payload: PortResponseMessage): void {
  try {
    port.postMessage(payload);
  } catch {
    // Port disconnected before response was delivered
  }
}

async function openSidePanelForSender(sender?: chrome.runtime.MessageSender): Promise<void> {
  if (!chrome.sidePanel?.open) return;
  if (sender?.tab?.id !== undefined) {
    try {
      await chrome.sidePanel.open({ tabId: sender.tab.id });
      return;
    } catch {
      // Fallback to windowId below
    }
  }
  if (sender?.tab?.windowId !== undefined) {
    await chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== QUICK_WINDOW_PORT_NAME) return;

  port.onMessage.addListener((rawMsg) => {
    const msg = rawMsg as PortRequestMessage | undefined;
    if (!msg || typeof msg.type !== 'string' || !msg.requestId) return;

    void (async () => {
      try {
        switch (msg.type) {
          case 'PORT_SEARCH': {
            await ensureHydrated();
            const settings = await getSettings();
            const response = searchEngine.search(msg.query, {
              maxResults: settings.maxResults,
              minScore: settings.minScore
            });
            safePortPost(port, {
              type: 'PORT_SEARCH_RESULT',
              requestId: msg.requestId,
              ok: true,
              response
            });
            if (msg.syncLive !== false) {
              void persistAndSyncLiveSearch(response, port.sender?.tab?.url, msg.requestId);
            }
            break;
          }

          case 'PORT_RELAY_IFRAME': {
            await ensureHydrated();
            const settings = await getSettings();
            const response = searchEngine.search(msg.query, {
              maxResults: settings.maxResults,
              minScore: settings.minScore
            });
            void persistAndSyncLiveSearch(response, port.sender?.tab?.url, msg.requestId);

            let relayedToTop = false;
            const tabId = port.sender?.tab?.id;
            if (tabId !== undefined && settings.triggerMode === 'overlay') {
              const showMsg: RuntimeMessage = {
                type: 'SHOW_OVERLAY_FROM_IFRAME',
                query: msg.query,
                response
              };
              try {
                await chrome.tabs.sendMessage(tabId, showMsg, { frameId: 0 });
                relayedToTop = true;
              } catch {
                relayedToTop = false;
              }
            }
            safePortPost(port, {
              type: 'PORT_RELAY_RESULT',
              requestId: msg.requestId,
              ok: true,
              response,
              relayedToTop
            });
            break;
          }

          case 'PORT_OPEN_LOCATE': {
            await openSidePanelForSender(port.sender);
            await chrome.storage.session
              ?.set({ [SESSION_KEY_LOCATE_TARGET]: msg.target })
              .catch(() => {});
            const locateMsg: RuntimeMessage = { type: 'LOCATE_CHUNK', target: msg.target };
            chrome.runtime.sendMessage(locateMsg).catch(() => {});
            safePortPost(port, {
              type: 'PORT_ACK',
              requestId: msg.requestId,
              ok: true
            });
            break;
          }

          case 'PORT_UPDATE_SETTINGS': {
            const settings = await saveSettings(msg.patch);
            await broadcastSettingsUpdated(settings);
            safePortPost(port, {
              type: 'PORT_ACK',
              requestId: msg.requestId,
              ok: true,
              settings
            });
            break;
          }
        }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        if (msg.type === 'PORT_SEARCH') {
          safePortPost(port, {
            type: 'PORT_SEARCH_RESULT',
            requestId: msg.requestId,
            ok: false,
            error
          });
        } else if (msg.type === 'PORT_RELAY_IFRAME') {
          safePortPost(port, {
            type: 'PORT_RELAY_RESULT',
            requestId: msg.requestId,
            ok: false,
            error
          });
        } else {
          safePortPost(port, {
            type: 'PORT_ACK',
            requestId: msg.requestId,
            ok: false,
            error
          });
        }
      }
    })();
  });
});
