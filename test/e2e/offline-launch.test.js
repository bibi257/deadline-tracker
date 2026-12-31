// /index.html → / を 307 転送するサーバー（Cloudflare の静的配信と同じ）で、
// Service Worker を有効にしたあとにオフラインにしても /・/index.html・/index.html?action=add が開ける（#247）。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

let server;
let browser;
let baseUrl;

before(async () => {
  server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/index.html') {
      res.writeHead(307, { Location: `/${u.search}` }).end();
      return;
    }
    try {
      const path = normalize(decodeURIComponent(u.pathname));
      const file = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
      const body = await readFile(join(ROOT, file));
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch(process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {});
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});

test('307 転送ありのサーバーで、オフラインでも /・/index.html・/index.html?action=add が開ける（#247）', async () => {
  const context = await browser.newContext({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo', viewport: { width: 1000, height: 900 } });
  await context.route((u) => u.hostname !== '127.0.0.1', (r) => r.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // 初回アクセス（/index.html → 307 → /）で Service Worker を登録・有効化し、制御下にする
  await page.goto(`${baseUrl}/index.html`);
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.reload();
  assert.equal(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)), true, 'Service Worker がページを制御している');

  // キャッシュに転送済み（redirected: true）の応答が入っていないことを確かめる
  const cachedEntries = await page.evaluate(async () => {
    const names = await caches.keys();
    const out = [];
    for (const n of names) {
      const c = await caches.open(n);
      for (const req of await c.keys()) {
        const res = await c.match(req);
        out.push({ path: new URL(req.url).pathname, redirected: Boolean(res?.redirected) });
      }
    }
    return out;
  });
  assert.ok(cachedEntries.some((e) => e.path === '/' && !e.redirected), 'ルート ./ が非転送で保存されている');
  assert.ok(cachedEntries.every((e) => !e.redirected), '転送済みの応答がキャッシュに含まれない');

  // オフラインにして、/・/index.html・/index.html?action=add を順に開く
  await context.setOffline(true);

  for (const path of ['/', '/index.html']) {
    const res = await page.goto(`${baseUrl}${path}`);
    assert.equal(res.status(), 200, `${path} が 200 で開ける`);
    await page.locator('#fabAdd').waitFor({ state: 'visible' });
  }

  const resAdd = await page.goto(`${baseUrl}/index.html?action=add`);
  assert.equal(resAdd.status(), 200, '/index.html?action=add が 200 で開ける');
  await page.locator('#dlg[open]').waitFor({ state: 'visible' });

  await context.close();
  assert.deepEqual(errors, [], '画面のエラーが無い');
});
