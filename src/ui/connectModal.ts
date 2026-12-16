import { hasDirectoryPicker } from '../app/fsAccess';
import { state } from '../app/state';
import type { GameClient } from '../core/types';
import { $, h, setChildren, type Child } from './dom';
import { showToast } from './toast';

/**
 * "Bind local osu!" dialog: one card per client explaining which folder to pick, where it usually is, and
 * the way around Chrome's system-folder block (AppData, ~/Library and /Applications can't be granted).
 */

export type Platform = 'windows' | 'mac' | 'linux' | 'other';

export function detectPlatform(nav: Pick<Navigator, 'platform' | 'userAgent'> = navigator): Platform {
  const uaData = (nav as { userAgentData?: { platform?: string } }).userAgentData;
  const p = `${uaData?.platform ?? ''} ${nav.platform ?? ''} ${nav.userAgent ?? ''}`.toLowerCase();
  if (p.includes('win')) return 'windows';
  if (p.includes('mac')) return 'mac';
  if (p.includes('linux') || p.includes('x11') || p.includes('cros')) return 'linux';
  return 'other';
}

interface DefaultPath { path: string; blocked: boolean }

interface ClientGuide {
  client: GameClient;
  name: string;
  tagline: string;
  folder: string;
  markers: string[];
  paths: Partial<Record<Platform, DefaultPath>>;
  findIt: string;
  features: string[];
  fix: string[];
  pickLabel: string;
  accent: { ring: string; logo: string; text: string; button: string; dot: string };
}

export const CLIENT_GUIDES: Record<GameClient, ClientGuide> = {
  stable: {
    client: 'stable',
    name: 'osu! stable',
    tagline: '经典客户端',
    folder: '游戏安装目录',
    markers: ['osu!.exe', 'osu!.db', 'Songs', 'Data/r'],
    paths: {
      windows: { path: '%LOCALAPPDATA%\\osu!', blocked: true },
      mac: { path: '/Applications/osu!.app/Contents/Resources/drive_c/Program Files/osu!', blocked: true },
    },
    findIt: '不确定位置？右键桌面上的 osu! 快捷方式 →「打开文件所在的位置」。',
    features: [
      '读取 osu!.db 建立谱面索引，谱面按需从 Songs 读取',
      'Data/r 中的新成绩实时出现在「最近游玩」',
      '按 stable 规则模拟判定（notelock、滑条尾提前 36 ms）',
    ],
    fix: [
      '把整个 osu! 文件夹移到普通位置（如 D:\\Games\\osu!），之后从新位置启动 osu!.exe 即可。',
      '或者点「一次性读取」：不受这个限制，但只能读到当时的文件，不会发现之后的新成绩。',
    ],
    pickLabel: '选择 stable 目录',
    accent: {
      ring: 'border-pink-500/60 shadow-pink-500/10',
      logo: 'from-pink-500 via-rose-500 to-orange-400',
      text: 'text-pink-300',
      button: 'from-pink-600 to-rose-500 hover:from-pink-500 hover:to-rose-400 shadow-pink-600/20',
      dot: 'bg-pink-400',
    },
  },
  lazer: {
    client: 'lazer',
    name: 'osu!lazer',
    tagline: '新版客户端',
    folder: '数据目录（不是安装目录）',
    markers: ['client.realm', 'files/'],
    paths: {
      windows: { path: '%APPDATA%\\osu', blocked: true },
      mac: { path: '~/Library/Application Support/osu', blocked: true },
      linux: { path: '~/.local/share/osu', blocked: false },
    },
    findIt: '不确定位置？在 lazer 里点「设置 → 常规 → 安装 → 打开 osu! 文件夹」（Open osu! folder）。',
    features: [
      '直接索引 files/ 文件库，不用导出回放',
      '新成绩实时出现在「最近游玩」',
      '按 lazer 规则模拟：滑条头计精度、判定顺序、滑条尾；带 Classic 时沿用 stable 规则',
      '首次需要读取每个文件的开头，之后使用缓存',
    ],
    fix: [
      '在 lazer 里打开「设置 → 常规 → 安装 → 更改文件夹位置…」（Change folder location），把数据迁到普通位置（如 D:\\osu-lazer），再绑定新目录。推荐，可以实时监听。',
      '或者点「一次性读取」，选择数据目录或其中的 files 文件夹：不会发现之后的新成绩。',
    ],
    pickLabel: '选择 lazer 数据目录',
    accent: {
      ring: 'border-violet-500/60 shadow-violet-500/10',
      logo: 'from-violet-500 via-fuchsia-500 to-sky-400',
      text: 'text-violet-300',
      button: 'from-violet-600 to-fuchsia-500 hover:from-violet-500 hover:to-fuchsia-400 shadow-violet-600/20',
      dot: 'bg-violet-400',
    },
  },
};

const LAST_CLIENT_KEY = 'osu-replay-ghost:lastClient';

export function rememberClient(client: GameClient): void {
  try {
    localStorage.setItem(LAST_CLIENT_KEY, client);
  } catch {
    // storage disabled: the hint is optional
  }
}

function lastClient(): GameClient | null {
  try {
    const v = localStorage.getItem(LAST_CLIENT_KEY);
    return v === 'stable' || v === 'lazer' ? v : null;
  } catch {
    return null;
  }
}

export interface ConnectDeps {
  /** Opens the directory picker and binds the result (client is a hint for the toast only). */
  pick(client: GameClient): Promise<void>;
  /** Opens the webkitdirectory snapshot picker. */
  snapshot(client: GameClient): void;
}

let deps: ConnectDeps;
const platform = detectPlatform();

const PLATFORM_NAME: Record<Platform, string> = { windows: 'Windows', mac: 'macOS', linux: 'Linux', other: '' };

export const clientLogo = (client: GameClient, size = 'w-10 h-10 text-[10px]') =>
  h('div', { class: `${size} shrink-0 rounded-full bg-gradient-to-br ${CLIENT_GUIDES[client].accent.logo} p-0.5 shadow-lg` },
    h('div', { class: `w-full h-full rounded-full bg-[#0d1220] flex items-center justify-center font-extrabold tracking-tighter ${CLIENT_GUIDES[client].accent.text}` },
      client === 'lazer' ? 'lazer' : 'osu!'));

/** Small badge naming the client ("stable" / "lazer"). */
export function clientChip(client: GameClient, extra = ''): HTMLElement {
  const cls = client === 'lazer'
    ? 'bg-violet-500/15 text-violet-300 border-violet-500/40'
    : 'bg-pink-500/15 text-pink-300 border-pink-500/40';
  return h('span', { class: `px-1.5 py-px rounded border text-[10px] font-bold shrink-0 ${cls} ${extra}` }, client === 'lazer' ? 'lazer' : 'stable');
}

async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast('已复制路径', platform === 'mac' ? `在选择框里按 ⌘⇧G 粘贴：${text}` : `在选择框的地址栏粘贴即可跳转：${text}`, 'cyan');
  } catch {
    showToast('复制失败', text, 'pink');
  }
}

function pathRow(p: DefaultPath, guide: ClientGuide, warn: boolean): HTMLElement {
  return h('div', { class: 'flex flex-col gap-1' },
    h('div', { class: 'flex items-center gap-1.5' },
      h('code', { class: 'flex-1 min-w-0 truncate px-2 py-1 rounded-md bg-slate-950 border border-slate-800 text-[11px] text-slate-200 font-mono', title: p.path }, p.path),
      h('button', {
        type: 'button',
        class: 'px-2 py-1 rounded-md bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-slate-300 shrink-0 transition',
        title: '复制路径',
        on: { click: () => void copy(p.path) },
      }, '复制'),
    ),
    p.blocked && warn
      ? h('div', { class: 'flex items-start gap-1.5 text-[11px] text-amber-300/90 leading-snug' },
          h('span', { class: 'shrink-0' }, '⚠'),
          h('span', null, `默认位置属于系统目录，Chrome / Edge 不允许网页绑定（会提示「包含系统文件」）。见下方「${guide.name} 的解决办法」。`))
      : null,
  );
}

function card(guide: ClientGuide): HTMLElement {
  const w = state.watcher;
  const bound = w.status !== 'unbound' && w.client === guide.client && w.status !== 'error';
  const last = !bound && lastClient() === guide.client;
  const def = guide.paths[platform];
  const canPick = hasDirectoryPicker();
  const badge = bound
    ? h('span', { class: 'px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold' }, '当前已绑定')
    : last ? h('span', { class: 'px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-300 text-[10px] font-semibold' }, '上次使用') : null;
  return h('article', {
    class: `flex flex-col gap-3 p-4 rounded-xl border bg-slate-900/70 shadow-lg transition ${bound || last ? guide.accent.ring : 'border-slate-800 hover:border-slate-700'}`,
    attrs: { 'data-client': guide.client },
  },
    h('div', { class: 'flex items-center gap-3' },
      clientLogo(guide.client),
      h('div', { class: 'min-w-0 flex-1' },
        h('div', { class: 'flex items-center gap-2' },
          h('h4', { class: 'text-sm font-bold text-white' }, guide.name),
          badge),
        h('div', { class: 'text-[11px] text-slate-400' }, guide.tagline),
      ),
    ),
    h('section', { class: 'flex flex-col gap-1.5' },
      h('div', { class: 'text-[11px] text-slate-300' }, '选择：', h('strong', { class: guide.accent.text }, guide.folder)),
      h('div', { class: 'flex flex-wrap gap-1' }, ...guide.markers.map((m) =>
        h('code', { class: 'px-1.5 py-px rounded bg-slate-800 text-[10px] text-slate-300 font-mono' }, m))),
      def
        ? h('div', { class: 'flex flex-col gap-1 mt-1' },
            h('div', { class: 'text-[10px] uppercase tracking-wider text-slate-500 font-semibold' }, `${PLATFORM_NAME[platform]} 默认位置`),
            pathRow(def, guide, !bound))
        : null,
      h('p', { class: 'text-[11px] text-slate-500 leading-snug' }, guide.findIt),
    ),
    h('ul', { class: 'flex flex-col gap-1 text-[11px] text-slate-400' }, ...guide.features.map((f) =>
      h('li', { class: 'flex items-start gap-1.5' }, h('span', { class: `w-1 h-1 mt-1.5 rounded-full shrink-0 ${guide.accent.dot}` }), h('span', null, f)))),
    h('footer', { class: 'mt-auto flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800' },
      canPick
        ? h('button', {
            type: 'button',
            class: `flex-1 px-3 py-2 rounded-lg bg-gradient-to-r text-white font-semibold text-xs shadow-md transition ${guide.accent.button}`,
            title: '使用 File System Access API 绑定，可以实时发现新成绩',
            attrs: { 'data-action': 'pick' },
            on: { click: () => void deps.pick(guide.client) },
          }, bound ? '重新选择目录' : guide.pickLabel)
        : null,
      h('button', {
        type: 'button',
        class: `${canPick ? '' : 'flex-1 '}px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium transition`,
        title: '通过文件夹上传读取一次：不受系统目录限制，但不会发现之后的新成绩',
        attrs: { 'data-action': 'snapshot' },
        on: { click: () => deps.snapshot(guide.client) },
      }, '一次性读取'),
    ),
  );
}

function fixBlock(guide: ClientGuide): HTMLElement {
  return h('div', { class: 'flex flex-col gap-1' },
    h('div', { class: `text-[11px] font-bold ${guide.accent.text}` }, `${guide.name} 的解决办法`),
    h('ol', { class: 'list-decimal list-inside flex flex-col gap-1 text-[11px] text-slate-400 leading-relaxed' },
      ...guide.fix.map((f) => h('li', null, f))),
  );
}

function notes(): Child[] {
  const blocked = (Object.values(CLIENT_GUIDES) as ClientGuide[]).filter((g) => g.paths[platform]?.blocked);
  const out: Child[] = [];
  if (!hasDirectoryPicker()) {
    out.push(h('div', { class: 'p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200 leading-relaxed' },
      '当前浏览器不支持 File System Access API，只能「一次性读取」目录快照，不能自动发现新成绩。建议使用电脑版 Chrome 或 Edge。'));
  }
  const shown = blocked.length ? blocked : platform === 'other' ? (Object.values(CLIENT_GUIDES) as ClientGuide[]) : [];
  if (shown.length) {
    out.push(h('details', { class: 'group mt-2 p-3 rounded-xl bg-slate-900/80 border border-slate-800', attrs: blocked.length ? { open: '' } : {} },
      h('summary', { class: 'cursor-pointer select-none text-xs font-bold text-slate-200' },
        '🔒 选了目录却提示「包含系统文件」？'),
      h('p', { class: 'mt-2 text-[11px] text-slate-400 leading-relaxed' },
        '出于安全考虑，Chrome / Edge 不允许网页访问 AppData、Program Files、/Applications、~/Library 等系统目录及其子目录，这是浏览器的硬性限制，网页无法绕过。'),
      h('div', { class: 'mt-2 grid gap-3 sm:grid-cols-2' }, ...shown.map(fixBlock)),
    ));
  }
  return out;
}

function current(): HTMLElement | null {
  const w = state.watcher;
  if (w.status === 'unbound' || !w.client) return null;
  const guide = CLIENT_GUIDES[w.client];
  const how = w.mode === 'files' ? '目录快照（不监听）' : w.detection === 'events' ? '实时监听' : w.detection === 'polling' ? '定时检查' : '读取中';
  return h('div', { class: 'mb-3 flex items-center gap-2 px-3 py-2 rounded-xl bg-slate-900/80 border border-slate-800 text-[11px]' },
    h('span', { class: `w-2 h-2 rounded-full shrink-0 ${w.status === 'error' ? 'bg-rose-500' : 'bg-emerald-400'}` }),
    h('span', { class: 'text-slate-400 shrink-0' }, '当前：'),
    clientChip(w.client),
    h('span', { class: 'font-semibold text-slate-200 truncate' }, w.rootName ?? guide.name),
    h('span', { class: 'text-slate-500 shrink-0' }, `· ${how}`),
  );
}

export function renderConnectModal(): void {
  const modal = $('connectModal');
  if (modal.classList.contains('hidden')) return;
  const cur = current();
  $('connectCurrent').classList.toggle('hidden', !cur);
  setChildren($('connectCurrent'), cur);
  // lazer first when that's what the user had; stable first otherwise (most players still use it).
  const order: GameClient[] = (state.watcher.client ?? lastClient()) === 'lazer' ? ['lazer', 'stable'] : ['stable', 'lazer'];
  setChildren($('connectClientCards'), ...order.map((c) => card(CLIENT_GUIDES[c])));
  setChildren($('connectNotes'), ...notes());
}

export function openConnectModal(): void {
  $('connectModal').classList.remove('hidden');
  renderConnectModal();
  $('connectModal').querySelector<HTMLButtonElement>('[data-action="pick"], [data-action="snapshot"]')?.focus();
}

export function closeConnectModal(): void {
  $('connectModal').classList.add('hidden');
}

export function bindConnectModal(d: ConnectDeps): void {
  deps = d;
  const modal = $('connectModal');
  $('btnCloseConnectModal').addEventListener('click', closeConnectModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeConnectModal();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeConnectModal();
  });
}
