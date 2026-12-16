import { setTab } from '../app/actions';
import { getActiveGroup, getDurationMs, getPrimaryReplay, getSelectedReplays, replayColor, replayLabel, state, type DetailTab } from '../app/state';
import { MISS_REASON_OTHERS, computeScopeMetrics, histogramLabels, hitErrorHistogram, tapIntervalSeries, type ScopeMetrics } from '../core/analysis/metrics';
import { resampleSpeed, timeGrid } from '../core/analysis/resample';
import { effectiveDifficulty } from '../core/beatmap/difficulty';
import { drawAimRadar } from './aimRadar';
import { updateSpeedChart, updateTapChart } from './charts';
import { $, h, setChildren, setText, type Child } from './dom';
import { DASH, num, secs, signed } from './format';

const TAB_ON = 'detail-tab-btn py-1.5 px-2 rounded-md bg-pink-500 text-white transition';
const TAB_OFF = 'detail-tab-btn py-1.5 px-2 rounded-md text-slate-400 hover:text-white transition';
const strong = (cls: string, text: string) => h('strong', { class: cls }, text);
const shortName = (name: string) => name.slice(0, 18);

function pctText(v: number | null): string {
  return v === null ? DASH : `${Math.round(v)}%`;
}

function renderSummary(m: ScopeMetrics): void {
  const none = !m.recorded;
  const noJudgments = !m.rows.some(row => row.judged);
  setText('statK1Count', none ? DASH : String(m.k1));
  setText('statK2Count', none ? DASH : String(m.k2));
  setText('statK1Pct', num(m.k1Pct, 1, '%'));
  setText('statK2Pct', num(m.k2Pct, 1, '%'));
  $('k1RatioBar').style.width = `${m.k1Pct ?? 0}%`;
  $('k2RatioBar').style.width = `${m.k2Pct ?? 0}%`;
  setText('kpsBadge', `平均 ${num(m.kps, 1)} KPS`);
  setText('statSliceMissCount', noJudgments ? DASH : String(m.missCount));
  setText('statSliceBreakCount', m.sliderBreakCount ? `+${m.sliderBreakCount} 断连` : '');
  const reason = $('statSliceMissReason');
  reason.dataset.issue = String(!!(m.missCount || m.sliderBreakCount));
  // Misses explain first; with none, the first slider break's reason is shown instead.
  if (!m.rows.length) reason.textContent = '暂无回放数据';
  else if (noJudgments) reason.textContent = none ? '超出回放范围' : '无判定';
  else if (!m.missCount && m.sliderBreakReason) reason.textContent = `断连：${m.sliderBreakReason}`;
  else reason.textContent = m.missReason;
  if (m.incomplete && !noJudgments) reason.textContent += ' · 仅统计已记录的物件';
  reason.title = [m.missCount ? `Miss：${m.missReason}` : '', m.sliderBreakReason ? `断连：${m.sliderBreakReason}` : '']
    .filter(Boolean).join('\n') || reason.textContent;
  setText('statSliceAimOffset', num(m.meanDeviation, 1, ' px'));
  setText('statSliceUR', `UR ${num(m.primary?.ur ?? null, 1)}`);

  const selected = getSelectedReplays();
  setChildren($('perReplayKeyTableBody'), ...m.rows.map((row, i) => {
    const rep = selected[i];
    return h('tr', null,
      h('td', { class: 'py-1.5 font-sans' },
        h('span', { class: 'flex items-center gap-1.5' },
          h('span', { class: 'w-2 h-2 rounded-full shrink-0', style: { background: replayColor(rep) } }),
          h('span', { class: 'text-slate-200 truncate max-w-[115px]', title: rep.playerName }, replayLabel(rep)))),
      h('td', { class: 'py-1.5 text-right text-cyan-300 font-bold' }, row.recorded ? String(row.k1) : DASH),
      h('td', { class: 'py-1.5 text-right text-pink-300 font-bold' }, row.recorded ? String(row.k2) : DASH),
      h('td', { class: 'py-1.5 text-right text-slate-300' }, row.altPct === null ? DASH : `Alt ${Math.round(row.altPct)}%`),
      h('td', { class: `py-1.5 text-right ${!row.judged ? 'text-slate-500' : row.miss > 0 ? 'text-rose-400 font-bold' : 'text-emerald-400'}` }, row.judged ? String(row.miss) : DASH),
      h('td', { class: `py-1.5 text-right ${row.sliderBreaks > 0 ? 'text-orange-300 font-bold' : 'text-slate-500'}` }, row.judged ? String(row.sliderBreaks) : DASH),
      h('td', { class: 'py-1.5 text-right text-amber-300' }, num(row.meanDeviation, 1, 'px')),
    );
  }));
}

function renderAimTab(m: ScopeMetrics): void {
  setText('statOveraimPct', pctText(m.overaimPct));
  setText('statUnderaimPct', pctText(m.underaimPct));
  $('barOveraim').style.width = `${m.overaimPct ?? 0}%`;
  $('barUnderaim').style.width = `${m.underaimPct ?? 0}%`;
  setText('statMeanRadialError', num(m.meanDeviation, 1, ' px'));
  setText('statEffectiveCount', m.recorded ? String(m.landingCount) : DASH);

  const g = getActiveGroup();
  const pri = getPrimaryReplay();
  const radius = pri ? pri.analysis.effective.radius : g ? effectiveDifficulty(g.beatmap, 0).radius : 32;
  const colors = new Map(getSelectedReplays().map((r) => [r.id, replayColor(r)]));
  drawAimRadar(m.radar, radius, (id) => colors.get(id) ?? '#22d3ee');

  let parts: Child[];
  if (!m.recorded) {
    parts = [m.rows.length ? '本区间已超出所选回放的记录范围。' : '暂无回放数据，请导入这张谱面的 .osr 或选择带轨迹的回放。'];
  } else if (m.missCount > 0) {
    const brk = m.sliderBreakCount ? `，另有 ${m.sliderBreakCount} 次断连` : '';
    parts = [strong('text-rose-400', `所选回放共 ${m.missCount} 次 Miss${brk}。`),
      m.missReason === MISS_REASON_OTHERS ? '主视角没有 Miss，可切换到发生失误的回放。'
        : `主视角首次 Miss 原因是${m.missReason}。用 ← / → 逐帧核对落点和按键。`];
  } else if (m.sliderBreakCount > 0) {
    parts = [strong('text-orange-300', `所选回放共 ${m.sliderBreakCount} 次断连。`), m.sliderBreakReason];
  } else if (!m.rows.some(row => row.judged)) {
    parts = ['当前区间没有完整的模拟判定。'];
  } else {
    parts = ['已判定的物件中没有 Miss 或断连。'];
    if (m.meanDeviation !== null) parts.push('落点距圆心平均 ', strong('text-cyan-300', num(m.meanDeviation, 1, 'px')), '。');
  }
  if (m.incomplete && m.recorded) parts.push('回放未覆盖的物件已跳过。');
  setChildren($('aimDiagnosticCallout'), ...parts);
}

function renderTapTab(m: ScopeMetrics, scope: { startMs: number; endMs: number }, d: number): void {
  const p = m.primary;
  const err = p?.meanHitError ?? null;
  setText('statMeanHitError', err === null ? DASH : `${signed(err)} ms (${err < 0 ? '偏早' : err > 0 ? '偏晚' : '正好'})`);
  const hold = (v: number | null) => (v === null ? DASH : String(Math.round(v)));
  setText('statHoldDuration', p ? `${hold(p.holdK1)} / ${hold(p.holdK2)} ms` : DASH);
  setText('statAlternateRatio', num(p?.altPct ?? null, 1, '%'));
  setChildren($('tapDiagnosticCallout'),
    '⌨️ ', strong('', '按键统计（主视角）：'), 'K1 平均按下 ', strong('', p ? `${hold(p.holdK1)} ms` : DASH),
    '，K2 平均按下 ', strong('', p ? `${hold(p.holdK2)} ms` : DASH), '，平均打击偏移 ',
    strong('', err === null ? DASH : `${signed(err)} ms`), '。直方图只统计真正命中的判定。');

  const selected = getSelectedReplays();
  const hist = hitErrorHistogram(selected, scope, d);
  updateTapChart(histogramLabels(), hist.map((s, i) => {
    const rep = selected[i];
    return { label: shortName(replayLabel(rep)), color: replayColor(rep), counts: s.counts };
  }));
}

function renderTrendTab(m: ScopeMetrics, scope: { startMs: number; endMs: number }, d: number): void {
  const p = m.primary;
  setText('statPeakVelocity', num(p?.peakVelocity ?? null, 2, ' px/ms'));
  setText('statMeanTapInterval', num(p?.meanTapInterval ?? null, 1, ' ms'));
  setText('statEquivalentBpm', p?.equivalentBpm ? `${Math.round(p.equivalentBpm)} BPM` : DASH);
  setChildren($('trendDiagnosticCallout'),
    '📈 ', strong('', '速度与节奏（主视角）：'), '区间峰值移动速度 ', strong('', num(p?.peakVelocity ?? null, 2, ' px/ms')),
    '，平均连打间隔 ', strong('', num(p?.meanTapInterval ?? null, 1, ' ms')),
    '（等效 ', strong('', p?.equivalentBpm ? `${Math.round(p.equivalentBpm)} BPM` : DASH), '，按 1/4 拍串打折算）。速度曲线按统一时间网格重采样，各回放在时间轴上对齐。');

  const selected = getSelectedReplays();
  const grid = timeGrid(scope);
  const series = selected.map((rep) => {
    const speeds = resampleSpeed(rep.frames, grid);
    return { label: shortName(replayLabel(rep)), color: replayColor(rep), points: grid.map((t, i) => ({ x: t / 1000, y: speeds[i] })) };
  });
  const pri = getPrimaryReplay();
  const intervals = pri
    ? { label: shortName(replayLabel(pri)), color: replayColor(pri), points: tapIntervalSeries(pri, scope, d).map((q) => ({ x: q.time / 1000, y: q.interval })) }
    : null;
  updateSpeedChart(series, intervals, [scope.startMs / 1000, scope.endMs / 1000]);
}

export function renderAnalytics(): void {
  const tab = state.activeTab;
  document.querySelectorAll<HTMLButtonElement>('.detail-tab-btn').forEach((b) => {
    b.className = b.dataset.tab === tab ? TAB_ON : TAB_OFF;
  });
  $('tabPanelAim').classList.toggle('hidden', tab !== 'aim');
  $('tabPanelTap').classList.toggle('hidden', tab !== 'tap');
  $('tabPanelTrend').classList.toggle('hidden', tab !== 'trend');

  const g = getActiveGroup();
  const scope = state.scope;
  setText('analyticsSliceTimeLabel', g ? `${secs(scope.startMs, 1)} - ${secs(scope.endMs, 1)} (${secs(scope.endMs - scope.startMs, 1)})` : DASH);
  const d = getDurationMs();
  const m = computeScopeMetrics(getSelectedReplays(), getPrimaryReplay(), scope, d);
  renderSummary(m);
  if (tab === 'aim') renderAimTab(m);
  else if (tab === 'tap') renderTapTab(m, scope, d);
  else renderTrendTab(m, scope, d);
}

export function bindAnalytics(): void {
  document.querySelectorAll<HTMLButtonElement>('.detail-tab-btn').forEach((b) => {
    b.addEventListener('click', () => setTab(b.dataset.tab as DetailTab));
  });
}
