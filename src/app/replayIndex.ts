import { parseDataRName } from '../core/formats/replayFiles';

export interface RecentEntry { md5: string; lastPlayedAt: number | null; count: number }
export interface DataRRef { name: string; playedAt: number | null }

const newestFirst = (a: DataRRef, b: DataRRef) =>
  (b.playedAt ?? -Infinity) - (a.playedAt ?? -Infinity) || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0);

/**
 * What is known about local replay files without opening them:
 * - Data/r names (`<beatmap MD5>-<timestamp>.osr`) grouped by beatmap;
 * - the beatmap MD5 read from each Replays/ file header (cached by name).
 * Pure bookkeeping; the watcher does the file I/O.
 */
export class ReplayIndex {
  private byMd5 = new Map<string, Map<string, number | null>>();
  private md5ByName = new Map<string, string>();
  private exported = new Map<string, string | null>();
  private exportsByMap = new Map<string, Set<string>>();
  private recentCache: RecentEntry[] | null = null;

  get dataRCount(): number {
    return this.md5ByName.size;
  }

  get mapCount(): number {
    return this.byMd5.size;
  }

  clear(): void {
    this.byMd5.clear();
    this.md5ByName.clear();
    this.exported.clear();
    this.exportsByMap.clear();
    this.recentCache = null;
  }

  /** Adds a Data/r name; returns its beatmap MD5 when the name is new and follows the pattern. */
  addDataR(name: string): string | null {
    if (this.md5ByName.has(name)) return null;
    const parsed = parseDataRName(name);
    if (!parsed) return null;
    return this.addReplay(name, parsed.md5, parsed.playedAt);
  }

  /**
   * Indexes a replay whose beatmap is already known (lazer store files, keyed by content hash). Shares the
   * Data/r table: both are "the local scores" that feed the recent list. Returns the md5, or null if known.
   */
  addReplay(name: string, md5: string, playedAt: number | null): string | null {
    if (this.md5ByName.has(name)) return null;
    let names = this.byMd5.get(md5);
    if (!names) this.byMd5.set(md5, (names = new Map()));
    names.set(name, playedAt);
    this.md5ByName.set(name, md5);
    this.recentCache = null;
    return md5;
  }

  removeDataR(name: string): void {
    const md5 = this.md5ByName.get(name);
    if (!md5) return;
    this.md5ByName.delete(name);
    const names = this.byMd5.get(md5)!;
    names.delete(name);
    if (!names.size) this.byMd5.delete(md5);
    this.recentCache = null;
  }

  /** Replaces the Data/r listing; returns the names that were not known before. */
  syncDataR(names: string[]): string[] {
    this.dropMissing(names);
    return names.filter((n) => this.addDataR(n) !== null);
  }

  /** Drops vanished Data/r names; returns well-formed names not indexed yet, without adding them. */
  diffDataR(names: string[]): string[] {
    this.dropMissing(names);
    return names.filter((n) => !this.md5ByName.has(n) && parseDataRName(n) !== null);
  }

  private dropMissing(names: string[]): void {
    const present = new Set(names);
    for (const name of [...this.md5ByName.keys()]) if (!present.has(name)) this.removeDataR(name);
  }

  /** Data/r replays of a beatmap, newest first (by the timestamp in the name). */
  dataRFor(md5: string): DataRRef[] {
    const names = this.byMd5.get(md5);
    if (!names) return [];
    return [...names].map(([name, playedAt]) => ({ name, playedAt })).sort(newestFirst);
  }

  countFor(md5: string): number {
    return (this.byMd5.get(md5)?.size ?? 0) + (this.exportsByMap.get(md5)?.size ?? 0);
  }

  /** Beatmaps with Data/r replays, most recently played first. */
  recent(limit: number): RecentEntry[] {
    if (!this.recentCache) {
      const list: RecentEntry[] = [];
      for (const [md5, names] of this.byMd5) {
        let last: number | null = null;
        for (const t of names.values()) if (t !== null && (last === null || t > last)) last = t;
        list.push({ md5, lastPlayedAt: last, count: names.size });
      }
      list.sort((a, b) => (b.lastPlayedAt ?? -Infinity) - (a.lastPlayedAt ?? -Infinity) || (a.md5 < b.md5 ? -1 : 1));
      this.recentCache = list;
    }
    return this.recentCache.slice(0, limit);
  }

  /** Cached Replays/ header: MD5, null = unreadable, undefined = not read yet. */
  exportedMd5(name: string): string | null | undefined {
    return this.exported.get(name);
  }

  setExported(name: string, md5: string | null): void {
    this.removeExported(name);
    this.exported.set(name, md5);
    if (md5) {
      let names = this.exportsByMap.get(md5);
      if (!names) this.exportsByMap.set(md5, (names = new Set()));
      names.add(name);
    }
  }

  removeExported(name: string): void {
    const md5 = this.exported.get(name);
    if (md5) {
      const names = this.exportsByMap.get(md5)!;
      names.delete(name);
      if (!names.size) this.exportsByMap.delete(md5);
    }
    this.exported.delete(name);
  }

  /** Drops vanished Replays/ names; returns the names whose header has not been read yet. */
  syncExportedNames(names: string[]): string[] {
    const present = new Set(names);
    for (const name of this.exported.keys()) if (!present.has(name)) this.removeExported(name);
    return names.filter((n) => !this.exported.has(n));
  }

  exportedFor(md5: string): string[] {
    return [...(this.exportsByMap.get(md5) ?? [])].sort();
  }
}
