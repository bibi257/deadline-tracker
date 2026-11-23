// 定時の処理（Cron）と、手動で試す API。送信先の Discord は、偽の fetch で受ける（実際には送らない）。
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../../worker/src/index.js';
import { CRON_DIGEST, CRON_MAIL_EVENING, CRON_MAIL_MORNING, IMPORT_STALE_SEC, importStaleNote, readConfig, runScheduled, sendDigest } from '../../worker/src/jobs.js';
import { pruneSnapshots, runMaintenance } from '../../worker/src/maintenance.js';
import { parseNow, fromJst, dateStr } from '../../worker/src/time.js';
import { createD1 } from '../support/d1Shim.js';

// Worker は「未設定のため送りません」などをログに出す。テスト中に出力が混ざると、node --test の結果の受け渡しが
// まれに壊れる（'Unable to deserialize cloned data' で、ファイルごと失敗する）ので、このファイルでは黙らせる
before(() => {
  mock.method(console, 'log', () => {});
  mock.method(console, 'error', () => {});
});
after(() => mock.restoreAll());

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const KEY = 'k'.repeat(32);
const HOOK = 'https://discord.com/api/webhooks/123456/SECRET-TOKEN-xyz';
const UID = '100000000000000001';
const MORNING = parseNow('2026-01-30 06:47') / 1000;

/** Discord に送った内容を記録する偽の fetch。status を並べておくと、その順に返す */
function fakeDiscord(...statuses) {
  const calls = [];
  const q = [...statuses];
  const fetchFn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(null, { status: q.length ? q.shift() : 204 });
  };
  return { calls, fetchFn };
}

async function setup(extra = {}, { data = JSON.parse(read('fixtures/data.json')) } = {}) {
  const clock = { t: MORNING };
  const discord = fakeDiscord();
  const env = {
    DB: createD1(), APP_KEY: KEY, NOW: () => clock.t, FETCH: discord.fetchFn, SLEEP: async () => {},
    DISCORD_WEBHOOK_URL: HOOK, DISCORD_USER_ID: UID, APP_URL: 'https://example.com/app', ...extra,
  };
  await worker.fetch(new Request('https://x.test/api/health'), env); // テーブルを作る（本番では fetch / scheduled が先に作る）
  if (data) {
    const put = await worker.fetch(new Request('https://x.test/api/data', {
      method: 'PUT', headers: { Authorization: `Bearer ${KEY}`, 'If-Match': '0', 'CF-Connecting-IP': '1.1.1.1' }, body: JSON.stringify(data),
    }), env);
    assert.equal(put.status, 201);
  }
  const call = async (method, path, key = KEY) => {
    const res = await worker.fetch(new Request(`https://x.test${path}`, {
      method, headers: { 'CF-Connecting-IP': '1.1.1.1', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    }), env);
    return { status: res.status, body: await res.json() };
  };
  return { env, clock, discord, call };
}

const dry = (calls) => calls.map((c) => `----- [DRY_RUN] 送信内容 -----\n${c.body.content}\n`).join('');

test('設定の読み取り: 前後の空白を除く。Discord の URL の形でなければ使わない。アプリの URL の末尾に / を足す', () => {
  const c = readConfig({ DISCORD_WEBHOOK_URL: `  ${HOOK}\n`, DISCORD_USER_ID: ` ${UID} `, APP_URL: 'https://example.com/app', DONE_LINKS: '0' });
  assert.deepEqual(c, { webhook: HOOK, webhookSet: true, appUrl: 'https://example.com/app/', mentionUserId: UID, doneLinks: false });
  assert.equal(readConfig({ DISCORD_WEBHOOK_URL: 'https://evil.example.com/hook' }).webhook, '');
  assert.equal(readConfig({ DISCORD_WEBHOOK_URL: 'http://discord.com/api/webhooks/1/x' }).webhook, '');
  assert.equal(readConfig({ DISCORD_WEBHOOK_URL: 'https://discord.com.evil.example/api/webhooks/1/x' }).webhook, '');
  assert.equal(readConfig({ DISCORD_WEBHOOK_URL: 'https://canary.discord.com/api/webhooks/1/x' }).webhook, 'https://canary.discord.com/api/webhooks/1/x');
  assert.equal(readConfig({ DISCORD_USER_ID: 'abc' }).mentionUserId, '');
  assert.deepEqual(readConfig({}), { webhook: '', webhookSet: false, appUrl: '', mentionUserId: '', doneLinks: true });
});

test('朝の Cron: 保存した締切データから締切一覧を作り、Webhook に送る', async () => {
  const { env, discord } = await setup({ APP_URL: 'https://example.com/app/', DISCORD_USER_ID: UID });
  const out = await runScheduled(CRON_DIGEST, env, MORNING);
  assert.equal(out.digest, discord.calls.length);
  assert.ok(discord.calls.every((c) => c.url === HOOK));
  assert.equal(dry(discord.calls), read('expected/digest-daily.txt').replace(/<@100000000000000001>/, `<@${UID}>`));
  assert.deepEqual(discord.calls[0].body.allowed_mentions, { parse: [], users: [UID] });
});

test('朝の Cron: Discord の取り込みが30時間以上成功していなければ、一覧の最後にその旨を添える', async () => {
  const CH = { DISCORD_CHANNELS: '100:締切' };
  const done = (env, at) => env.DB.prepare("INSERT INTO discord_batch (id, created_at, status, ids, cursors) VALUES (?, ?, 'done', '{}', '{}')").bind(`b${at}`, at).run();
  // 取り込みを使っていない（チャンネル未設定）・一度も成功していないときは、何も添えない
  const off = await setup();
  await done(off.env, MORNING - IMPORT_STALE_SEC - 10);
  assert.equal(await importStaleNote(off.env, MORNING), null);
  const never = await setup(CH);
  assert.equal(await importStaleNote(never.env, MORNING), null);
  // 昨夜（7時間前）に成功していれば添えない。30時間より前なら添える
  const ok = await setup(CH);
  await done(ok.env, MORNING - 7 * 3600);
  assert.equal(await importStaleNote(ok.env, MORNING), null);
  const stale = await setup(CH);
  await done(stale.env, MORNING - IMPORT_STALE_SEC - 3600);
  await stale.env.DB.prepare("INSERT INTO discord_batch (id, created_at, status, ids, cursors) VALUES ('f', ?, 'failed', '{}', '{}')").bind(MORNING - 3600).run();
  const note = await importStaleNote(stale.env, MORNING);
  assert.equal(note, '⚠️ Discord の取り込みが昨夜動いていません（最後の成功：1/28 23:47）。Claude Code のスケジュール済みタスクを確認してください');
  await runScheduled(CRON_DIGEST, stale.env, MORNING);
  const last = stale.discord.calls.at(-1).body;
  assert.equal(last.content, note);
  assert.deepEqual(last.allowed_mentions, { parse: [] });
});

test('Webhook が未設定・形が違うときは、何も送らない（エラーにもしない）', async () => {
  for (const extra of [{ DISCORD_WEBHOOK_URL: undefined }, { DISCORD_WEBHOOK_URL: 'https://evil.example.com/x' }]) {
    const { env, discord } = await setup(extra);
    assert.equal(await sendDigest(env, MORNING * 1000), null);
    assert.equal(discord.calls.length, 0);
  }
});

test('締切データがまだ無いときは、その旨を送る', async () => {
  const { env, discord } = await setup({}, { data: null });
  await runScheduled(CRON_DIGEST, env, MORNING);
  assert.equal(discord.calls.length, 1);
  assert.match(discord.calls[0].body.content, /締切データがまだ保存されていません/);
});

test('Discord が一時的に失敗したらやり直す。ずっと失敗したら例外にし、Cron の履歴に失敗として残す', async () => {
  const flaky = fakeDiscord(500, 429, 204, 204, 204, 204);
  const a = await setup({ FETCH: flaky.fetchFn });
  await runScheduled(CRON_DIGEST, a.env, MORNING);
  assert.ok(flaky.calls.length >= 3);
  const down = fakeDiscord(500, 500, 500, 500);
  const b = await setup({ FETCH: down.fetchFn });
  const e = await runScheduled(CRON_DIGEST, b.env, MORNING).catch((x) => x);
  assert.ok(e instanceof Error);
  assert.match(e.message, /HTTP 500/);
  assert.doesNotMatch(e.message, /SECRET-TOKEN/);
});

test('一覧を作る処理が失敗したら、失敗したことを Discord に知らせて例外にする', async () => {
  const { env, discord } = await setup();
  await env.DB.prepare("UPDATE docs SET json = '{壊れた' WHERE id = 'main'").run();
  await assert.rejects(runScheduled(CRON_DIGEST, env, MORNING));
  assert.equal(discord.calls.length, 1);
  assert.match(discord.calls[0].body.content, /締切一覧を作れませんでした/);
});

test('wrangler.jsonc の Cron の式が、コードの定数と同じ', () => {
  const text = readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.deepEqual(JSON.parse(text).triggers.crons, [CRON_DIGEST, CRON_MAIL_EVENING, CRON_MAIL_MORNING]);
  assert.equal(JSON.parse(text).triggers.crons.length, 3, '無料プランの Cron Triggers はアカウント全体で5本まで。このWorkerでは3本にまとめる');
});

test('Worker の scheduled() が、Cron の式に応じて動く。知らない式は何もしない', async () => {
  const { env, discord } = await setup();
  await worker.scheduled({ cron: CRON_DIGEST }, env);
  assert.ok(discord.calls.length > 0);
  const n = discord.calls.length;
  await worker.scheduled({ cron: '0 0 1 1 *' }, env);
  assert.equal(discord.calls.length, n);
});

test('GET /api/digest: 認証が要る。文面と設定の有無だけを返し、Webhook の URL・トークンは返さない', async () => {
  const { call, env } = await setup();
  assert.equal((await call('GET', '/api/digest', null)).status, 401);
  const r = await call('GET', '/api/digest');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.config, { webhook: 'ok', appUrl: true, mention: true });
  assert.match(r.body.chunks[0], /# 📋 締切トラッカー/);
  assert.deepEqual(r.body.warnings, []);
  // 文面にはメンションとしてユーザー ID が入るのが正しい。Webhook の URL とトークンは返さない
  assert.doesNotMatch(JSON.stringify(r.body), /SECRET-TOKEN|webhooks|123456\//);
  delete env.DISCORD_WEBHOOK_URL;
  assert.equal((await call('GET', '/api/digest')).body.config.webhook, 'unset');
  env.DISCORD_WEBHOOK_URL = 'https://evil.example.com/x';
  assert.equal((await call('GET', '/api/digest')).body.config.webhook, 'invalid');
});

test('POST /api/digest: 今すぐ送る。未設定は 400、Discord の失敗は 502（URL を含めない）', async () => {
  const { call, env, discord } = await setup();
  const r = await call('POST', '/api/digest');
  assert.equal(r.status, 200);
  assert.equal(r.body.sent, discord.calls.length);
  const unset = await setup({ DISCORD_WEBHOOK_URL: undefined });
  assert.equal((await unset.call('POST', '/api/digest')).status, 400);
  const down = fakeDiscord(500, 500, 500, 500);
  const bad = await setup({ FETCH: down.fetchFn });
  const f = await bad.call('POST', '/api/digest');
  assert.equal(f.status, 502);
  assert.doesNotMatch(JSON.stringify(f.body), /SECRET-TOKEN/);
  assert.equal(env.DISCORD_WEBHOOK_URL, HOOK);
});

// ---- 世代バックアップの間引き（prune_backups.py と同じ規則） ----

const NOW = parseNow('2026-03-15 12:00') / 1000;
const at = (s) => parseNow(s) / 1000;

test('間引き: 直近14日は全部、〜90日は週に1つ（その週の最新）、それ以前は月に1つ', () => {
  const list = [
    { id: 1, at: at('2026-03-15 11:00') }, { id: 2, at: at('2026-03-15 03:00') }, { id: 3, at: at('2026-03-02 09:00') }, // 14日以内（3/1 12:00 以降）
    { id: 4, at: at('2026-02-20 09:00') }, { id: 5, at: at('2026-02-19 09:00') }, // 同じ週（2/16〜2/22）→ 新しい 4 だけ
    { id: 6, at: at('2026-02-10 09:00') }, // 別の週
    { id: 7, at: at('2025-11-20 09:00') }, { id: 8, at: at('2025-11-05 09:00') }, // 90日より前・同じ月 → 新しい 7 だけ
    { id: 9, at: at('2025-10-30 09:00') }, // 別の月
  ];
  const { keep, drop } = pruneSnapshots(list, NOW);
  assert.deepEqual([...keep].sort((a, b) => a - b), [1, 2, 3, 4, 6, 7, 9]);
  assert.deepEqual([...drop].sort((a, b) => a - b), [5, 8]);
});

test('間引き: ISO 週は年またぎでも正しい（2025/12/29〜2026/1/4 は同じ週）', () => {
  const now = parseNow('2026-03-15 12:00') / 1000;
  const list = [{ id: 1, at: at('2026-01-02 09:00') }, { id: 2, at: at('2025-12-30 09:00') }, { id: 3, at: at('2025-12-28 09:00') }];
  // 1・2 は同じ週（ISO 2026年第1週）、3 は前の週。1/2 は 72 日前なので週単位
  assert.deepEqual(pruneSnapshots(list, now).drop, [2]);
});

test('runMaintenance: 古い世代バックアップを消し、期限切れの回数制限の記録も消す', async () => {
  const { env } = await setup({}, { data: null });
  await env.DB.batch([
    ...[['2026-03-15 11:00', 1], ['2026-02-20 09:00', 2], ['2026-02-19 09:00', 3]].map(([t, rev]) => env.DB.prepare('INSERT INTO snapshots (at, rev, json) VALUES (?, ?, ?)').bind(at(t), rev, '{}')),
    env.DB.prepare('INSERT INTO limits (k, n, until) VALUES (?, 1, ?)').bind('old', NOW - 10),
    env.DB.prepare('INSERT INTO limits (k, n, until) VALUES (?, 1, ?)').bind('new', NOW + 600),
  ]);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO notify_log (kind, day, at, ok) VALUES ('morning', ?, 0, 1)").bind(dateStr((NOW - 31 * 86400) * 1000)),
    env.DB.prepare("INSERT INTO notify_log (kind, day, at, ok) VALUES ('morning', ?, 0, 1)").bind(dateStr((NOW - 29 * 86400) * 1000)),
  ]);
  const out = await runMaintenance(env, NOW);
  assert.deepEqual(out, { snapshots: 1, kept: 2, limits: 1, notifyLog: 1 });
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM notify_log').first('n')), 1, '30日より古い通知の記録だけを消す');
  const left = (await env.DB.prepare('SELECT rev FROM snapshots ORDER BY rev').all()).results.map((r) => r.rev);
  assert.deepEqual(left, [1, 2]);
  assert.deepEqual((await env.DB.prepare('SELECT k FROM limits').all()).results.map((r) => r.k), ['new']);
  assert.ok(fromJst(2026, 1, 1) > 0);
});

// ---- 締切のメール（Gmail API で自分宛て） ----

const GOOGLE = { GOOGLE_CLIENT_ID: 'cid-123', GOOGLE_CLIENT_SECRET: 'CLIENT-SECRET-xyz', GOOGLE_REFRESH_TOKEN: 'REFRESH-TOKEN-abc', MAIL_TO: 'me@example.com' };

/** Google と Discord を URL で振り分ける偽の fetch。overrides[種類] に status を並べておくと、その順に返す */
function fakeNet(overrides = {}) {
  const calls = [];
  const q = Object.fromEntries(Object.entries(overrides).map(([k, v]) => [k, [...v]]));
  const fetchFn = async (url, init) => {
    const kind = url.includes('oauth2.googleapis') ? 'token' : url.includes('gmail.googleapis') ? 'send' : 'discord';
    calls.push({ kind, url, init });
    const o = q[kind]?.shift();
    if (o !== undefined) return new Response(JSON.stringify(o.body ?? {}), { status: o.status });
    if (kind === 'token') return new Response(JSON.stringify({ access_token: 'ya29.FAKE' }), { status: 200 });
    if (kind === 'send') return new Response(JSON.stringify({ id: 'gm-1' }), { status: 200 });
    return new Response(null, { status: 204 });
  };
  return { calls, fetchFn };
}

const sentRaw = (call) => Buffer.from(JSON.parse(call.init.body).raw, 'base64url').toString('utf8');
const decodedBody = (raw) => Buffer.from(raw.split('\r\n\r\n').slice(1).join('').replace(/\s/g, ''), 'base64').toString('utf8');
const subjectOf = (raw) => [...raw.match(/Subject: ([\s\S]*?)\r\nDate/)[1].matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map((m) => Buffer.from(m[1], 'base64').toString('utf8')).join('');

test('夜の Cron（20:23）は翌日分、朝の Cron（5:23）は当日分のメールを、自分宛てに送る', async () => {
  for (const [cron, at, subject, date] of [
    [CRON_MAIL_EVENING, '2026-01-29 20:23', '【締切トラッカー】1/30（金）の締切', '2026-01-30'],
    [CRON_MAIL_MORNING, '2026-01-30 05:23', '【締切トラッカー】1/30（金）の締切', '2026-01-30'],
  ]) {
    const net = fakeNet();
    const { env } = await setup({ ...GOOGLE, FETCH: net.fetchFn });
    const out = await runScheduled(cron, env, parseNow(at) / 1000);
    assert.equal(out.mail.subject, subject);
    const send = net.calls.find((c) => c.kind === 'send');
    const raw = sentRaw(send);
    assert.equal(subjectOf(raw), subject);
    assert.match(raw, /^From: me@example\.com\r\nTo: me@example\.com\r\n/);
    const body = decodedBody(raw);
    assert.match(body, /■ おすすめの順番（上位5件）/);
    assert.match(body, new RegExp(`この日付: ${date} `));
    assert.doesNotMatch(raw, /CLIENT-SECRET|REFRESH-TOKEN|ya29/);
    assert.equal(net.calls.filter((c) => c.kind === 'discord').length, cron === CRON_MAIL_EVENING ? 1 : 0, '夜の Cron だけ、メールのあとに夜の再通知を Discord へ送る。朝の Cron は Discord へ送らない');
  }
});

test('Gmail の設定が未設定・一部だけのとき、データが無いときは、何も送らない（エラーにもしない）', async () => {
  for (const extra of [{}, { ...GOOGLE, GOOGLE_REFRESH_TOKEN: undefined }, { ...GOOGLE, MAIL_TO: 'bad' }]) {
    const net = fakeNet();
    const { env } = await setup({ ...extra, FETCH: net.fetchFn });
    assert.equal((await runScheduled(CRON_MAIL_EVENING, env, MORNING)).mail, null);
    assert.equal(net.calls.filter((c) => c.kind !== 'discord').length, 0, 'Google には何も送らない（夜の再通知は Discord へ届く）');
  }
  const net = fakeNet();
  const { env } = await setup({ ...GOOGLE, FETCH: net.fetchFn }, { data: null });
  assert.equal((await runScheduled(CRON_MAIL_MORNING, env, MORNING)).mail, null);
  assert.equal(net.calls.length, 0);
});

test('メールの送信に失敗したら、Discord に知らせてから例外にする（認証情報は含めない）', async () => {
  const net = fakeNet({ token: [{ status: 400, body: { error: 'invalid_grant' } }] });
  const { env } = await setup({ ...GOOGLE, FETCH: net.fetchFn });
  const e = await runScheduled(CRON_MAIL_MORNING, env, MORNING).catch((x) => x);
  assert.match(e.message, /invalid_grant/);
  const notice = net.calls.filter((c) => c.kind === 'discord');
  assert.equal(notice.length, 1);
  const content = JSON.parse(notice[0].init.body).content;
  assert.match(content, /締切のメールを送れませんでした/);
  assert.doesNotMatch(`${content}${e.message}`, /REFRESH-TOKEN|CLIENT-SECRET|SECRET-TOKEN/);
});

test('GET /api/mail: 認証が要る。件名・本文・設定の有無だけを返す。target の値を検査する', async () => {
  const { call } = await setup({ ...GOOGLE });
  assert.equal((await call('GET', '/api/mail', null)).status, 401);
  const r = await call('GET', '/api/mail?target=tomorrow');
  assert.equal(r.status, 200);
  assert.equal(r.body.subject, '【締切トラッカー】1/31（土）の締切');
  assert.equal(r.body.target, '2026-01-31');
  assert.match(r.body.body, /^1\/31（土）の締切/);
  assert.deepEqual(r.body.config, { google: 'ok' });
  assert.doesNotMatch(JSON.stringify(r.body), /REFRESH-TOKEN|CLIENT-SECRET|cid-123|me@example\.com/);
  assert.equal((await call('GET', '/api/mail?target=bad')).status, 400);
  assert.equal((await (await setup({})).call('GET', '/api/mail')).body.config.google, 'unset');
  assert.equal((await (await setup({ GOOGLE_CLIENT_ID: 'x' })).call('GET', '/api/mail')).body.config.google, 'incomplete');
});

test('POST /api/mail: 今すぐ送る。未設定は 400、Google の失敗は 502（認証情報を含めない）', async () => {
  const net = fakeNet();
  const ok = await setup({ ...GOOGLE, FETCH: net.fetchFn });
  const r = await ok.call('POST', '/api/mail?target=today');
  assert.equal(r.status, 200);
  assert.equal(r.body.subject, '【締切トラッカー】1/30（金）の締切');
  assert.equal(net.calls.filter((c) => c.kind === 'send').length, 1);
  assert.equal((await (await setup({})).call('POST', '/api/mail')).status, 400);
  const bad = await setup({ ...GOOGLE, FETCH: fakeNet({ token: [{ status: 400, body: { error: 'invalid_grant' } }] }).fetchFn });
  const f = await bad.call('POST', '/api/mail');
  assert.equal(f.status, 502);
  assert.doesNotMatch(JSON.stringify(f.body), /REFRESH-TOKEN|CLIENT-SECRET/);
});

test('朝の Cron: DISCORD_USER_ID が未設定でも、送る本文すべてに allowed_mentions（誰もメンションしない）を付ける', async () => {
  const { env, discord } = await setup({ DISCORD_USER_ID: '' });
  await runScheduled(CRON_DIGEST, env, MORNING);
  assert.ok(discord.calls.length > 0);
  for (const c of discord.calls) assert.deepEqual(c.body.allowed_mentions, { parse: [], users: [] });
});


// ---- 夜の再通知・週次レビュー・掃除（Cron の本数を増やさないための振り分け） ----

const THU = '2026-01-29 20:23'; // 木曜
const SUN = '2026-02-01 20:23'; // 日曜

test('夜の Cron（20:23）: 月〜土は夜の再通知、日曜は週次レビューを Discord へ送る', async () => {
  const a = await setup();
  const out = await runScheduled(CRON_MAIL_EVENING, a.env, parseNow(THU) / 1000);
  assert.equal(out.review, 1);
  assert.match(a.discord.calls[0].body.content, /^<@100000000000000001> \n# 🌙 まだ終わっていません/);
  assert.equal(a.discord.calls.length, 1);

  const b = await setup();
  const w = await runScheduled(CRON_MAIL_EVENING, b.env, parseNow(SUN) / 1000);
  assert.equal(w.review, 2);
  assert.match(b.discord.calls[0].body.content, /^# 📅 来週の見通し/);
  assert.match(b.discord.calls[1].body.content, /^# 📈 先々の見通し/);
  for (const c of b.discord.calls) assert.deepEqual(c.body.allowed_mentions, { parse: [], users: [UID] });
});

test('夜の再通知: 対象が0件の日は、何も送らない（エラーにもしない）', async () => {
  const { env, discord } = await setup({}, { data: { items: [{ id: 'f', title: '来月', due: '2026-03-01T03:00:00.000Z' }] } });
  assert.equal((await runScheduled(CRON_MAIL_EVENING, env, parseNow(THU) / 1000)).review, 0);
  assert.equal(discord.calls.length, 0);
});

test('夜の再通知・週次レビュー: Webhook が未設定なら送らない。データが無いときも送らない（朝の一覧のような警告は出さない）', async () => {
  const none = await setup({ DISCORD_WEBHOOK_URL: '' });
  assert.equal((await runScheduled(CRON_MAIL_EVENING, none.env, parseNow(THU) / 1000)).review, null);
  assert.equal(none.discord.calls.length, 0);
  const empty = await setup({}, { data: null });
  assert.equal((await runScheduled(CRON_MAIL_EVENING, empty.env, parseNow(THU) / 1000)).review, 0);
  assert.equal((await runScheduled(CRON_MAIL_EVENING, empty.env, parseNow(SUN) / 1000)).review, 0);
  assert.equal(empty.discord.calls.length, 0);
});

test('朝の Cron（5:23）: メールのあとに世代バックアップの間引きと掃除を行う', async () => {
  const net = fakeNet();
  const { env } = await setup({ ...GOOGLE, FETCH: net.fetchFn });
  await env.DB.prepare('INSERT INTO limits (k, n, until) VALUES (?, 1, ?)').bind('auth:old', 1).run();
  const out = await runScheduled(CRON_MAIL_MORNING, env, parseNow('2026-01-30 05:23') / 1000);
  assert.equal(out.mail.subject, '【締切トラッカー】1/30（金）の締切');
  assert.ok(out.maintenance);
  assert.equal(await env.DB.prepare("SELECT COUNT(*) AS n FROM limits WHERE k = 'auth:old'").first('n'), 0, '期限切れの記録が消える');
});

test('1つの仕事が失敗しても、同じ Cron の残りは実行し、最後に例外を投げる（Cron の履歴に失敗として残る）', async () => {
  // 朝 5:23: メールが失敗しても、掃除は実行する
  const net = fakeNet({ token: [{ status: 400, body: { error: 'invalid_grant' } }] });
  const m = await setup({ ...GOOGLE, FETCH: net.fetchFn });
  await m.env.DB.prepare('INSERT INTO limits (k, n, until) VALUES (?, 1, ?)').bind('auth:old', 1).run();
  const e1 = await runScheduled(CRON_MAIL_MORNING, m.env, parseNow('2026-01-30 05:23') / 1000).catch((x) => x);
  assert.match(e1.message, /invalid_grant/);
  assert.equal(await m.env.DB.prepare("SELECT COUNT(*) AS n FROM limits WHERE k = 'auth:old'").first('n'), 0, '失敗のあとも掃除は実行された');

  // 夜 20:23: メールが失敗しても、夜の再通知は送る。Discord にはメール失敗の知らせも届く
  const net2 = fakeNet({ token: [{ status: 400, body: { error: 'invalid_grant' } }] });
  const n = await setup({ ...GOOGLE, FETCH: net2.fetchFn });
  const e2 = await runScheduled(CRON_MAIL_EVENING, n.env, parseNow(THU) / 1000).catch((x) => x);
  assert.match(e2.message, /invalid_grant/);
  const texts = net2.calls.filter((c) => c.kind === 'discord').map((c) => JSON.parse(c.init.body).content);
  assert.ok(texts.some((t) => /締切のメールを送れませんでした/.test(t)));
  assert.ok(texts.some((t) => /まだ終わっていません/.test(t)), 'メールが失敗しても夜の再通知は届く');
  assert.doesNotMatch(texts.join('') + e2.message, /REFRESH-TOKEN|CLIENT-SECRET|SECRET-TOKEN/);

  // 2つとも失敗したら、両方の理由を1つの例外にまとめる（秘密は含めない）
  const net3 = fakeNet({ token: [{ status: 400, body: { error: 'invalid_grant' } }] });
  const both = await setup({ ...GOOGLE, FETCH: async (url, init) => (String(url).includes('discord.com') ? new Response(null, { status: 500 }) : net3.fetchFn(url, init)) });
  const e3 = await runScheduled(CRON_MAIL_EVENING, both.env, parseNow(THU) / 1000).catch((x) => x);
  assert.ok(e3 instanceof AggregateError);
  assert.equal(e3.errors.length, 2);
  assert.match(e3.message, /invalid_grant/);
  assert.match(e3.message, /HTTP 500/);
  assert.doesNotMatch(e3.message, /SECRET-TOKEN/);
});

test('GET/POST /api/digest?kind=: 夜の再通知・週次レビューの文面を確かめる／今すぐ送る。kind が違えば 400', async () => {
  const t = await setup();
  t.clock.t = parseNow(THU) / 1000;
  const ev = await t.call('GET', '/api/digest?kind=evening');
  assert.equal(ev.status, 200);
  assert.match(ev.body.chunks[0], /# 🌙 まだ終わっていません/);
  const wk = await t.call('GET', '/api/digest?kind=weekly');
  assert.equal(wk.body.chunks.length, 2);
  assert.match((await t.call('GET', '/api/digest')).body.chunks[0], /# 📋 締切トラッカー/, '既定は朝の一覧');
  assert.equal((await t.call('GET', '/api/digest?kind=other')).status, 400);
  assert.equal((await t.call('GET', '/api/digest?kind=evening', null)).status, 401);
  const sent = await t.call('POST', '/api/digest?kind=weekly');
  assert.deepEqual(sent.body, { ok: true, sent: 2 });
  assert.equal(t.discord.calls.length, 2);
  assert.equal((await t.call('POST', '/api/digest?kind=other')).status, 400);
});

// ---- Cron の読み込みと CPU 時間（項目25） ----

/** D1 の「docs」を読む SQL の回数を数える包み（本物と同じように動かす） */
function countingDb(db) {
  const reads = [];
  return { reads, prepare: (sql) => { if (/FROM docs/.test(sql)) reads.push(sql); return db.prepare(sql); }, batch: (l) => db.batch(l), _raw: db._raw };
}

test('夜の Cron（20:23）は、締切データを D1 から1回だけ読み、メールと夜の通知（日曜は週次レビュー）で共有する', async () => {
  for (const at of [THU, SUN]) {
    const db = countingDb(createD1());
    const net = fakeNet();
    const { env, discord } = await setup({ ...GOOGLE, DB: db, FETCH: net.fetchFn });
    db.reads.length = 0; // 準備（保存）で読んだ分は数えない
    const out = await runScheduled(CRON_MAIL_EVENING, env, parseNow(at) / 1000);
    assert.equal(db.reads.length, 1, `${at}: docs を読むのは1回`);
    assert.ok(out.mail.subject && out.review >= 1, 'メールも夜の通知も送られる');
    assert.ok(net.calls.some((c) => c.kind === 'send'));
    assert.equal(discord.calls.length, 0, '送信先は fakeNet（setup の Discord ではない）');
  }
});

test('夜の Cron: 締切データの読み込みに失敗しても、メールの失敗も夜の通知の失敗も、それぞれ Discord に知らせて例外にする（共有しても握りつぶさない）', async () => {
  const net = fakeNet();
  const { env } = await setup({ ...GOOGLE, FETCH: net.fetchFn });
  await env.DB.prepare('UPDATE docs SET json = ? WHERE id = ?').bind('{壊れた JSON', 'main').run();
  await assert.rejects(() => runScheduled(CRON_MAIL_EVENING, env, parseNow(THU) / 1000), (e) => e instanceof AggregateError && e.errors.length === 2);
  const texts = net.calls.filter((c) => c.kind === 'discord').map((c) => JSON.parse(c.init.body).content);
  assert.ok(texts.some((t) => /メールを送れませんでした/.test(t)), 'メールの失敗を知らせる');
  assert.ok(texts.some((t) => /夜の再通知を作れませんでした/.test(t)), '夜の通知の失敗を知らせる');
});

test('メール・朝の一覧・夜の通知・週次レビューは、受け取ったデータを書き換えない（共有しても、互いに影響しない）', async () => {
  const { buildFeed } = await import('../../worker/src/feed.js');
  const { buildDigest } = await import('../../worker/src/digest.js');
  const { buildEvening, buildWeekly } = await import('../../worker/src/review.js');
  const { buildMailBody } = await import('../../worker/src/mail.js');
  const { zonedData } = await import('../../worker/src/time.js');
  const freeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(freeze); } return o; };
  for (const f of ['fixtures/data.json', 'fixtures/data-long.json', 'fixtures/data-ties.json', 'fixtures/data-old.json']) {
    const data = freeze(zonedData(JSON.parse(read(f))));
    const now = parseNow('2026-01-30 20:23');
    const opts = { now, appUrl: 'https://example.com/app/', mentionUserId: UID, doneLinks: true };
    // 凍結したデータに書き込むと TypeError になる（ES モジュールは strict）。どれも落ちなければ、書き換えていない
    buildDigest(data, opts);
    buildEvening(data, opts);
    buildWeekly(data, opts);
    buildMailBody(buildFeed(data, { now }).feed, '2026-01-31');
  }
});

/** 架空の大きめのデータ（締切300件〔うち繰り返し50件〕・完了の記録500件）。実在の名前は使わない */
function largeData(nowMs) {
  const cats = ['課題', '委員会A', 'バイト', '考査', '部活A', 'サブスクなど', 'その他'];
  const reps = ['weekly', 'biweekly', 'monthly', 'yearly'];
  const day = 86400000;
  const items = Array.from({ length: 300 }, (_, i) => {
    const it = {
      id: `i${i}`, title: `架空の課題${i}`, cat: cats[i % cats.length], due: new Date(nowMs + ((i % 60) - 20) * day + (i % 12) * 3600000).toISOString(),
      memo: i % 3 === 0 ? `メモ${i}\n¥${1000 + i}` : '', done: false, created: new Date(nowMs - 30 * day).toISOString(), seq: 1, repCount: 0, rep: 'none',
    };
    if (i < 50) { it.rep = reps[i % 4]; it.repDay = 1 + (i % 28); }
    if (i % 7 === 0) it.allDay = true;
    return it;
  });
  const completions = Array.from({ length: 500 }, (_, i) => ({
    id: `c${i}`, itemId: `i${i % 300}`, title: `架空の課題${i % 300}`, cat: cats[i % cats.length], due: new Date(nowMs - (i % 90) * day).toISOString(),
    doneAt: new Date(nowMs - (i % 90) * day + 3600000).toISOString(), lead: i % 40, kind: ['early', 'ontime', 'late'][i % 3], exp: 10, src: 'manual',
  }));
  return { items, templates: [], trash: [], categories: cats, catReminders: {}, catColors: {}, completions, expCarry: 0, updatedAt: new Date(nowMs).toISOString() };
}

test('大きめのデータ（締切300件・繰り返し50件・完了500件）で、通知の文面づくりの時間を測る（目安を超えたら警告するだけ。失敗にはしない）', async (t) => {
  const { buildFeed } = await import('../../worker/src/feed.js');
  const { buildDigest } = await import('../../worker/src/digest.js');
  const { buildEvening, buildWeekly } = await import('../../worker/src/review.js');
  const { buildMailBody } = await import('../../worker/src/mail.js');
  const { zonedData } = await import('../../worker/src/time.js');
  const now = parseNow('2026-01-25 20:23'); // 日曜（週次レビューが走る日）
  const data = zonedData(largeData(now));
  const opts = { now, appUrl: 'https://example.com/app/', mentionUserId: UID, doneLinks: true };
  const jobs = {
    朝の一覧: () => buildDigest(data, opts).content,
    夜の再通知: () => buildEvening(data, opts),
    週次レビュー: () => buildWeekly(data, opts).join('\n'),
    メール本文: () => buildMailBody(buildFeed(data, { now }).feed, '2026-01-26'),
  };
  const RUNS = 10, LIMIT_MS = 5;
  const first = {}, warm = {};
  for (const [name, fn] of Object.entries(jobs)) {
    assert.ok(String(fn()).length > 100, `${name}: 文面ができる`); // 同時に、最初の1回の時間も測る（Cron は毎回新しい実行なので、慣れていない1回目が実際に近い）
    let t0 = performance.now();
    fn();
    first[name] = performance.now() - t0;
    t0 = performance.now();
    for (let i = 0; i < RUNS; i++) fn();
    warm[name] = (performance.now() - t0) / RUNS;
    t.diagnostic(`${name}: 1回あたり ${warm[name].toFixed(2)}ms（続けて${RUNS}回の平均）／ もう1回 ${first[name].toFixed(2)}ms`);
  }
  // Cron 1回ぶん（それぞれ別の実行で、CPU 時間の上限 10ms も別々に当たる）。D1 の読み込みと JSON の解析は含まない
  const crons = {
    '朝 6:47（朝の一覧）': ['朝の一覧'],
    '夜 20:23 月〜土（メール＋夜の再通知）': ['メール本文', '夜の再通知'],
    '夜 20:23 日曜（メール＋週次レビュー）': ['メール本文', '週次レビュー'],
  };
  for (const [name, list] of Object.entries(crons)) {
    const sum = list.reduce((n, k) => n + warm[k], 0);
    t.diagnostic(`${name}: 合計 ${sum.toFixed(2)}ms（目安 ${LIMIT_MS}ms。Node と Workers の速さは同じではない）`);
    if (sum > LIMIT_MS) t.diagnostic(`⚠️ ${name} は目安（${LIMIT_MS}ms）を超えました。無料プランの CPU 時間の上限は 10ms です`);
  }
});

// ---- 定時の通知が届いたかの記録（notify_log） ----

const logRows = async (env) => (await env.DB.prepare('SELECT kind, day, ok FROM notify_log ORDER BY day, kind').all()).results;

test('通知の記録: Cron で送れたら ok = 1 になり、GET /api/notify-log に最新の成功の時刻が出る', async () => {
  const { env, call } = await setup();
  await runScheduled(CRON_DIGEST, env, MORNING);
  assert.deepEqual(await logRows(env), [{ kind: 'morning', day: '2026-01-30', ok: 1 }]);
  const r = await call('GET', '/api/notify-log');
  assert.equal(r.status, 200);
  assert.equal(r.body.last.morning, MORNING);
  assert.equal(r.body.last.evening, null);
  assert.deepEqual(r.body.failures, []);
  assert.equal((await call('GET', '/api/notify-log', null)).status, 401, '認証が要る');
});

test('通知の記録: 同じ日の同じ通知は、2回目を送らない（Cron が2回動いても二重に届かない）', async () => {
  const { env, discord } = await setup();
  await runScheduled(CRON_DIGEST, env, MORNING);
  const n = discord.calls.length;
  const out = await runScheduled(CRON_DIGEST, env, MORNING + 30);
  assert.deepEqual(out.digest, { skipped: true });
  assert.equal(discord.calls.length, n);
});

test('通知の記録: 届かなかった通知は ok = 0 のまま残り、次に届いた通知の末尾に1行で出る', async () => {
  const { env, clock } = await setup();
  const fail = fakeDiscord(500, 500, 500, 500);
  env.FETCH = fail.fetchFn;
  await assert.rejects(runScheduled(CRON_DIGEST, env, MORNING));
  assert.deepEqual(await logRows(env), [{ kind: 'morning', day: '2026-01-30', ok: 0 }]);
  const next = fakeDiscord();
  env.FETCH = next.fetchFn;
  clock.t = MORNING + 86400;
  await runScheduled(CRON_DIGEST, env, MORNING + 86400);
  const last = next.calls.at(-1).body;
  assert.equal(last.content, '⚠️ 届いていない通知：1/30 朝の締切一覧');
  assert.deepEqual(last.allowed_mentions, { parse: [] });
  assert.ok(!next.calls.slice(0, -1).some((c) => c.body.content.includes('届いていない')), '本文には混ぜない');
});

test('通知の記録: 手動の送信（POST /api/digest）は記録しない。Webhook が未設定で送らなかったときも記録を残さない', async () => {
  const { env, call } = await setup();
  assert.equal((await call('POST', '/api/digest')).status, 200);
  assert.deepEqual(await logRows(env), []);
  delete env.DISCORD_WEBHOOK_URL;
  assert.equal((await runScheduled(CRON_DIGEST, env, MORNING)).digest, null);
  assert.deepEqual(await logRows(env), []);
});

test('通知の記録: 夜の Cron はメールと夜の再通知を別々に記録する（メールが未設定なら、メールの行は残さない）', async () => {
  const { env } = await setup();
  const evening = parseNow('2026-01-30 20:23') / 1000; // 金曜
  await runScheduled(CRON_MAIL_EVENING, env, evening);
  assert.deepEqual(await logRows(env), [{ kind: 'evening', day: '2026-01-30', ok: 1 }]);
});
