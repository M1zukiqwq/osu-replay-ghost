import { clearDemoData, setAudio, updateWatcher } from '../app/actions';
import { simulateNewPlay } from '../app/demo';
import type { Engine } from '../app/engine';
import { hasDirectoryPicker, pickDirectory, type DirHandle } from '../app/fsAccess';
import type { ImportOutcome } from '../app/importer';
import { hasRealData, state } from '../app/state';
import {
  LAZER_POLL_MAX_MS, LAZER_POLL_MIN_MS, loadRootHandle, POLL_MAX_MS, POLL_MIN_MS, saveRootHandle, type Watcher,
} from '../app/watcher';
import type { GameClient } from '../core/types';
import { bindConnectModal, clientChip, closeConnectModal, openConnectModal, rememberClient, renderConnectModal } from './connectModal';
import { $, h, setChildren, setText } from './dom';
import { clockLabel } from './format';
import { showToast } from './toast';

const DOT = {
  idle: 'w-2 h-2 shrink-0 rounded-full bg-emerald-400 animate-pulse',
  scanning: 'w-2 h-2 shrink-0 rounded-full bg-amber-400 animate-pulse',
  bound: 'w-2 h-2 shrink-0 rounded-full bg-cyan-400',
  error: 'w-2 h-2 shrink-0 rounded-full bg-rose-500',
};

const actionBtn = (label: string, title: string, run: () => void, tone = 'text-cyan-300 border-cyan-500/30') =>
  h('button', { type: 'button', class: `px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border text-[11px] font-semibold transition ${tone}`, title, on: { click: run } }, label);

const pct = (done: number, total: number) => `${Math.floor((done / Math.max(1, total)) * 100)}%`;

function lazerStatusText(): { text: string; dot: string; title: string } {
  const w = state.watcher;
  const scan = w.lazerScan;
  const indexing = !!scan && scan.phase !== 'done';
  const counts = `${indexing ? Math.max(scan.replays, w.localReplays) : w.localReplays} 条回放 · ${scan?.beatmaps ?? 0} 张谱面`;
  const progress = indexing ? ` · 正在索引文件库 ${pct(scan.done, scan.total)}` : '';
  if (w.mode === 'files') {
    return {
      text: `lazer 目录快照 ${w.rootName}${progress} · ${counts}（不监听新成绩）`,
      dot: indexing ? DOT.scanning : DOT.bound,
      title: '通过文件夹选择框读取 lazer 文件库，只能看到当时已有的成绩。建议在 Chrome / Edge 中用「选择 lazer 数据目录」绑定。',
    };
  }
  const live = w.detection === 'events' ? '实时监听' : `定时检查（${LAZER_POLL_MIN_MS / 1000}–${LAZER_POLL_MAX_MS / 1000} 秒）`;
  const last = !indexing && w.detection === 'polling' && w.lastScanAt ? ` · 最近检查 ${clockLabel(w.lastScanAt)}` : '';
  return {
    text: `已绑定 ${w.rootName}${progress || ` · ${live}`}${last} · ${counts}`,
    dot: indexing ? DOT.scanning : DOT.bound,
    title: indexing
      ? '首次绑定需要读取 files/ 中每个文件的开头来区分谱面和回放，结果会缓存在浏览器里，之后再绑定几乎是瞬间完成。索引期间可以正常浏览。'
      : w.detection === 'events'
        ? '通过 FileSystemObserver 接收 lazer 文件库的变化，打完一局新成绩会自动出现。'
        : `此浏览器不支持 FileSystemObserver，改为定时列出文件库：没有变化时间隔逐渐放宽到 ${LAZER_POLL_MAX_MS / 1000} 秒，页面在后台时暂停。`,
  };
}

function statusText(): { text: string; dot: string; title: string } {
  const w = state.watcher;
  if (w.status === 'scanning') {
    return { text: `正在读取 ${w.rootName ?? ''}${w.client === 'lazer' ? '（osu!lazer）' : ''}…`, dot: DOT.scanning, title: '' };
  }
  if (w.status === 'error') return { text: `出错：${w.error ?? '未知错误'}`, dot: DOT.error, title: w.error ?? '' };
  if (w.status === 'bound' && w.client === 'lazer') return lazerStatusText();
  if (w.status === 'bound') {
    const db = w.dbEntries !== null ? `谱面库 ${w.dbEntries} 张` : '未找到 osu!.db';
    const songs = w.songsAvailable ? '' : ' · Songs 不可用';
    const scan = w.songsScan ? ` · 扫描 Songs ${w.songsScan.done}/${w.songsScan.total || '…'}` : '';
    const local = `Data/r ${w.localReplays} 条回放`;
    if (w.mode === 'files') {
      return {
        text: `已读取目录快照 ${w.rootName} · ${local} · ${db}${songs}${scan}（此浏览器不支持自动监听）`,
        dot: DOT.bound,
        title: '通过文件夹选择框读取，只能按需查找谱面和回放，不能发现之后的新成绩。建议使用 Chrome / Edge。',
      };
    }
    const live = w.detection === 'events' ? '实时监听' : `定时检查（${POLL_MIN_MS / 1000}–${POLL_MAX_MS / 1000} 秒）`;
    const last = w.detection === 'polling' && w.lastScanAt ? ` · 最近检查 ${clockLabel(w.lastScanAt)}` : '';
    return {
      text: `已绑定 ${w.rootName} · ${live}${last} · ${local} · ${db}${songs}${scan}`,
      dot: DOT.bound,
      title: w.detection === 'events'
        ? '通过 FileSystemObserver 接收 Data/r 与 Replays/ 的变化，平时不扫描目录。只记录文件名，选中谱面后才读取它的回放。'
        : `此浏览器不支持 FileSystemObserver，改为定时列出 Data/r 的文件名：没有变化时间隔逐渐放宽到 ${POLL_MAX_MS / 1000} 秒，页面在后台时暂停，回到页面立即检查。`,
    };
  }
  return { text: hasRealData() ? '本地文件 · 未绑定目录' : '演示模式 · 未绑定目录', dot: DOT.idle, title: '' };
}

export interface HeaderDeps { engine: Engine; watcher: Watcher; onImported: (o: ImportOutcome) => void }

export function renderHeader(deps: HeaderDeps): void {
  const w = state.watcher;
  const st = statusText();
  setText('watcherStatusText', st.text);
  $('watcherStatusText').title = st.title || st.text;
  $('watcherDot').className = st.dot;
  const chipBox = $('watcherClientChip');
  const showChip = w.client !== null && w.status !== 'unbound';
  chipBox.className = showChip ? 'contents' : 'hidden';
  setChildren(chipBox, showChip && w.client ? clientChip(w.client) : null);
  setText('btnBindOsuDirLabel', w.status === 'bound' ? '更换目录' : '绑定 osu! 目录');
  setText('audioIcon', state.audioEnabled ? '🔊' : '🔇');
  setText('audioLabel', state.audioEnabled ? '音效开启' : '音效静音');

  const pending = $('pendingBadge');
  pending.classList.toggle('hidden', state.pending.length === 0);
  pending.textContent = `${state.pending.length} 条回放等待匹配谱面`;

  const hasDemo = state.groups.some((g) => g.beatmap.source === 'demo' || g.replays.some((r) => r.source === 'demo'));
  $('btnClearDemo').classList.toggle('hidden', !(hasDemo && hasRealData()));

  const actions: HTMLElement[] = [];
  if (w.restorable && w.status !== 'bound') {
    actions.push(actionBtn(`恢复绑定 ${w.restorable}`, '重新授权上次绑定的 osu! 目录', () => void restoreBinding(deps)));
  }
  if (w.client === 'lazer' && w.status === 'error' && deps.watcher.rootHandle) {
    actions.push(actionBtn('重试', `重新读取 ${w.rootName ?? 'lazer 数据目录'}`, () => void bindRoot(deps, deps.watcher.rootHandle!)));
  }
  if (w.songsNeedsAuth) {
    actions.push(actionBtn('授权 Songs 目录', `osu! 配置中的 Songs 位于根目录之外：${w.songsNeedsAuth}`, () => void authoriseSongs(deps), 'text-amber-300 border-amber-500/40'));
  }
  if (w.client !== 'lazer' && w.status === 'bound' && w.dbEntries === null && w.songsAvailable && !w.songsScan) {
    actions.push(actionBtn('扫描 Songs', '没有 osu!.db 时，逐个计算 Songs 中 .osu 的 MD5 来匹配谱面（较慢，在后台线程执行）', () => {
      deps.watcher.scanSongs()
        .then((n) => showToast('Songs 扫描完成', `已索引 ${n} 个 .osu 文件`, 'emerald'))
        .catch((e) => showToast('Songs 扫描失败', (e as Error).message, 'pink'));
    }));
  }
  setChildren($('watcherActions'), ...actions);
  renderConnectModal();
}

/** Indexing that finishes quickly (cached or small store) only gets the "done" toast. */
const LAZER_SLOW_INDEX_MS = 1500;

function onBound(deps: HeaderDeps, root: DirHandle, client: GameClient): void {
  void saveRootHandle(root);
  rememberClient(client);
  closeConnectModal();
  if (client !== 'lazer') return;
  setTimeout(() => {
    if (deps.watcher.rootHandle !== root || state.watcher.status !== 'bound' || state.watcher.lazerScan?.phase === 'done') return;
    showToast(
      '已绑定 osu!lazer 数据目录',
      '正在索引文件库：首次需要读取每个文件的开头，结果会缓存起来，之后再绑定几乎瞬间完成。索引期间可以正常浏览，回放会陆续出现在「最近游玩」。',
      'cyan',
    );
  }, LAZER_SLOW_INDEX_MS);
}

function lazerDoneToast(): void {
  const w = state.watcher;
  const scan = w.lazerScan;
  if (!scan || scan.phase !== 'done') return;
  const secs = scan.finishedAt ? Math.max(1, Math.round((scan.finishedAt - scan.startedAt) / 1000)) : null;
  const live = w.mode === 'files' ? '这是目录快照，不会发现之后的新成绩。'
    : w.detection === 'events' ? '新成绩会实时出现在「最近游玩」。' : '会定时检查新成绩（页面在后台时暂停）。';
  showToast(
    'lazer 文件库索引完成',
    `在 ${scan.files} 个文件中找到 ${w.localReplays} 条 osu!standard 回放（${state.browser.recentTotal} 张谱面）和 ${scan.beatmaps} 个谱面文件${secs ? `，用时 ${secs} 秒` : ''}。${live}`,
    'emerald',
  );
}

async function bindRoot(deps: HeaderDeps, root: DirHandle): Promise<void> {
  const client = await deps.watcher.bind(root, (c) => onBound(deps, root, c));
  if (root !== deps.watcher.rootHandle) return;
  if (client === null) {
    showToast('无法绑定这个目录', state.watcher.error ?? '', 'pink');
    return;
  }
  if (state.watcher.status !== 'bound') return;
  if (client === 'lazer') {
    lazerDoneToast();
    return;
  }
  const w = state.watcher;
  const live = w.detection === 'events' ? '新成绩会实时出现在「最近游玩」' : '会定时检查新成绩（页面在后台时暂停）';
  showToast(
    '成功绑定 osu! stable 目录',
    `${w.dbEntries !== null ? `已索引 ${w.dbEntries} 张谱面` : '未找到 osu!.db，可点击「扫描 Songs」'}；Data/r 中 ${state.browser.recentTotal} 张谱面共有 ${w.localReplays} 条本地回放。在「最近游玩」或「搜索」中选择谱面即可读取它的回放，${live}`,
    'emerald',
  );
}

async function restoreBinding(deps: HeaderDeps): Promise<void> {
  const handle = await loadRootHandle();
  if (!handle) return updateWatcher({ restorable: null });
  const perm = (await handle.requestPermission?.({ mode: 'read' })) ?? 'granted';
  if (perm !== 'granted') {
    showToast('没有获得目录权限', '可以重新点击「绑定 osu! 目录」', 'cyan');
    return;
  }
  await bindRoot(deps, handle);
}

async function authoriseSongs(deps: HeaderDeps): Promise<void> {
  try {
    await deps.watcher.bindSongs(await pickDirectory('osu-songs'));
    showToast('已授权 Songs 目录', '', 'emerald');
  } catch (e) {
    if ((e as Error).name !== 'AbortError') showToast('授权失败', (e as Error).message, 'pink');
  }
}

export async function initHeader(deps: HeaderDeps): Promise<void> {
  const compact = matchMedia('(max-width: 1179px)');
  const setPanel = (panel: 'Library' | 'Analysis', visible: boolean) => {
    $(panel.toLowerCase() + 'Panel').hidden = !visible;
    $('btn' + panel).setAttribute('aria-expanded', String(visible));
  };
  setPanel('Library', !compact.matches);
  compact.addEventListener('change', () => setPanel('Library', !compact.matches));
  for (const panel of ['Library', 'Analysis'] as const) {
    $('btn' + panel).addEventListener('click', () => {
      const el = $(panel.toLowerCase() + 'Panel');
      const show = el.hidden;
      // In a single column the first click should bring off-screen analysis into view.
      if (panel === 'Analysis' && !show && el.getBoundingClientRect().top >= window.innerHeight) {
        el.scrollIntoView({ block: 'start' });
        return;
      }
      setPanel(panel, show);
      if (panel === 'Library' && compact.matches) window.scrollTo(0, 0);
      if (panel === 'Analysis' && show && matchMedia('(max-width: 940px)').matches) {
        $('analysisPanel').scrollIntoView({ block: 'start' });
      }
    });
  }
  $('btnToggleAudio').addEventListener('click', () => setAudio(!state.audioEnabled));
  $('btnSimulateLiveScore').addEventListener('click', async () => {
    const res = await simulateNewPlay(deps.engine);
    showToast(res.title, res.detail, res.ok ? 'emerald' : 'cyan');
  });
  $('btnClearDemo').addEventListener('click', () => {
    clearDemoData();
    showToast('已清除演示数据', '只保留你导入的谱面与回放', 'cyan');
  });
  $('pendingBadge').addEventListener('click', () => {
    setPanel('Library', true);
    $('pendingSection').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  bindConnectModal({
    async pick(client) {
      if (!hasDirectoryPicker()) return;
      try {
        // Separate picker ids so each client's dialog reopens where that client's folder was.
        await bindRoot(deps, await pickDirectory(client === 'lazer' ? 'osu-lazer' : 'osu-root'));
      } catch (e) {
        if ((e as Error).name === 'AbortError') return;
        showToast('绑定失败', (e as Error).message, 'pink');
      }
    },
    snapshot() {
      $('fallbackDirInput').click();
    },
  });
  $('btnBindOsuDir').addEventListener('click', () => openConnectModal());
  $('btnImportOpenConnect').addEventListener('click', () => {
    $('importModal').classList.add('hidden');
    openConnectModal();
  });

  const fallback = $<HTMLInputElement>('fallbackDirInput');
  fallback.addEventListener('change', async () => {
    const files = fallback.files ? Array.from(fallback.files) : [];
    fallback.value = '';
    if (!files.length) return;
    closeConnectModal();
    await deps.watcher.bindFiles(files);
    const w = state.watcher;
    if (w.status === 'error') {
      showToast('读取目录失败', w.error ?? '', 'pink');
      return;
    }
    if (w.status !== 'bound') return;
    if (w.client) rememberClient(w.client);
    if (w.client === 'lazer') lazerDoneToast();
    else showToast('已读取 osu! 目录', `${w.dbEntries !== null ? `谱面库 ${w.dbEntries} 张` : '未找到 osu!.db'}；在「最近游玩」或「搜索」中选择谱面即可读取它的回放`, 'emerald');
  });

  const saved = await loadRootHandle();
  if (saved && hasDirectoryPicker()) updateWatcher({ restorable: saved.name });
}
