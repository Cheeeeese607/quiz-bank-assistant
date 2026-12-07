import {
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  type DocRecord,
  type ExtensionSettings,
  type QuestionChunk
} from '../types/index.js';

const DB_NAME = 'quiz_assistant_db';
const DB_VERSION = 1;
const STORE_DOCS = 'docs';
const STORE_CHUNKS = 'chunks';
const SETTINGS_KEY = SETTINGS_STORAGE_KEY;

let dbPromise: Promise<IDBDatabase> | null = null;
let memorySettingsFallback: ExtensionSettings = { ...DEFAULT_SETTINGS };

export function resetDatabaseConnectionForTests(): void {
  dbPromise = null;
}

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is not available in this environment'));
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_DOCS)) {
        db.createObjectStore(STORE_DOCS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
        const chunkStore = db.createObjectStore(STORE_CHUNKS, { keyPath: 'id' });
        chunkStore.createIndex('by_docId', 'docId', { unique: false });
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error('Failed to open IndexedDB'));
    };
  });

  return dbPromise;
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export async function saveDocument(doc: DocRecord, chunks: QuestionChunk[]): Promise<void> {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_DOCS, STORE_CHUNKS], 'readwrite');
    const docsStore = tx.objectStore(STORE_DOCS);
    const chunksStore = tx.objectStore(STORE_CHUNKS);
    const byDocIdx = chunksStore.index('by_docId');

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));

    const keysReq = byDocIdx.getAllKeys(doc.id);
    keysReq.onsuccess = () => {
      for (const key of keysReq.result) {
        chunksStore.delete(key);
      }
      docsStore.put(doc);
      for (const chunk of chunks) {
        chunksStore.put(chunk);
      }
    };
    keysReq.onerror = () => reject(keysReq.error ?? new Error('IndexedDB getAllKeys failed'));
  });
}

export async function getAllDocuments(): Promise<DocRecord[]> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_DOCS, 'readonly');
  const docs = await requestToPromise(tx.objectStore(STORE_DOCS).getAll());
  return (docs as DocRecord[]).sort((a, b) => b.createdAt - a.createdAt);
}

export async function getDocumentChunks(docId: string): Promise<QuestionChunk[]> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_CHUNKS, 'readonly');
  const idx = tx.objectStore(STORE_CHUNKS).index('by_docId');
  const chunks = await requestToPromise(idx.getAll(docId));
  return (chunks as QuestionChunk[]).sort((a, b) => a.index - b.index);
}

export async function getAllEnabledChunks(): Promise<QuestionChunk[]> {
  const docs = await getAllDocuments();
  const enabledDocIds = Array.from(new Set(docs.filter((d) => d.enabled).map((d) => d.id)));
  if (enabledDocIds.length === 0) return [];

  const db = await openDatabase();
  const tx = db.transaction(STORE_CHUNKS, 'readonly');
  const idx = tx.objectStore(STORE_CHUNKS).index('by_docId');

  // Queue all requests synchronously on the same transaction tick
  const reqs = enabledDocIds.map((docId) => requestToPromise(idx.getAll(docId)));
  const arrays = await Promise.all(reqs);
  return (arrays as QuestionChunk[][]).flat();
}

export async function toggleDocumentEnabled(docId: string, enabled: boolean): Promise<DocRecord | null> {
  const db = await openDatabase();
  return new Promise<DocRecord | null>((resolve, reject) => {
    const tx = db.transaction(STORE_DOCS, 'readwrite');
    const store = tx.objectStore(STORE_DOCS);
    let updatedRecord: DocRecord | null = null;

    tx.oncomplete = () => resolve(updatedRecord);
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));

    const getReq = store.get(docId);
    getReq.onsuccess = () => {
      const existing = getReq.result as DocRecord | undefined;
      if (!existing) return;
      updatedRecord = {
        ...existing,
        enabled,
        updatedAt: Date.now()
      };
      store.put(updatedRecord);
    };
    getReq.onerror = () => reject(getReq.error ?? new Error('IndexedDB get failed'));
  });
}

export async function deleteDocument(docId: string): Promise<void> {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_DOCS, STORE_CHUNKS], 'readwrite');
    const docsStore = tx.objectStore(STORE_DOCS);
    const chunksStore = tx.objectStore(STORE_CHUNKS);
    const byDocIdx = chunksStore.index('by_docId');

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));

    docsStore.delete(docId);
    const keysReq = byDocIdx.getAllKeys(docId);
    keysReq.onsuccess = () => {
      for (const key of keysReq.result) {
        chunksStore.delete(key);
      }
    };
    keysReq.onerror = () => reject(keysReq.error ?? new Error('IndexedDB getAllKeys failed'));
  });
}

export interface QuizBackupPayload {
  version: number;
  exportedAt: number;
  docs: DocRecord[];
  chunks: QuestionChunk[];
}

export async function exportBackup(): Promise<QuizBackupPayload> {
  const db = await openDatabase();
  const tx = db.transaction([STORE_DOCS, STORE_CHUNKS], 'readonly');
  const docsP = requestToPromise(tx.objectStore(STORE_DOCS).getAll());
  const chunksP = requestToPromise(tx.objectStore(STORE_CHUNKS).getAll());
  const [docs, chunks] = await Promise.all([docsP, chunksP]);
  return {
    version: 1,
    exportedAt: Date.now(),
    docs: docs as DocRecord[],
    chunks: chunks as QuestionChunk[]
  };
}

export async function importBackup(payload: QuizBackupPayload): Promise<{ docsImported: number; chunksImported: number }> {
  if (!payload || !Array.isArray(payload.docs) || !Array.isArray(payload.chunks)) {
    throw new Error('无效的备份文件格式');
  }
  const db = await openDatabase();
  const tx = db.transaction([STORE_DOCS, STORE_CHUNKS], 'readwrite');
  const docsStore = tx.objectStore(STORE_DOCS);
  const chunksStore = tx.objectStore(STORE_CHUNKS);

  for (const doc of payload.docs) {
    if (doc && doc.id && doc.name) {
      docsStore.put(doc);
    }
  }
  for (const chunk of payload.chunks) {
    if (chunk && chunk.id && chunk.docId) {
      chunksStore.put(chunk);
    }
  }

  await transactionDone(tx);
  return {
    docsImported: payload.docs.length,
    chunksImported: payload.chunks.length
  };
}

export async function getStorageEstimate(): Promise<{ usageBytes: number; quotaBytes: number }> {
  if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    const est = await navigator.storage.estimate();
    return {
      usageBytes: est.usage ?? 0,
      quotaBytes: est.quota ?? 0
    };
  }
  return { usageBytes: 0, quotaBytes: 0 };
}

export async function getSettings(): Promise<ExtensionSettings> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const result = await chrome.storage.local.get(SETTINGS_KEY);
    return {
      ...DEFAULT_SETTINGS,
      ...(result[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined)
    };
  }
  return { ...memorySettingsFallback };
}

export async function saveSettings(patch: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
  const current = await getSettings();
  const next: ExtensionSettings = {
    ...current,
    ...patch
  };
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  } else {
    memorySettingsFallback = next;
  }
  return next;
}
