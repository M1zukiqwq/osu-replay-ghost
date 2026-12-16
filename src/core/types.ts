export type DataSource = 'demo' | 'file' | 'library';

/** Which osu! client wrote a replay / owns a bound folder. */
export type GameClient = 'stable' | 'lazer';

/** One mod as stored in a lazer score (APIMod): acronym plus its non-default settings. */
export interface LazerMod { acronym: string; settings: Record<string, unknown> }

/** The JSON blob lazer appends to its .osr files (LegacyReplaySoloScoreInfo), keys normalised to snake_case. */
export interface LazerScoreInfo {
  onlineId: number | null;
  mods: LazerMod[];
  /** HitResult (snake_case, e.g. great, large_tick_hit) → count. */
  statistics: Record<string, number>;
  maximumStatistics: Record<string, number>;
  clientVersion: string;
  /** lazer ScoreRank name (XH, X, SH, S, A, B, C, D, F); null when absent. */
  rank: string | null;
  userId: number | null;
  totalScoreWithoutMods: number | null;
  pauses: number[];
}

/** Judgement rules to simulate. */
export interface JudgeRules {
  client: GameClient;
  /** lazer without CL: slider heads are judged by timing like circles and give the slider its result. */
  sliderHeadAccuracy: boolean;
  /** stable / CL: an object stays locked until the previous one is judged. lazer: only until the previous one's start time. */
  classicNoteLock: boolean;
}

/** Everything the analysis needs to know about a replay's mods (both clients). */
export interface ModProfile {
  /** Legacy bitmask as written in the .osr header. */
  mask: number;
  /** Playback rate (DT/NC 1.5, HT/DC 0.75, or a lazer custom speed). */
  rate: number;
  /** Playfield reflections to undo on the cursor (HR: y; lazer Mirror: x, y or both). */
  flipX: boolean;
  flipY: boolean;
  /** lazer Difficulty Adjust overrides of the map's base values. */
  difficulty: { cs?: number; ar?: number; od?: number; hp?: number };
  rules: JudgeRules;
  /** Mods whose effect the simulation does not reproduce (positions / timing / input altered). */
  unsupported: string[];
}

/** Beatmap metadata shown in the browser; from osu!.db, or derived from a parsed .osu (nulls when unknown). */
export interface BeatmapInfo {
  md5: string;
  beatmapId: number | null;
  beatmapSetId: number | null;
  artist: string;
  artistUnicode: string;
  title: string;
  titleUnicode: string;
  creator: string;
  version: string;
  source: string;
  tags: string;
  mode: number;
  /** osu!.db ranked status byte (4 ranked, 5 approved, 6 qualified, 7 loved, …). */
  rankedStatus: number | null;
  cs: number | null;
  ar: number | null;
  od: number | null;
  hp: number | null;
  /** NoMod osu!standard star rating as cached by osu!. */
  stars: number | null;
  totalTimeMs: number | null;
  objectCount: number | null;
  lastPlayedAt: number | null;
}

export interface Vec2 { x: number; y: number }

export interface TimingPoint { time: number; beatLength: number; uninherited: boolean }

export type CurveType = 'L' | 'P' | 'B' | 'C';

export interface SliderData {
  curveType: CurveType;
  /** Absolute control points, including the head position as the first point. */
  controlPoints: Vec2[];
  slides: number;
  length: number;
  spanDuration: number;
  /** Sampled path, already truncated/extended to `length`. */
  path: Vec2[];
  /** Cumulative distance for each point in `path`. */
  cumulative: number[];
  endX: number;
  endY: number;
  /** Distance between slider ticks along the path (osu! px); Infinity when the map generates no ticks. */
  tickDistance: number;
}

export type HitObjectType = 'circle' | 'slider' | 'spinner';

export interface HitObject {
  index: number;
  type: HitObjectType;
  x: number;
  y: number;
  time: number;
  endTime: number;
  newCombo: boolean;
  comboSkip: number;
  comboNumber: number;
  comboColorIdx: number;
  slider?: SliderData;
}

export interface Beatmap {
  md5: string;
  fileName: string;
  beatmapId: number | null;
  beatmapSetId: number | null;
  title: string;
  titleUnicode: string;
  artist: string;
  artistUnicode: string;
  creator: string;
  version: string;
  mode: number;
  hp: number;
  cs: number;
  od: number;
  ar: number;
  sliderMultiplier: number;
  sliderTickRate: number;
  stackLeniency: number;
  bpm: number | null;
  timingPoints: TimingPoint[];
  hitObjects: HitObject[];
  durationMs: number;
  source: DataSource;
  /** Last modification time (ms) when known (from osu!.db), used to tell versions apart. */
  modifiedAt: number | null;
}

/** A frame as stored in the .osr stream: w = delta ms, z = key bits. */
export interface RawFrame { w: number; x: number; y: number; z: number }

export interface Frame { time: number; x: number; y: number; keys: number; k1: boolean; k2: boolean; velocity: number }

export type KeyName = 'K1' | 'K2';

export interface KeyPress {
  key: KeyName;
  time: number;
  endTime: number | null;
  holdMs: number | null;
  x: number;
  y: number;
  frameIndex: number;
  tapInterval: number | null;
}

export type JudgmentKind = '300' | '100' | '50' | 'MISS' | 'SKIP';

export type SliderCheckKind = 'tick' | 'repeat' | 'tail';

/** released = no key held; outside = cursor beyond the follow circle; lost = within it but not picked up again. */
export type SliderDropCause = 'released' | 'outside' | 'lost' | 'noCursor';

/** One follow check on a slider body (tick, repeat or stable's tail check 36 ms before the end). */
export interface SliderCheck {
  kind: SliderCheckKind;
  /** 1-based number among checks of the same kind on this slider. */
  ordinal: number;
  time: number;
  /** Slider ball position at `time`. */
  x: number;
  y: number;
  /** Cursor position at `time`. */
  cursorX: number;
  cursorY: number;
  hit: boolean;
  /** Null when hit. */
  cause: SliderDropCause | null;
  /** Why the check was dropped; '' when hit. */
  reason: string;
}

export interface SliderBreak { time: number; x: number; y: number; reason: string }

export interface SliderJudgment {
  headHit: boolean;
  checks: SliderCheck[];
  /** Head + checks that were hit, out of `totalParts`. */
  hitParts: number;
  totalParts: number;
  /** First combo break on this slider (missed head, tick or repeat); a missed tail does not break combo. */
  break: SliderBreak | null;
}

export interface Judgment {
  noteIndex: number;
  noteTime: number;
  noteX: number;
  noteY: number;
  objectType: HitObjectType;
  judgment: JudgmentKind;
  pressed: boolean;
  /** A press inside the time window but outside the circle. */
  outsidePress?: boolean;
  hitTime: number | null;
  hitX: number;
  hitY: number;
  timeError: number | null;
  radialOffset: number;
  longitudinalOffset: number | null;
  lateralOffset: number | null;
  isOveraim: boolean;
  isUnderaim: boolean;
  keyUsed: KeyName | null;
  missReason: string;
  /** Slider body result; null for circles and spinners. */
  slider: SliderJudgment | null;
}

export interface EffectiveDifficulty {
  cs: number;
  od: number;
  ar: number;
  hp: number;
  radius: number;
  hw300: number;
  hw100: number;
  hw50: number;
  earlyMissWindow: number;
  preempt: number;
}

export interface ReplayHeader {
  count300: number;
  count100: number;
  count50: number;
  countGeki: number;
  countKatu: number;
  countMiss: number;
  totalScore: number;
  maxCombo: number;
  perfect: boolean;
  /** null when there are no judgements recorded in the header. */
  accuracy: number | null;
}

export interface SimulatedCounts { c300: number; c100: number; c50: number; cMiss: number; sliderBreaks: number }

export interface ReplayAnalysis {
  rules: JudgeRules;
  effective: EffectiveDifficulty;
  keyPresses: KeyPress[];
  judgments: Judgment[];
  simulated: SimulatedCounts;
}

export interface Replay {
  id: string;
  /** File identity within the current directory binding. Manual imports have no local key. */
  localKey?: string;
  /** Only for checking an already loaded file on browsers without change events. */
  localStamp?: { size: number; lastModified: number };
  source: 'demo' | 'file';
  /** Client that wrote the replay (lazer: game version ≥ 30000000). */
  client: GameClient;
  fileName: string;
  beatmapMd5: string;
  replayMd5: string;
  playerName: string;
  mode: number;
  gameVersion: number;
  mods: number;
  modNames: string[];
  modProfile: ModProfile;
  /** lazer score details (mods with settings, full statistics, rank); null for stable replays. */
  lazer: LazerScoreInfo | null;
  playedAt: number | null;
  header: ReplayHeader;
  /** Frames in beatmap coordinates (HR already flipped back). null = trajectory unavailable. */
  frames: Frame[] | null;
  decodeError: string | null;
  colorIdx: number;
  analysis: ReplayAnalysis | null;
  /** Order of arrival; used as a tie-breaker when sorting. */
  importSeq: number;
}

export type ScopeType = 'full' | 'slice' | 'custom';

export interface Scope { type: ScopeType; startMs: number; endMs: number; sliceIndex?: number }
