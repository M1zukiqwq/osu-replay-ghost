import { OSR_PEEK_BYTES, peekOsrHeader } from '../core/formats/osr';
import { parseDataRName } from '../core/formats/replayFiles';
import type { GameClient } from '../core/types';
import { removeLocalReplays, updateBrowser, updatePreview, updateWatcher } from './actions';
import { publishRecent } from './browser';
import {
  getFileIn, hasFsObserver, listNames, observeDir, tryGetDir, type DirHandle, type FsChangeRecord, type FsObserver,
} from './fsAccess';
import { clearLazerCache } from './idb';
import { resolvePendingFromLibrary, type ImportContext } from './importer';
import {
  LazerStore, detectClient, isBucket, lazerHandleFiles, lazerHashFromPath, lazerReplayFile, lazerSnapshotFiles,
  lazerSongsSource, type LazerDelta, type LazerFiles,
} from './lazer';
import { fileMapSongsSource, handleSongsSource } from './library';
import { ReplayIndex } from './replayIndex';
import { state, type LazerScanState } from './state';

export { loadRootHandle, saveRootHandle } from './idb';

/** Polling (only without FileSystemObserver): starts at 3 s, backs off to 15 s while nothing changes. */
export const POLL_MIN_MS = 3000;
export const POLL_MAX_MS = 15000;
const POLL_BACKOFF = 1.5;
/** Quiet time after a change before new replay files are read (osu! may still be writing them). */
export const SETTLE_MS = 600;
const HEADER_READ_CONCURRENCY = 8;
/** lazer without FileSystemObserver: every round lists 256 folders, so it polls less eagerly. */
export const LAZER_POLL_MIN_MS = 10000;
export const LAZER_POLL_MAX_MS = 60000;
/** Recent-list refreshes while the lazer store is being indexed. */
const LAZER_PUBLISH_MS = 400;

export type ReplayDir = 'data' | 'replays';
const REPLAY_DIRS: readonly ReplayDir[] = ['data', 'replays'];
const DIR_PATHS: Record<ReplayDir, string[]> = { data: ['Data', 'r'], replays: ['Replays'] };
const DIR_LABEL: Record<ReplayDir, string> = { data: 'Data/r', replays: 'Replays' };

export interface LocalReplayFile {
  key: string;
  /** 'lazer': a replay in lazer's file store (name = `<sha256>.osr`). */
  dir: ReplayDir | 'lazer';
  name: string;
  /** From the Data/r file name or the lazer replay header; null for Replays/ files. */
  playedAt: number | null;
  getFile(): Promise<File>;
}

/** Read access to the two replay folders: live directory handles or a webkitdirectory snapshot. */
interface ReplaySource {
  /** Current .osr names; null when the folder does not exist. */
  list(dir: ReplayDir): Promise<string[] | null>;
  file(dir: ReplayDir, name: string): Promise<File>;
  /** Live directory handle for FileSystemObserver (handle mode only). */
  handle?(dir: ReplayDir): Promise<DirHandle | null>;
  /** Forget a cached directory handle (the folder was removed or replaced). */
  reset?(dir: ReplayDir): void;
}

const notFound = (msg: string) => Object.assign(new Error(msg), { name: 'NotFoundError' });

function handleSource(root: DirHandle): ReplaySource {
  const cache = new Map<ReplayDir, DirHandle>();
  const handle = async (dir: ReplayDir) => {
    const hit = cache.get(dir);
    if (hit) return hit;
    const d = await tryGetDir(root, DIR_PATHS[dir]);
    if (d) cache.set(dir, d);
    return d;
  };
  return {
    handle,
    reset: (dir) => cache.delete(dir),
    async list(dir) {
      const d = await handle(dir);
      if (!d) return null;
      try {
        return await listNames(d, '.osr');
      } catch (e) {
        if ((e as Error).name !== 'NotFoundError') throw e;
        cache.delete(dir);
        return null;
      }
    },
    async file(dir, name) {
      const d = await handle(dir);
      if (!d) throw notFound(`${DIR_LABEL[dir]} 目录不存在`);
      return (await d.getFileHandle(name)).getFile();
    },
  };
}

function snapshotSource(files: Record<ReplayDir, Map<string, File>>): ReplaySource {
  return {
    async list(dir) {
      return files[dir].size ? [...files[dir].keys()] : null;
    },
    async file(dir, name) {
      const f = files[dir].get(name);
      if (!f) throw notFound(`目录快照中没有 ${DIR_LABEL[dir]}/${name}`);
      return f;
    },
  };
}

function describeError(e: unknown): string {
  const err = e as Error;
  if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') return '目录访问权限已失效，请重新绑定 osu! 根目录';
  if (err?.name === 'NotFoundError') return `目录或文件不存在（可能被移动或删除）：${err.message}`;
  return err?.message ?? String(e);
}

/** BeatmapDirectory from osu!.<user>.cfg; null when unset. */
export function parseBeatmapDirectory(cfgText: string): string | null {
  for (const line of cfgText.split(/\r?\n/)) {
    const m = /^\s*BeatmapDirectory\s*=\s*(.*?)\s*$/.exec(line);
    if (m && m[1]) return m[1];
  }
  return null;
}

const isAbsolutePath = (p: string) => /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('/');
const isOsr = (name: string) => name.toLowerCase().endsWith('.osr');
const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

async function forEachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Keeps an index of local replay *files* (names, plus Replays/ headers once needed) for the beatmap
 * browser; it never imports replays itself. Changes arrive from FileSystemObserver where available,
 * otherwise from polling that backs off while idle and pauses while the page is hidden.
 */
export class Watcher {
  onReset?: () => void;
  onChanged?: (key: string) => void;
  readonly index = new ReplayIndex();
  /** Called with new or rewritten replay files of the map currently shown in the preview. */
  onActiveMapFiles: ((md5: string, files: LocalReplayFile[]) => Promise<void> | void) | null = null;

  private source: ReplaySource | null = null;
  private root: DirHandle | null = null;
  private observers = new Map<ReplayDir, FsObserver>();
  /** Maps played since binding that have not been opened yet. */
  private fresh = new Set<string>();
  private queued = new Map<string, { dir: ReplayDir; name: string }>();
  private rescan = new Set<ReplayDir>();
  private exportedSynced = false;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollDelay = POLL_MIN_MS;
  private polling = false;
  private flushing = false;
  /** lazer binding: the indexed file store, its recursive observer and buckets waiting for a re-list. */
  private lazer: LazerStore | null = null;
  private lazerObserver: FsObserver | null = null;
  private lazerDirty = new Set<string>();
  private lazerPublishTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped on every (re)bind so late async work from an old binding is dropped. */
  private generation = 0;

  constructor(private ctx: ImportContext) {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!isHidden()) this.wake();
      });
      window.addEventListener('focus', () => this.wake());
    }
  }

  get rootHandle(): DirHandle | null {
    return this.root;
  }

  get hasSource(): boolean {
    return this.source !== null || this.lazer !== null;
  }

  /** The lazer file store while a lazer folder is bound. */
  get lazerStore(): LazerStore | null {
    return this.lazer;
  }

  /** Local replays of a beatmap known so far (Data/r names + Replays/ headers already read). */
  countFor(md5: string): number {
    return this.index.countFor(md5);
  }

  private stop(): void {
    this.generation++;
    this.onReset?.();
    this.ctx.library.reset();
    removeLocalReplays();
    updateBrowser({ recent: [], recentTotal: 0, results: [], resultTotal: 0, query: '' });
    updatePreview({ key: null, total: null, loading: false, loaded: 0, failed: 0, error: null });
    for (const o of this.observers.values()) o.disconnect();
    this.observers.clear();
    if (this.settleTimer) clearTimeout(this.settleTimer);
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.settleTimer = this.pollTimer = null;
    this.queued.clear();
    this.rescan.clear();
    this.fresh.clear();
    this.index.clear();
    this.exportedSynced = false;
    this.source = null;
    this.pollDelay = POLL_MIN_MS;
    this.lazerObserver?.disconnect();
    this.lazerObserver = null;
    this.lazer = null;
    this.lazerDirty.clear();
    if (this.lazerPublishTimer) clearTimeout(this.lazerPublishTimer);
    this.lazerPublishTimer = null;
  }

  private async loadDb(read: () => Promise<File | null>): Promise<void> {
    const gen = this.generation;
    const file = await read();
    if (gen !== this.generation) return;
    if (!file) {
      updateWatcher({ dbEntries: null });
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (gen !== this.generation) return;
    const idx = await this.ctx.engine.parseOsuDb(bytes);
    if (gen !== this.generation) return;
    this.ctx.library.setDbIndex(idx.entries, this.ctx.engine);
    updateWatcher({ dbEntries: this.ctx.library.size });
  }

  private publish(): void {
    publishRecent(this.index, this.ctx.library, this.fresh);
  }

  /** Called when a map is opened: it no longer counts as a new play. Also refreshes metadata. */
  markSeen(md5: string): void {
    this.fresh.delete(md5);
    if (this.hasSource) this.publish();
  }

  /**
   * Binds a picked folder, telling stable's game folder from lazer's data folder (or its `files` folder).
   * Returns the detected client, or null when the folder is neither (the error is shown in the header).
   * `onBound` fires as soon as the folder is usable — for lazer that is before its file store is indexed.
   */
  async bind(root: DirHandle, onBound?: (client: GameClient) => void): Promise<GameClient | null> {
    let detected: Awaited<ReturnType<typeof detectClient>>;
    try {
      detected = await detectClient(root);
    } catch (e) {
      this.stop();
      updateWatcher({ status: 'error', rootName: root.name, client: null, error: describeError(e) });
      return null;
    }
    if (detected.client === 'lazer') {
      await this.bindLazer(root, detected.files, onBound);
      return 'lazer';
    }
    if (detected.client === 'stable') {
      await this.bindHandle(root);
      if (root === this.root && state.watcher.status === 'bound') onBound?.('stable');
      return 'stable';
    }
    this.stop();
    this.root = null;
    updateWatcher({ status: 'error', rootName: root.name, mode: null, client: null, lazerScan: null, error: detected.error });
    return null;
  }

  /** Binds via File System Access API: reads osu!.db, indexes Data/r names, then watches for changes. */
  async bindHandle(root: DirHandle): Promise<void> {
    this.stop();
    const gen = this.generation;
    this.root = root;
    updateWatcher({
      status: 'scanning', rootName: root.name, mode: 'handle', detection: null, error: null, client: 'stable', lazerScan: null,
      dbEntries: null, songsAvailable: false, localReplays: 0, songsNeedsAuth: null, songsScan: null, restorable: null,
    });
    try {
      await this.loadDb(async () => {
        try {
          return await getFileIn(root, 'osu!.db');
        } catch {
          return null;
        }
      });
      if (gen !== this.generation) return;
      let songsPath: string | null = null;
      for await (const [name, h] of root.entries()) {
        if (h.kind === 'file' && /^osu!\..+\.cfg$/i.test(name)) {
          songsPath = parseBeatmapDirectory(await (await h.getFile()).text());
          break;
        }
      }
      if (gen !== this.generation) return;
      if (songsPath && isAbsolutePath(songsPath)) {
        this.ctx.library.songs = null;
        updateWatcher({ songsNeedsAuth: songsPath, songsAvailable: false });
      } else {
        const songs = await tryGetDir(root, (songsPath ?? 'Songs').split(/[\\/]+/).filter(Boolean));
        if (gen !== this.generation) return;
        this.ctx.library.songs = songs ? handleSongsSource(songs) : null;
        updateWatcher({ songsAvailable: !!songs });
      }

      this.source = handleSource(root);
      // Observe first so nothing written during the initial listing is lost.
      for (const dir of REPLAY_DIRS) {
        await this.observe(dir);
        if (gen !== this.generation) return;
      }
      const names = await this.source.list('data');
      if (gen !== this.generation) return;
      this.index.syncDataR(names ?? []);
      this.publish();
      updateWatcher({ status: 'bound', lastScanAt: Date.now(), localReplays: this.index.dataRCount, detection: this.detection() });
      updateBrowser({ tab: 'recent' });
      await resolvePendingFromLibrary(this.ctx);
      if (gen === this.generation) this.schedulePoll();
    } catch (e) {
      if (gen === this.generation) updateWatcher({ status: 'error', error: describeError(e) });
    }
  }

  /** Authorises a Songs folder that lives outside the osu! root (absolute BeatmapDirectory). */
  async bindSongs(dir: DirHandle): Promise<void> {
    this.ctx.library.songs = handleSongsSource(dir);
    updateWatcher({ songsNeedsAuth: null, songsAvailable: true });
    await resolvePendingFromLibrary(this.ctx);
  }

  /** webkitdirectory fallback: a one-off snapshot, looked up lazily by relative path (no bulk parsing). */
  async bindFiles(files: File[]): Promise<void> {
    this.stop();
    const gen = this.generation;
    this.root = null;
    const byPath = new Map<string, File>();
    const lazerFiles = new Map<string, File>();
    let rootName = '';
    for (const f of files) {
      const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
      const parts = rel.split('/');
      rootName ||= parts.length > 1 ? parts[0] : '';
      const path = (parts.length > 1 ? parts.slice(1) : parts).join('/').toLowerCase();
      byPath.set(path, f);
      const hash = lazerHashFromPath(rel);
      if (hash) lazerFiles.set(hash, f);
    }
    if (lazerFiles.size && !byPath.has('osu!.db')) {
      updateWatcher({
        status: 'scanning', rootName: rootName || '所选目录', mode: 'files', detection: null, error: null, client: 'lazer',
        dbEntries: null, songsAvailable: false, localReplays: 0, songsNeedsAuth: null, songsScan: null, lazerScan: null,
      });
      await this.startLazer(lazerSnapshotFiles(lazerFiles), gen, null);
      return;
    }
    updateWatcher({
      status: 'scanning', rootName: rootName || '所选目录', mode: 'files', detection: null, error: null, client: 'stable',
      lazerScan: null, dbEntries: null, songsAvailable: false, localReplays: 0, songsNeedsAuth: null, songsScan: null,
    });
    try {
      await this.loadDb(async () => byPath.get('osu!.db') ?? null);
      let songsPath = 'songs';
      for (const [k, f] of byPath) {
        if (!k.includes('/') && /^osu!\..+\.cfg$/.test(k)) {
          const p = parseBeatmapDirectory(await f.text());
          if (p && !isAbsolutePath(p)) songsPath = p.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
          break;
        }
      }
      if (gen !== this.generation) return;
      const songs = new Map<string, File>();
      const prefix = songsPath + '/';
      for (const [k, f] of byPath) if (k.startsWith(prefix)) songs.set(k.slice(prefix.length), f);
      this.ctx.library.songs = songs.size ? fileMapSongsSource(songs) : null;

      const dirs: Record<ReplayDir, Map<string, File>> = { data: new Map(), replays: new Map() };
      for (const [k, f] of byPath) {
        if (!k.endsWith('.osr')) continue;
        if (k.startsWith('data/r/') && !k.slice(7).includes('/')) dirs.data.set(f.name, f);
        else if (k.startsWith('replays/') && !k.slice(8).includes('/')) dirs.replays.set(f.name, f);
      }
      if (gen !== this.generation) return;
      this.source = snapshotSource(dirs);
      this.index.syncDataR([...dirs.data.keys()]);
      this.publish();
      updateWatcher({ status: 'bound', songsAvailable: songs.size > 0, lastScanAt: Date.now(), localReplays: this.index.dataRCount });
      updateBrowser({ tab: 'recent' });
      await resolvePendingFromLibrary(this.ctx);
    } catch (e) {
      if (gen === this.generation) updateWatcher({ status: 'error', error: describeError(e) });
    }
  }

  /**
   * Local replay files of one beatmap, newest Data/r first, then Replays/ files whose header names
   * this map. The first call reads the header of every Replays/ file once; later calls only new ones.
   */
  async localReplayFiles(md5: string): Promise<LocalReplayFile[]> {
    const store = this.lazer;
    if (store) return this.index.dataRFor(md5).map((r) => this.lazerRef(store, r.name, r.playedAt));
    const source = this.source;
    if (!source) return [];
    await this.syncExported();
    if (source !== this.source) return [];
    const out = this.index.dataRFor(md5).map((r) => this.ref(source, 'data', r.name, r.playedAt));
    for (const name of this.index.exportedFor(md5)) out.push(this.ref(source, 'replays', name, null));
    return out;
  }

  private ref(source: ReplaySource, dir: ReplayDir, name: string, playedAt: number | null): LocalReplayFile {
    return { key: `${dir}/${name}`, dir, name, playedAt, getFile: () => source.file(dir, name) };
  }

  private lazerRef(store: LazerStore, hash: string, playedAt: number | null): LocalReplayFile {
    return { key: `lazer/${hash}`, dir: 'lazer', name: `${hash}.osr`, playedAt, getFile: () => lazerReplayFile(store.files, hash) };
  }

  // --- lazer ------------------------------------------------------------------------------------

  /** Forgets the cached classification of lazer's files and indexes the bound folder again. */
  async rebuildLazerIndex(): Promise<void> {
    const root = this.root;
    if (!this.lazer || !root || state.watcher.mode !== 'handle') return;
    this.stop();
    await clearLazerCache();
    await this.bind(root);
  }

  /** Binds lazer's data folder (or its `files` folder): indexes the file store, then watches it. */
  async bindLazer(root: DirHandle, filesDir: DirHandle, onBound?: (client: GameClient) => void): Promise<void> {
    this.stop();
    const gen = this.generation;
    this.root = root;
    updateWatcher({
      status: 'scanning', rootName: root.name, mode: 'handle', detection: null, error: null, client: 'lazer',
      dbEntries: null, songsAvailable: false, localReplays: 0, songsNeedsAuth: null, songsScan: null, restorable: null,
      lazerScan: null,
    });
    await this.startLazer(lazerHandleFiles(filesDir), gen, filesDir, onBound);
  }

  private async startLazer(
    files: LazerFiles, gen: number, observeHandle: DirHandle | null, onBound?: (client: GameClient) => void,
  ): Promise<void> {
    const store = new LazerStore(files, this.ctx.engine);
    this.lazer = store;
    this.pollDelay = LAZER_POLL_MIN_MS;
    this.ctx.library.beginLazerCatalog(this.ctx.engine);
    this.ctx.library.songs = lazerSongsSource(files);
    const startedAt = Date.now();
    const scan: LazerScanState = {
      phase: 'listing', done: 0, total: 256, files: 0, cached: 0, replays: 0, beatmaps: 0, startedAt, finishedAt: null,
    };
    try {
      if (observeHandle) {
        // Observe first so nothing written during the initial listing is lost.
        this.lazerObserver = await observeDir(observeHandle, (records) => {
          if (gen === this.generation) this.onLazerRecords(records);
        }, true);
        if (gen !== this.generation) return;
      }
      // Browsing works while the store is indexed; the recent list fills in as replays are found.
      updateWatcher({ status: 'bound', songsAvailable: true, lazerScan: scan, detection: this.detection() });
      updateBrowser({ tab: 'recent' });
      onBound?.('lazer');
      const totals = await store.scan({
        isCurrent: () => gen === this.generation,
        onDelta: (delta) => {
          // First index: nothing counts as a new play; the open map's list just grows.
          const forActive = this.applyLazerDelta(delta, false);
          const active = state.activeKey;
          if (forActive.length && active && state.preview.key === active) updatePreview({ total: this.index.countFor(active) });
        },
        onBucket: (done, total, stats) => {
          updateWatcher({
            lazerScan: {
              ...scan, phase: 'indexing', done, total, files: stats.files, cached: stats.cached,
              replays: this.index.dataRCount, beatmaps: store.beatmapCount,
            },
          });
        },
      });
      if (gen !== this.generation) return;
      this.publishNow();
      updateWatcher({
        status: 'bound', lastScanAt: Date.now(), localReplays: this.index.dataRCount, dbEntries: this.ctx.library.size,
        lazerScan: {
          ...scan, phase: 'done', done: 256, files: totals.files, cached: totals.cached,
          replays: this.index.dataRCount, beatmaps: store.beatmapCount, finishedAt: Date.now(),
        },
      });
      await resolvePendingFromLibrary(this.ctx);
      if (gen === this.generation) this.schedulePoll();
    } catch (e) {
      if (gen === this.generation) updateWatcher({ status: 'error', error: describeError(e) });
    }
  }

  /** Folds new store contents into the library and the recent list. `live`: found after the first index. */
  private applyLazerDelta(delta: LazerDelta, live: boolean): LocalReplayFile[] {
    const store = this.lazer;
    if (!store) return [];
    this.ctx.library.addLazerBeatmaps(delta.beatmaps);
    for (const hash of delta.removedReplays) {
      this.onChanged?.(`lazer/${hash}`);
      this.index.removeDataR(hash);
    }
    const active = state.activeKey;
    const forActive: LocalReplayFile[] = [];
    for (const { hash, replay } of delta.replays) {
      if (replay.mode !== 0) continue;
      if (this.index.addReplay(hash, replay.beatmapMd5, replay.playedAt) === null) continue;
      if (replay.beatmapMd5 === active) forActive.push(this.lazerRef(store, hash, replay.playedAt));
      else if (live) this.fresh.add(replay.beatmapMd5);
    }
    this.schedulePublish();
    return forActive;
  }

  private schedulePublish(): void {
    if (this.lazerPublishTimer) return;
    this.lazerPublishTimer = setTimeout(() => this.publishNow(), LAZER_PUBLISH_MS);
  }

  private publishNow(): void {
    if (this.lazerPublishTimer) clearTimeout(this.lazerPublishTimer);
    this.lazerPublishTimer = null;
    if (!this.hasSource) return;
    this.publish();
    updateWatcher({ localReplays: this.index.dataRCount, dbEntries: this.ctx.library.size });
  }

  private onLazerRecords(records: FsChangeRecord[]): void {
    for (const r of records) {
      const parts = r.relativePathComponents;
      if (r.type === 'unknown' || r.type === 'errored') {
        if (r.type === 'errored') {
          this.lazerObserver?.disconnect();
          this.lazerObserver = null;
          updateWatcher({ detection: this.detection() });
          this.schedulePoll();
        }
        for (let i = 0; i < 256; i++) {
          const hex = i.toString(16).padStart(2, '0');
          this.lazerDirty.add(`${hex[0]}/${hex}`);
        }
        continue;
      }
      for (const path of [parts, r.relativePathMovedFrom ?? []]) {
        if (path.length >= 2 && isBucket(`${path[0]}/${path[1]}`)) this.lazerDirty.add(`${path[0]}/${path[1]}`);
      }
    }
    if (this.lazerDirty.size) this.scheduleSettle();
  }

  /** Re-lists the buckets that changed and hands the previewed map its new replays. */
  private async flushLazer(store: LazerStore): Promise<void> {
    if (this.flushing) {
      this.scheduleSettle();
      return;
    }
    // Wait for the first index: it lists every bucket anyway.
    if (state.watcher.lazerScan?.phase !== 'done') {
      if (state.watcher.status !== 'error') this.scheduleSettle();
      return;
    }
    this.flushing = true;
    const gen = this.generation;
    try {
      const buckets = [...this.lazerDirty];
      this.lazerDirty.clear();
      const delta = await store.syncBuckets(buckets, () => gen === this.generation);
      if (gen !== this.generation) return;
      const forActive = this.applyLazerDelta(delta, true);
      this.publishNow();
      updateWatcher({ status: 'bound', error: null, lastScanAt: Date.now() });
      const active = state.activeKey;
      if (forActive.length && active && this.onActiveMapFiles) await this.onActiveMapFiles(active, forActive);
    } catch (e) {
      if (gen === this.generation) updateWatcher({ status: 'error', error: describeError(e) });
    } finally {
      this.flushing = false;
    }
  }

  /** lazer polling round: lists every bucket. Returns whether anything changed. */
  private async pollLazer(store: LazerStore): Promise<boolean> {
    if (this.polling || this.flushing) return false;
    this.polling = true;
    const gen = this.generation;
    try {
      const all = Array.from({ length: 256 }, (_, i) => {
        const hex = i.toString(16).padStart(2, '0');
        return `${hex[0]}/${hex}`;
      });
      const delta = await store.syncBuckets(all, () => gen === this.generation);
      if (gen !== this.generation) return false;
      const found = delta.beatmaps.length + delta.replays.length + delta.removedReplays.length > 0;
      const forActive = this.applyLazerDelta(delta, true);
      this.publishNow();
      updateWatcher({ lastScanAt: Date.now() });
      const active = state.activeKey;
      if (forActive.length && active && this.onActiveMapFiles) await this.onActiveMapFiles(active, forActive);
      return found;
    } catch (e) {
      if (gen === this.generation) updateWatcher({ status: 'error', error: describeError(e) });
      return false;
    } finally {
      this.polling = false;
    }
  }

  private async syncExported(): Promise<void> {
    if (!this.source || (this.exportedSynced && this.observers.has('replays'))) return;
    const source = this.source;
    const names = await source.list('replays');
    if (source !== this.source) return;
    await forEachLimit(names ? this.index.syncExportedNames(names) : [], HEADER_READ_CONCURRENCY, (n) => this.readHeader(n, source));
    if (source !== this.source) return;
    if (!this.exportedSynced) {
      this.exportedSynced = true;
      this.schedulePoll(); // Replays/ joins polling now if it is not observed
    }
  }

  private async readHeader(name: string, source: ReplaySource): Promise<string | null> {
    if (source !== this.source) return null;
    let md5: string | null = null;
    try {
      const file = await source.file('replays', name);
      md5 = peekOsrHeader(new Uint8Array(await file.slice(0, OSR_PEEK_BYTES).arrayBuffer()))?.beatmapMd5 ?? null;
    } catch {
      // unreadable or still being written; a later change event reads it again
    }
    if (source !== this.source) return null;
    this.index.setExported(name, md5);
    return md5;
  }

  // --- change detection -------------------------------------------------------------------------

  private detection(): 'events' | 'polling' {
    if (this.lazer) return this.lazerObserver ? 'events' : 'polling';
    return hasFsObserver() && this.observers.has('data') ? 'events' : 'polling';
  }

  private async observe(dir: ReplayDir): Promise<boolean> {
    if (this.observers.has(dir)) return true;
    const gen = this.generation;
    const handle = await this.source?.handle?.(dir);
    if (!handle || gen !== this.generation) return false;
    const obs = await observeDir(handle, (records) => {
      if (gen === this.generation) this.onRecords(dir, records);
    });
    if (!obs) return false;
    if (gen !== this.generation) {
      obs.disconnect();
      return false;
    }
    this.observers.set(dir, obs);
    return true;
  }

  private onRecords(dir: ReplayDir, records: FsChangeRecord[]): void {
    for (const r of records) {
      const name = r.relativePathComponents[r.relativePathComponents.length - 1] ?? r.changedHandle?.name ?? '';
      switch (r.type) {
        case 'appeared':
        case 'modified':
        case 'moved':
          if (r.type === 'moved' && r.relativePathMovedFrom?.length) this.forget(dir, r.relativePathMovedFrom[r.relativePathMovedFrom.length - 1]);
          if (isOsr(name)) this.queued.set(`${dir}/${name}`, { dir, name });
          break;
        case 'disappeared':
          this.forget(dir, name);
          break;
        case 'unknown':
          this.rescan.add(dir);
          break;
        case 'errored':
          // The observation stopped (e.g. the folder was deleted): fall back to polling this folder.
          this.observers.get(dir)?.disconnect();
          this.observers.delete(dir);
          this.source?.reset?.(dir);
          this.rescan.add(dir);
          updateWatcher({ detection: this.detection() });
          this.schedulePoll();
          break;
      }
    }
    this.scheduleSettle();
  }

  private forget(dir: ReplayDir, name: string): void {
    this.queued.delete(`${dir}/${name}`);
    this.onChanged?.(`${dir}/${name}`);
    if (dir === 'data') this.index.removeDataR(name);
    else this.index.removeExported(name);
  }

  private scheduleSettle(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      void this.flush();
    }, SETTLE_MS);
  }

  /** Applies queued changes: indexes new names, reads new Replays/ headers, hands the previewed map its new files. */
  async flush(): Promise<void> {
    if (this.lazer) return this.flushLazer(this.lazer);
    const source = this.source;
    if (!source) return;
    if (this.flushing) {
      this.scheduleSettle();
      return;
    }
    this.flushing = true;
    const gen = this.generation;
    try {
      for (const dir of [...this.rescan]) {
        this.rescan.delete(dir);
        const names = await source.list(dir);
        if (gen !== this.generation) return;
        if (!names) continue;
        const unknown = dir === 'data' ? this.index.diffDataR(names) : this.exportedSynced ? this.index.syncExportedNames(names) : [];
        for (const name of unknown) this.queued.set(`${dir}/${name}`, { dir, name });
      }
      const items = [...this.queued.values()];
      this.queued.clear();
      const active = state.activeKey;
      const forActive: LocalReplayFile[] = [];
      for (const { dir, name } of items) {
        this.onChanged?.(`${dir}/${name}`);
        if (dir === 'data') {
          const parsed = parseDataRName(name);
          if (!parsed) continue;
          if (this.index.addDataR(name) && parsed.md5 !== active) this.fresh.add(parsed.md5);
          if (parsed.md5 === active) forActive.push(this.ref(source, 'data', name, parsed.playedAt));
        } else {
          const md5 = await this.readHeader(name, source);
          if (gen !== this.generation) return;
          if (md5 && md5 === active) forActive.push(this.ref(source, 'replays', name, null));
        }
      }
      if (gen !== this.generation) return;
      this.publish();
      updateWatcher({ status: 'bound', error: null, lastScanAt: Date.now(), localReplays: this.index.dataRCount });
      if (forActive.length && active && this.onActiveMapFiles) await this.onActiveMapFiles(active, forActive);
    } catch (e) {
      if (gen === this.generation) updateWatcher({ status: 'error', error: describeError(e) });
    } finally {
      this.flushing = false;
    }
  }

  /** Folders that still need polling: not observed, and (for Replays/) only once its headers were needed. */
  private polledDirs(): ReplayDir[] {
    if (state.watcher.mode !== 'handle' || !this.source) return [];
    return REPLAY_DIRS.filter((d) => !this.observers.has(d) && (d === 'data' || this.exportedSynced));
  }

  private needsPolling(): boolean {
    if (this.lazer) {
      return state.watcher.mode === 'handle' && !this.lazerObserver && state.watcher.lazerScan?.phase === 'done';
    }
    return this.polledDirs().length > 0;
  }

  private get pollBounds(): [number, number] {
    return this.lazer ? [LAZER_POLL_MIN_MS, LAZER_POLL_MAX_MS] : [POLL_MIN_MS, POLL_MAX_MS];
  }

  private schedulePoll(delay = this.pollDelay): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (!this.needsPolling()) return;
    this.pollTimer = setTimeout(() => void this.pollRound(), delay);
  }

  private async pollRound(): Promise<void> {
    this.pollTimer = null;
    if (isHidden()) return; // resumed by wake() when the page becomes visible
    const gen = this.generation;
    const found = await this.poll();
    if (gen !== this.generation) return;
    const [min, max] = this.pollBounds;
    this.pollDelay = found ? min : Math.min(max, Math.max(min, Math.round(this.pollDelay * POLL_BACKOFF)));
    this.schedulePoll();
  }

  /** Back on the page (tab shown / window focused): check right away and reset the backoff. */
  private wake(): void {
    if (!this.needsPolling()) return;
    this.pollDelay = this.pollBounds[0];
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    void this.pollRound();
  }

  /** Compare metadata only for replays already opened on the current map, never the whole library. */
  private async changedFiles(source: ReplaySource, dir: ReplayDir): Promise<string[]> {
    const loaded = state.groups.find(g => g.key === state.activeKey)?.replays ?? [];
    const changed: string[] = [];
    await forEachLimit(loaded, HEADER_READ_CONCURRENCY, async rep => {
      const stamp = rep.localStamp;
      if (!stamp || !rep.localKey?.startsWith(dir + '/') || source !== this.source) return;
      try {
        const file = await source.file(dir, rep.fileName);
        if (stamp.size !== file.size || stamp.lastModified !== file.lastModified) changed.push(rep.fileName);
      } catch {
        // A vanished file is handled by the directory listing.
      }
    });
    return changed;
  }

  /**
   * One polling round over the folders that are not observed: queue new names and changed files
   * (read after SETTLE_MS). Replays/ is only listed once its headers were needed. Returns whether
   * anything new turned up.
   */
  async poll(): Promise<boolean> {
    if (this.lazer) return this.pollLazer(this.lazer);
    const source = this.source;
    if (!source || this.polling) return false;
    this.polling = true;
    const gen = this.generation;
    let found = false;
    try {
      for (const dir of this.polledDirs()) {
        const names = await source.list(dir);
        if (gen !== this.generation) return false;
        if (!names) continue;
        const unknown = dir === 'data' ? this.index.diffDataR(names) : this.index.syncExportedNames(names);
        unknown.push(...await this.changedFiles(source, dir));
        if (gen !== this.generation) return false;
        for (const name of unknown) this.queued.set(`${dir}/${name}`, { dir, name });
        found ||= unknown.length > 0;
        // A folder that appeared after binding can switch to change events now.
        if (hasFsObserver() && (await this.observe(dir))) updateWatcher({ detection: this.detection() });
      }
      if (gen !== this.generation) return false;
      if (found) this.scheduleSettle();
      else {
        this.publish();
        updateWatcher({ lastScanAt: Date.now(), localReplays: this.index.dataRCount });
      }
    } catch (e) {
      if (gen === this.generation) updateWatcher({ status: 'error', error: describeError(e) });
    } finally {
      this.polling = false;
    }
    return found;
  }

  /** Manual fallback when osu!.db is missing: hash every .osu under Songs in the worker. */
  async scanSongs(): Promise<number> {
    const songs = this.ctx.library.songs;
    if (!songs) throw new Error('Songs 目录不可用');
    updateWatcher({ songsScan: { done: 0, total: 0 } });
    try {
      const files = await songs.listOsuFiles();
      if (songs !== this.ctx.library.songs) return 0;
      updateWatcher({ songsScan: { done: 0, total: files.length } });
      const hashed = await this.ctx.engine.hashFiles(files, (done, total) => {
        if (songs === this.ctx.library.songs) updateWatcher({ songsScan: { done, total } });
      });
      if (songs !== this.ctx.library.songs) return 0;
      this.ctx.library.addScanResults(hashed);
      updateWatcher({ dbEntries: this.ctx.library.size });
      await resolvePendingFromLibrary(this.ctx);
      return hashed.length;
    } finally {
      if (songs === this.ctx.library.songs) updateWatcher({ songsScan: null });
    }
  }
}
