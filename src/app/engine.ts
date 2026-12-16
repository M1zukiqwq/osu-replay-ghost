import { createEngineOps, type DecodedScore, type HashedFile, type SynthResult } from '../core/engineOps';
import type { SearchResult } from '../core/beatmapSearch';
import type { ParseOsuOptions } from '../core/formats/osu';
import type { SynthConfig } from '../core/demo/synthetic';
import type { OsuDbIndex } from '../core/formats/osudb';
import type { LazerRecord } from '../core/lazerFiles';
import type { Beatmap, BeatmapInfo, Frame, ModProfile, ReplayAnalysis } from '../core/types';

export interface Engine {
  decodeReplay(bytes: Uint8Array, map?: Beatmap): Promise<DecodedScore>;
  parseOsu(bytes: Uint8Array, options: ParseOsuOptions): Promise<Beatmap>;
  search(query: string, limit: number, extra: BeatmapInfo[]): Promise<SearchResult>;
  resetSearch(): Promise<void>;
  analyze(beatmap: Beatmap, frames: Frame[], mods: number | ModProfile): Promise<ReplayAnalysis>;
  parseOsuDb(bytes: Uint8Array): Promise<OsuDbIndex>;
  addSearchEntries(entries: BeatmapInfo[]): Promise<void>;
  classifyLazerFiles(batch: { hash: string; file: Blob }[]): Promise<LazerRecord[]>;
  synthesize(beatmap: Beatmap, cfg: SynthConfig): Promise<SynthResult>;
  hashFiles(files: { path: string; file: Blob }[], onProgress?: (done: number, total: number) => void): Promise<HashedFile[]>;
}

/** Runs the operations on the calling thread (tests, or when Workers are unavailable). */
export function createDirectEngine(): Engine {
  const engineOps = createEngineOps();
  return {
    decodeReplay: async (b, m) => engineOps.decodeReplay(b, m),
    parseOsu: async (b, opts) => engineOps.parseOsu(b, opts),
    search: async (q, l, extra) => engineOps.search(q, l, extra),
    resetSearch: async () => engineOps.resetSearch(),
    analyze: async (m, f, mods) => engineOps.analyze(m, f, mods),
    parseOsuDb: async (b) => engineOps.parseOsuDb(b),
    addSearchEntries: async (e) => engineOps.addSearchEntries(e),
    classifyLazerFiles: (batch) => engineOps.classifyLazerFiles(batch),
    synthesize: async (m, c) => engineOps.synthesize(m, c),
    hashFiles: (files, p) => engineOps.hashFiles(files, p),
  };
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  onProgress?: (done: number, total: number) => void;
}

export function createWorkerEngine(): Engine {
  const worker = new Worker(new URL('../worker/engine.worker.ts', import.meta.url), { type: 'module' });
  const pending = new Map<number, Pending>();
  let seq = 0;
  worker.onmessage = (e: MessageEvent) => {
    const msg = e.data as { id: number; ok?: boolean; result?: unknown; error?: string; progress?: { done: number; total: number } };
    const p = pending.get(msg.id);
    if (!p) return;
    if (msg.progress) {
      p.onProgress?.(msg.progress.done, msg.progress.total);
      return;
    }
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error ?? '后台任务失败'));
  };
  worker.onerror = (e) => {
    for (const p of pending.values()) p.reject(new Error(`后台线程出错：${e.message}`));
    pending.clear();
  };
  const call = <T>(op: keyof Engine, args: unknown[], onProgress?: Pending['onProgress']): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, onProgress });
      // Binary inputs come from fresh File.arrayBuffer() calls. Transfer ownership once.
      const input = args[0];
      const transfer = input instanceof Uint8Array && input.buffer instanceof ArrayBuffer
        && input.byteLength === input.buffer.byteLength ? [input.buffer] : [];
      try {
        worker.postMessage({ id, op, args }, transfer);
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  let lastMap: string | undefined;
  return {
    decodeReplay: (b, m) => {
      const send = m && m.md5 !== lastMap ? m : undefined;
      if (send) lastMap = send.md5;
      return call('decodeReplay', [b, send]);
    },
    parseOsu: (b, opts) => call('parseOsu', [b, opts]),
    search: (q, l, extra) => call('search', [q, l, extra]),
    resetSearch: () => call('resetSearch', []),
    analyze: (m, f, mods) => call('analyze', [m, f, mods]),
    parseOsuDb: (b) => call('parseOsuDb', [b]),
    addSearchEntries: (e) => call('addSearchEntries', [e]),
    classifyLazerFiles: (batch) => call('classifyLazerFiles', [batch]),
    synthesize: (m, c) => call('synthesize', [m, c]),
    hashFiles: (files, p) => call('hashFiles', [files], p),
  };
}

export function createEngine(): Engine {
  try {
    return createWorkerEngine();
  } catch {
    return createDirectEngine();
  }
}
