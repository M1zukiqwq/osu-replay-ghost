import type { BeatmapInfo } from '../core/types';
import type { OsrSummary } from '../core/formats/osr';
import type { DirHandle } from './fsAccess';

/**
 * IndexedDB persistence: the bound root handle (restored after a reload with a permission prompt) and the
 * lazer file classification cache. Everything here is optional — without IndexedDB nothing is persisted.
 */
const DB_NAME = 'osu-replay-ghost';
const DB_VERSION = 2;
const HANDLES = 'handles';
const LAZER = 'lazerIndex';
/** Bump when the cached record shape changes. */
const LAZER_CACHE_VERSION = 'v1';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('IndexedDB unavailable'));
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(HANDLES)) db.createObjectStore(HANDLES);
      if (!db.objectStoreNames.contains(LAZER)) db.createObjectStore(LAZER);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((e) => {
    dbPromise = null;
    throw e;
  });
  return dbPromise;
}

function put(store: string, key: string, value: unknown): Promise<void> {
  return openDb().then((db) => new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

function get<T>(store: string, key: string): Promise<T | null> {
  return openDb().then((db) => new Promise<T | null>((resolve) => {
    const req = db.transaction(store, 'readonly').objectStore(store).get(key);
    req.onsuccess = () => resolve((req.result as T) ?? null);
    req.onerror = () => resolve(null);
  }));
}

export async function saveRootHandle(h: DirHandle): Promise<void> {
  try {
    await put(HANDLES, 'root', h);
  } catch {
    // persistence is optional
  }
}

export async function loadRootHandle(): Promise<DirHandle | null> {
  try {
    return await get<DirHandle>(HANDLES, 'root');
  } catch {
    return null;
  }
}

/**
 * What one `files/x/xx` folder of the lazer store contains. The store is content-addressed (file name =
 * SHA-256 of the content), so a cached classification can never go stale; only vanished hashes are pruned.
 */
export interface LazerBucketCache {
  other: string[];
  beatmaps: Record<string, BeatmapInfo>;
  replays: Record<string, OsrSummary>;
}

const bucketKey = (bucket: string) => `${LAZER_CACHE_VERSION}:${bucket}`;

/** Cached buckets by name (e.g. "a/ab"); buckets never seen are absent. Empty map without IndexedDB. */
export async function loadLazerBuckets(buckets: readonly string[]): Promise<Map<string, LazerBucketCache>> {
  const out = new Map<string, LazerBucketCache>();
  try {
    const db = await openDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(LAZER, 'readonly');
      const store = tx.objectStore(LAZER);
      for (const b of buckets) {
        const req = store.get(bucketKey(b));
        req.onsuccess = () => {
          if (req.result) out.set(b, req.result as LazerBucketCache);
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // no cache: everything gets classified again
  }
  return out;
}

export async function saveLazerBucket(bucket: string, value: LazerBucketCache): Promise<void> {
  try {
    await put(LAZER, bucketKey(bucket), value);
  } catch {
    // optional
  }
}

/** Drops the whole lazer cache (offered in the UI when a re-index is wanted). */
export async function clearLazerCache(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(LAZER, 'readwrite');
      tx.objectStore(LAZER).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // optional
  }
}
