// 画面を実際に動かすテスト（test/e2e/）の土台。リポジトリのファイルをそのまま配り、Chromium で開く。
// Playwright は package.json に書かない（書くと、Cloudflare のビルドでも毎回入る）。CI では、版を固定してその場で入れる（.github/workflows/ci.yml）。
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

function loadPlaywright() {
  try {
    return createRequire(import.meta.url)('playwright'); // require なら、共通の場所に入れた Playwright（NODE_PATH）も見つかる
  } catch (e) {
    throw new Error('Playwright がありません。.github/workflows/ci.yml の e2e と同じ版を「npm install --no-save --no-package-lock playwright@<版>」で入れ、「npx playwright install chromium」を実行してください', { cause: e });
  }
}
const { chromium } = loadPlaywright();
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' };

/** 画面の時計。テストの日付が動かないよう、いつもここから始める（日本時間 2026-12-22 10:00） */
export const NOW = new Date('2026-12-22T10:00:00+09:00');
/** 日本時間の日時を、保存の形（ISO）にする。例：at('12-25 09:00') */
export const at = (text) => new Date(`2026-${text.replace(' ', 'T')}:00+09:00`).toISOString();

export async function startApp() {
  const server = createServer(async (req, res) => {
    try {
      const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
      const body = await readFile(join(ROOT, path.endsWith('/') ? `${path}index.html` : path));
      res.writeHead(200, { 'Content-Type': TYPES[extname(path)] ?? (path.endsWith('/') ? 'text/html' : 'application/octet-stream') }).end(body);
    } catch {
      res.writeHead(404).end(); // /api/health も 404 になるので、同期しない端末として動く
    }
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const browser = await chromium.launch();
  const url = `http://127.0.0.1:${server.address().port}/`;

  /**
   * 保存データを入れた状態で画面を開く。終わったら done() を呼ぶ：画面のエラーと CSP 違反が1件も無いことを確かめて閉じる。
   * サーバーに無いもの（/api/health など）の 404 は、同期しない端末では正しい動きなので数えない
   */
  async function open({ items = [], ...rest } = {}) {
    const context = await browser.newContext({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo', serviceWorkers: 'block', viewport: { width: 1000, height: 900 } });
    // 外への通信（Google Fonts）は止める。途中で書体が届くと配置がずれ、押したボタンから外れてクリックにならないことがある
    await context.route((u) => u.hostname !== '127.0.0.1', (r) => r.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const problems = [];
    page.on('pageerror', (e) => problems.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(m.text()); });
    await page.clock.install({ time: NOW });
    await page.addInitScript((data) => { if (!localStorage.getItem('deadline-tracker-v1')) localStorage.setItem('deadline-tracker-v1', data); }, JSON.stringify({ items, ...rest }));
    await page.goto(url);
    return {
      page,
      card: (title) => page.locator('.card', { hasText: title }).first(),
      tab: (name) => page.locator(`.tab[data-view="${name}"]`).click(),
      done: async () => { await context.close(); assert.deepEqual(problems, [], '画面のエラー・CSP 違反'); },
    };
  }
  return { open, close: async () => { await browser.close(); server.closeAllConnections(); server.close(); } };
}
