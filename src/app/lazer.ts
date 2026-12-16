import type { OsrSummary } from '../core/formats/osr';
import { LAZER_BUCKETS, LAZER_HASH_RE, type LazerRecord } from '../core/lazerFiles';
import type { BeatmapInfo, GameClient } from '../core/types';
import type { Engine } from './engine';
import type { DirHandle } from './fsAccess';
import { loadLazerBuckets, saveLazerBucket, type LazerBucketCache } from './idb';
import type { SongsSource } from './library';

/**
 * osu!lazer's data folder (%APPDATA%\osu, ~/Library/Application Support/osu, ~/.local/share/osu):
 * client.realm holds the metadata, `files/<h>/<hh>/<sha256>` holds every beatmap, replay, skin and
 * audio file without extensions. Realm can't be read in a browser, so the store is indexed by sniffing
 * file headers, cached per folder in IndexedDB (content-addressed, so the cache never goes stale).
 */

/** Read access to the file store: live directory handles or a webkitdirectory snapshot. */
export interface LazerFiles {
  /** Hash names in one bucket ("a/ab"); null when the folder does not exist. */
  list(bucket: string): Promise<string[] | null>;
  file(hash: string): Promise<File>;
}

export const bucketOf = (hash: string) => `${hash[0]}/${hash.slice(0, 2)}`;
const BUCKET_RE = /^[0-9a-f]\/[0-9a-f]{2}$/;
export const isBucket = (s: string) => BUCKET_RE.test(s);

const notFound = (msg: string) => Object.assign(new Error(msg), { name: 'NotFoundError' });

export function lazerHandleFiles(filesDir: DirHandle): LazerFiles {
  const dirs = new Map<string, Promise<DirHandle | null>>();
  const dir = (bucket: string): Promise<DirHandle | null> => {
    let hit = dirs.get(bucket);
    if (!hit) {
      hit = (async () => {
        try {
          return await (await filesDir.getDirectoryHandle(bucket[0])).getDirectoryHandle(bucket.slice(2));
        } catch (e) {
          if ((e as Error).name === 'NotFoundError' || (e as Error).name === 'TypeMismatchError') return null;
          throw e;
        }
      })();
      dirs.set(bucket, hit);
      // Missing folders may appear later (first file of that prefix): don't cache the miss.
      hit.then((d) => { if (!d) dirs.delete(bucket); }, () => dirs.delete(bucket));
    }
    return hit;
  };
  return {
    async list(bucket) {
      const d = await dir(bucket);
      if (!d) return null;
      const out: string[] = [];
      try {
        for await (const [name, h] of d.entries()) if (h.kind === 'file' && LAZER_HASH_RE.test(name)) out.push(name);
      } catch (e) {
        if ((e as Error).name !== 'NotFoundError') throw e;
        dirs.delete(bucket);
        return null;
      }
      return out;
    },
    async file(hash) {
      const d = await dir(bucketOf(hash));
      if (!d) throw notFound(`lazer 文件库中没有 ${hash}`);
      return (await d.getFileHandle(hash)).getFile();
    },
  };
}

const SNAPSHOT_PATH_RE = /(?:^|\/)([0-9a-f])\/([0-9a-f]{2})\/([0-9a-f]{64})$/;

/** Content hash of a `files/x/xx/<hash>` path from a webkitdirectory pick; null for anything else. */
export function lazerHashFromPath(path: string): string | null {
  const m = SNAPSHOT_PATH_RE.exec(path.toLowerCase());
  return m && m[3].startsWith(m[2]) && m[2].startsWith(m[1]) ? m[3] : null;
}

export function lazerSnapshotFiles(files: Map<string, File>): LazerFiles {
  const buckets = new Map<string, string[]>();
  for (const hash of files.keys()) {
    const b = bucketOf(hash);
    const list = buckets.get(b);
    if (list) list.push(hash);
    else buckets.set(b, [hash]);
  }
  return {
    async list(bucket) {
      return buckets.get(bucket) ?? null;
    },
    async file(hash) {
      const f = files.get(hash);
      if (!f) throw notFound(`目录快照中没有 lazer 文件 ${hash}`);
      return f;
    },
  };
}

/** Beatmaps of the store, read by content hash (folder is unused). */
export function lazerSongsSource(files: LazerFiles): SongsSource {
  return {
    read: (_folder, hash) => files.file(hash),
    listOsuFiles: async () => [],
    listFolders: async () => [],
    listOsuFilesIn: async () => [],
  };
}

/** A .osr file name for a store replay, so the importer treats it like any other replay. */
export async function lazerReplayFile(files: LazerFiles, hash: string): Promise<File> {
  const f = await files.file(hash);
  return new File([f], `${hash}.osr`, { lastModified: f.lastModified, type: 'application/octet-stream' });
}

// --- folder detection ---------------------------------------------------------------------------

export type Detection =
  | { client: 'stable' }
  | { client: 'lazer'; files: DirHandle }
  | { client: null; error: string };

const LAZER_MARKERS = ['client.realm', 'framework.ini', 'game.ini', 'storage.ini', 'rulesets'];
const STABLE_MARKERS = ['osu!.db', 'osu!.exe', 'scores.db', 'collection.db', 'songs'];

/** FullPath from lazer's storage.ini (set when the data folder was moved elsewhere). */
export function parseStorageFullPath(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*FullPath\s*=\s*(.*?)\s*$/.exec(line);
    if (m && m[1]) return m[1];
  }
  return null;
}

/**
 * Which client a picked folder belongs to. Accepts the osu! stable folder, lazer's data folder, or lazer's
 * `files` folder itself. A lazer folder whose data was moved (storage.ini FullPath) explains where to go.
 */
export async function detectClient(root: DirHandle): Promise<Detection> {
  const names = new Map<string, DirHandle | { kind: 'file'; getFile(): Promise<File> }>();
  let count = 0;
  for await (const [name, h] of root.entries()) {
    names.set(name.toLowerCase(), h as never);
    if (++count > 4000) break; // a huge folder is not an osu! root; stop listing
  }
  const has = (n: string) => names.has(n);
  if (has('osu!.db') || has('osu!.exe') || [...names.keys()].some((n) => /^osu!\..+\.cfg$/.test(n))) return { client: 'stable' };

  const files = names.get('files');
  if (files && files.kind === 'directory' && LAZER_MARKERS.some(has)) return { client: 'lazer', files };

  // Picked `files` itself: (up to) sixteen single-hex-digit folders.
  const hexDirs = [...names].filter(([n, h]) => h.kind === 'directory' && /^[0-9a-f]$/.test(n)).length;
  const namedFiles = root.name.toLowerCase() === 'files';
  if ((namedFiles && hexDirs > 0 && hexDirs === names.size) || (hexDirs >= 8 && (namedFiles || hexDirs === names.size))) {
    return { client: 'lazer', files: root };
  }

  const ini = names.get('storage.ini');
  if (ini && ini.kind === 'file') {
    const full = parseStorageFullPath(await (await ini.getFile()).text());
    if (full) return { client: null, error: `这是 osu!lazer 的启动目录，数据已迁移到：${full}。请改为绑定该目录。` };
  }
  if (files && files.kind === 'directory') return { client: 'lazer', files };
  if (STABLE_MARKERS.some(has) || (has('data') && has('replays'))) return { client: 'stable' };
  return {
    client: null,
    error: `「${root.name}」看起来不是 osu! 目录：stable 需要包含 osu!.db / Songs 的游戏目录，lazer 需要包含 client.realm 与 files 的数据目录。`,
  };
}

// --- the index ----------------------------------------------------------------------------------

export interface LazerBeatmap { hash: string; info: BeatmapInfo }
export interface LazerReplay { hash: string; replay: OsrSummary }
export interface LazerDelta { beatmaps: LazerBeatmap[]; replays: LazerReplay[]; removedReplays: string[] }
export interface LazerSyncStats { files: number; cached: number; classified: number }

/** Files handed to the worker per round trip. */
const CLASSIFY_BATCH = 48;
const SCAN_CONCURRENCY = 4;

const emptyCache = (): LazerBucketCache => ({ other: [], beatmaps: {}, replays: {} });

async function forEachLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export interface LazerScanCallbacks {
  isCurrent(): boolean;
  onBucket?(done: number, total: number, stats: LazerSyncStats): void;
  onDelta?(delta: LazerDelta): void;
}

export class LazerStore {
  /** Replays of every mode by content hash. */
  readonly replays = new Map<string, OsrSummary>();
  /** Beatmaps found so far (any mode). */
  beatmapCount = 0;
  /** Hashes known per bucket as of the last listing (classified or cached). */
  private known = new Map<string, Set<string>>();
  private cache = new Map<string, LazerBucketCache>();
  private cacheLoaded = false;

  constructor(readonly files: LazerFiles, private engine: Engine, readonly client: GameClient = 'lazer') {}

  get replayCount(): number {
    return this.replays.size;
  }

  /** Lists all 256 buckets (cached classifications first) and reports what is new. */
  async scan(cb: LazerScanCallbacks): Promise<LazerSyncStats> {
    if (!this.cacheLoaded) {
      this.cache = await loadLazerBuckets(LAZER_BUCKETS);
      this.cacheLoaded = true;
    }
    const total: LazerSyncStats = { files: 0, cached: 0, classified: 0 };
    let done = 0;
    await forEachLimit(LAZER_BUCKETS, SCAN_CONCURRENCY, async (bucket) => {
      if (!cb.isCurrent()) return;
      const { delta, stats } = await this.syncBucket(bucket, cb.isCurrent);
      if (!cb.isCurrent()) return;
      total.files += stats.files;
      total.cached += stats.cached;
      total.classified += stats.classified;
      done++;
      if (delta.beatmaps.length || delta.replays.length || delta.removedReplays.length) cb.onDelta?.(delta);
      cb.onBucket?.(done, LAZER_BUCKETS.length, { ...total });
    });
    return total;
  }

  /** Re-lists some buckets (after change events); returns the combined delta. */
  async syncBuckets(buckets: Iterable<string>, isCurrent: () => boolean): Promise<LazerDelta> {
    const out: LazerDelta = { beatmaps: [], replays: [], removedReplays: [] };
    await forEachLimit([...buckets].filter(isBucket), SCAN_CONCURRENCY, async (bucket) => {
      if (!isCurrent()) return;
      const { delta } = await this.syncBucket(bucket, isCurrent);
      out.beatmaps.push(...delta.beatmaps);
      out.replays.push(...delta.replays);
      out.removedReplays.push(...delta.removedReplays);
    });
    return out;
  }

  private async syncBucket(bucket: string, isCurrent: () => boolean): Promise<{ delta: LazerDelta; stats: LazerSyncStats }> {
    const delta: LazerDelta = { beatmaps: [], replays: [], removedReplays: [] };
    const stats: LazerSyncStats = { files: 0, cached: 0, classified: 0 };
    const names = (await this.files.list(bucket)) ?? [];
    const present = new Set(names);
    stats.files = present.size;
    const prev = this.known.get(bucket) ?? new Set<string>();
    const cache = this.cache.get(bucket) ?? emptyCache();
    const other = new Set(cache.other);
    const unknown: string[] = [];
    for (const h of present) {
      if (prev.has(h)) continue;
      if (other.has(h)) stats.cached++;
      else if (cache.beatmaps[h]) {
        stats.cached++;
        delta.beatmaps.push({ hash: h, info: cache.beatmaps[h] });
      } else if (cache.replays[h]) {
        stats.cached++;
        delta.replays.push({ hash: h, replay: cache.replays[h] });
      } else unknown.push(h);
    }
    for (const h of prev) if (!present.has(h) && this.replays.has(h)) delta.removedReplays.push(h);

    const classified = new Map<string, LazerRecord>();
    for (let i = 0; i < unknown.length; i += CLASSIFY_BATCH) {
      if (!isCurrent()) break;
      const batch: { hash: string; file: Blob }[] = [];
      for (const hash of unknown.slice(i, i + CLASSIFY_BATCH)) {
        try {
          batch.push({ hash, file: await this.files.file(hash) });
        } catch {
          // vanished or unreadable: retried on the next listing
        }
      }
      if (!batch.length) continue;
      for (const r of await this.engine.classifyLazerFiles(batch)) classified.set(r.hash, r);
    }
    stats.classified = classified.size;

    // The new cache holds exactly the hashes still present (pruning deleted files).
    const next = emptyCache();
    let changed = classified.size > 0;
    for (const h of cache.other) if (present.has(h)) next.other.push(h);
    for (const [h, b] of Object.entries(cache.beatmaps)) if (present.has(h)) next.beatmaps[h] = b;
    for (const [h, r] of Object.entries(cache.replays)) if (present.has(h)) next.replays[h] = r;
    changed ||= next.other.length !== cache.other.length
      || Object.keys(next.beatmaps).length !== Object.keys(cache.beatmaps).length
      || Object.keys(next.replays).length !== Object.keys(cache.replays).length;
    for (const r of classified.values()) {
      if (r.kind === 'other') next.other.push(r.hash);
      else if (r.kind === 'beatmap') {
        next.beatmaps[r.hash] = r.info;
        delta.beatmaps.push({ hash: r.hash, info: r.info });
      } else {
        next.replays[r.hash] = r.replay;
        delta.replays.push({ hash: r.hash, replay: r.replay });
      }
    }

    const pending = new Set(unknown);
    const known = new Set<string>();
    for (const h of present) if (!pending.has(h) || classified.has(h)) known.add(h);
    if (!isCurrent()) return { delta: { beatmaps: [], replays: [], removedReplays: [] }, stats };
    this.known.set(bucket, known);
    this.cache.set(bucket, next);
    if (changed) void saveLazerBucket(bucket, next);

    for (const h of delta.removedReplays) this.replays.delete(h);
    for (const r of delta.replays) this.replays.set(r.hash, r.replay);
    this.beatmapCount += delta.beatmaps.length;
    return { delta, stats };
  }
}
