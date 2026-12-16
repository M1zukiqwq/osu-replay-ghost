import { beatmapInfoFrom, SearchIndex, type SearchResult } from '../core/beatmapSearch';
import type { DbBeatmapEntry } from '../core/formats/osudb';
import type { Beatmap, BeatmapInfo } from '../core/types';
import type { Engine } from './engine';
import { getDir, getFileIn, type DirHandle } from './fsAccess';

/** For lazer maps `fileName` is the content hash (folder unused) and `label` the readable .osu name. */
export interface BeatmapLocation { folder: string; fileName: string; modifiedAt: number | null; label?: string }

export interface OsuFileRef { path: string; file: Blob }

/** Where .osu files under Songs can be read from. */
export interface SongsSource {
  read(folder: string, fileName: string): Promise<File>;
  listOsuFiles(): Promise<OsuFileRef[]>;
  /** Names of the beatmap folders directly under Songs. */
  listFolders(): Promise<string[]>;
  /** .osu files directly inside one beatmap folder; paths are relative to Songs. */
  listOsuFilesIn(folder: string): Promise<OsuFileRef[]>;
}

const splitPath = (p: string) => p.split(/[\\/]+/).filter(Boolean);
const isOsu = (name: string) => name.toLowerCase().endsWith('.osu');

export function handleSongsSource(dir: DirHandle): SongsSource {
  return {
    async read(folder, fileName) {
      let d = dir;
      for (const part of splitPath(folder)) d = await getDir(d, part);
      return getFileIn(d, fileName);
    },
    async listOsuFiles() {
      const out: OsuFileRef[] = [];
      const walk = async (d: DirHandle, prefix: string, depth: number) => {
        for await (const [name, h] of d.entries()) {
          if (h.kind === 'directory' && depth < 2) await walk(h, prefix + name + '/', depth + 1);
          else if (h.kind === 'file' && isOsu(name)) out.push({ path: prefix + name, file: await h.getFile() });
        }
      };
      await walk(dir, '', 0);
      return out;
    },
    async listFolders() {
      const out: string[] = [];
      for await (const [name, h] of dir.entries()) if (h.kind === 'directory') out.push(name);
      return out;
    },
    async listOsuFilesIn(folder) {
      const d = await getDir(dir, folder);
      const out: OsuFileRef[] = [];
      for await (const [name, h] of d.entries()) if (h.kind === 'file' && isOsu(name)) out.push({ path: `${folder}/${name}`, file: await h.getFile() });
      return out;
    },
  };
}

/** Songs lookup over a webkitdirectory snapshot; keys are lower-cased paths relative to Songs. */
export function fileMapSongsSource(files: Map<string, File>): SongsSource {
  return {
    async read(folder, fileName) {
      const key = [...splitPath(folder), fileName].join('/').toLowerCase();
      const f = files.get(key);
      if (!f) throw Object.assign(new Error(`Songs 中找不到 ${folder}/${fileName}`), { name: 'NotFoundError' });
      return f;
    },
    async listOsuFiles() {
      return [...files.entries()].filter(([k]) => k.endsWith('.osu')).map(([path, file]) => ({ path, file }));
    },
    async listFolders() {
      const out = new Set<string>();
      for (const k of files.keys()) if (k.includes('/')) out.add(k.slice(0, k.indexOf('/')));
      return [...out];
    },
    async listOsuFilesIn(folder) {
      const prefix = folder.toLowerCase() + '/';
      return [...files.entries()]
        .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/') && k.endsWith('.osu'))
        .map(([path, file]) => ({ path, file }));
    },
  };
}

export type ResolveResult = { beatmap: Beatmap } | { error: string } | null;

export class Library {
  songs: SongsSource | null = null;
  private index = new Map<string, BeatmapLocation>();
  private infos = new Map<string, BeatmapInfo>();
  private supplemental = new Map<string, BeatmapInfo>();
  private searchEngine?: Engine;
  private fallbackIndex?: SearchIndex;
  revision = 0;
  /** Lower-cased Songs folder names already indexed (osu!.db or a scan), so scans can skip them. */
  private knownFolders = new Set<string>();
  dbLoaded = false;

  reset(): void {
    this.revision++;
    void this.searchEngine?.resetSearch();
    this.searchEngine = undefined;
    this.fallbackIndex = undefined;
    this.supplemental.clear();
    this.songs = null;
    this.index.clear();
    this.infos.clear();
    this.knownFolders.clear();
    this.dbLoaded = false;
  }

  get size(): number {
    return this.index.size;
  }

  setDbIndex(entries: DbBeatmapEntry[], engine?: Engine): number {
    this.revision++;
    this.searchEngine = engine;
    this.fallbackIndex = engine ? undefined : new SearchIndex(entries.filter(e => e.fileName));
    this.index.clear();
    this.infos = new Map(this.supplemental);
    this.knownFolders.clear();
    let n = 0;
    for (const e of entries) {
      if (!e.md5 || !e.fileName) continue;
      this.index.set(e.md5, { folder: e.folder, fileName: e.fileName, modifiedAt: e.modifiedAt });
      this.infos.set(e.md5, e);
      this.knownFolders.add(e.folder.toLowerCase());
      n++;
    }
    this.dbLoaded = true;
    return n;
  }

  /** Starts an empty catalog that lazer's file store fills incrementally while it is indexed. */
  beginLazerCatalog(engine?: Engine): void {
    this.revision++;
    this.searchEngine = engine;
    this.fallbackIndex = engine ? undefined : new SearchIndex();
    this.index.clear();
    this.infos = new Map(this.supplemental);
    this.knownFolders.clear();
    this.dbLoaded = true;
  }

  /** Adds beatmaps found in lazer's file store (they become resolvable and searchable). */
  addLazerBeatmaps(items: { hash: string; info: BeatmapInfo }[]): void {
    if (!items.length) return;
    const infos: BeatmapInfo[] = [];
    for (const { hash, info } of items) {
      if (!info.md5) continue;
      const label = `${info.artist || '?'} - ${info.title || '?'} (${info.creator || '?'}) [${info.version || '?'}].osu`;
      this.index.set(info.md5, { folder: '', fileName: hash, modifiedAt: null, label });
      this.infos.set(info.md5, info);
      infos.push(info);
    }
    if (this.searchEngine) void this.searchEngine.addSearchEntries(infos);
    else this.fallbackIndex?.add(infos);
  }

  addScanResults(results: { path: string; md5: string }[]): void {
    for (const r of results) {
      const parts = splitPath(r.path);
      const fileName = parts.pop() ?? '';
      this.index.set(r.md5, { folder: parts.join('/'), fileName, modifiedAt: null });
      if (parts.length) this.knownFolders.add(parts[0].toLowerCase());
    }
  }

  has(md5: string): boolean {
    return this.index.has(md5);
  }

  info(md5: string): BeatmapInfo | null {
    return this.infos.get(md5) ?? null;
  }

  async search(query: string, limit: number, loaded: BeatmapInfo[]): Promise<SearchResult> {
    const extras = new Map(this.supplemental);
    for (const m of loaded) extras.set(m.md5, m);
    const index = this.searchEngine ?? this.fallbackIndex ?? new SearchIndex();
    return index.search(query, limit, [...extras.values()]);
  }

  /** Keeps browser metadata for a map osu!.db does not list (found by a scan or imported by hand). */
  remember(b: Beatmap): void {
    if (this.infos.has(b.md5)) return;
    const info = beatmapInfoFrom(b);
    this.infos.set(b.md5, info);
    this.supplemental.set(b.md5, info);
  }

  /** Reads and parses the .osu for an MD5, verifying that the file content still matches. */
  async resolve(md5: string, engine: Engine): Promise<ResolveResult> {
    const revision = this.revision;
    const loc = this.index.get(md5);
    if (!loc) return null;
    if (!this.songs) return { error: '谱面库中有记录，但 Songs 目录不可用' };
    try {
      const file = await this.songs.read(loc.folder, loc.fileName);
      const beatmap = await engine.parseOsu(new Uint8Array(await file.arrayBuffer()), {
        fileName: loc.label ?? loc.fileName,
        source: 'library',
        modifiedAt: loc.modifiedAt,
      });
      if (beatmap.md5 !== md5) return { error: `Songs 中的 ${loc.fileName} 已被修改（MD5 不一致），请在游戏中刷新谱面库` };
      if (revision !== this.revision) return null;
      this.remember(beatmap);
      return { beatmap };
    } catch (e) {
      const where = loc.label ? `lazer 文件 ${loc.fileName.slice(0, 12)}…（${loc.label}）` : `${loc.folder}/${loc.fileName}`;
      return { error: `读取 ${where} 失败：${(e as Error).message}` };
    }
  }

  /**
   * Hashes the .osu files of Songs folders that are not indexed yet — maps added since osu! last wrote
   * osu!.db (it only does so on exit). Returns how many .osu files were indexed.
   */
  async scanNewFolders(engine: Engine): Promise<number> {
    const songs = this.songs;
    if (!songs) return 0;
    const revision = this.revision;
    const current = () => songs === this.songs && revision === this.revision;
    const fresh = (await songs.listFolders()).filter((f) => !this.knownFolders.has(f.toLowerCase()));
    const files: OsuFileRef[] = [];
    const scanned: string[] = [];
    for (const folder of fresh) {
      if (!current()) return 0;
      try {
        files.push(...(await songs.listOsuFilesIn(folder)));
        scanned.push(folder.toLowerCase());
      } catch {
        // unreadable folder: skip
      }
    }
    if (!current()) return 0;
    const hashed = files.length ? await engine.hashFiles(files) : [];
    if (!current()) return 0;
    for (const folder of scanned) this.knownFolders.add(folder);
    this.addScanResults(hashed);
    return hashed.length;
  }
}
