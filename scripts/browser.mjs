import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';
import { preview } from 'vite';

function executable() {
  const candidates = [
    process.env.CHROME_PATH,
    ...[process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      .filter(Boolean).flatMap(dir => [join(dir, 'Google/Chrome/Application/chrome.exe'), join(dir, 'Microsoft/Edge/Application/msedge.exe')]),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  const path = candidates.find(p => p && existsSync(p));
  if (!path) throw new Error('找不到 Chrome / Edge，请设置 CHROME_PATH');
  return path;
}

/**
 * Starts headless Chrome plus a preview server for dist/. With `single`, the page is the single-file
 * build opened straight from disk (file://), exactly as a downloaded release is used.
 */
export async function startBrowser({ single = false } = {}) {
  const executablePath = executable();
  if (single) {
    const file = join(import.meta.dirname, '..', 'dist-single', 'osu-replay-ghost.html');
    if (!existsSync(file)) throw new Error(`找不到 ${file}，请先运行 npm run build:single`);
    const browser = await puppeteer.launch({ executablePath, headless: true });
    return { browser, url: pathToFileURL(file).href, close: () => browser.close() };
  }
  const server = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } });
  try {
    const browser = await puppeteer.launch({ executablePath, headless: true });
    return {
      browser,
      url: server.resolvedUrls.local[0],
      async close() {
        try { await browser.close(); } finally { await server.close(); }
      },
    };
  } catch (error) {
    await server.close();
    throw error;
  }
}
