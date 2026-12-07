import {
  DEFAULT_SETTINGS,
  LIVE_RESULT_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  type ExtensionSettings,
  type LiveSearchSnapshot,
  type LocateTarget,
  type PortRequestMessage,
  type PortResponseMessage,
  type RuntimeMessage,
  type SearchResponse,
  type SelectionRect
} from '../types/index.js';

export const QUICK_WINDOW_PORT_NAME = 'quiz-quick-window';

export type SearchBridgeResult =
  | { status: 'ok'; response: SearchResponse; relayedToTop?: boolean }
  | { status: 'invalidated' }
  | { status: 'error'; error: string };

interface PendingPortCall {
  resolve: (msg: PortResponseMessage | null, err?: string) => void;
  timer: number;
}

export function isExtensionContextAlive(): boolean {
  try {
    return typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}

function isInvalidatedMsg(text: string): boolean {
  return /extension context invalidated|context invalidated/i.test(text);
}

/**
 * Reliable MV3 communication bridge for content scripts:
 * 1) Reads/watches ExtensionSettings directly via chrome.storage.local (zero SW wake delay).
 * 2) Uses a persistent auto-reconnecting chrome.runtime.connect Port ('quiz-quick-window').
 * 3) Automatically falls back to chrome.runtime.sendMessage + storage.local live snapshot if Port fails.
 */
export class ExtensionBridge {
  private port: chrome.runtime.Port | null = null;
  private pending = new Map<string, PendingPortCall>();
  private settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
  private seq = 0;
  private destroyed = false;

  private readonly onSettingsChangedCb: (s: ExtensionSettings) => void;
  private readonly onInvalidatedCb: () => void;
  private readonly onStorageChangedListener: (
    changes: { [key: string]: chrome.storage.StorageChange },
    areaName: string
  ) => void;
  private readonly liveSnapshotListeners = new Map<string, (snap: LiveSearchSnapshot) => void>();

  constructor(options: {
    onSettingsChanged: (s: ExtensionSettings) => void;
    onInvalidated: () => void;
  }) {
    this.onSettingsChangedCb = options.onSettingsChanged;
    this.onInvalidatedCb = options.onInvalidated;

    this.onStorageChangedListener = (changes, areaName) => {
      if (this.destroyed || !isExtensionContextAlive()) {
        this.handleInvalidated();
        return;
      }
      if (areaName !== 'local') return;

      const settingsChange = changes[SETTINGS_STORAGE_KEY];
      if (settingsChange?.newValue) {
        this.settings = {
          ...DEFAULT_SETTINGS,
          ...(settingsChange.newValue as Partial<ExtensionSettings>)
        };
        this.onSettingsChangedCb(this.settings);
      }

      const liveChange = changes[LIVE_RESULT_STORAGE_KEY];
      if (liveChange?.newValue) {
        const snap = liveChange.newValue as LiveSearchSnapshot;
        if (snap.requestId) {
          const cb = this.liveSnapshotListeners.get(snap.requestId);
          if (cb) {
            cb(snap);
          }
        }
      }
    };

    try {
      chrome.storage?.onChanged?.addListener(this.onStorageChangedListener);
    } catch {
      // Ignore if storage API unavailable
    }

    void this.loadSettingsInitial();
  }

  public getSettings(): ExtensionSettings {
    return this.settings;
  }

  public applyRemoteSettings(next: ExtensionSettings): void {
    this.settings = { ...DEFAULT_SETTINGS, ...next };
  }

  private handleInvalidated(): void {
    if (this.destroyed) return;
    this.destroy();
    this.onInvalidatedCb();
  }

  private async loadSettingsInitial(): Promise<void> {
    if (this.destroyed || !isExtensionContextAlive()) {
      this.handleInvalidated();
      return;
    }

    try {
      const result = await chrome.storage?.local?.get(SETTINGS_STORAGE_KEY);
      if (result && result[SETTINGS_STORAGE_KEY]) {
        this.settings = {
          ...DEFAULT_SETTINGS,
          ...(result[SETTINGS_STORAGE_KEY] as Partial<ExtensionSettings>)
        };
        this.onSettingsChangedCb(this.settings);
        return;
      }
    } catch (err) {
      if (isInvalidatedMsg(String(err)) || !isExtensionContextAlive()) {
        this.handleInvalidated();
        return;
      }
    }

    // Fallback to background GET_SETTINGS if local storage not yet initialized
    const res = await this.sendOneShot<{ ok: boolean; settings?: ExtensionSettings }>({
      type: 'GET_SETTINGS'
    });
    if (res.status === 'ok' && res.data.ok && res.data.settings) {
      this.settings = { ...DEFAULT_SETTINGS, ...res.data.settings };
      this.onSettingsChangedCb(this.settings);
    }
  }

  private ensurePort(): chrome.runtime.Port | null {
    if (this.destroyed || !isExtensionContextAlive()) {
      this.handleInvalidated();
      return null;
    }
    if (this.port) return this.port;

    try {
      const port = chrome.runtime.connect({ name: QUICK_WINDOW_PORT_NAME });
      port.onMessage.addListener((rawMsg) => {
        const msg = rawMsg as PortResponseMessage | undefined;
        if (!msg || !msg.requestId) return;
        const entry = this.pending.get(msg.requestId);
        if (!entry) return;
        this.pending.delete(msg.requestId);
        window.clearTimeout(entry.timer);
        entry.resolve(msg);
      });

      port.onDisconnect.addListener(() => {
        const errText = chrome.runtime?.lastError?.message ?? '';
        this.port = null;
        if (!isExtensionContextAlive() || isInvalidatedMsg(errText)) {
          this.rejectAllPending('invalidated');
          this.handleInvalidated();
          return;
        }
        this.rejectAllPending(errText || '连接已断开');
      });

      this.port = port;
      return port;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (isInvalidatedMsg(errMsg) || !isExtensionContextAlive()) {
        this.handleInvalidated();
      }
      this.port = null;
      return null;
    }
  }

  private rejectAllPending(reason: string): void {
    for (const [reqId, entry] of this.pending.entries()) {
      window.clearTimeout(entry.timer);
      entry.resolve(null, reason);
      this.pending.delete(reqId);
    }
  }

  private sendViaPort(req: PortRequestMessage, timeoutMs = 2600): Promise<PortResponseMessage | null> {
    if (this.destroyed || !isExtensionContextAlive()) {
      this.handleInvalidated();
      return Promise.resolve(null);
    }

    const port = this.ensurePort();
    if (!port) return Promise.resolve(null);

    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(req.requestId);
        resolve(null);
      }, timeoutMs);

      this.pending.set(req.requestId, {
        resolve: (msg) => resolve(msg),
        timer
      });

      try {
        port.postMessage(req);
      } catch {
        this.pending.delete(req.requestId);
        window.clearTimeout(timer);
        this.port = null;
        resolve(null);
      }
    });
  }

  private sendOneShot<T = unknown>(
    msg: RuntimeMessage
  ): Promise<{ status: 'ok'; data: T } | { status: 'invalidated' } | { status: 'error'; error: string }> {
    if (this.destroyed || !isExtensionContextAlive()) {
      this.handleInvalidated();
      return Promise.resolve({ status: 'invalidated' });
    }

    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (!isExtensionContextAlive()) {
            this.handleInvalidated();
            resolve({ status: 'invalidated' });
            return;
          }
          const lastErr = chrome.runtime.lastError;
          if (lastErr) {
            const errMsg = lastErr.message ?? '后台通信错误';
            if (isInvalidatedMsg(errMsg)) {
              this.handleInvalidated();
              resolve({ status: 'invalidated' });
              return;
            }
            resolve({ status: 'error', error: errMsg });
            return;
          }
          if (resp === undefined || resp === null) {
            resolve({ status: 'error', error: '扩展后台未返回响应' });
            return;
          }
          resolve({ status: 'ok', data: resp as T });
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (isInvalidatedMsg(errMsg) || !isExtensionContextAlive()) {
          this.handleInvalidated();
          resolve({ status: 'invalidated' });
          return;
        }
        resolve({ status: 'error', error: errMsg });
      }
    });
  }

  public async search(
    query: string,
    isTopFrame: boolean,
    rect?: SelectionRect
  ): Promise<SearchBridgeResult> {
    if (this.destroyed || !isExtensionContextAlive()) {
      this.handleInvalidated();
      return { status: 'invalidated' };
    }

    const requestId = `req_${Date.now()}_${++this.seq}`;
    let storageBackupResp: SearchResponse | null = null;

    this.liveSnapshotListeners.set(requestId, (snap) => {
      storageBackupResp = snap.response;
    });

    try {
      // Primary path: dedicated persistent Port
      const portReq: PortRequestMessage = isTopFrame
        ? { type: 'PORT_SEARCH', requestId, query, syncLive: true }
        : { type: 'PORT_RELAY_IFRAME', requestId, query, rect };

      const portResp = await this.sendViaPort(portReq, 2200);
      if (this.destroyed || !isExtensionContextAlive()) {
        return { status: 'invalidated' };
      }

      if (portResp) {
        if (portResp.type === 'PORT_SEARCH_RESULT') {
          if (portResp.ok && portResp.response) {
            return { status: 'ok', response: portResp.response };
          }
          return { status: 'error', error: portResp.error ?? '检索失败' };
        }
        if (portResp.type === 'PORT_RELAY_RESULT') {
          if (portResp.ok && portResp.response) {
            return {
              status: 'ok',
              response: portResp.response,
              relayedToTop: portResp.relayedToTop
            };
          }
          return { status: 'error', error: portResp.error ?? '跨框架检索失败' };
        }
      }

      // Check if storage.local backup already received the result while port dropped
      if (storageBackupResp) {
        return { status: 'ok', response: storageBackupResp };
      }

      // Secondary path: one-shot sendMessage with 1 retry
      const msg: RuntimeMessage = isTopFrame
        ? { type: 'SEARCH_QUERY', query, syncLive: true }
        : { type: 'RELAY_IFRAME_SELECTION', query, rect };

      let oneShot = await this.sendOneShot<{
        ok: boolean;
        response?: SearchResponse;
        relayedToTop?: boolean;
        error?: string;
      }>(msg);

      if (oneShot.status === 'error' && !this.destroyed && isExtensionContextAlive()) {
        await new Promise((r) => window.setTimeout(r, 150));
        if (storageBackupResp) {
          return { status: 'ok', response: storageBackupResp };
        }
        oneShot = await this.sendOneShot(msg);
      }

      if (oneShot.status === 'invalidated') return { status: 'invalidated' };
      if (oneShot.status === 'error') {
        if (storageBackupResp) {
          return { status: 'ok', response: storageBackupResp };
        }
        return { status: 'error', error: oneShot.error };
      }

      if (!oneShot.data.ok || !oneShot.data.response) {
        return { status: 'error', error: oneShot.data.error ?? '后台返回空数据' };
      }

      return {
        status: 'ok',
        response: oneShot.data.response,
        relayedToTop: oneShot.data.relayedToTop
      };
    } finally {
      this.liveSnapshotListeners.delete(requestId);
    }
  }

  public async openLocate(target: LocateTarget): Promise<void> {
    if (this.destroyed || !isExtensionContextAlive()) return;
    // Use sendMessage directly to preserve user-gesture context for chrome.sidePanel.open
    const res = await this.sendOneShot({ type: 'OPEN_LOCATE_VIEW', target });
    if (res.status === 'error') {
      const requestId = `loc_${Date.now()}_${++this.seq}`;
      void this.sendViaPort({ type: 'PORT_OPEN_LOCATE', requestId, target });
    }
  }

  public async updateSettings(patch: Partial<ExtensionSettings>): Promise<void> {
    if (this.destroyed || !isExtensionContextAlive()) return;
    const next = { ...this.settings, ...patch };
    this.settings = next;
    this.onSettingsChangedCb(next);

    try {
      await chrome.storage?.local?.set({ [SETTINGS_STORAGE_KEY]: next });
    } catch {
      // Ignore direct write errors
    }

    const requestId = `set_${Date.now()}_${++this.seq}`;
    const portAck = await this.sendViaPort({
      type: 'PORT_UPDATE_SETTINGS',
      requestId,
      patch
    });
    if (!portAck) {
      await this.sendOneShot({ type: 'UPDATE_SETTINGS', patch });
    }
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.liveSnapshotListeners.clear();
    for (const [reqId, entry] of this.pending.entries()) {
      window.clearTimeout(entry.timer);
      entry.resolve(null);
      this.pending.delete(reqId);
    }
    if (this.port) {
      try {
        this.port.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      this.port = null;
    }
    try {
      chrome.storage?.onChanged?.removeListener(this.onStorageChangedListener);
    } catch {
      // Ignore invalidated storage listener removal
    }
  }
}
