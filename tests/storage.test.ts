import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deleteDocument,
  exportBackup,
  getAllDocuments,
  getAllEnabledChunks,
  resetDatabaseConnectionForTests,
  saveDocument,
  toggleDocumentEnabled
} from '../src/core/storage.js';
import type { DocRecord, QuestionChunk } from '../src/types/index.js';

/**
 * Strict IndexedDB simulator matching Chromium's auto-commit transaction rules:
 * a transaction is ONLY active during initial synchronous execution or directly inside
 * an IDBRequest.onsuccess callback. If code uses `await` between operations on the same
 * transaction, it becomes inactive and throws `TransactionInactiveError`.
 */
function installStrictIndexedDBMock() {
  const storesData = new Map<string, Map<string, unknown>>([
    ['docs', new Map()],
    ['chunks', new Map()]
  ]);

  const makeReq = <T>(exec: () => T, txState: { active: boolean; pending: number; checkCommit: () => void }) => {
    const req: Record<string, unknown> = {
      result: undefined as unknown,
      error: null,
      onsuccess: null as null | ((ev: unknown) => void),
      onerror: null as null | ((ev: unknown) => void)
    };
    txState.pending++;
    queueMicrotask(() => {
      try {
        req.result = exec();
        txState.active = true;
        if (typeof req.onsuccess === 'function') {
          (req.onsuccess as (e: unknown) => void)({ target: req });
        }
      } catch (err) {
        req.error = err;
        if (typeof req.onerror === 'function') {
          (req.onerror as (e: unknown) => void)({ target: req });
        }
      } finally {
        txState.active = false;
        txState.pending--;
        txState.checkCommit();
      }
    });
    return req as unknown as IDBRequest<T>;
  };

  const fakeDb = {
    objectStoreNames: {
      contains: (name: string) => storesData.has(name)
    },
    createObjectStore: (name: string) => {
      if (!storesData.has(name)) storesData.set(name, new Map());
      return { createIndex: () => ({}) };
    },
    close: () => {},
    onversionchange: null,
    transaction: (_storeNames: string | string[], _mode: IDBTransactionMode) => {
      const txState = {
        active: true,
        pending: 0,
        committed: false,
        checkCommit: () => {
          if (!txState.committed && txState.pending === 0) {
            txState.committed = true;
            if (typeof tx.oncomplete === 'function') {
              (tx.oncomplete as () => void)();
            }
          }
        }
      };

      const assertActive = () => {
        if (!txState.active || txState.committed) {
          const err = new Error('Failed to execute request on IDBTransaction: The transaction has finished.');
          err.name = 'TransactionInactiveError';
          throw err;
        }
      };

      queueMicrotask(() => {
        txState.active = false;
        txState.checkCommit();
      });

      const tx: Record<string, unknown> = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        error: null,
        objectStore: (storeName: string) => {
          const map = storesData.get(storeName)!;
          return {
            put: (item: { id: string }) => {
              assertActive();
              return makeReq(() => {
                map.set(item.id, structuredClone(item));
                return item.id;
              }, txState);
            },
            get: (key: string) => {
              assertActive();
              return makeReq(() => {
                const v = map.get(key);
                return v ? structuredClone(v) : undefined;
              }, txState);
            },
            getAll: () => {
              assertActive();
              return makeReq(
                () => Array.from(map.values()).map((v) => structuredClone(v)),
                txState
              );
            },
            delete: (key: string) => {
              assertActive();
              return makeReq(() => {
                map.delete(key);
                return undefined;
              }, txState);
            },
            index: (idxName: string) => ({
              getAll: (key: string) => {
                assertActive();
                return makeReq(() => {
                  if (idxName !== 'by_docId') return [];
                  return Array.from(map.values())
                    .filter((v) => (v as QuestionChunk).docId === key)
                    .map((v) => structuredClone(v));
                }, txState);
              },
              getAllKeys: (key: string) => {
                assertActive();
                return makeReq(() => {
                  if (idxName !== 'by_docId') return [];
                  return Array.from(map.entries())
                    .filter(([, v]) => (v as QuestionChunk).docId === key)
                    .map(([k]) => k);
                }, txState);
              }
            })
          };
        }
      };

      return tx as unknown as IDBTransaction;
    }
  };

  (globalThis as unknown as { indexedDB: unknown }).indexedDB = {
    open: () => {
      const req: Record<string, unknown> = {
        result: fakeDb,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null
      };
      queueMicrotask(() => {
        if (typeof req.onsuccess === 'function') {
          (req.onsuccess as () => void)();
        }
      });
      return req;
    }
  };
}

function makeDoc(id: string, enabled = true): DocRecord {
  return {
    id,
    name: `${id}.txt`,
    format: 'txt',
    size: 128,
    enabled,
    chunkCount: 2,
    charCount: 40,
    usedOcr: false,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
}

function makeChunks(docId: string): QuestionChunk[] {
  return [
    {
      id: `${docId}#0`,
      docId,
      docName: `${docId}.txt`,
      index: 0,
      totalInDoc: 2,
      questionNumber: '1',
      stem: `${docId} 第一题`,
      options: [],
      answer: 'A',
      rawText: `1. ${docId} 第一题\n答案：A`,
      startOffset: 0,
      endOffset: 20
    },
    {
      id: `${docId}#1`,
      docId,
      docName: `${docId}.txt`,
      index: 1,
      totalInDoc: 2,
      questionNumber: '2',
      stem: `${docId} 第二题`,
      options: [],
      answer: 'B',
      rawText: `2. ${docId} 第二题\n答案：B`,
      startOffset: 21,
      endOffset: 41
    }
  ];
}

describe('storage IndexedDB transaction safety', () => {
  const origIdb = (globalThis as unknown as { indexedDB?: unknown }).indexedDB;

  beforeEach(() => {
    resetDatabaseConnectionForTests();
    installStrictIndexedDBMock();
  });

  afterEach(() => {
    resetDatabaseConnectionForTests();
    (globalThis as unknown as { indexedDB?: unknown }).indexedDB = origIdb;
  });

  it('saves, loads across multiple docs, toggles, exports, and deletes without TransactionInactiveError', async () => {
    await saveDocument(makeDoc('docA', true), makeChunks('docA'));
    await saveDocument(makeDoc('docB', true), makeChunks('docB'));
    await saveDocument(makeDoc('docC', false), makeChunks('docC'));

    // Replace existing docA to verify synchronous key cleanup + put inside one transaction
    await saveDocument(makeDoc('docA', true), makeChunks('docA'));

    const allDocs = await getAllDocuments();
    expect(allDocs.length).toBe(3);

    const enabledChunks = await getAllEnabledChunks();
    expect(enabledChunks.length).toBe(4);
    expect(enabledChunks.every((c) => c.docId === 'docA' || c.docId === 'docB')).toBe(true);

    const toggled = await toggleDocumentEnabled('docB', false);
    expect(toggled?.enabled).toBe(false);

    const afterToggle = await getAllEnabledChunks();
    expect(afterToggle.length).toBe(2);
    expect(afterToggle.every((c) => c.docId === 'docA')).toBe(true);

    const backup = await exportBackup();
    expect(backup.docs.length).toBe(3);
    expect(backup.chunks.length).toBe(6);

    await deleteDocument('docA');
    const docsAfterDelete = await getAllDocuments();
    expect(docsAfterDelete.map((d) => d.id)).not.toContain('docA');
  });
});
