import type { Beatmap, BeatmapInfo, GameClient, Replay, Scope } from '../core/types';
import type { AnalyzedReplay } from '../core/analysis/metrics';

export const REPLAY_COLORS = ['#60a5fa', '#a78bfa', '#fbbf24', '#34d399', '#fb923c', '#bef264', '#e879f9'] as const;
export const COMBO_COLORS = ['#38bdf8', '#f472b6', '#34d399', '#fbbf24'] as const;
export const DEFAULT_SLICE_MS = 2000;
export const DEFAULT_SPEED = 0.25;

export interface Group {
  key: string;
  beatmap: Beatmap;
  replays: Replay[];
  nextColorIdx: number;
  /** Opened from the beatmap browser only; dropped again once several newer maps have been opened. */
  transient: boolean;
}

export type DetailTab = 'aim' | 'tap' | 'trend';

export type ImportStatus = 'ok' | 'duplicate' | 'nonStd' | 'pending' | 'failed' | 'ignored' | 'library';

export interface ImportItem { fileName: string; status: ImportStatus; detail: string }

export interface ImportReport { at: number; origin: string; items: ImportItem[] }

export type WatcherStatus = 'unbound' | 'scanning' | 'bound' | 'error';

export interface WatcherState {
  status: WatcherStatus;
  rootName: string | null;
  /** 'handle' = File System Access API (kept up to date), 'files' = one-off webkitdirectory snapshot. */
  mode: 'handle' | 'files' | null;
  /** How Data/r and Replays/ changes are noticed in handle mode: FileSystemObserver events or polling. */
  detection: 'events' | 'polling' | null;
  lastScanAt: number | null;
  error: string | null;
  dbEntries: number | null;
  songsAvailable: boolean;
  songsNeedsAuth: string | null;
  songsScan: { done: number; total: number } | null;
  /** Replays listed in Data/r (names only, nothing is opened); for lazer, osu!standard replays found in files/. */
  localReplays: number;
  restorable: string | null;
  /** Which client's folder is bound; null while nothing is bound. */
  client: GameClient | null;
  /** lazer only: progress of indexing the content-addressed file store. */
  lazerScan: LazerScanState | null;
}

export interface LazerScanState {
  phase: 'listing' | 'indexing' | 'done';
  /** Leaf folders processed (out of 256). */
  done: number;
  total: number;
  /** Files sniffed so far / found in the store. */
  files: number;
  /** Files served from the IndexedDB cache instead of being read again. */
  cached: number;
  replays: number;
  beatmaps: number;
  startedAt: number;
  finishedAt: number | null;
}

export type BrowserTab = 'recent' | 'search' | 'loaded';

export interface RecentMap {
  md5: string;
  lastPlayedAt: number | null;
  /** Data/r replays of this map. */
  count: number;
  /** Played since the folder was bound and not opened yet. */
  isNew: boolean;
  info: BeatmapInfo | null;
}

/** Beatmap browser: what to look at. Independent of which replays are loaded. */
export interface BrowserState {
  tab: BrowserTab;
  query: string;
  recent: RecentMap[];
  /** Distinct beatmaps with Data/r replays. */
  recentTotal: number;
  results: BeatmapInfo[];
  resultTotal: number;
}

/** Replay preview: local replays of the map picked in the browser, read on demand. */
export interface PreviewState {
  key: string | null;
  loading: boolean;
  /** Local replay files of `key` (Data/r + Replays/); null when no osu! folder is bound. */
  total: number | null;
  loaded: number;
  failed: number;
  error: string | null;
}

export interface AppState {
  groups: Group[];
  pending: Replay[];
  activeKey: string | null;
  selectedIds: Set<string>;
  primaryId: string | null;
  sliceDurationMs: number;
  scope: Scope;
  /** Parent scopes of a detail-bar drill-down, innermost last; reset whenever the scope is set another way. */
  scopeHistory: Scope[];
  currentTimeMs: number;
  isPlaying: boolean;
  playbackSpeed: number;
  showGhostTrails: boolean;
  showKeyMarkers: boolean;
  showAimVectors: boolean;
  loop: boolean;
  audioEnabled: boolean;
  activeTab: DetailTab;
  isRangeSelectMode: boolean;
  watcher: WatcherState;
  browser: BrowserState;
  preview: PreviewState;
  importLog: ImportReport[];
}

function initialState(): AppState {
  return {
    groups: [],
    pending: [],
    activeKey: null,
    selectedIds: new Set(),
    primaryId: null,
    sliceDurationMs: DEFAULT_SLICE_MS,
    scope: { type: 'full', startMs: 0, endMs: 10000 },
    scopeHistory: [],
    currentTimeMs: 0,
    isPlaying: false,
    playbackSpeed: DEFAULT_SPEED,
    showGhostTrails: true,
    showKeyMarkers: true,
    showAimVectors: true,
    loop: true,
    audioEnabled: true,
    activeTab: 'aim',
    isRangeSelectMode: false,
    watcher: {
      status: 'unbound', rootName: null, mode: null, detection: null, lastScanAt: null, error: null, dbEntries: null,
      songsAvailable: false, songsNeedsAuth: null, songsScan: null, localReplays: 0, restorable: null,
      client: null, lazerScan: null,
    },
    browser: { tab: 'loaded', query: '', recent: [], recentTotal: 0, results: [], resultTotal: 0 },
    preview: { key: null, loading: false, total: null, loaded: 0, failed: 0, error: null },
    importLog: [],
  };
}

export const state: AppState = initialState();

/** Restores the initial state in place (used by tests). */
export function resetState(): void {
  Object.assign(state, initialState());
}

export type Topic = 'groups' | 'selection' | 'scope' | 'time' | 'view' | 'tab' | 'playback' | 'watcher' | 'browser' | 'preview' | 'importLog';

type Listener = (topics: Set<Topic>) => void;
const listeners: Listener[] = [];
let queued: Set<Topic> | null = null;

export function subscribe(fn: Listener): void {
  listeners.push(fn);
}

/** Batches notifications in a microtask so a single action burst triggers one render. */
export function notify(...topics: Topic[]): void {
  if (!queued) {
    queued = new Set();
    queueMicrotask(() => {
      const t = queued!;
      queued = null;
      for (const l of listeners) l(t);
    });
  }
  for (const t of topics) queued.add(t);
}

export const isAnalyzable = (r: Replay): r is Replay & AnalyzedReplay => r.frames !== null && r.analysis !== null;

export function getActiveGroup(): Group | null {
  return state.groups.find((g) => g.key === state.activeKey) ?? null;
}

export function getSelectedReplays(): (Replay & AnalyzedReplay)[] {
  const g = getActiveGroup();
  if (!g) return [];
  return g.replays.filter((r) => state.selectedIds.has(r.id) && isAnalyzable(r)) as (Replay & AnalyzedReplay)[];
}

export function getPrimaryReplay(): (Replay & AnalyzedReplay) | null {
  return getSelectedReplays().find((r) => r.id === state.primaryId) ?? null;
}

export function getDurationMs(): number {
  return getActiveGroup()?.beatmap.durationMs ?? 10000;
}

export function replayColor(r: Pick<Replay, 'colorIdx'>): string {
  if (r.colorIdx < REPLAY_COLORS.length) return REPLAY_COLORS[r.colorIdx];
  // A golden-angle hue step keeps neighboring traces distinct. Use hex for Chart.js alpha suffixes.
  const hue = (r.colorIdx * 137.508) % 360;
  const channel = (offset: number) => {
    const k = (offset + hue / 30) % 12;
    return Math.round(169 - 73 * Math.max(-1, Math.min(k - 3, 9 - k, 1))).toString(16).padStart(2, '0');
  };
  return '#' + channel(0) + channel(8) + channel(4);
}

export function replayLabel(r: Replay): string {
  const name = r.source === 'demo'
    ? r.playerName.replace(/^LocalPlayer \((.*)\)$/, '$1').replace(/ #\d+/, '')
    : r.playerName;
  return `#${r.colorIdx + 1} ${name || '无名'}`;
}

export function findReplay(id: string): Replay | null {
  for (const g of state.groups) for (const r of g.replays) if (r.id === id) return r;
  return null;
}

export function hasRealData(): boolean {
  return state.groups.some((g) => g.beatmap.source !== 'demo' || g.replays.some((r) => r.source !== 'demo'));
}
