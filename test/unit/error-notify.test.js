// サーバーのエラーを、エラー用の Webhook で Discord に知らせる（worker/src/error-notify.js）。Discord は偽の fetch で受ける。
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { describeError, sendErrorTest } from '../../worker/src/error-notify.js';
import { CRON_DIGEST, CRON_MAIL_EVENING, CRON_MAIL_MORNING } from '../../worker/src/jobs.js';
import { parseNow } from '../../worker/src/time.js';
import { createD1 } from '../support/d1Shim.js';

let errorLog;
before(() => {
  mock.method(console, 'log', () => {});
  errorLog = mock.method(console, 'error', () => {});
});
after(() => mock.restoreAll());

const KEY = 'k'.repeat(32);
const FEED_TOKEN = 'FEED-TOKEN-secret-0123456789';
const MAIN = 'https://discord.com/api/webhooks/1/MAIN-SECRET';
const ERR = 'https://discord.com/api/webhooks/2/ERROR-SECRET';
const GOOGLE = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec', GOOGLE_REFRESH_TOKEN: 'rt', MAIL_TO: 'me@example.com' };
const TITLE = '架空のひみつの課題';

/** posts に、送り先（main・error）と文を記録する。status は、送り先ごとの応答 */
async function setup(extra = {}, status = {}) {
  const clock = { t: parseNow('2026-01-30 06:47') / 1000 };
  const posts = [];
  const env = {
    DB: createD1(), APP_KEY: KEY, FEED_TOKEN, NOW: () => clock.t, SLEEP: async () => {}, DISCORD_WEBHOOK_URL: MAIN, DISCORD_ERROR_WEBHOOK_URL: ERR,
    FETCH: async (url, init) => {
      if (!url.startsWith('https://discord.com/')) return Response.json({ error: 'invalid_grant' }, { status: 400 }); // Google は、いつも認証エラー
      const to = url === ERR ? 'error' : 'main';
      const body = JSON.parse(init.body);
      posts.push({ to, text: body.content, mentions: body.allowed_mentions });
      if (status[to] instanceof Error) throw status[to];
      return new Response(null, { status: status[to] ?? 204 });
    },
    ...extra,
  };
  const waiting = [];
  const ctx = { waitUntil: (p) => waiting.push(p) };
  const call = async (method, path, key = KEY) => {
    const res = await worker.fetch(new Request(`https://x.test${path}`, { method, headers: { 'CF-Connecting-IP': '1.1.1.1', ...(key ? { Authorization: `Bearer ${key}` } : {}) } }), env, ctx);
    await Promise.all(waiting.splice(0));
    return res;
  };
  await call('GET', '/api/health');
  await env.DB.prepare("INSERT INTO docs (id, json, rev, saved_at) VALUES ('main', ?, 1, 0)").bind(JSON.stringify({ items: [{ id: 'a', title: TITLE, due: '2026-01-30T03:00:00.000Z' }] })).run();
  const cron = (c) => worker.scheduled({ cron: c }, env, ctx);
  const breakDoc = () => env.DB.prepare("UPDATE docs SET json = ? WHERE id = 'main'").bind(`{"items":[${TITLE}`).run();
  return { env, clock, posts, call, cron, breakDoc, errors: () => posts.filter((p) => p.to === 'error'), mains: () => posts.filter((p) => p.to === 'main') };
}

test('API の 500 は、エラー用にだけ知らせる。場所と種類だけで、締切の内容・鍵は載せない', async () => {
  const s = await setup();
  await s.breakDoc();
  assert.equal((await s.call('GET', '/api/feed')).status, 500);
  assert.equal(s.posts.length, 1);
  assert.equal(s.posts[0].to, 'error');
  assert.match(s.posts[0].text, /^🚨 サーバーでエラーが起きました（2026-01-30 06:47）\n- \*\*API（GET \/api\/feed）\*\*：SyntaxError（/);
  assert.doesNotMatch(s.posts[0].text, new RegExp(`架空|ひみつ|SECRET|${KEY}`));
  assert.deepEqual(s.posts[0].mentions, { parse: [] });
});

test('応答は、知らせの送信を待たない（裏で送りきる）', async () => {
  const s = await setup({ FETCH: () => new Promise(() => {}) }); // 送信が終わらない
  await s.breakDoc();
  const waiting = [];
  const res = await worker.fetch(new Request('https://x.test/api/feed', { headers: { Authorization: `Bearer ${KEY}` } }), s.env, { waitUntil: (p) => waiting.push(p) });
  assert.equal(res.status, 500);
  assert.equal(waiting.length, 1);
});

test('同じエラーは6時間に1回。別のエラーは、合わせて1時間に10通まで', async () => {
  const s = await setup();
  await s.breakDoc();
  for (let i = 0; i < 5; i++) await s.call('GET', '/api/feed');
  assert.equal(s.errors().length, 1);
  s.clock.t += 6 * 3600 - 1;
  await s.call('GET', '/api/feed');
  assert.equal(s.errors().length, 1);
  s.clock.t += 1;
  await s.call('GET', '/api/feed');
  assert.equal(s.errors().length, 2);

  s.posts.length = 0;
  s.clock.t += 3600;
  s.env.DB = { ...s.env.DB, batch: async () => { throw new Error('D1_ERROR: down'); } }; // どの API でも失敗する
  for (let i = 0; i < 15; i++) await s.call('GET', `/api/${'abcdefghijklmno'[i]}`);
  assert.equal(s.errors().length, 10);
  assert.match(s.errors()[9].text, /しばらく（最大1時間）お知らせを止めます/);
  s.clock.t += 3600;
  await s.call('GET', '/api/zzz');
  assert.equal(s.errors().length, 11, '1時間たてば、また知らせる');
});

test('回数は D1 にも残すので、Worker が起動し直しても、同じエラーをまた知らせない', async () => {
  const s = await setup();
  await s.breakDoc();
  await s.call('GET', '/api/feed');
  s.env.DB = { ...s.env.DB }; // 起動し直すと、Worker の中の控えは消える
  await s.call('GET', '/api/feed');
  assert.equal(s.errors().length, 1);
});

test('D1 が落ちていても知らせる。続いても、起動している間は1回だけ', async () => {
  const down = () => { throw new Error('D1_ERROR: storage is unavailable'); };
  const s = await setup();
  s.env.DB = { prepare: down, batch: async () => down() };
  for (let i = 0; i < 3; i++) assert.equal((await s.call('GET', '/api/data')).status, 500);
  assert.equal(s.errors().length, 1);
  assert.match(s.errors()[0].text, /API（GET \/api\/data）\*\*：D1_ERROR: storage is unavailable/);
});

test('購読カレンダーの失敗は、URL の鍵を載せずに知らせる。ログには、送れなかったときも出さない', async () => {
  const s = await setup({}, { error: 404, main: 404 });
  await s.breakDoc();
  errorLog.mock.resetCalls();
  assert.equal((await s.call('GET', `/ics/${FEED_TOKEN}.ics`)).status, 500);
  assert.match(s.errors()[0].text, /購読カレンダー（\/ics）\*\*：SyntaxError/);
  assert.doesNotMatch(s.posts.map((p) => p.text).join(), /FEED-TOKEN|架空/);
  assert.equal(errorLog.mock.callCount(), 0);
});

test('定時のメールの失敗は、エラー用にだけ1回知らせる（通常の通知と二重に出さない）', async () => {
  const s = await setup(GOOGLE);
  await assert.rejects(s.cron(CRON_MAIL_MORNING), /invalid_grant/);
  assert.equal(s.mains().length, 0);
  assert.equal(s.errors().length, 1);
  assert.equal(s.errors()[0].text.split('\n').length, 2, '外側でもう一度受けた同じ例外を、足さない');
  assert.match(s.errors()[0].text, /締切のメールを送れませんでした\*\*：Google の認証に失敗しました（invalid_grant）/);
});

test('一覧を作れなかったときも、エラー用にだけ知らせる。2つの失敗は1通にまとめる', async () => {
  const s = await setup(GOOGLE);
  await s.breakDoc();
  await assert.rejects(s.cron(CRON_DIGEST));
  assert.deepEqual(s.posts.map((p) => p.to), ['error']);
  assert.match(s.posts[0].text, /締切一覧を作れませんでした\*\*：SyntaxError/);
  s.posts.length = 0;
  await assert.rejects(s.cron(CRON_MAIL_EVENING));
  assert.deepEqual(s.posts.map((p) => p.to), ['error']);
  assert.match(s.posts[0].text, /締切のメールを送れませんでした/);
  assert.match(s.posts[0].text, /夜の再通知を作れませんでした/);
});

test('通常の Webhook に送れなかったことも、エラー用に知らせる', async () => {
  const s = await setup({}, { main: 404 });
  await assert.rejects(s.cron(CRON_DIGEST), /HTTP 404/);
  assert.match(s.errors()[0].text, /定時の処理\*\*：Discord への送信に失敗しました（HTTP 404）/);
});

test('エラー用に送れなければ、通常の Webhook に送る。時間切れなら、届いたかもしれないので送らない。どちらも元の応答は変わらない', async () => {
  const s = await setup({}, { error: 404 });
  await s.breakDoc();
  assert.equal((await s.call('GET', '/api/feed')).status, 500);
  assert.deepEqual(s.posts.map((p) => p.to), ['error', 'main']);
  const t = await setup({}, { error: new DOMException('x', 'TimeoutError') });
  await t.breakDoc();
  assert.equal((await t.call('GET', '/api/feed')).status, 500);
  assert.deepEqual(t.posts.map((p) => p.to), ['error']);
});

test('未設定・URL の形でないときは、エラー用には何も送らず、メールの失敗は今までどおり通常の通知に出る', async () => {
  for (const value of [undefined, 'https://example.com/hook']) {
    const s = await setup({ ...GOOGLE, DISCORD_ERROR_WEBHOOK_URL: value });
    await assert.rejects(s.cron(CRON_MAIL_MORNING));
    assert.deepEqual(s.posts.map((p) => p.to), ['main']);
    assert.match(s.posts[0].text, /⚠️ 締切のメールを送れませんでした（Worker）/);
    await s.breakDoc();
    await s.call('GET', '/api/feed');
    assert.equal(s.posts.length, 1);
  }
});

test('入力の間違い・キー違い・成功した要求では知らせない', async () => {
  const s = await setup();
  assert.equal((await s.call('GET', '/api/data', 'x'.repeat(32))).status, 401);
  assert.equal((await s.call('GET', '/api/digest?kind=nope')).status, 400);
  assert.equal((await s.call('GET', '/api/data')).status, 200);
  assert.equal(s.posts.length, 0);
});

test('試し送り: 認証が要る。回数の上限に関係なく送り、未設定・形の間違い・送信の失敗は理由を返す（URL は返さない）', async () => {
  const s = await setup();
  assert.equal((await s.call('POST', '/api/error-test', null)).status, 401);
  for (let i = 0; i < 2; i++) assert.equal((await s.call('POST', '/api/error-test')).status, 200);
  assert.deepEqual(s.posts.map((p) => p.to), ['error', 'error']);
  const text = async (extra, status) => {
    const res = await (await setup(extra, status)).call('POST', '/api/error-test');
    return `${res.status} ${(await res.json()).error}`;
  };
  assert.match(await text({ DISCORD_ERROR_WEBHOOK_URL: undefined }), /^400 .*未設定/);
  assert.match(await text({ DISCORD_ERROR_WEBHOOK_URL: 'https://example.com/x' }), /^400 .*URL の形ではありません$/);
  const failed = await text({}, { error: 404 });
  assert.match(failed, /^502 .*HTTP 404/);
  assert.doesNotMatch(failed, /SECRET/);
});

test('describeError: 自分で組み立てた文と D1 の文だけを使い、ほかは種類とコードの場所だけにする', () => {
  assert.equal(describeError(new Error('Gmail に接続できませんでした')), 'Gmail に接続できませんでした');
  const e = new TypeError(`Cannot use 'in' operator to search for 'x' in ${TITLE}`);
  e.stack = `TypeError: ${e.message}\n    at async Object.buildIcs [as x] (file:///a/b/index.js:12:34)\n    at y (index.js:1:2)`;
  assert.equal(describeError(e), 'TypeError（Object.buildIcs index.js:12:34）');
  e.stack = `TypeError: ${e.message}\n    at index.js:5:6`;
  assert.equal(describeError(e), 'TypeError（index.js:5:6）');
  assert.equal(describeError('文字列'), 'Error');
  assert.equal(describeError(null), 'Error');
});

test('1時間上限を超えたあとに起きた未送信エラーは6時間抑制されず、1時間後に再発すれば通知される（#266）', async () => {
  const s = await setup();
  s.env.DB = { ...s.env.DB, batch: async () => { throw new Error('D1_ERROR: down'); } };
  // 10件の異なるエラーで1時間上限に達する
  for (let i = 0; i < 10; i++) await s.call('GET', `/api/cap${'abcdefghij'[i]}`);
  assert.equal(s.errors().length, 10);
  // 11件目の新規エラーは上限超過のため未送信。D1 にも err:<line> を書かない
  await s.call('GET', '/api/unsentaftercap');
  assert.equal(s.errors().length, 10);
  const supRow = await s.env.DB.prepare("SELECT k FROM limits WHERE k LIKE '%unsentaftercap%'").first();
  assert.equal(supRow, null, '未送信のエラーが limits に通知済みとして記録されないこと');
  // 1時間後（6時間未満）に同じエラーが再発したら通知される
  s.clock.t += 3600;
  await s.call('GET', '/api/unsentaftercap');
  assert.equal(s.errors().length, 11);
  assert.match(s.errors()[10].text, /\/api\/unsentaftercap/);
});

test('sendErrorTest 単体呼び出しでも Webhook 未設定・不正 URL で明確にエラーになる（#266）', () => {
  assert.throws(() => sendErrorTest({ DISCORD_ERROR_WEBHOOK_URL: '' }), /Webhook/);
  assert.throws(() => sendErrorTest({ DISCORD_ERROR_WEBHOOK_URL: 'https://example.com/nope' }), /Webhook/);
});

