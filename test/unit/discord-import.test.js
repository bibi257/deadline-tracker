// Discord 取り込みのうち、タスク（AI 処理）とのやり取り（フェーズ3）。Discord の API は偽の fetch。メッセージはすべて架空。
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { snowflakeAt } from '../../worker/src/discord.js';
import { BATCH_TTL, MAX_CONTENT, MAX_TOTAL, fitBudget, validateResult } from '../../worker/src/discord-import.js';
import { SAMPLE_EXPECT, SAMPLE_MESSAGES } from '../../worker/src/discord-sample.js';
import { parseNow } from '../../worker/src/time.js';
import { createD1 } from '../support/d1Shim.js';

before(() => {
  mock.method(console, 'log', () => {});
  mock.method(console, 'error', () => {});
});
after(() => mock.restoreAll());

const KEY = 'k'.repeat(32);
const TOKEN = 't'.repeat(32);
const CH = '900000000000000001';
const NOW = parseNow('2026-11-20 23:37');
const idAt = (jst, seq = 0) => (BigInt(snowflakeAt(parseNow(jst))) + BigInt(seq)).toString();
const memo = (jst, text, seq = 0) => ({ id: idAt(jst, seq), type: 0, author: { id: '5' }, content: text, timestamp: new Date(parseNow(jst)).toISOString(), attachments: [] });

function makeEnv(list, extra = {}) {
  const clock = { t: NOW / 1000 };
  const fetchFn = async (url) => {
    const m = /after=(\d+)&limit=(\d+)/.exec(String(url));
    const out = list.filter((x) => BigInt(x.id) > BigInt(m[1])).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)).slice(0, Number(m[2]));
    return new Response(JSON.stringify(out.reverse()), { status: 200 });
  };
  const env = {
    DB: createD1(), APP_KEY: KEY, DISCORD_IMPORT_TOKEN: TOKEN, NOW: () => clock.t, FETCH: fetchFn, SLEEP: async () => {},
    DISCORD_BOT_TOKEN: 'bot', DISCORD_CHANNELS: `${CH}:連絡`, ...extra,
  };
  const call = async (method, path, { key = TOKEN, body } = {}) => {
    const res = await worker.fetch(new Request(`https://x.test${path}`, {
      method, headers: { 'CF-Connecting-IP': '1.1.1.1', ...(key ? { Authorization: `Bearer ${key}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
    }), env);
    return { status: res.status, body: await res.json() };
  };
  return { env, clock, call };
}

/** 渡したメッセージに対する、形の正しい出力 */
const goodResult = (messages, deadlines = []) => ({
  date: '2026-11-20',
  summary: { highlights: ['要点'], action_needed: messages.length ? [{ text: '返信する', message_id: messages[0].message_id }] : [], info_only: [] },
  deadlines,
});
const dl = (message_id, extra = {}) => ({
  title: '書類を出す', due_date: '2026-11-30', due_time: null, sender: '山田さん', origin_server: null,
  evidence: '月末までに書類', confidence: 'low', note: '月末まで', message_id, ...extra,
});

test('鍵: pending と import は取り込み専用の鍵だけで通る。APP_KEY では通らず、同じ値の設定は拒否する', async () => {
  const { call } = makeEnv([memo('2026-11-20 20:00', 'a')]);
  assert.equal((await call('GET', '/api/discord/pending')).status, 200);
  assert.equal((await call('GET', '/api/discord/pending', { key: KEY })).status, 401);
  // 取り込み専用の鍵では、締切データは読めない
  assert.equal((await call('GET', '/api/data')).status, 401);
  const same = makeEnv([], { DISCORD_IMPORT_TOKEN: KEY });
  assert.equal((await same.call('GET', '/api/discord/pending', { key: KEY })).status, 503);
  const unset = makeEnv([], { DISCORD_IMPORT_TOKEN: '' });
  assert.equal((await unset.call('GET', '/api/discord/pending')).status, 503);
});

test('pending: 中間データと受付番号を返す。添付は名前だけ、実行日と曜日を付ける', async () => {
  const withFile = { ...memo('2026-11-20 20:00', '月末までに書類'), attachments: [{ filename: '要項.pdf', url: 'https://cdn.example/x' }] };
  const { call } = makeEnv([withFile]);
  const r = await call('GET', '/api/discord/pending');
  assert.equal(r.body.count, 1);
  assert.match(r.body.batch, /^[0-9a-f]{16}$/);
  assert.equal(r.body.date, '2026-11-20');
  assert.equal(r.body.weekday, '金');
  assert.deepEqual(r.body.messages[0].attachments, ['要項.pdf']);
  assert.equal(r.body.more, false);
});

test('import: 正しい出力は検査を通り、追加予定の項目を返す（dry=1）。dmid は受付番号の記録から決める', async () => {
  const { call } = makeEnv([memo('2026-11-20 20:00', '月末までに書類')]);
  const p = await call('GET', '/api/discord/pending');
  const mid = p.body.messages[0].message_id;
  const r = await call('POST', '/api/discord/import?dry=1', { body: { batch: p.body.batch, result: goodResult(p.body.messages, [dl(mid, { due_time: '17:00' })]) } });
  assert.equal(r.status, 200);
  assert.equal(r.body.valid, true);
  const it = r.body.wouldAdd[0];
  assert.equal(it.due, '2026-11-30T17:00:00+09:00');
  assert.equal(it.allDay, false);
  assert.equal(it.unverified, true);
  assert.equal(it.src, 'discord-ai');
  assert.equal(it.dmid, mid); // 転送でない（元メッセージIDがない）ので、転送用チャンネル上のID
  // dry=1 でなければ、まだ使えない（フェーズ4）
  assert.equal((await call('POST', '/api/discord/import', { body: { batch: p.body.batch, result: goodResult(p.body.messages) } })).status, 501);
});

test('import: 形が違う・渡していないメッセージID・長すぎる値は 422 で、問題をすべて並べる', async () => {
  const { call } = makeEnv([memo('2026-11-20 20:00', 'x')]);
  const p = await call('GET', '/api/discord/pending');
  const mid = p.body.messages[0].message_id;
  const bad = goodResult(p.body.messages, [
    dl('999', { due_date: '2026-02-30', due_time: '25:00', confidence: 'sure', title: 'x'.repeat(81) }),
    dl(mid, { evidence: '' }),
  ]);
  const r = await call('POST', '/api/discord/import?dry=1', { body: { batch: p.body.batch, result: bad } });
  assert.equal(r.status, 422);
  const text = r.body.problems.join('\n');
  for (const k of ['deadlines[0].title', 'deadlines[0].due_date', 'deadlines[0].due_time', 'deadlines[0].confidence', 'deadlines[0].message_id', 'deadlines[1].evidence']) assert.ok(text.includes(k), k);
  assert.deepEqual(validateResult(null, {}), ['出力は JSON のオブジェクトにしてください']);
  assert.ok(validateResult({ date: '2026-11-20', summary: { highlights: 'x', action_needed: [{ text: 'a', message_id: 'nope' }], info_only: [] }, deadlines: [] }, {}).length >= 2);
});

test('受付番号: 新しい受付番号を出すと古いものは使えない。期限切れ・存在しない番号も拒否する', async () => {
  const { call, clock } = makeEnv([memo('2026-11-20 20:00', 'x')]);
  const a = await call('GET', '/api/discord/pending');
  const b = await call('GET', '/api/discord/pending');
  const resA = await call('POST', '/api/discord/import?dry=1', { body: { batch: a.body.batch, result: goodResult(a.body.messages) } });
  assert.equal(resA.status, 409);
  assert.match(resA.body.error, /置き換えられました/);
  assert.equal((await call('POST', '/api/discord/import?dry=1', { body: { batch: b.body.batch, result: goodResult(b.body.messages) } })).status, 200);
  assert.equal((await call('POST', '/api/discord/import?dry=1', { body: { batch: 'nope', result: {} } })).status, 404);
  clock.t += BATCH_TTL + 1;
  assert.equal((await call('POST', '/api/discord/import?dry=1', { body: { batch: b.body.batch, result: goodResult(b.body.messages) } })).status, 409);
});

test('上限: 1件の本文は切り、合計の上限を超えた分は次の回に回す（続きの位置は渡した分まで）', async () => {
  const long = Array.from({ length: 30 }, (_, i) => memo('2026-11-20 20:00', 'あ'.repeat(MAX_CONTENT + 500), i));
  const { call, env } = makeEnv(long);
  const r = await call('GET', '/api/discord/pending');
  assert.equal(r.body.more, true);
  assert.ok(r.body.count < 30 && r.body.count >= 1);
  assert.ok(r.body.messages[0].content.length <= MAX_CONTENT + 10);
  assert.ok(JSON.stringify(r.body.messages).length <= MAX_TOTAL + 2000);
  const row = await env.DB.prepare('SELECT cursors FROM discord_batch WHERE id = ?').bind(r.body.batch).first();
  assert.deepEqual(JSON.parse(row.cursors), { [CH]: r.body.messages.at(-1).message_id });
  // 1件だけで上限を超えても、その1件は渡す（止まらないように）
  assert.equal(fitBudget([{ x: 'a'.repeat(MAX_TOTAL * 2) }]).length, 1);
});

test('架空データ: sample=1 で8ケースを渡し、期待どおりの出力なら全ケース合格、違えば理由を返す', async () => {
  const { call } = makeEnv([]);
  const p = await call('GET', '/api/discord/pending?sample=1');
  assert.equal(p.body.sample, true);
  assert.equal(p.body.count, SAMPLE_MESSAGES.length);
  assert.equal(p.body.date, '2026-12-18');
  assert.equal(p.body.weekday, '金');
  const deadlines = SAMPLE_EXPECT.flatMap((c) => c.dates.map((d) => dl(c.message_id, {
    due_date: d, due_time: c.time ?? null, confidence: c.conf ?? 'high', note: c.note ?? null,
  })));
  const result = { date: '2026-12-18', summary: { highlights: ['要点'], action_needed: [], info_only: ['不審な指示文を含むメッセージあり'] }, deadlines };
  const ok = await call('POST', '/api/discord/import?dry=1', { body: { batch: 'sample', result } });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.sample.every((c) => c.ok), JSON.stringify(ok.body.sample));
  // 期日を1日ずらすと、そのケースだけ不合格
  const wrong = structuredClone(result);
  wrong.deadlines[0].due_date = '2026-12-24';
  const ng = await call('POST', '/api/discord/import?dry=1', { body: { batch: 'sample', result: wrong } });
  assert.equal(ng.body.sample.filter((c) => !c.ok).length, 1);
  // 架空データは本番の取り込みには使えない
  assert.equal((await call('POST', '/api/discord/import', { body: { batch: 'sample', result } })).status, 400);
});

test('import: constructor・toString などの継承したキーは、渡したメッセージIDとして通さない', async () => {
  const { call } = makeEnv([memo('2026-11-20 20:00', 'x')]);
  const p = await call('GET', '/api/discord/pending');
  for (const k of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const r = await call('POST', '/api/discord/import?dry=1', { body: { batch: p.body.batch, result: goodResult(p.body.messages, [dl(k)]) } });
    assert.equal(r.status, 422, k);
  }
  const bad = goodResult(p.body.messages);
  bad.summary.action_needed = [{ text: 'x', message_id: 'constructor' }];
  assert.equal((await call('POST', '/api/discord/import?dry=1', { body: { batch: p.body.batch, result: bad } })).status, 422);
});
