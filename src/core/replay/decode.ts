import { decodeOsrFrames, parseOsr, type OsrHeader } from '../formats/osr';
import type { Frame, GameClient, ModProfile, ReplayHeader } from '../types';
import { buildFrames } from './frames';
import { isLazerVersion, lazerAccuracy, lazerModProfile } from './lazer';
import { profileFromMask } from './mods';

export interface DecodedReplay {
  header: OsrHeader;
  client: GameClient;
  profile: ModProfile;
  frames: Frame[] | null;
  decodeError: string | null;
}

export function clientOf(h: Pick<OsrHeader, 'gameVersion'>): GameClient {
  return isLazerVersion(h.gameVersion) ? 'lazer' : 'stable';
}

/** Mods, playfield flips and judgement rules of a replay; lazer replays read them from the score JSON. */
export function modProfileOf(h: OsrHeader): ModProfile {
  return clientOf(h) === 'lazer' ? lazerModProfile(h.mods, h.lazer ?? null) : profileFromMask(h.mods);
}

/** Header problems throw (the file is unusable); frame problems are reported via decodeError. */
export function decodeReplayFile(bytes: Uint8Array): DecodedReplay {
  const { header, compressed } = parseOsr(bytes);
  const client = clientOf(header);
  const profile = modProfileOf(header);
  if (header.mode !== 0) return { header, client, profile, frames: null, decodeError: null };
  try {
    const frames = buildFrames(decodeOsrFrames(compressed), profile);
    if (frames.length === 0) return { header, client, profile, frames: null, decodeError: '没有有效的光标帧' };
    return { header, client, profile, frames, decodeError: null };
  } catch (e) {
    return { header, client, profile, frames: null, decodeError: `轨迹解析失败：${(e as Error).message}` };
  }
}

export function headerAccuracy(c300: number, c100: number, c50: number, cMiss: number): number | null {
  const total = c300 + c100 + c50 + cMiss;
  return total > 0 ? ((300 * c300 + 100 * c100 + 50 * c50) / (300 * total)) * 100 : null;
}

/** lazer scores use lazer's accuracy (ticks and tails included) when the score JSON is present. */
export function toReplayHeader(h: OsrHeader): ReplayHeader {
  const legacy = headerAccuracy(h.count300, h.count100, h.count50, h.countMiss);
  return {
    count300: h.count300,
    count100: h.count100,
    count50: h.count50,
    countGeki: h.countGeki,
    countKatu: h.countKatu,
    countMiss: h.countMiss,
    totalScore: h.totalScore,
    maxCombo: h.maxCombo,
    perfect: h.perfect,
    accuracy: (h.lazer && lazerAccuracy(h.lazer)) ?? legacy,
  };
}
