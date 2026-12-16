import { analyzeReplay } from './analysis/judge';
import { generateSyntheticFrames, type SynthConfig } from './demo/synthetic';
import { md5Bytes } from './binary/md5';
import { parseOsu } from './formats/osu';
import { SearchIndex } from './beatmapSearch';
import { parseOsuDb, type OsuDbIndex } from './formats/osudb';
import { buildFrames } from './replay/frames';
import { decodeReplayFile, type DecodedReplay } from './replay/decode';
import { classifyLazerFiles } from './lazerFiles';
import type { Beatmap, BeatmapInfo, Frame, ModProfile, ReplayAnalysis } from './types';

export interface SynthResult { frames: Frame[]; analysis: ReplayAnalysis }
export type DecodedScore = DecodedReplay & { analysis: ReplayAnalysis | null };
export interface HashedFile { path: string; md5: string }

/** Heavy operations; run inside the Web Worker (or directly in tests). */
export function createEngineOps() {
  let index = new SearchIndex();
  let cached: Beatmap | undefined;
  return {
    parseOsu,
    search(query: string, limit: number, extra: BeatmapInfo[]) {
      return index.search(query, limit, extra);
    },
    resetSearch() {
      index = new SearchIndex();
    },
    decodeReplay(bytes: Uint8Array, map?: Beatmap): DecodedScore {
      if (map) cached = map;
      const dec = decodeReplayFile(bytes);
      const analysis = dec.frames && cached?.md5 === dec.header.beatmapMd5
        ? analyzeReplay(cached, dec.frames, dec.profile) : null;
      return { ...dec, analysis };
    },
    analyze(beatmap: Beatmap, frames: Frame[], mods: number | ModProfile): ReplayAnalysis {
      return analyzeReplay(beatmap, frames, mods);
    },
    parseOsuDb(bytes: Uint8Array): OsuDbIndex {
      const db = parseOsuDb(bytes);
      index = new SearchIndex(db.entries.filter(e => e.fileName));
      return db;
    },
    /** Adds maps found in lazer's file store to the resident search index. */
    addSearchEntries(entries: BeatmapInfo[]) {
      index.add(entries);
    },
    classifyLazerFiles,
    synthesize(beatmap: Beatmap, cfg: SynthConfig): SynthResult {
      const raw = generateSyntheticFrames(beatmap, cfg);
      const frames = buildFrames(raw, cfg.mods);
      return { frames, analysis: analyzeReplay(beatmap, frames, cfg.mods) };
    },
    async hashFiles(files: { path: string; file: Blob }[], onProgress?: (done: number, total: number) => void): Promise<HashedFile[]> {
      const out: HashedFile[] = [];
      for (let i = 0; i < files.length; i++) {
        try {
          out.push({ path: files[i].path, md5: md5Bytes(new Uint8Array(await files[i].file.arrayBuffer())) });
        } catch {
          // unreadable file: skip, it simply won't be matched
        }
        if (onProgress && (i % 50 === 0 || i === files.length - 1)) onProgress(i + 1, files.length);
      }
      return out;
    },
  };
}
