import type { LazerMod, LazerScoreInfo, ModProfile } from '../types';
import { MOD, rateFromMask } from './mods';

/** lazer writes .osr files with TotalScoreVersion ≥ 30000000 (LegacyScoreEncoder.FIRST_LAZER_VERSION). */
export const FIRST_LAZER_VERSION = 30000000;
/** From this version on the file ends with an LZMA-compressed JSON blob (LegacyReplaySoloScoreInfo). */
export const LAZER_SCORE_INFO_VERSION = 30000001;
/** LegacyScoreEncoder.LATEST_VERSION at the time of writing. */
export const LAZER_LATEST_VERSION = 30000019;

export const isLazerVersion = (gameVersion: number) => gameVersion >= FIRST_LAZER_VERSION;

/** "LargeTickHit" / "large_tick_hit" / "largeTickHit" → "large_tick_hit". */
export function snakeCase(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase();
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function counts(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = num(v);
    if (n !== null && n > 0) out[snakeCase(k)] = (out[snakeCase(k)] ?? 0) + n;
  }
  return out;
}

function mods(raw: unknown): LazerMod[] {
  if (!Array.isArray(raw)) return [];
  const out: LazerMod[] = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    const acronym = (m as { acronym?: unknown }).acronym;
    if (typeof acronym !== 'string' || !acronym) continue;
    const settings = (m as { settings?: unknown }).settings;
    const normalised: Record<string, unknown> = {};
    if (settings && typeof settings === 'object') {
      for (const [k, v] of Object.entries(settings as Record<string, unknown>)) normalised[snakeCase(k)] = v;
    }
    out.push({ acronym: acronym.toUpperCase(), settings: normalised });
  }
  return out;
}

/** Normalises the decoded JSON; unknown or malformed fields fall back to empty values. */
export function parseLazerScoreInfo(json: unknown): LazerScoreInfo {
  const o = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const onlineId = num(o.online_id);
  const userId = num(o.user_id);
  return {
    onlineId: onlineId !== null && onlineId > 0 ? onlineId : null,
    mods: mods(o.mods),
    statistics: counts(o.statistics),
    maximumStatistics: counts(o.maximum_statistics),
    clientVersion: typeof o.client_version === 'string' ? o.client_version : '',
    rank: typeof o.rank === 'string' && o.rank ? o.rank : null,
    userId: userId !== null && userId > 0 ? userId : null,
    totalScoreWithoutMods: num(o.total_score_without_mods),
    pauses: Array.isArray(o.pauses) ? o.pauses.filter((p): p is number => num(p) !== null) : [],
  };
}

/** Inverse of parseLazerScoreInfo, in the shape lazer writes (used for tests and samples). */
export function lazerScoreInfoJson(info: LazerScoreInfo): string {
  return JSON.stringify({
    online_id: info.onlineId ?? -1,
    mods: info.mods.map((m) => (Object.keys(m.settings).length ? { acronym: m.acronym, settings: m.settings } : { acronym: m.acronym })),
    statistics: info.statistics,
    maximum_statistics: info.maximumStatistics,
    client_version: info.clientVersion,
    rank: info.rank,
    user_id: info.userId ?? -1,
    total_score_without_mods: info.totalScoreWithoutMods,
    pauses: info.pauses,
  });
}

/** Base score of each accuracy-affecting HitResult (lazer Judgement.ToNumericResult). Misses score 0. */
const BASE_SCORE: Record<string, number> = {
  miss: 0, meh: 50, ok: 100, good: 200, great: 300, perfect: 315,
  small_tick_miss: 0, small_tick_hit: 10, large_tick_miss: 0, large_tick_hit: 30, slider_tail_hit: 150,
};

/**
 * lazer's accuracy: base score of every accuracy-affecting result over the base score of the maximum results.
 * Unlike the legacy 300/100/50 formula this includes slider ticks, repeats and tails. Null without maximum statistics.
 */
export function lazerAccuracy(info: Pick<LazerScoreInfo, 'statistics' | 'maximumStatistics'>): number | null {
  let max = 0;
  for (const [k, n] of Object.entries(info.maximumStatistics)) max += (BASE_SCORE[k] ?? 0) * n;
  if (max <= 0) return null;
  let got = 0;
  for (const [k, n] of Object.entries(info.statistics)) got += (BASE_SCORE[k] ?? 0) * n;
  return Math.min(100, (got / max) * 100);
}

/** lazer ScoreRank → what the results screen shows; `silver` for the Hidden / Flashlight variants. */
export function rankLabel(rank: string | null): { text: string; silver: boolean } | null {
  if (!rank) return null;
  const r = rank.toUpperCase();
  if (r === 'XH') return { text: 'SS', silver: true };
  if (r === 'X') return { text: 'SS', silver: false };
  if (r === 'SH') return { text: 'S', silver: true };
  return { text: r, silver: false };
}

/** Mods that move objects, change timing over time, or filter input: the replay can't be judged faithfully. */
const UNSUPPORTED_MODS: Record<string, string> = {
  RD: 'Random 打乱了物件位置',
  TP: 'Target Practice 替换了物件',
  WG: 'Wiggle 会移动物件',
  MG: 'Magnetised 会把物件吸向光标',
  RP: 'Repel 会把物件推离光标',
  WU: 'Wind Up 的速度随时间变化',
  WD: 'Wind Down 的速度随时间变化',
  AS: 'Adaptive Speed 的速度随表现变化',
  ST: 'Strict Tracking 改变了滑条判定',
  RX: 'Relax 自动按键',
  AP: 'Autopilot 自动移动光标',
  AT: 'Autoplay',
  CN: 'Cinema',
};

export function unsupportedReason(acronym: string): string | null {
  return UNSUPPORTED_MODS[acronym] ?? null;
}

const setting = (m: LazerMod | undefined, key: string): unknown => m?.settings[key];
const numSetting = (m: LazerMod | undefined, key: string): number | undefined => {
  const v = setting(m, key);
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
};
const boolSetting = (m: LazerMod | undefined, key: string, fallback: boolean): boolean => {
  const v = setting(m, key);
  return typeof v === 'boolean' ? v : fallback;
};

/** OsuModMirror.MirrorType: Horizontal = 0 (default), Vertical = 1, Both = 2; enum names accepted too. */
function mirrorAxes(m: LazerMod): { x: boolean; y: boolean } {
  const v = setting(m, 'reflection');
  const key = typeof v === 'string' ? v.toLowerCase() : v;
  if (key === 1 || key === 'vertical') return { x: false, y: true };
  if (key === 2 || key === 'both') return { x: true, y: true };
  return { x: true, y: false };
}

const fmtRate = (r: number) => `${Number(r.toFixed(2))}x`;

/** Display names: acronyms, plus the speed when it differs from the mod's default (e.g. DT(1.2x)). */
export function lazerModNames(list: LazerMod[]): string[] {
  return list.map((m) => {
    const speed = numSetting(m, 'speed_change');
    const def = m.acronym === 'DT' || m.acronym === 'NC' ? 1.5 : m.acronym === 'HT' || m.acronym === 'DC' ? 0.75 : null;
    return def !== null && speed !== undefined && Math.abs(speed - def) > 1e-6 ? `${m.acronym}(${fmtRate(speed)})` : m.acronym;
  });
}

/** Human-readable description of one mod's settings (tooltips). */
export function describeLazerMod(m: LazerMod): string {
  const parts = Object.entries(m.settings).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  return parts.length ? `${m.acronym}（${parts.join('，')}）` : m.acronym;
}

/**
 * Mod profile of a lazer replay. The JSON mod list is authoritative (it carries custom speeds, Difficulty Adjust,
 * Mirror and Classic settings); without it the legacy bitmask is used with lazer's own judgement rules.
 */
export function lazerModProfile(mask: number, info: LazerScoreInfo | null): ModProfile {
  const list = info?.mods ?? [];
  const find = (a: string) => list.find((m) => m.acronym === a);
  const has = (a: string) => list.length ? !!find(a) : false;

  const hr = list.length ? has('HR') : (mask & MOD.HR) !== 0;
  const ez = list.length ? has('EZ') : (mask & MOD.EZ) !== 0;
  let outMask = mask & ~(MOD.HR | MOD.EZ);
  if (hr) outMask |= MOD.HR;
  if (ez) outMask |= MOD.EZ;

  let rate = rateFromMask(mask);
  const fast = find('DT') ?? find('NC');
  const slow = find('HT') ?? find('DC');
  if (fast) rate = numSetting(fast, 'speed_change') ?? 1.5;
  else if (slow) rate = numSetting(slow, 'speed_change') ?? 0.75;
  else if (list.length) rate = 1;

  let flipX = false;
  let flipY = hr;
  const mirror = find('MR');
  if (mirror) {
    const axes = mirrorAxes(mirror);
    flipX = axes.x;
    flipY = axes.y !== hr;
  }

  const da = find('DA');
  const difficulty: ModProfile['difficulty'] = {};
  if (da) {
    const cs = numSetting(da, 'circle_size');
    const ar = numSetting(da, 'approach_rate');
    const od = numSetting(da, 'overall_difficulty');
    const hp = numSetting(da, 'drain_rate');
    if (cs !== undefined) difficulty.cs = cs;
    if (ar !== undefined) difficulty.ar = ar;
    if (od !== undefined) difficulty.od = od;
    if (hp !== undefined) difficulty.hp = hp;
  }

  const cl = find('CL');
  const classicSliders = !!cl && boolSetting(cl, 'no_slider_head_accuracy', true);
  const classicLock = !!cl && boolSetting(cl, 'classic_note_lock', true);

  const unsupported = list.map((m) => m.acronym).filter((a) => UNSUPPORTED_MODS[a]);
  if (!list.length && mask & MOD.RX) unsupported.push('RX');
  if (!list.length && mask & MOD.AP) unsupported.push('AP');

  return {
    mask: outMask,
    rate,
    flipX,
    flipY,
    difficulty,
    rules: { client: 'lazer', sliderHeadAccuracy: !classicSliders, classicNoteLock: classicLock },
    unsupported,
  };
}
