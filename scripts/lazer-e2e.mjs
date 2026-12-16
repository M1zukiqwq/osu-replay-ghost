// End-to-end check of the osu!lazer flow in a real browser (dev server, so test data can be built from the sources).
// An OPFS folder shaped like lazer's data folder stands in for the directory picker; FileSystemObserver (if
// available) or polling must pick up a new play. Usage: npm run e2e:lazer
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { createServer } from 'vite';

const root = join(import.meta.dirname, '..');
const exe = [process.env.CHROME_PATH].filter(Boolean).concat([process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
  .filter(Boolean).flatMap((d) => [join(d, 'Google/Chrome/Application/chrome.exe'), join(d, 'Microsoft/Edge/Application/msedge.exe')]))
  .concat(['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'])
  .find((p) => existsSync(p));
if (!exe) throw new Error('找不到 Chrome / Edge，请设置 CHROME_PATH');

const server = await createServer({ root, server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
await server.listen();
const url = server.resolvedUrls.local[0];

const osr = await server.ssrLoadModule('/src/core/formats/osr.ts');
const lz = await server.ssrLoadModule('/src/core/replay/lazer.ts');
const md5 = await server.ssrLoadModule('/src/core/binary/md5.ts');
const fx = (n) => new Uint8Array(readFileSync(join(root, 'tests/fixtures', n)));
const lazerReplay = (player, mods = []) => {
  const src = osr.parseOsr(fx('replay_nm.osr'));
  return osr.writeOsr({
    ...src.header, gameVersion: lz.LAZER_LATEST_VERSION, playerName: player, replayMd5: md5.md5Text(player),
    lazer: {
      onlineId: null, mods, statistics: { great: 10, ok: 2, miss: 1 }, maximumStatistics: { great: 13 }, clientVersion: '2025.1208.0',
      rank: 'A', userId: null, totalScoreWithoutMods: null, pauses: [],
    },
  }, osr.decodeOsrFrames(src.compressed));
};
const entry = (bytes) => ({ hash: createHash('sha256').update(bytes).digest('hex'), b64: Buffer.from(bytes).toString('base64') });
const initial = [
  entry(fx('fixture_map.osu')),
  entry(lazerReplay('LazerPlayer', [{ acronym: 'HD', settings: {} }])),
  entry(lazerReplay('ClassicPlayer', [{ acronym: 'CL', settings: {} }, { acronym: 'WG', settings: {} }])),
  entry(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])),
];
const later = entry(lazerReplay('NewPlay'));

const browser = await puppeteer.launch({ executablePath: exe, headless: true });
const errors = [];
let failed = 0;
const check = (cond, msg) => {
  console.log(`${cond ? '✓' : '✗'} ${msg}`);
  if (!cond) failed++;
};
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(url, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.querySelectorAll('#replayListContainer > div').length === 3, { timeout: 30000 });
  const settle = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const text = async (sel) => { await settle(); return page.$eval(sel, (e) => e.textContent.trim()); };

  await page.evaluate(async (files) => {
    const opfs = await navigator.storage.getDirectory();
    await opfs.removeEntry('osu', { recursive: true }).catch(() => {});
    const dir = await opfs.getDirectoryHandle('osu', { create: true });
    const put = async (d, name, bytes) => {
      const w = await (await d.getFileHandle(name, { create: true })).createWritable();
      await w.write(bytes);
      await w.close();
    };
    await put(dir, 'client.realm', new Uint8Array([1, 2, 3]));
    const store = await dir.getDirectoryHandle('files', { create: true });
    for (const f of files) {
      const b = await (await store.getDirectoryHandle(f.hash[0], { create: true })).getDirectoryHandle(f.hash.slice(0, 2), { create: true });
      await put(b, f.hash, Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0)));
    }
    window.__lazerRoot = dir;
    window.__put = async (f) => {
      const b = await (await store.getDirectoryHandle(f.hash[0], { create: true })).getDirectoryHandle(f.hash.slice(0, 2), { create: true });
      await put(b, f.hash, Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0)));
    };
    window.showDirectoryPicker = async () => window.__lazerRoot;
  }, initial);

  /** Waits for a lazer index that started after `since` to finish (read from the app's own state module). */
  const indexedSince = async (since) => {
    await page.waitForFunction(async (t) => {
      const { state } = await import('/src/app/state.ts');
      const scan = state.watcher.lazerScan;
      return state.watcher.status === 'bound' && !!scan && scan.startedAt >= t && scan.phase === 'done';
    }, { timeout: 60000, polling: 100 }, since);
    await settle();
  };
  const now = () => page.evaluate(() => Date.now());

  const bindLazer = async () => {
    const since = await now();
    await page.click('#btnBindOsuDir');
    await settle();
    await page.click('#connectClientCards [data-client="lazer"] [data-action="pick"]');
    await indexedSince(since);
  };

  const t0 = Date.now();
  await bindLazer();
  const status = await text('#watcherStatusText');
  console.log(`  status: ${status} (${Date.now() - t0} ms)`);
  check(status.includes('2 条回放') && status.includes('1 张谱面'), 'first bind: 2 replays, 1 beatmap indexed');
  check(await page.$eval('#connectModal', (e) => e.classList.contains('hidden')), 'dialog closes after binding');
  check((await text('#watcherClientChip')) === 'lazer', 'header shows the lazer chip');
  check((await text('#btnBindOsuDirLabel')) === '更换目录', 'bind button now says 更换目录');
  check((await text('#lazerScanCard')).includes('重建索引'), `scan card done (${await text('#lazerScanCard')})`);
  const toasts = await page.$$eval('#toastContainer > *', (els) => els.map((e) => e.textContent.trim().slice(0, 80)));
  console.log(`  toasts: ${JSON.stringify(toasts)}`);

  const cards = await page.$$('#beatmapGroupList > button');
  check(cards.length === 1, `recent list has the fixture map (${cards.length})`);
  await cards[0].click();
  await page.waitForFunction(() => document.querySelectorAll('#replayListContainer > div').length === 2, { timeout: 30000 });
  const replayText = await text('#replayListContainer');
  check(replayText.includes('LazerPlayer') && replayText.includes('ClassicPlayer'), 'opening the map loads both lazer replays');
  check(replayText.includes('lazer') && replayText.includes('⚠'), 'replay cards show the lazer chip and the unsupported-mod warning');

  // A new play appears (observer or polling).
  await page.evaluate((f) => window.__put(f), later);
  const detection = await page.evaluate(() => document.getElementById('watcherStatusText').textContent);
  console.log(`  detection: ${detection.includes('实时监听') ? 'events' : 'polling'}`);
  try {
    await page.waitForFunction(() => document.querySelectorAll('#replayListContainer > div').length === 3, { timeout: 70000 });
    check((await text('#replayListContainer')).includes('NewPlay'), 'a new play joins the open map');
  } catch {
    check(false, 'a new play joins the open map (timed out)');
  }

  // Rebinding uses the IndexedDB cache.
  await bindLazer();
  const card = await page.evaluate(() => document.getElementById('lazerScanCard').textContent);
  console.log(`  rebind card: ${card}`);
  check(card.includes('3 条回放') || (await text('#watcherStatusText')).includes('3 条回放'), 'rebind finds 3 replays');

  // Rebuild index with the map open.
  await settle();
  await page.evaluate(() => document.querySelector('#beatmapGroupList > button')?.click());
  await page.waitForFunction(() => document.querySelectorAll('#replayListContainer > div').length === 3, { timeout: 30000 });
  await settle();
  const since = await now();
  await page.evaluate(() => document.querySelector('#lazerScanCard button')?.click());
  await indexedSince(since);
  check((await text('#watcherStatusText')).includes('3 条回放'), `rebuild index still finds 3 replays (${await text('#watcherStatusText')})`);
  await page.waitForFunction(() => document.querySelectorAll('#replayListContainer > div').length === 3, { timeout: 30000 }).catch(() => {});
  const reopened = (await text('#replayListContainer')).includes('NewPlay');
  check(reopened, 'the open map is reopened after rebuilding');
  if (!reopened) {
    console.log(await page.evaluate(async () => {
      const { state } = await import('/src/app/state.ts');
      return JSON.stringify({ active: state.activeKey, preview: state.preview, watcher: { ...state.watcher, lazerScan: state.watcher.lazerScan?.phase } });
    }));
  }
  await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('osu', { recursive: true }).catch(() => {}));
} finally {
  await browser.close();
  await server.close();
}
console.log(errors.length ? `page errors:\n${errors.join('\n')}` : failed ? `${failed} check(s) failed` : 'all lazer checks passed');
process.exit(failed || errors.length ? 1 : 0);
