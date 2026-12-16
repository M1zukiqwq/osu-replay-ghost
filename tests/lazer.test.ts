import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDirectEngine } from '../src/app/engine';
import type { DirHandle, FileHandle } from '../src/app/fsAccess';
import type { ImportContext } from '../src/app/importer';
import {
  detectClient, lazerHashFromPath, lazerSnapshotFiles, parseStorageFullPath,
} from '../src/app/lazer';
import { Library } from '../src/app/library';
import { Preview } from '../src/app/preview';
import { getActiveGroup, resetState, state } from '../src/app/state';
import { Watcher } from '../src/app/watcher';
import { analyzeReplay, MISS_REASON } from '../src/core/analysis/judge';
import { md5Text } from '../src/core/binary/md5';
import { decodeOsrFrames, parseOsr, readOsrSummary, writeOsr } from '../src/core/formats/osr';
import { parseOsu } from '../src/core/formats/osu';
import { looksLikeOsr, sniffKind } from '../src/core/lazerFiles';
import { decodeReplayFile, toReplayHeader } from '../src/core/replay/decode';
import {
  LAZER_LATEST_VERSION, isLazerVersion, lazerAccuracy, lazerModNames, lazerModProfile, parseLazerScoreInfo, rankLabel,
} from '../src/core/replay/lazer';
import { MOD } from '../src/core/replay/mods';
import type { LazerMod, LazerScoreInfo } from '../src/core/types';
import { fixture, frames, map } from './helpers';

const FIXTURE_MD5 = parseOsu(fixture('fixture_map.osu')).md5;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function scoreInfo(mods: LazerMod[] = [], extra: Partial<LazerScoreInfo> = {}): LazerScoreInfo {
  return {
    onlineId: null, mods, statistics: { great: 10, ok: 2, miss: 1, large_tick_hit: 4 },
    maximumStatistics: { great: 13, large_tick_hit: 4 }, clientVersion: '2025.101.0', rank: 'A', userId: 2,
    totalScoreWithoutMods: 123456, pauses: [], ...extra,
  };
}

/** The NM fixture replay as lazer would write it (version ≥ 30000001 with the score JSON). */
function lazerReplay(player = 'LazerPlayer', mods: LazerMod[] = [], mask = 0): Uint8Array {
  const src = parseOsr(fixture('replay_nm.osr'));
  return writeOsr(
    { ...src.header, gameVersion: LAZER_LATEST_VERSION, playerName: player, replayMd5: md5Text(player), mods: mask, lazer: scoreInfo(mods) },
    decodeOsrFrames(src.compressed),
  );
}

describe('lazer score files', () => {
  it('round-trips the trailing score JSON and reads lazer replays as lazer', () => {
    const bytes = lazerReplay('P', [{ acronym: 'DT', settings: { speed_change: 1.2 } }], MOD.DT);
    const osr = parseOsr(bytes);
    expect(isLazerVersion(osr.header.gameVersion)).toBe(true);
    expect(osr.header.lazer).toMatchObject({ clientVersion: '2025.101.0', rank: 'A', mods: [{ acronym: 'DT', settings: { speed_change: 1.2 } }] });

    const dec = decodeReplayFile(bytes);
    expect(dec.client).toBe('lazer');
    expect(dec.profile.rate).toBeCloseTo(1.2);
    expect(dec.profile.rules).toEqual({ client: 'lazer', sliderHeadAccuracy: true, classicNoteLock: false });
    expect(dec.frames?.length).toBeGreaterThan(10);
    // lazer accuracy counts ticks: (10·300 + 2·100 + 4·30) / (13·300 + 4·30)
    expect(toReplayHeader(dec.header).accuracy).toBeCloseTo((3000 + 200 + 120) / (3900 + 120) * 100, 6);

    const summary = readOsrSummary(bytes.slice(0, 4096));
    expect(summary).toMatchObject({ beatmapMd5: FIXTURE_MD5, playerName: 'P', gameVersion: LAZER_LATEST_VERSION });
  });

  it('a stable replay stays on stable rules', () => {
    const dec = decodeReplayFile(fixture('replay_hr.osr'));
    expect(dec.client).toBe('stable');
    expect(dec.profile.rules.client).toBe('stable');
  });

  it('normalises the score JSON (camelCase and PascalCase keys, junk values)', () => {
    const info = parseLazerScoreInfo({
      online_id: -1, mods: [{ acronym: 'hd' }, { acronym: 'DA', settings: { ApproachRate: 10.5 } }, { nope: 1 }],
      statistics: { Great: 5, largeTickHit: 2, ok: -1 }, maximum_statistics: 'x', rank: 'XH', pauses: [1, 'a'],
    });
    expect(info).toMatchObject({
      onlineId: null, mods: [{ acronym: 'HD', settings: {} }, { acronym: 'DA', settings: { approach_rate: 10.5 } }],
      statistics: { great: 5, large_tick_hit: 2 }, maximumStatistics: {}, rank: 'XH', pauses: [1],
    });
    expect(lazerAccuracy(info)).toBeNull();
    expect(rankLabel('XH')).toEqual({ text: 'SS', silver: true });
    expect(rankLabel('A')).toEqual({ text: 'A', silver: false });
  });

  it('derives rate, reflections, difficulty and rules from the mod JSON', () => {
    const p = lazerModProfile(MOD.HR, scoreInfo([
      { acronym: 'HR', settings: {} },
      { acronym: 'NC', settings: { speed_change: 1.3 } },
      { acronym: 'MR', settings: { reflection: 2 } },
      { acronym: 'DA', settings: { circle_size: 5.5, overall_difficulty: 9 } },
      { acronym: 'CL', settings: { classic_note_lock: false } },
      { acronym: 'WG', settings: {} },
    ]));
    expect(p.rate).toBeCloseTo(1.3);
    expect(p.mask & MOD.HR).toBe(MOD.HR);
    // Mirror "both" flips x and y; HR's own y flip cancels the mirror's.
    expect([p.flipX, p.flipY]).toEqual([true, false]);
    expect(p.difficulty).toEqual({ cs: 5.5, od: 9 });
    expect(p.rules).toEqual({ client: 'lazer', sliderHeadAccuracy: false, classicNoteLock: false });
    expect(p.unsupported).toEqual(['WG']);
    expect(lazerModNames([{ acronym: 'DT', settings: { speed_change: 1.5 } }, { acronym: 'HT', settings: { speed_change: 0.6 } }]))
      .toEqual(['DT', 'HT(0.6x)']);

    // Without the JSON the bitmask decides, still on lazer rules.
    const legacy = lazerModProfile(MOD.DT | MOD.RX, null);
    expect(legacy.rate).toBe(1.5);
    expect(legacy.rules.client).toBe('lazer');
    expect(legacy.unsupported).toEqual(['RX']);
  });
});

describe('lazer judgement rules', () => {
  // OD 8 → hw300 32, hw100 76, hw50 120; CS 4 → radius 36.48
  const close = () => map({ objects: ['100,100,1000,1,0', '400,100,1100,1,0'] });
  const lazerRules = lazerModProfile(0, scoreInfo());

  it('StartTimeOrderedHitPolicy: hitting a later circle forces the earlier one to miss (stable notelocks instead)', () => {
    const f = frames([[900, 400, 100, 0], [1050, 400, 100, 5], [1080, 400, 100, 0], [1300, 400, 100, 0]]);
    const stable = analyzeReplay(close(), f, 0).judgments.map((j) => j.judgment);
    expect(stable).toEqual(['MISS', 'MISS']);

    const lazer = analyzeReplay(close(), f, lazerRules).judgments;
    expect(lazer.map((j) => j.judgment)).toEqual(['MISS', '100']);
    expect(lazer[0].missReason).toBe(MISS_REASON.forcedByLater);
    expect(lazer[1].timeError).toBe(-50);
  });

  it('a press before the previous circle starts stays blocked', () => {
    const f = frames([[900, 400, 100, 0], [950, 400, 100, 5], [960, 400, 100, 0], [1300, 400, 100, 0]]);
    expect(analyzeReplay(close(), f, lazerRules).judgments.map((j) => j.judgment)).toEqual(['MISS', 'MISS']);
  });

  it('slider heads give the slider its result unless Classic is on', () => {
    // 140 px at 0.28 px/ms: a 500 ms slider from (100,100) to (240,100).
    const m = map({ objects: ['100,100,1000,2,0,L|240:100,1,140'] });
    const list: [number, number, number, number][] = [[900, 100, 100, 0]];
    for (let t = 1060; t <= 1560; t += 10) list.push([t, 100 + 0.28 * Math.min(500, t - 1000), 100, 5]);
    list.push([1600, 240, 100, 0]);
    const f = frames(list);

    const stable = analyzeReplay(m, f, 0).judgments[0];
    expect(stable.judgment).toBe('300');
    expect(stable.slider?.headHit).toBe(true);
    expect(analyzeReplay(m, f, lazerRules).judgments[0].judgment).toBe('100');
    const classic = lazerModProfile(0, scoreInfo([{ acronym: 'CL', settings: {} }]));
    expect(classic.rules).toEqual({ client: 'lazer', sliderHeadAccuracy: false, classicNoteLock: true });
    expect(analyzeReplay(m, f, classic).judgments[0].judgment).toBe('300');
  });
});

// --- folders ------------------------------------------------------------------------------------

const notFound = (name: string) => Object.assign(new Error(name), { name: 'NotFoundError' });

class FakeDir implements DirHandle {
  readonly kind = 'directory' as const;
  readonly children = new Map<string, FakeDir | File>();
  constructor(readonly name: string) {}

  dir(name: string): FakeDir {
    let d = this.children.get(name);
    if (!(d instanceof FakeDir)) this.children.set(name, (d = new FakeDir(name)));
    return d;
  }

  put(name: string, bytes: Uint8Array | string): void {
    this.children.set(name, new File([bytes as BlobPart], name));
  }

  private handle(name: string, c: FakeDir | File): DirHandle | FileHandle {
    return c instanceof FakeDir ? c : { kind: 'file', name, getFile: async () => c };
  }

  async *entries(): AsyncIterableIterator<[string, DirHandle | FileHandle]> {
    for (const [n, c] of [...this.children]) yield [n, this.handle(n, c)];
  }

  async *keys(): AsyncIterableIterator<string> {
    for (const n of [...this.children.keys()]) yield n;
  }

  async getDirectoryHandle(name: string): Promise<DirHandle> {
    const c = this.children.get(name);
    if (c instanceof FakeDir) return c;
    throw notFound(name);
  }

  async getFileHandle(name: string): Promise<FileHandle> {
    const c = this.children.get(name);
    if (c instanceof File) return this.handle(name, c) as FileHandle;
    throw notFound(name);
  }
}

/** Stores `bytes` under files/<h>/<hh>/<sha256>; returns the hash. */
function store(files: FakeDir, bytes: Uint8Array): string {
  const hash = sha256(bytes);
  files.dir(hash[0]).dir(hash.slice(0, 2)).put(hash, bytes);
  return hash;
}

function lazerFolder(): { root: FakeDir; files: FakeDir } {
  const root = new FakeDir('osu');
  root.put('client.realm', new Uint8Array([0x54, 0x2d, 0x44, 0x42]));
  root.put('framework.ini', '');
  const files = root.dir('files');
  store(files, fixture('fixture_map.osu'));
  store(files, lazerReplay('LazerPlayer'));
  store(files, fixture('replay_taiko.osr')); // other modes are indexed but not listed
  store(files, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])); // a skin texture
  return { root, files };
}

describe('lazer folder detection', () => {
  it('tells stable, the lazer data folder and lazer\'s files folder apart', async () => {
    const stable = new FakeDir('osu!');
    stable.put('osu!.db', new Uint8Array(4));
    stable.dir('Songs');
    expect(await detectClient(stable)).toEqual({ client: 'stable' });

    const { root, files } = lazerFolder();
    expect(await detectClient(root)).toEqual({ client: 'lazer', files });
    expect(await detectClient(files)).toEqual({ client: 'lazer', files });
  });

  it('explains a moved data folder and rejects unrelated folders', async () => {
    const moved = new FakeDir('osu');
    moved.put('storage.ini', 'FullPath = D:\\osu-lazer\r\n');
    moved.put('framework.ini', '');
    const r = await detectClient(moved);
    expect(r.client).toBeNull();
    expect((r as { error: string }).error).toContain('D:\\osu-lazer');
    expect(parseStorageFullPath('a=1\nFullPath=/mnt/osu')).toBe('/mnt/osu');

    const random = new FakeDir('Downloads');
    random.put('notes.txt', 'hi');
    expect((await detectClient(random)).client).toBeNull();
  });

  it('recognises store paths from a folder upload and sniffs file kinds', async () => {
    const h = 'ab'.padEnd(64, '0');
    expect(lazerHashFromPath(`osu/files/a/ab/${h}`)).toBe(h);
    expect(lazerHashFromPath(`files/a/ac/${h}`)).toBeNull();
    expect(lazerHashFromPath(`osu/files/a/ab/${h}.png`)).toBeNull();
    const snap = lazerSnapshotFiles(new Map([[h, new File(['x'], h)]]));
    expect(await snap.list('a/ab')).toEqual([h]);
    expect(await snap.list('b/bb')).toBeNull();

    expect(looksLikeOsr(lazerReplay())).toBe(true);
    expect(sniffKind(fixture('fixture_map.osu').slice(0, 64))).toBe('beatmap');
    expect(sniffKind(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe('other');
  });
});

describe('binding osu!lazer', () => {
  const engine = createDirectEngine();
  let ctx: ImportContext;

  beforeEach(() => {
    resetState();
    vi.useFakeTimers();
    ctx = { engine, library: new Library() };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('indexes the file store, previews replays by beatmap and picks up new plays', async () => {
    const { root, files } = lazerFolder();
    const watcher = new Watcher(ctx);
    const preview = new Preview(ctx, watcher, () => {});
    const bound: string[] = [];
    expect(await watcher.bind(root, (c) => bound.push(c))).toBe('lazer');
    expect(bound).toEqual(['lazer']);

    expect(state.watcher).toMatchObject({ status: 'bound', client: 'lazer', mode: 'handle', detection: 'polling', localReplays: 1 });
    expect(state.watcher.lazerScan).toMatchObject({ phase: 'done', done: 256, files: 4, replays: 1, beatmaps: 1 });
    expect(state.browser.recent.map((r) => r.md5)).toEqual([FIXTURE_MD5]);
    expect(ctx.library.size).toBe(1);

    await preview.open(FIXTURE_MD5);
    expect(state.preview).toMatchObject({ key: FIXTURE_MD5, loading: false, total: 1, loaded: 1, error: null });
    const rep = getActiveGroup()!.replays[0];
    expect(rep).toMatchObject({ playerName: 'LazerPlayer', client: 'lazer' });
    expect(rep.modProfile.rules.client).toBe('lazer');
    expect(rep.lazer?.clientVersion).toBe('2025.101.0');

    // A new play on the open map joins it; a deleted file disappears from the index.
    store(files, lazerReplay('Second'));
    expect(await watcher.poll()).toBe(true);
    await watcher.flush();
    expect(getActiveGroup()!.replays.map((r) => r.playerName).sort()).toEqual(['LazerPlayer', 'Second']);
    expect(state.watcher.localReplays).toBe(2);
  });

  it('a folder upload of the data folder becomes a one-off lazer snapshot', async () => {
    const { files } = lazerFolder();
    const uploads: File[] = [];
    const walk = async (d: FakeDir, path: string) => {
      for (const [n, c] of d.children) {
        if (c instanceof FakeDir) await walk(c, `${path}/${n}`);
        else uploads.push(Object.assign(new File([c], n), { webkitRelativePath: `${path}/${n}` }));
      }
    };
    await walk(files, 'osu/files');
    uploads.push(Object.assign(new File(['x'], 'client.realm'), { webkitRelativePath: 'osu/client.realm' }));

    const watcher = new Watcher(ctx);
    await watcher.bindFiles(uploads);
    expect(state.watcher).toMatchObject({ status: 'bound', client: 'lazer', mode: 'files', rootName: 'osu', localReplays: 1 });
    expect(state.watcher.lazerScan?.phase).toBe('done');
    expect(state.browser.recent.map((r) => r.md5)).toEqual([FIXTURE_MD5]);
    expect(await watcher.poll()).toBe(false);
  });

  it('an unrelated folder is refused with a reason', async () => {
    const watcher = new Watcher(ctx);
    const dir = new FakeDir('Pictures');
    dir.put('a.png', new Uint8Array([0x89, 0x50]));
    expect(await watcher.bind(dir)).toBeNull();
    expect(state.watcher).toMatchObject({ status: 'error', client: null });
    expect(state.watcher.error).toContain('Pictures');
  });
});
