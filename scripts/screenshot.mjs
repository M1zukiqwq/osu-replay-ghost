// Regenerates docs/screenshot.png from the production build (demo data).
// Usage: npm run build && node scripts/screenshot.mjs
import { startBrowser } from './browser.mjs';
import { join } from 'node:path';

const out = join(import.meta.dirname, '..', 'docs', 'screenshot.png');

const { browser, url, close } = await startBrowser();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: 1.5 });
  await page.goto(url, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.querySelectorAll('#replayListContainer > div').length === 3);
  await page.click('#btnSelectAllReplays');
  await page.$eval('#timelineScrubber', (e) => {
    e.value = '4400';
    e.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const height = await page.$eval('main', (e) => Math.ceil(e.getBoundingClientRect().bottom));
  await page.screenshot({ path: out, clip: { x: 0, y: 0, width: 1600, height } });
  console.log(`wrote ${out}`);
} finally {
  await close();
}
