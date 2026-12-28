// #244 の実ブラウザ再現テスト（2つのタブで同じブラウザの localStorage を共有するケース）。
// 同期あり（本物の Worker + D1 シム）と同期なし（静的配信のみ）の両方で、別タブの変更が消えないことを確かめる。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../../worker/src/index.js';
import { createD1 } from '../support/d1Shim.js';
import { NOW, at, startApp } from '../support/appPage.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const KEY = 'k'.repeat(32);

async function startWorkerApp() {
  const env = { DB: createD1(), APP_KEY: KEY, NOW: () => Math.floor(NOW.getTime() / 1000) };
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname.startsWith('/api/')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      headers.set('CF-Connecting-IP', '1.1.1.1');
      const wres = await worker.fetch(new Request(u.toString(), { method: req.method, headers, body }), env);
      const outHeaders = {};
      wres.headers.forEach((v, k) => { outHeaders[k] = v; });
      res.writeHead(wres.status, outHeaders).end(Buffer.from(await wres.arrayBuffer()));
      return;
    }
    try {
      const path = normalize(decodeURIComponent(u.pathname));
      const body = await readFile(join(ROOT, path.endsWith('/') ? `${path}index.html` : path));
      res.writeHead(200, { 'Content-Type': TYPES[extname(path)] ?? (path.endsWith('/') ? 'text/html' : 'application/octet-stream') }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const api = async (method, path, body, extraHeaders = {}) => {
    const res = await worker.fetch(new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { Authorization: `Bearer ${KEY}`, 'CF-Connecting-IP': '1.1.1.1', ...extraHeaders },
      body: body ? JSON.stringify(body) : undefined,
    }), env);
    return res.json();
  };
  return {
    url,
    serverData: () => api('GET', '/api/data'),
    seedServer: (data) => api('PUT', '/api/data', data, { 'If-Match': '0', 'Content-Type': 'application/json' }),
    close: async () => { server.closeAllConnections(); server.close(); },
  };
}

async function addItem(page, title) {
  await page.locator('#fabAdd').click();
  await page.locator('#fTitle').fill(title);
  await page.locator('#fDate-mdate').click();
  await page.locator('#fDate-calendar .mdate-sc', { hasText: '明日' }).click();
  await page.locator('#dlg button[value="save"]').click();
}

let browser;
let staticApp;
before(async () => {
  browser = await chromium.launch();
  staticApp = await startApp();
});
after(async () => {
  await staticApp?.close();
  await browser?.close();
});

const item = (id, title, due, extra = {}) => ({ id, title, due: at(due), cat: '課題', rep: 'none', done: false, ...extra });

test('#244 E2E: 2つのタブで開いて片方で完了・登録したあと、古いタブで登録しても別タブの変更が消えない', async () => {
  const srv = await startWorkerApp();
  const context = await browser.newContext({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo', serviceWorkers: 'block', viewport: { width: 1000, height: 900 } });
  await context.route((u) => u.hostname !== '127.0.0.1', (r) => r.abort());
  try {
    const initialAt = '2026-12-22T00:00:00.000Z';
    const initialItems = [item('rep1', 'レポート', '12-24 10:00'), item('rent1', '家賃', '12-25 10:00')];
    await srv.seedServer({ items: initialItems, categories: ['課題', '支払い'], updatedAt: initialAt });

    const tabA = await context.newPage();
    tabA.setDefaultTimeout(5000);
    await tabA.addInitScript(({ data, key, atStr }) => {
      if (!localStorage.getItem('deadline-tracker-v1')) {
        localStorage.setItem('deadline-tracker-v1', data);
        localStorage.setItem('cf-key', key);
        localStorage.setItem('cf-known-rev', '1');
        localStorage.setItem('gh-known-updatedAt', atStr);
        localStorage.setItem('sync-dirty', '0');
        localStorage.setItem('sync-backend', 'cf');
      }
    }, { data: JSON.stringify({ items: initialItems, categories: ['課題', '支払い'], settings: { dayHour: 9, autoSync: true }, updatedAt: initialAt }), key: KEY, atStr: initialAt });

    await tabA.goto(srv.url);
    await tabA.locator('.card', { hasText: 'レポート' }).first().waitFor();

    // タブ B を同じブラウザで開き、レポートを完了にして「面接」を追加して自動同期完了を待つ
    const tabB = await context.newPage();
    tabB.setDefaultTimeout(5000);
    await tabB.goto(srv.url);
    await tabB.locator('.card', { hasText: 'レポート' }).first().locator('.done-btn').click();
    await addItem(tabB, '面接');
    await tabB.evaluate(() => flushAutoSync());
    await tabB.waitForFunction(() => !hasUnsyncedChanges() && !_autoSyncInFlight && !_autoSyncTimer);

    const afterB = await srv.serverData();
    assert.ok(afterB.rev >= 2);
    assert.equal(afterB.data.items.find((i) => i.id === 'rep1').done, true);
    assert.ok(afterB.data.items.some((i) => i.title === '面接'));

    // タブ A に戻り「買い物」を登録して自動同期完了を待つ
    await addItem(tabA, '買い物');
    await tabA.evaluate(() => flushAutoSync());
    await tabA.waitForFunction(() => !hasUnsyncedChanges() && !_autoSyncInFlight && !_autoSyncTimer);

    const afterA = await srv.serverData();
    assert.equal(afterA.data.items.find((i) => i.id === 'rep1').done, true, 'タブ B で完了にしたレポートが未完了に戻っていない');
    assert.ok(afterA.data.items.some((i) => i.title === '面接'), 'タブ B で登録した「面接」が消えていない');
    assert.ok(afterA.data.items.some((i) => i.title === '買い物'), 'タブ A で登録した「買い物」も保存されている');
  } finally {
    await context.close();
    await srv.close();
  }
});

test('#244 E2E（同期なし端末）: タブ A → タブ B → タブ A の順で交互に登録しても、どちらの予定も消えない（R-02）', async () => {
  const { page: tabA, card: cardA, done } = await staticApp.open({
    items: [item('rent1', '家賃', '12-25 10:00')],
    categories: ['課題', '支払い'],
    settings: { dayHour: 9, autoSync: false },
  });
  try {
    await cardA('家賃').waitFor();
    const tabB = await tabA.context().newPage();
    tabB.setDefaultTimeout(5000);
    await tabB.goto(tabA.url());
    await tabB.locator('.card', { hasText: '家賃' }).first().waitFor();

    // 1. タブ A で「予定A」を登録（タブ A が一度編集済みの状態になる）
    await addItem(tabA, '予定A');
    await cardA('予定A').waitFor();
    await tabB.locator('.card', { hasText: '予定A' }).first().waitFor();

    // 2. タブ B で「面接」を登録 → 編集済みだったタブ A にも storage イベントで反映される
    await addItem(tabB, '面接');
    await cardA('面接').waitFor();

    // 3. 続けてタブ A で「買い物」を登録しても、「予定A」も「面接」も消えない
    await addItem(tabA, '買い物');
    await cardA('買い物').waitFor();
    await cardA('面接').waitFor();
    await cardA('予定A').waitFor();
  } finally {
    await done();
  }
});
