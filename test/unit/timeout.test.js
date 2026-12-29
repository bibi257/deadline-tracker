// 外への通信の時間切れ。偽の fetch では「待ち続ける通信が本当に切れるか」を確かめられないので、応答しない手元のサーバーに、本物の fetch でつなぐ。
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import worker from '../../worker/src/index.js';
import { postDiscord } from '../../worker/src/digest.js';
import { fetchChannel, fetchImage } from '../../worker/src/discord.js';
import { DISCORD_TIMEOUT_MS, GOOGLE_TIMEOUT_MS } from '../../worker/src/http.js';
import { CRON_MAIL_EVENING, runScheduled } from '../../worker/src/jobs.js';
import { getAccessToken, sendGmail } from '../../worker/src/mail.js';
import { parseNow } from '../../worker/src/time.js';
import { createD1 } from '../support/d1Shim.js';

const HOOK = 'https://discord.com/api/webhooks/123456/SECRET-TOKEN-xyz';
const CFG = { clientId: 'cid-123', clientSecret: 'CLIENT-SECRET-xyz', refreshToken: 'REFRESH-TOKEN-abc', to: 'me@example.com', from: 'me@example.com' };
const MAIL = { subject: 's', body: 'b', nowMs: 0, messageId: 'm' };
const sleep = async () => {};

let server;
let waits; // AbortSignal.timeout に渡された時間（ミリ秒）。テストでは短くして待つ
before(async () => {
  // /hang は応答しない。/stall は 200 と本文の途中まで返して止まる
  server = createServer((req, res) => {
    if (req.url === '/stall') {
      res.writeHead(200, { 'Content-Type': req.headers['x-type'] || 'application/json' });
      res.write('[');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  waits = [];
  const real = AbortSignal.timeout.bind(AbortSignal);
  mock.method(AbortSignal, 'timeout', (ms) => { waits.push(ms); return real(60); });
  mock.method(console, 'log', () => {});
  mock.method(console, 'error', () => {});
});
afterEach(() => mock.restoreAll());

/** answers を順に使う fetch。'hang'・'stall' は手元のサーバーへ本当につなぎ、それ以外は JSON の応答にする。使い切ったら最後の値を続ける */
function net(...answers) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push(String(url));
    const a = answers[Math.min(calls.length, answers.length) - 1];
    if (a !== 'hang' && a !== 'stall') return Response.json(a);
    const type = String(url).includes('cdn.') ? { 'x-type': 'image/png' } : {};
    return fetch(`http://127.0.0.1:${server.address().port}/${a}`, { signal: init.signal, headers: type });
  };
  return { calls, fetchFn };
}

test('Discord への送信: 応答が無ければ15秒で切る。届いた可能性があるので、やり直さない', async () => {
  const n = net('hang');
  const e = await postDiscord(HOOK, [{ content: 'a' }, { content: 'b' }], { fetchFn: n.fetchFn, sleep }).catch((x) => x);
  assert.match(e.message, /時間切れ。届いている可能性があります/);
  assert.doesNotMatch(e.message, /SECRET-TOKEN|webhooks/);
  assert.equal(n.calls.length, 1);
  assert.deepEqual(waits, [DISCORD_TIMEOUT_MS]);
  assert.equal(DISCORD_TIMEOUT_MS, 15_000);
});

test('Gmail の送信: 応答が無ければ30秒で切る。届いた可能性があるので、やり直さない', async () => {
  const n = net({ access_token: 'ya29.FAKE' }, 'hang');
  const e = await sendGmail(CFG, MAIL, { fetchFn: n.fetchFn, sleep }).catch((x) => x);
  assert.match(e.message, /Gmail から応答がありませんでした（時間切れ。届いている可能性があります）/);
  assert.equal(n.calls.length, 2, '認証1回・送信1回だけ');
  assert.deepEqual(waits, [GOOGLE_TIMEOUT_MS, GOOGLE_TIMEOUT_MS]);
  assert.equal(GOOGLE_TIMEOUT_MS, 30_000);
});

test('Gmail の送信: 成功の応答のあと本文が途中で止まっても、送信済みとして扱う（失敗にすると、届いたのに届いていないと知らせるため）', async () => {
  const n = net({ access_token: 'ya29.FAKE' }, 'stall');
  assert.equal(await sendGmail(CFG, MAIL, { fetchFn: n.fetchFn, sleep }), null);
});

test('Google の認証: 応答が無いときも、本文が途中で止まったときも、やり直す。続いたら時間切れと伝える', async () => {
  const ok = net('hang', 'stall', { access_token: 'ya29.FAKE' });
  assert.equal(await getAccessToken(CFG, { fetchFn: ok.fetchFn, sleep, retries: 2 }), 'ya29.FAKE');
  const bad = net('stall');
  const e = await getAccessToken(CFG, { fetchFn: bad.fetchFn, sleep, retries: 1 }).catch((x) => x);
  assert.equal(e.message, 'Google の認証サーバーに接続できませんでした（時間切れ）');
  assert.equal(bad.calls.length, 2);
});

test('Google の認証: 成功の応答の本文が壊れていたときも、やり直す', async () => {
  let n = 0;
  const fetchFn = async () => (n++ ? Response.json({ access_token: 'ya29.FAKE' }) : new Response('{"access_'));
  assert.equal(await getAccessToken(CFG, { fetchFn, sleep, retries: 1 }), 'ya29.FAKE');
});

test('Discord の読み取り: 応答が無いときも、本文が途中で止まったときも、やり直す（読むだけなので二重にならない）', async () => {
  const opts = { token: 't', sleep };
  const ok = net('hang', 'stall', []);
  assert.deepEqual(await fetchChannel('1', '0', { ...opts, fetchFn: ok.fetchFn }), { messages: [], truncated: false });
  const bad = net('stall');
  await assert.rejects(fetchChannel('1', '0', { ...opts, fetchFn: bad.fetchFn }), /Discord への接続に失敗しました（時間切れ）/);
  assert.equal(bad.calls.length, 4);
});

test('画像の取得: 縮めた画像の受信が途中で止まったら、次の候補を試す。どれも読めなければ例外にする', async () => {
  const photo = { content_type: 'image/png', width: 3000, height: 100, size: 6, url: 'https://cdn.discordapp.com/a.png' };
  const env = (n) => ({ DISCORD_BOT_TOKEN: 't', DISCORD_CHANNELS: '1:連絡', FETCH: n.fetchFn, SLEEP: sleep });
  const png = async () => new Response(new Uint8Array([1, 2]), { headers: { 'Content-Type': 'image/png' } });
  const n = net({ attachments: [photo] }, 'hang', 'stall');
  const e = env(n);
  e.FETCH = (url, init) => (n.calls.length === 3 ? png() : n.fetchFn(url, init));
  assert.deepEqual(await fetchImage(e, '5', 0), { type: 'image/png', bytes: new Uint8Array([1, 2]) });
  await assert.rejects(fetchImage(env(net({ attachments: [photo] }, 'stall')), '5', 0), /画像を読めないか/);
});

test('夜の定時処理: Gmail が応答しなくても Discord に知らせ、夜の再通知まで進み、メールだけが失敗として記録に残る', async () => {
  const at = parseNow('2026-01-29 20:23') / 1000;
  const google = net({ access_token: 'ya29.FAKE' }, 'hang');
  const posts = [];
  const env = {
    DB: createD1(), APP_KEY: 'k'.repeat(32), NOW: () => at, SLEEP: sleep, DISCORD_WEBHOOK_URL: HOOK,
    GOOGLE_CLIENT_ID: CFG.clientId, GOOGLE_CLIENT_SECRET: CFG.clientSecret, GOOGLE_REFRESH_TOKEN: CFG.refreshToken, MAIL_TO: CFG.to,
    FETCH: async (url, init) => {
      if (!url.startsWith('https://discord.com/')) return google.fetchFn(url, init);
      posts.push(JSON.parse(init.body).content);
      return new Response(null, { status: 204 });
    },
  };
  await worker.fetch(new Request('https://x.test/api/health'), env);
  const items = [{ id: 'a', title: '架空の課題', due: '2026-01-29T14:00:00.000Z' }];
  await env.DB.prepare("INSERT INTO docs (id, json, rev, saved_at) VALUES ('main', ?, 1, 0)").bind(JSON.stringify({ items })).run();
  await assert.rejects(runScheduled(CRON_MAIL_EVENING, env, at), /Gmail から応答がありませんでした/);
  assert.match(posts[0], /締切のメールを送れませんでした（Worker）： Gmail から応答がありませんでした/);
  assert.ok(posts.slice(1).some((t) => t.includes('架空の課題')), '夜の再通知は届く');
  const { results } = await env.DB.prepare('SELECT kind, ok FROM notify_log ORDER BY kind').all();
  assert.deepEqual(results.map((r) => [r.kind, r.ok]), [['evening', 1], ['mail-evening', 0]]);
});
