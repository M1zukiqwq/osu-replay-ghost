import { jumpToWorstSlice, selectSlice, setSliceDuration, showFullMap } from '../app/actions';
import { getActiveGroup, getSelectedReplays, state } from '../app/state';
import { computeSlices, type SliceStat } from '../core/analysis/slices';
import type { Scope } from '../core/types';
import { $, h, setChildren, setText } from './dom';
import { num, secs, sliceLenLabel } from './format';
import { showToast } from './toast';

const BAR_WIDTH = 36;
let zoom = false;
let measuredWidth = 0;
let lastMap = '';

export function scopeLabel(scope: Scope, sliceMs: number): string {
  const range = `${secs(scope.startMs, 1)} - ${secs(scope.endMs, 1)}`;
  if (scope.type === 'full') return '全图概览';
  if (scope.type === 'slice') return `${sliceLenLabel(sliceMs)} 时间片 #${(scope.sliceIndex ?? 0) + 1} (${range})`;
  return `自定义区间 (${secs(scope.startMs)} - ${secs(scope.endMs)})`;
}

let cacheKey = '';
let cached: SliceStat[] = [];
let bars: HTMLButtonElement[] = [];

/** Slice stats depend only on map, selection and slice length; the scope only changes the highlight. */
export function currentSlices(): SliceStat[] {
  const g = getActiveGroup();
  if (!g) return [];
  const sel = getSelectedReplays();
  const key = `${g.key}|${state.sliceDurationMs}|${sel.map((r) => r.id).join(',')}`;
  if (key !== cacheKey) {
    cacheKey = key;
    cached = computeSlices(g.beatmap, sel, state.sliceDurationMs);
    bars = [];
  }
  return cached;
}

function barClass(s: SliceStat): string {
  if (!s.judged) return 'bg-slate-600 hover:bg-slate-500';
  if (s.misses >= 2) return 'bg-rose-500/90 hover:bg-rose-400 border-rose-300';
  if (s.misses === 1) return 'bg-rose-500/70 hover:bg-rose-400 border-rose-400/70';
  if (s.sliderBreaks > 0) return 'bg-orange-500/80 hover:bg-orange-400 border-orange-300/70';
  if (s.c100 + s.c50 > 0) return 'bg-amber-400/80 hover:bg-amber-300 border-amber-300/70';
  return 'bg-emerald-500/75 hover:bg-emerald-400 border-emerald-400/50';
}

function buildBars(slices: SliceStat[]): void {
  const strip = $('timeSliceStrip');
  const maxNotes = Math.max(1, ...slices.map((s) => s.noteCount));
  const len = sliceLenLabel(state.sliceDurationMs);
  bars = slices.map((s) => {
    const result = s.judged
      ? `Miss: ${s.misses} | 滑条断连: ${s.sliderBreaks} | 100: ${s.c100} | 50: ${s.c50}`
      : '无判定';
    const btn = h(
      'button',
      {
        type: 'button',
        class: `slice-bar relative w-full rounded-t-md border-t flex flex-col items-center justify-between p-0.5 cursor-pointer overflow-hidden ${barClass(s)}`,
        style: { height: `${Math.round((s.noteCount / maxNotes) * 100)}%`, 'min-height': s.misses || s.sliderBreaks ? '24px' : '13px' },
        title: `${len} 时间片 #${s.index + 1} (${secs(s.startMs, 1)} - ${secs(s.endMs, 1)})\n物件: ${s.noteCount} | ${result}\nK1: ${s.k1} / K2: ${s.k2} | 平均偏差: ${num(s.meanDeviation, 1, 'px')}`,
        attrs: { 'aria-label': `${secs(s.startMs, 1)} 至 ${secs(s.endMs, 1)}，${s.judged ? s.misses + ' Miss，' + s.sliderBreaks + ' 断连' : '无判定'}` },
        on: { click: () => selectSlice(s.index) },
      },
      h('span', { class: 'text-[10px] font-mono font-extrabold text-white drop-shadow leading-none' },
        s.misses > 0 ? `${s.misses}M` : s.sliderBreaks > 0 ? `${s.sliderBreaks}断` : ''),
      h('span', { class: 'text-[9px] font-mono text-slate-950 font-bold leading-none' }, `#${s.index + 1}`),
    );
    return btn;
  });
  setChildren(strip, ...bars);
  layoutSlices();
}

function layoutSlices(): void {
  const n = bars.length;
  const scroll = $('sliceScroll');
  const width = measuredWidth || scroll.clientWidth - 8;
  const dense = n * BAR_WIDTH > width;
  const expanded = dense && zoom;
  const button = $('btnSliceZoom');
  button.classList.toggle('hidden', !dense);
  button.textContent = expanded ? '缩回全图' : '放大';
  button.setAttribute('aria-pressed', String(expanded));
  if (!n || width <= 0) return;
  const perBar = expanded ? BAR_WIDTH : width / n;
  const gap = perBar < 4 ? 0 : perBar < 18 ? 1 : 4;
  scroll.classList.toggle('dense', perBar < BAR_WIDTH);
  scroll.classList.toggle('compact', !gap);
  for (const id of ['timeSliceStrip', 'timeSliceAxisLabels']) {
    const track = $(id);
    track.style.gridTemplateColumns = `repeat(${n}, minmax(0, 1fr))`;
    track.style.width = expanded ? `${n * BAR_WIDTH}px` : '100%';
    track.style.columnGap = gap + 'px';
  }
  const step = Math.max(1, Math.ceil(56 / perBar));
  const labels = [];
  for (let i = 0; i < n; i += step) {
    if (i && (n - i) * perBar < 42) break;
    labels.push(h('span', { style: { 'grid-column': String(i + 1) } }, sliceLenLabel(i * state.sliceDurationMs)));
  }
  setChildren($('timeSliceAxisLabels'), ...labels);
  revealActiveSlice();
}

export function renderSlicePanel(): void {
  if (lastMap !== state.activeKey) {
    lastMap = state.activeKey ?? '';
    zoom = false;
  }
  const slices = currentSlices();
  const hasReplay = slices.some(s => s.judged > 0);
  $<HTMLButtonElement>('btnJumpWorstSlice').disabled = !hasReplay;
  if (!slices.length) {
    setChildren($('timeSliceStrip'));
    setChildren($('timeSliceAxisLabels'));
    bars = [];
  } else if (bars.length !== slices.length) buildBars(slices);
  const s = state.scope;
  bars.forEach((b, i) => b.classList.toggle('active-slice', s.type === 'slice' && s.sliceIndex === i));
  setText('sliceTotalCountLabel', String(slices.length));
  setText('currentScopeBadge', `当前分析：${scopeLabel(s, state.sliceDurationMs)}`);
  if (zoom) revealActiveSlice();
  ($('sliceDurationSelect') as HTMLSelectElement).value = String(state.sliceDurationMs);
}

/** Scrolls the active slice bar into view when the strip overflows. */
export function revealActiveSlice(): void {
  const s = state.scope;
  if (s.type !== 'slice' || s.sliceIndex === undefined) return;
  if (!zoom) return;
  const scroll = $('sliceScroll');
  const x = s.sliceIndex * BAR_WIDTH;
  if (x < scroll.scrollLeft || x + BAR_WIDTH > scroll.scrollLeft + scroll.clientWidth) {
    scroll.scrollLeft = x - scroll.clientWidth / 2;
  }
}

export function bindSlicePanel(): void {
  new ResizeObserver(([entry]) => {
    const w = entry.contentRect.width;
    if (w !== measuredWidth) {
      measuredWidth = w;
      layoutSlices();
    }
  }).observe($('sliceScroll'));
  $('btnSliceZoom').addEventListener('click', () => {
    zoom = !zoom;
    layoutSlices();
  });
  $('sliceDurationSelect').addEventListener('change', (e) => {
    setSliceDuration(parseInt((e.target as HTMLSelectElement).value, 10));
  });
  $('btnResetFullMapScope').addEventListener('click', () => showFullMap());
  $('btnJumpWorstSlice').addEventListener('click', () => {
    if (!jumpToWorstSlice()) showToast('未找到失误', '已记录的判定中没有 Miss 或滑条断连', 'cyan');
    requestAnimationFrame(revealActiveSlice);
  });
}
