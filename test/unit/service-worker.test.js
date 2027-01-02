// Service Worker（service-worker.js）の、キャッシュの片付けと、個人データを保存しない約束。
// 偽の self・caches・fetch を渡した vm の中で、イベントのハンドラを直接動かして確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../../service-worker.js', import.meta.url), 'utf8');

/** service-worker.js を読み込み、登録されたハンドラを返す。caches.keys() は names を返す */
function load(names) {
  const handlers = {};
  const deleted = [];
  const ctx = vm.createContext({
    self: { addEventListener: (type, fn) => { handlers[type] = fn; }, clients: { claim() {} } },
    caches: {
      keys: async () => names,
      delete: async (name) => { deleted.push(name); return true; },
      open: async () => ({ put: async () => {}, addAll: async () => {} }),
      match: async () => undefined,
    },
    location: { origin: 'https://x.test' },
    fetch: async () => new Response('ok', { status: 200 }),
    URL, Request, Response, Promise, Math, Date, Object, Array, String, JSON,
  });
  vm.runInContext(SRC, ctx);
  return { handlers, deleted };
}

test('古いキャッシュは、このアプリ（deadline-tracker-）のものだけ消す。同じオリジンの他のアプリのキャッシュは消さない', async () => {
  const current = /const CACHE_NAME = "([^"]+)"/.exec(SRC)[1]; // 今のキャッシュ名（版を上げるたびに変わるので、ソースから読む）
  const { handlers, deleted } = load(['deadline-tracker-v0', current, 'other-app-v1', 'shared-cache']);
  let waiting;
  handlers.activate({ waitUntil: (p) => { waiting = p; } });
  await waiting;
  assert.deepEqual(deleted, ['deadline-tracker-v0'], '今のキャッシュと、他のアプリのキャッシュは残す');
});

test('締切データ（/api/）と購読用の .ics（/ics/）は、Service Worker が取り扱わない（保存もしない）', () => {
  const { handlers } = load([]);
  for (const url of ['https://x.test/api/data', 'https://x.test/api/ics?dayHour=9', 'https://x.test/ics/secret-token.ics']) {
    let responded = false;
    handlers.fetch({ request: { method: 'GET', url }, respondWith: () => { responded = true; } });
    assert.equal(responded, false, `${url} は素通し（キャッシュしない）`);
  }
  let responded = false;
  handlers.fetch({ request: { method: 'GET', url: 'https://x.test/index.html' }, respondWith: () => { responded = true; } });
  assert.equal(responded, true, '画面の殻（index.html）は取り扱う');
});

/** fetch ハンドラを動かし、{ response, cached }（cache.put された [キー, 応答]）を返す。net は fetch の挙動、hit は caches.match の結果（または Map/関数） */
async function runFetch(url, { net, hit, mode, headers, putError } = {}) {
  const handlers = {};
  const cached = [];
  const ctx = vm.createContext({
    self: { addEventListener: (type, fn) => { handlers[type] = fn; }, clients: { claim() {} } },
    caches: {
      keys: async () => [], delete: async () => true,
      open: async () => ({
        put: async (k, v) => {
          if (putError) throw putError;
          cached.push([k, v]);
        },
        addAll: async () => {},
      }),
      match: async (req, opts) => {
        const reqUrl = typeof req === 'string' ? req : req.url;
        ctx.__matchArgs = { url: reqUrl, opts };
        if (typeof hit === 'function') return hit(reqUrl, opts);
        return hit;
      },
    },
    location: { origin: 'https://x.test', href: 'https://x.test/service-worker.js' },
    fetch: net,
    URL, Request, Response, Promise, Math, Date, Object, Array, String, JSON,
  });
  vm.runInContext(SRC, ctx);
  let response; const waits = [];
  handlers.fetch({
    request: { method: 'GET', url, mode, headers: headers ? new Headers(headers) : new Headers() },
    respondWith: (p) => { response = p; },
    waitUntil: (p) => waits.push(p),
  });
  const res = await response;
  await Promise.all(waits);
  return { res, cached, ctx };
}

test('オンライン: 正常な応答だけを保存する。クエリ（?_=時刻）は外した1件として保存し、404 などは保存しない', async () => {
  let r = await runFetch('https://x.test/index.html?_=123', { net: async () => new Response('<html>', { status: 200 }) });
  assert.equal(await r.res.text(), '<html>');
  assert.deepEqual(r.cached.map(([k]) => k), ['https://x.test/index.html'], 'クエリを外した1件');
  r = await runFetch('https://x.test/nothing.js', { net: async () => new Response('nf', { status: 404 }) });
  assert.equal(r.res.status, 404, '404 はそのまま返す');
  assert.deepEqual(r.cached, [], '404 は保存しない');
});

test('オフライン: 通信できないときは、保存済みの殻を（クエリを無視して）返す。無ければ、白紙にせず理由を 503 で返す', async () => {
  const cachedPage = new Response('cached', { status: 200 });
  let r = await runFetch('https://x.test/?export=all', { net: async () => { throw new TypeError('offline'); }, hit: cachedPage });
  assert.equal(await r.res.text(), 'cached');
  assert.equal(r.ctx.__matchArgs.opts.ignoreSearch, true, '?export=all などクエリ付きでも同じページを返す');
  r = await runFetch('https://x.test/never-opened.html', { net: async () => { throw new TypeError('offline'); }, hit: undefined });
  assert.equal(r.res.status, 503);
  assert.match(await r.res.text(), /オフライン/);
  assert.match(r.res.headers.get('Content-Type'), /^text\/plain/);
});

test('POST など GET 以外・別オリジン（フォントなど）には関与しない', () => {
  const { handlers } = load([]);
  let responded = false;
  handlers.fetch({ request: { method: 'POST', url: 'https://x.test/index.html' }, respondWith: () => { responded = true; } });
  handlers.fetch({ request: { method: 'GET', url: 'https://fonts.gstatic.com/x.woff2' }, respondWith: () => { responded = true; } });
  assert.equal(responded, false);
});

test('転送済みの応答（redirected: true）とオフラインの /index.html 起動を壊さない（#247）', async () => {
  // 1. manifest.webmanifest の start_url と shortcuts は ./ を使う（Cloudflare の /index.html → / 転送を避ける）
  const manifest = JSON.parse(readFileSync(new URL('../../manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(manifest.start_url, './');
  for (const sc of manifest.shortcuts) {
    assert.ok(!sc.url.includes('index.html'), `shortcut url に index.html が残っている: ${sc.url}`);
  }

  // 2. CORE_FILES には ./ を入れ、転送される ./index.html は入れない
  const core = /const CORE_FILES = \[([\s\S]*?)\];/.exec(SRC);
  assert.ok(core);
  const files = [...core[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(files.includes('./'));
  assert.ok(!files.includes('./index.html'), '転送済みの応答がキャッシュされないよう ./index.html は含めない');

  // 3. オンラインで転送された応答（redirected: true）を受け取っても、そのまま返すだけでキャッシュしない
  const redirectedRes = new Response('<html>', { status: 200 });
  Object.defineProperty(redirectedRes, 'redirected', { value: true });
  const online = await runFetch('https://x.test/index.html', { net: async () => redirectedRes });
  assert.equal(online.res.status, 200);
  assert.deepEqual(online.cached, [], 'redirected: true の応答はキャッシュしない');

  // 4. オフラインで /index.html や /index.html?action=add を開いたとき、キャッシュにある ./ を返す
  const shell = new Response('shell-root', { status: 200 });
  const store = (reqUrl) => (reqUrl === 'https://x.test/' ? shell.clone() : undefined);
  for (const target of ['https://x.test/index.html', 'https://x.test/index.html?action=add', 'https://x.test/?action=week']) {
    const off = await runFetch(target, { mode: 'navigate', net: async () => { throw new TypeError('offline'); }, hit: store });
    assert.equal(off.res.status, 200, target);
    assert.equal(await off.res.text(), 'shell-root', target);
    assert.equal(off.res.redirected, false, target);
  }

  // 5. 古いキャッシュに redirected: true の /index.html が残っていても使わず、./ の非転送応答を返す
  const poisonedStore = (reqUrl) => {
    if (reqUrl.startsWith('https://x.test/index.html')) {
      const bad = new Response('poisoned', { status: 200 });
      Object.defineProperty(bad, 'redirected', { value: true });
      return bad;
    }
    if (reqUrl === 'https://x.test/') return shell.clone();
    return undefined;
  };
  const rescued = await runFetch('https://x.test/index.html?action=add', {
    mode: 'navigate',
    net: async () => { throw new TypeError('offline'); },
    hit: poisonedStore,
  });
  assert.equal(rescued.res.status, 200);
  assert.equal(await rescued.res.text(), 'shell-root');
  assert.equal(rescued.res.redirected, false);

  // 6. 未保存の別ページ（/never-opened.html 等）の navigate は引き続き 503
  const missing = await runFetch('https://x.test/never-opened.html', {
    mode: 'navigate',
    net: async () => { throw new TypeError('offline'); },
    hit: store,
  });
  assert.equal(missing.res.status, 503);
});

test('206 応答・Range リクエストはキャッシュせず、cache.put 失敗時も未処理エラーにならない（#268）', async () => {
  const partial = await runFetch('https://x.test/assets/sound.mp3', {
    net: async () => new Response('part', { status: 206 }),
  });
  assert.equal(partial.res.status, 206);
  assert.deepEqual(partial.cached, [], '206 Partial Content はキャッシュしない');

  const ranged = await runFetch('https://x.test/assets/sound.mp3', {
    headers: { Range: 'bytes=0-99' },
    net: async () => new Response('full', { status: 200 }),
  });
  assert.equal(ranged.res.status, 200);
  assert.deepEqual(ranged.cached, [], 'Range リクエストはキャッシュしない');

  const quota = await runFetch('https://x.test/js/app.js', {
    net: async () => new Response('console.log(1)', { status: 200 }),
    putError: new DOMException('Quota exceeded', 'QuotaExceededError'),
  });
  assert.equal(quota.res.status, 200);
  assert.equal(await quota.res.text(), 'console.log(1)');
});


