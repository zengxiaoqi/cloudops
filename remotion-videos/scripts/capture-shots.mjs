// 用系统 Chrome 对本地 CloudDeck 面板逐个视图截取高清 PNG，作为视频素材。
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(__dirname, '../public/shots');
const BASE = 'http://127.0.0.1:7788/';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars'],
});

// 1600x1000 视口 + 2x 像素密度 => 3200x2000 高清素材
const context = await browser.newContext({
  viewport: { width: 1600, height: 1000 },
  deviceScaleFactor: 2,
});
const page = await context.newPage();

async function goto(view) {
  await page.goto(BASE + '#/' + view, { waitUntil: 'domcontentloaded' });
  await sleep(2200); // 等图表 SVG 与异步卡片渲染完成
}

async function shot(name, opts = {}) {
  await page.screenshot({ path: path.join(SHOTS, name + '.png'), ...opts });
  console.log('  ✓ shot', name);
}

try {
  await goto('overview');
  await shot('01-overview');

  await goto('hosts');
  await shot('02-hosts');

  // 打开第一台主机详情抽屉
  await page.evaluate(() => {
    const el = document.querySelector('[data-host]');
    if (el) el.click();
  });
  await sleep(1800);
  await shot('03-detail');
  await page.evaluate(() => document.querySelector('#drawer-close')?.click());
  await sleep(600);

  await goto('billing');
  await sleep(3000); // AWS 账单卡片异步拉取
  await shot('04-billing');

  await goto('alerts');
  await shot('05-alerts');

  await goto('settings');
  await shot('06-settings');

  console.log('ALL SHOTS DONE');
} catch (e) {
  console.error('SHOT ERROR', e);
  process.exitCode = 1;
} finally {
  await browser.close();
}
