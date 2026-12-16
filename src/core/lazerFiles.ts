import { looksLikeOsu, readOsuInfo } from './formats/osu';
import { readOsrSummary, type OsrSummary } from './formats/osr';
import type { BeatmapInfo } from './types';

/**
 * osu!lazer keeps every file in a content-addressed store: `files/<h>/<hh>/<sha256>`, with no extensions and
 * the metadata in client.realm (which a browser can't read). Beatmaps and replays are found by sniffing.
 */
export type LazerRecord =
  | { hash: string; kind: 'other' }
  | { hash: string; kind: 'beatmap'; info: BeatmapInfo }
  | { hash: string; kind: 'replay'; replay: OsrSummary };

export const LAZER_HASH_RE = /^[0-9a-f]{64}$/;
/** The 256 second-level folders `0/00` … `f/ff`. */
export const LAZER_BUCKETS: readonly string[] = Array.from({ length: 256 }, (_, i) => {
  const hex = i.toString(16).padStart(2, '0');
  return `${hex[0]}/${hex}`;
});

const SNIFF_BYTES = 64;
const REPLAY_HEAD_BYTES = 64 * 1024;
const isHex = (b: number) => (b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x66) || (b >= 0x41 && b <= 0x46);

/** .osr: mode byte, a plausible game version, then the beatmap MD5 as a 32-char string. */
export function looksLikeOsr(head: Uint8Array): boolean {
  if (head.length < 39 || head[0] > 3) return false;
  const version = new DataView(head.buffer, head.byteOffset, head.byteLength).getInt32(1, true);
  if (version < 20000000 || version >= 40000000) return false;
  if (head[5] !== 0x0b || head[6] !== 32) return false;
  for (let i = 7; i < 39; i++) if (!isHex(head[i])) return false;
  return true;
}

export function sniffKind(head: Uint8Array): LazerRecord['kind'] {
  if (looksLikeOsr(head)) return 'replay';
  if (looksLikeOsu(head)) return 'beatmap';
  return 'other';
}

const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

async function classifyOne(hash: string, file: Blob): Promise<LazerRecord> {
  const kind = sniffKind(await bytesOf(file.slice(0, SNIFF_BYTES)));
  if (kind === 'replay') {
    // The life bar string can be long, so fall back to the whole file when the first 64 KiB is not enough.
    let replay = readOsrSummary(await bytesOf(file.slice(0, REPLAY_HEAD_BYTES)));
    if (!replay && file.size > REPLAY_HEAD_BYTES) replay = readOsrSummary(await bytesOf(file));
    return replay ? { hash, kind, replay } : { hash, kind: 'other' };
  }
  if (kind === 'beatmap') {
    try {
      return { hash, kind, info: readOsuInfo(await bytesOf(file)) };
    } catch {
      return { hash, kind: 'other' };
    }
  }
  return { hash, kind: 'other' };
}

/** Unreadable files are left out so a later pass can retry them. */
export async function classifyLazerFiles(batch: { hash: string; file: Blob }[]): Promise<LazerRecord[]> {
  const out: LazerRecord[] = [];
  for (const { hash, file } of batch) {
    try {
      out.push(await classifyOne(hash, file));
    } catch {
      // permission revoked / file vanished mid-scan
    }
  }
  return out;
}
