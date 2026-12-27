// Discord 取り込みのうち、タスク（AI 処理）とのやり取り（フェーズ3）。Discord の API は偽の fetch。メッセージはすべて架空。
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { IMAGE_MAX_BYTES, snowflakeAt } from '../../worker/src/discord.js';
import { BATCH_TTL, MAX_CONTENT, MAX_TOTAL, fitBudget, lastImportAt, validateResult } from '../../worker/src/discord-import.js';
import { CRON_DIGEST, IMPORT_STALE_SEC, importStaleNote, runScheduled } from '../../worker/src/jobs.js';
import { SAMPLE_EXPECT, SAMPLE_MESSAGES } from '../../worker/src/discord-sample.js';
import { dateStr, parseNow } from '../../worker/src/time.js';
import { createD1, withFailingWrites, withTransientWriteFailures } from '../support/d1Shim.js';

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
  const posts = [];
  const hook = { fail: false };
  const fetchFn = async (url, init) => {
    if (String(url).includes('/api/webhooks/')) {
      if (hook.fail) return new Response(null, { status: 403 });
      posts.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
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
  return { env, clock, call, posts, hook };
}

/** 渡したメッセージに対する、形の正しい出力 */
const goodResult = (messages, deadlines = []) => ({
  date: '2026-11-20',
  summary: { highlights: ['要点'], action_needed: messages.length ? [{ text: '返信する', message_id: messages[0].message_id }] : [], info_only: [] },
  deadlines,
});
const dl = (message_id, extra = {}) => ({
  title: '書類を出す', due_date: '2026-11-30', due_time: null, sender: '山田さん', origin_server: null,
  evidence: '月末までに書類', confidence: 'low', note: '月末まで', category: '課題', message_id, ...extra,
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
  assert.equal(it.due, '2026-11-30T08:00:00.000Z');
  assert.equal(it.cat, '課題');
  assert.equal(it.allDay, false);
  assert.equal(it.unverified, true);
  assert.equal(it.src, 'discord-ai');
  assert.equal(it.dmid, mid); // 転送でない（元メッセージIDがない）ので、転送用チャンネル上のID
  // webhook が未設定なら本番の取り込みはしない
  assert.equal((await call('POST', '/api/discord/import', { body: { batch: p.body.batch, result: goodResult(p.body.messages) } })).status, 400);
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

/** SAMPLE_EXPECT の shifts の1つ（例：'2027-01-04 21:00-01:00'）を、AI の出力の欄に分ける */
const shiftOf = (s) => { const [, start_date, start_time, due_time] = /^(\S+) (.+)-(.+)$/.exec(s); return { start_date, start_time: start_time === 'なし' ? null : start_time, due_time: due_time === 'なし' ? null : due_time }; };

test('架空データ: sample=1 で11ケースを渡し、期待どおりの出力なら全ケース合格、違えば理由を返す', async () => {
  const { call } = makeEnv([]);
  const p = await call('GET', '/api/discord/pending?sample=1');
  assert.equal(p.body.sample, true);
  assert.equal(p.body.count, SAMPLE_MESSAGES.length);
  assert.equal(p.body.date, '2026-12-18');
  assert.equal(p.body.weekday, '金');
  const deadlines = SAMPLE_EXPECT.flatMap((c) => c.dates.map((d) => dl(c.message_id, {
    due_date: d, due_time: c.time ?? null, confidence: c.conf ?? 'high', note: c.note ?? null,
    ...(c.shifts ? shiftOf(c.shifts[c.dates.indexOf(d)]) : {}),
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
  // 勤務の開始を1時間ずらしても、そのケースだけ不合格
  const late = structuredClone(result);
  late.deadlines.find((d) => d.start_time === '21:00').start_time = '22:00';
  const ng2 = await call('POST', '/api/discord/import?dry=1', { body: { batch: 'sample', result: late } });
  assert.deepEqual(ng2.body.sample.filter((c) => !c.ok).map((c) => c.case.slice(0, 1)), ['9']);
  // シフト表の、ほかの人の名前を書いたら不合格
  const leak = structuredClone(result);
  leak.summary.info_only.push('山本さんは1/3に勤務');
  const ng3 = await call('POST', '/api/discord/import?dry=1', { body: { batch: 'sample', result: leak } });
  assert.deepEqual(ng3.body.sample.filter((c) => !c.ok).map((c) => c.why), [['ほかの人の名前が入っている']]);
  // 振り返りの件数が多すぎれば 422
  const many = { ...result, summary: { ...result.summary, highlights: Array(51).fill('要点') } };
  assert.equal((await call('POST', '/api/discord/import?dry=1', { body: { batch: 'sample', result: many } })).status, 422);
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


const HOOK = 'https://discord.com/api/webhooks/123456/SECRET-TOKEN-xyz';
const baseData = (extra = {}) => ({ items: [{ id: 'a1', title: '既存', due: '2026-12-01T14:59:00.000Z', cat: '仕事', done: false }], categories: ['仕事', '課題', 'その他'], ...extra });

/** アプリの保存と同じ API で締切データを入れておく */
async function seed(env, data) {
  await worker.fetch(new Request('https://x.test/api/health'), env);
  const r = await worker.fetch(new Request('https://x.test/api/data', {
    method: 'PUT', headers: { Authorization: `Bearer ${KEY}`, 'If-Match': '0', 'CF-Connecting-IP': '9.9.9.9' }, body: JSON.stringify(data),
  }), env);
  assert.equal(r.status, 201);
}
const readDoc = async (env) => JSON.parse((await env.DB.prepare("SELECT json FROM docs WHERE id = 'main'").first()).json);
const cursorOf = async (env) => (await env.DB.prepare('SELECT last_id FROM discord_cursor WHERE channel = ?').bind(CH).first('last_id'));

test('取り込み: 振り返りを投稿し、締切を未確認で足し、続きの位置を進める。2回目は重複を足さない', async () => {
  const msg = memo('2026-11-20 20:00', '月末までに書類');
  const t = makeEnv([msg], { DISCORD_WEBHOOK_URL: HOOK });
  await seed(t.env, baseData());
  const p = await t.call('GET', '/api/discord/pending');
  assert.deepEqual(p.body.categories, ['仕事', '課題', 'その他']);
  const result = goodResult(p.body.messages, [dl(msg.id), dl(msg.id, { title: '2件目', due_date: '2026-12-02' })]);
  const r = await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.added, 2); // 1つのメッセージから2件作ったものは、どちらも足す
  const doc = await readDoc(t.env);
  assert.equal(doc.items.length, 3);
  assert.equal(doc.items[0].title, '既存'); // 既存は書き換えない
  const it = doc.items[1];
  assert.equal(it.unverified, true);
  assert.equal(it.src, 'discord-ai');
  assert.equal(it.dmid, msg.id);
  assert.equal(it.allDay, true);
  assert.match(it.memo, /根拠：月末までに書類/);
  assert.equal(await cursorOf(t.env), msg.id);
  assert.equal(t.posts.length, 1);
  assert.match(t.posts[0].content, /振り返り/);
  assert.match(t.posts[0].content, /\*\*2件\*\* 追加/);
  assert.deepEqual(t.posts[0].allowed_mentions, { parse: [] });
  // 同じ受付番号はもう使えない
  assert.equal((await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result } })).status, 409);
  // 同じ範囲をもう一度（続きの位置を戻して）取り込んでも、同じ元メッセージの締切は足さない
  await t.env.DB.prepare('DELETE FROM discord_cursor').run();
  const p2 = await t.call('GET', '/api/discord/pending');
  const r2 = await t.call('POST', '/api/discord/import', { body: { batch: p2.body.batch, result } });
  assert.equal(r2.body.added, 0);
  assert.equal(r2.body.skipped, 2);
  assert.equal((await readDoc(t.env)).items.length, 3);
});

test('取り込み: 投稿に失敗したら、締切データも続きの位置も変えない。次の回は取り直せる', async () => {
  const msg = memo('2026-11-20 20:00', 'x');
  const t = makeEnv([msg], { DISCORD_WEBHOOK_URL: HOOK });
  await seed(t.env, baseData());
  t.hook.fail = true;
  const p = await t.call('GET', '/api/discord/pending');
  const r = await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result: goodResult(p.body.messages, [dl(msg.id)]) } });
  assert.equal(r.status, 502);
  assert.equal((await readDoc(t.env)).items.length, 1);
  assert.equal(await cursorOf(t.env), null);
  t.hook.fail = false;
  const p2 = await t.call('GET', '/api/discord/pending');
  assert.equal(p2.body.count, 1);
  assert.equal((await t.call('POST', '/api/discord/import', { body: { batch: p2.body.batch, result: goodResult(p2.body.messages, [dl(msg.id)]) } })).body.added, 1);
});

test('取り込み: 記録の書き込み（done への更新）が失敗しても、締切は足して成功で返す（続きの位置は保存済み）', async () => {
  const msg = memo('2026-11-20 20:00', '月末までに書類');
  const t = makeEnv([msg], { DISCORD_WEBHOOK_URL: HOOK });
  await seed(t.env, baseData());
  const p = await t.call('GET', '/api/discord/pending');
  t.env.DB = withFailingWrites(t.env.DB, /SET status = 'done'/);
  const r = await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result: goodResult(p.body.messages, [dl(msg.id)]) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.added, 1);
  assert.equal((await readDoc(t.env)).items.length, 2);
  assert.equal(await cursorOf(t.env), msg.id);
});

test('取り込み: 振り返りの記録（discord_reviewed）が失敗しても、done まで進めて成功で返す。次の回は締切を重複させない', async () => {
  const msg = memo('2026-11-20 20:00', '月末までに書類');
  const t = makeEnv([msg], { DISCORD_WEBHOOK_URL: HOOK });
  await seed(t.env, baseData());
  const p = await t.call('GET', '/api/discord/pending');
  const real = t.env.DB;
  t.env.DB = withFailingWrites(real, /INTO discord_reviewed/);
  const result = goodResult(p.body.messages, [dl(msg.id)]);
  const r = await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.added, 1);
  assert.equal(await real.prepare('SELECT status FROM discord_batch WHERE id = ?').bind(p.body.batch).first('status'), 'done');
  assert.equal(t.posts.length, 1);
  assert.equal((await readDoc(t.env)).items.length, 2);
  // 同じ受付番号はもう使えない（done まで進んでいる）
  assert.equal((await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result } })).status, 409);
  // 新しい受付番号で取り直す（続きの位置を戻して同じメッセージを読み直す）経路でも、締切は増えない
  await t.env.DB.prepare('DELETE FROM discord_cursor').run();
  const p2 = await t.call('GET', '/api/discord/pending');
  assert.equal(p2.body.count, 1);
  assert.notEqual(p2.body.batch, p.body.batch);
  const r2 = await t.call('POST', '/api/discord/import', { body: { batch: p2.body.batch, result: goodResult(p2.body.messages, [dl(msg.id)]) } });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.added, 0);
  assert.equal(r2.body.skipped, 1);
  assert.equal((await readDoc(t.env)).items.length, 2);
});

test('取り込み: 記録の書き込みが一時的に1回だけ失敗しても、再試行で成功し done まで完了する（振り返りの記録・続きの位置・done への更新）', async () => {
  // 一時的な失敗（1回だけ）で書けなかった記録が、再試行で書けていること
  const cases = [
    {
      what: '振り返りの記録（discord_reviewed）', pattern: /INTO discord_reviewed/,
      read: (db, msg) => db.prepare('SELECT COUNT(*) AS n FROM discord_reviewed WHERE message_id = ?').bind(msg.id).first('n'), expect: 1,
    },
    {
      what: '続きの位置（discord_cursor）', pattern: /INTO discord_cursor/,
      read: (db, msg) => db.prepare('SELECT last_id FROM discord_cursor').first('last_id'), expect: (msg) => msg.id,
    },
    {
      what: '受付番号の done への更新', pattern: /SET status = 'done'/,
      read: (db, msg, batch) => db.prepare('SELECT status FROM discord_batch WHERE id = ?').bind(batch).first('status'), expect: 'done',
    },
  ];
  for (const c of cases) {
    const msg = memo('2026-11-20 20:00', '月末までに書類');
    const t = makeEnv([msg], { DISCORD_WEBHOOK_URL: HOOK });
    await seed(t.env, baseData());
    const p = await t.call('GET', '/api/discord/pending');
    const real = t.env.DB;
    t.env.DB = withTransientWriteFailures(real, c.pattern, 1);
    const r = await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result: goodResult(p.body.messages, [dl(msg.id)]) } });
    assert.equal(r.status, 200, `${c.what}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.added, 1, c.what);
    assert.equal((await readDoc(t.env)).items.length, 2, c.what);
    assert.equal(await c.read(real, msg, p.body.batch), typeof c.expect === 'function' ? c.expect(msg) : c.expect, `${c.what} が再試行で書けている`);
  }
});

test('取り込み: ごみ箱にある・削除の記録（dcDropped）にある元メッセージの締切は足さない', async () => {
  const a = memo('2026-11-20 20:00', 'a');
  const b = memo('2026-11-20 20:01', 'b');
  const t = makeEnv([a, b], { DISCORD_WEBHOOK_URL: HOOK });
  await seed(t.env, baseData({ trash: [{ id: 'z', title: '消した', due: '2026-12-01T14:59:00.000Z', dmid: a.id }] }));
  const p = await t.call('GET', '/api/discord/pending');
  const r = await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result: goodResult(p.body.messages, [dl(a.id), dl(b.id)]) } });
  assert.equal(r.body.added, 1);
  assert.equal((await readDoc(t.env)).items.at(-1).dmid, b.id);
});

test('取り込み: 0件の日は「本日の転送はありません」とだけ投稿する', async () => {
  const t = makeEnv([], { DISCORD_WEBHOOK_URL: HOOK });
  await seed(t.env, baseData());
  const p = await t.call('GET', '/api/discord/pending');
  assert.equal(p.body.count, 0);
  const r = await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result: { date: '2026-11-20', summary: { highlights: [], action_needed: [], info_only: [] }, deadlines: [] } } });
  assert.equal(r.status, 200);
  assert.equal(t.posts.length, 1);
  assert.match(t.posts[0].content, /本日の転送はありません/);
  assert.match(t.posts[0].content, /11\/20（金）/);
});

test('取り込み: カテゴリーは一覧にあるものだけ。長い振り返りは2000文字以内に分けて投稿する', async () => {
  const msg = memo('2026-11-20 20:00', 'x');
  const t = makeEnv([msg], { DISCORD_WEBHOOK_URL: HOOK });
  await seed(t.env, baseData());
  const p = await t.call('GET', '/api/discord/pending');
  const bad = await t.call('POST', '/api/discord/import?dry=1', { body: { batch: p.body.batch, result: goodResult(p.body.messages, [dl(msg.id, { category: '提出物' })]) } });
  assert.equal(bad.status, 422);
  assert.match(bad.body.problems.join(), /category/);
  const long = goodResult(p.body.messages);
  long.summary.highlights = Array.from({ length: 20 }, (_, i) => `${i}`.padEnd(290, 'あ'));
  const r = await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result: long } });
  assert.equal(r.status, 200);
  assert.ok(t.posts.length >= 3);
  assert.ok(t.posts.every((x) => Array.from(x.content).length <= 2000));
  assert.match(t.posts.at(-1).content, /0件/);
});

test('保存の検査: 取り込みで足す項目の欄は、アプリから保存しても通る。型が違えば 400', async () => {
  const t = makeEnv([]);
  await seed(t.env, baseData({ items: [{ id: 'd1', title: 'AI', due: '2026-12-01T14:59:00.000Z', src: 'discord-ai', unverified: true, dmid: '1', ev: 'x', conf: 'low', addedAt: '2026-11-20T00:00:00.000Z' }] }));
  const put = (items) => worker.fetch(new Request('https://x.test/api/data', {
    method: 'PUT', headers: { Authorization: `Bearer ${KEY}`, 'If-Match': '1', 'CF-Connecting-IP': '9.9.9.9' }, body: JSON.stringify(baseData({ items })),
  }), t.env);
  assert.equal((await put([{ id: 'd1', title: 'AI', due: '2026-12-01T14:59:00.000Z', unverified: 'yes' }])).status, 400);
  assert.equal((await put([{ id: 'd1', title: 'AI', due: '2026-12-01T14:59:00.000Z', dmid: 5 }])).status, 400);
});

test('取り込み: 締切の追加だけ失敗したとき、次の回は振り返りを投稿し直さず、短い知らせにして締切を足す', async () => {
  const msg = memo('2026-11-20 20:00', '月末までに書類');
  const t = makeEnv([msg], { DISCORD_WEBHOOK_URL: HOOK });
  await worker.fetch(new Request('https://x.test/api/health'), t.env); // 締切データがない → 追加が失敗する
  const p = await t.call('GET', '/api/discord/pending');
  const result = goodResult(p.body.messages, [dl(msg.id, { category: 'その他' })]);
  const r = await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result } });
  assert.equal(r.status, 409);
  assert.equal(t.posts.length, 2); // 振り返り ＋ 失敗の知らせ
  assert.match(t.posts[1].content, /失敗/);
  assert.equal(await cursorOf(t.env), null);
  await seed(t.env, baseData());
  const p2 = await t.call('GET', '/api/discord/pending');
  const r2 = await t.call('POST', '/api/discord/import', { body: { batch: p2.body.batch, result: goodResult(p2.body.messages, [dl(msg.id)]) } });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.reposting, true);
  assert.equal(r2.body.added, 1);
  assert.equal(t.posts.length, 3);
  assert.match(t.posts[2].content, /もう一度追加します（1件/);
  assert.doesNotMatch(t.posts[2].content, /振り返り/);
});

test('予定: 期間のある予定は start_date を開始にする。開始が期日より後なら 422', async () => {
  const msg = memo('2026-11-20 20:00', '写真展 5/15・16');
  const t = makeEnv([msg], { DISCORD_WEBHOOK_URL: HOOK });
  await seed(t.env, baseData());
  const p = await t.call('GET', '/api/discord/pending');
  const ev = dl(msg.id, { title: '写真展（会期）', start_date: '2027-05-15', due_date: '2027-05-16', category: 'その他' });
  const ok = await t.call('POST', '/api/discord/import?dry=1', { body: { batch: p.body.batch, result: goodResult(p.body.messages, [ev, dl(msg.id, { start_date: null })]) } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.wouldAdd[0].start, '2027-05-14T15:00:00.000Z');
  assert.equal(ok.body.wouldAdd[1].start, undefined);
  const bad = await t.call('POST', '/api/discord/import?dry=1', { body: { batch: p.body.batch, result: goodResult(p.body.messages, [{ ...ev, start_date: '2027-05-17' }]) } });
  assert.equal(bad.status, 422);
  assert.match(bad.body.problems.join(), /start_date/);
  // 本番でも保存の検査を通る
  const r = await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result: goodResult(p.body.messages, [ev]) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await readDoc(t.env)).items.at(-1).start, '2027-05-14T15:00:00.000Z');
});

// ---- 取り込みが止まったときの知らせ（朝の一覧）。本番と同じ pending → import の流れで記録を作る ----

/** 1晩分の取り込み（pending と import）。ok=false なら import は形の誤りで 422 になる（成功の記録は残らない） */
async function night(t, ok = true) {
  const p = await t.call('GET', '/api/discord/pending');
  const result = ok ? goodResult(p.body.messages) : { date: 'x' };
  return { batchAt: t.clock.t, res: await t.call('POST', '/api/discord/import', { body: { batch: p.body.batch, result } }) };
}

test('最後の成功: 取り込みを使っていない・一度も成功していないときは null。成功すると、その回の受付の時刻を返す', async () => {
  const off = makeEnv([], { DISCORD_WEBHOOK_URL: HOOK, DISCORD_CHANNELS: undefined });
  await seed(off.env, baseData());
  assert.equal(await lastImportAt(off.env), null, 'チャンネル未設定');
  const t = makeEnv([], { DISCORD_WEBHOOK_URL: HOOK });
  await seed(t.env, baseData());
  assert.equal(await lastImportAt(t.env), null, '受付も成功もまだ無い');
  assert.equal((await night(t, false)).res.status, 422);
  assert.equal(await lastImportAt(t.env), null, '受付はあるが成功していない');
  const { batchAt, res } = await night(t);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await lastImportAt(t.env), batchAt);
});

test('最後の成功: 失敗が30日以上続き、古い受付の記録が消えても、最後に成功した1件は残る', async () => {
  const t = makeEnv([], { DISCORD_WEBHOOK_URL: HOOK });
  await seed(t.env, baseData());
  const { batchAt } = await night(t);
  for (let i = 0; i < 35; i++) {
    t.clock.t += 86400;
    await night(t, false);
  }
  assert.equal(await lastImportAt(t.env), batchAt);
  // 残るのは、30日以内の受付（毎晩1件で最大31件。掃除は新しい受付を足す前に行う）と、最後に成功した1件だけ
  const n = await t.env.DB.prepare('SELECT COUNT(*) AS n FROM discord_batch').first('n');
  assert.ok(n <= 31 + 1, `古い失敗の記録は消える（${n}件）`);
});

test('最後の成功: 表が無いときは null。それ以外の読み取りの失敗は例外にし、朝の一覧の知らせは出さずにログに残す', async () => {
  const t = makeEnv([], { DISCORD_WEBHOOK_URL: HOOK });
  assert.equal(await lastImportAt(t.env), null, '表がまだ無い（一度も API を呼んでいない）');
  const broken = { DISCORD_CHANNELS: '1:x', DB: { prepare: () => ({ first: async () => { throw new Error('D1 一時的な失敗'); } }) } };
  await assert.rejects(lastImportAt(broken), /一時的な失敗/);
  const logged = [];
  console.error.mock.mockImplementation((...a) => logged.push(a.join(' ')));
  try {
    assert.equal(await importStaleNote(broken, NOW / 1000), null);
  } finally {
    console.error.mock.mockImplementation(() => {}); // 途中で失敗しても、ほかのテストに差し替えを残さない
  }
  assert.ok(logged.some((l) => /取り込みの記録を読めませんでした/.test(l) && /一時的な失敗/.test(l)), 'ログに残す');
});

test('朝の一覧: 最後の成功から30時間以内なら何も添えない。過ぎていれば、届かなかった通知の行のあとに1行添える', async () => {
  const t = makeEnv([], { DISCORD_WEBHOOK_URL: HOOK });
  await seed(t.env, baseData());
  const { batchAt } = await night(t); // 11/20 23:37 に成功
  // 翌朝 6:47（約7時間後）は添えない
  assert.equal(await importStaleNote(t.env, batchAt + 7 * 3600), null);
  // 2晩抜けた朝（30時間を過ぎた）は添える。届かなかった通知（前日の夜の再通知）の行のあとに、改行でつなぐ
  const morning = batchAt + IMPORT_STALE_SEC + 3600;
  await t.env.DB.prepare("INSERT INTO notify_log (kind, day, at, ok) VALUES ('evening', ?, 0, 0)").bind(dateStr((morning - 86400) * 1000)).run();
  const note = '⚠️ Discord の取り込みが30時間以上成功していません（最後の成功：11/20 23:37 の回）。定期実行のジョブの実行履歴を確認してください';
  assert.equal(await importStaleNote(t.env, morning), note);
  t.posts.length = 0;
  await runScheduled(CRON_DIGEST, t.env, morning);
  const last = t.posts.at(-1);
  const [failed, imported] = last.content.split('\n');
  assert.match(failed, /^⚠️ 届いていない通知：/);
  assert.equal(imported, note);
  assert.deepEqual(last.allowed_mentions, { parse: [] });
});

// ---- 写真（docs/PHOTO-IMPORT.md） ----

const PNG = new Uint8Array([137, 80, 78, 71, 0, 255]);
const photo = (extra = {}) => ({ filename: 'shift.png', content_type: 'image/png', width: 800, height: 600, size: 6, url: 'https://cdn.discordapp.com/a.png?ex=1', proxy_url: 'https://media.discordapp.net/a.png?ex=1', ...extra });
/** 写真つきのメッセージ1件がある環境。cdn は、添付の URL への応答を決める */
function photoEnv(attachments, cdn = () => new Response(PNG, { headers: { 'Content-Type': 'image/png' } })) {
  const msg = { ...memo('2026-11-20 20:00', 'シフト 架空店 山田'), attachments };
  const t = makeEnv([msg], { DISCORD_CHANNELS: `900000000000000009:別,${CH}:連絡` });
  const base = t.env.FETCH;
  const asked = [];
  t.env.FETCH = async (url, init) => {
    if (/discordapp\.(com|net)/.test(url)) { asked.push({ url, init }); return cdn(url); }
    if (/\/messages\/\d+$/.test(url)) return url.includes(CH) ? new Response(JSON.stringify(msg)) : new Response('{}', { status: 404 });
    if (url.includes('900000000000000009')) return new Response('[]');
    return base(url, init);
  };
  return { ...t, asked, id: msg.id };
}
const imageUrl = (batch, id, n = 0) => `/api/discord/image?batch=${batch}&message_id=${id}&n=${n}`;

test('写真: pending は画像の番号だけを渡し、image で中身を base64 で取れる。トークンは画像の置き場所に送らない', async () => {
  const t = photoEnv([{ filename: '要項.pdf', content_type: 'application/pdf', url: 'https://cdn.discordapp.com/x' }, photo()]);
  const p = await t.call('GET', '/api/discord/pending');
  assert.deepEqual(p.body.messages[0].images, [1]);
  const r = await t.call('GET', imageUrl(p.body.batch, t.id, 1));
  assert.deepEqual(r.body, { ok: true, type: 'image/png', base64: Buffer.from(PNG).toString('base64') });
  assert.equal(JSON.stringify(t.asked).includes('Bot'), false);
  assert.equal((await t.call('GET', imageUrl(p.body.batch, t.id, 0))).status, 404, 'PDF は渡さない');
});

test('写真: 渡していないメッセージ・使えない受付番号・別の鍵・別の置き場所の画像は渡さない', async () => {
  const t = photoEnv([photo()]);
  const { batch } = (await t.call('GET', '/api/discord/pending')).body;
  assert.equal((await t.call('GET', imageUrl(batch, '123'))).status, 404);
  assert.equal((await t.call('GET', imageUrl('nope', t.id))).status, 409);
  assert.equal((await t.call('GET', imageUrl(batch, t.id, 'x'))).status, 400);
  assert.equal((await t.call('GET', imageUrl(batch, t.id), { key: KEY })).status, 401);
  assert.equal(t.asked.length, 0);
  t.clock.t += BATCH_TTL + 1;
  assert.equal((await t.call('GET', imageUrl(batch, t.id))).status, 409);

  const other = photoEnv([photo({ url: 'https://evil.example/a.png' })]);
  const p = await other.call('GET', '/api/discord/pending');
  assert.equal((await other.call('GET', imageUrl(p.body.batch, other.id))).status, 502);
});

test('写真: 大きい画像は縮めたものを取り、だめなら元の画像。どちらも大きすぎれば 502', async () => {
  const get = async (attachment, cdn) => {
    const t = photoEnv([attachment], cdn);
    const p = await t.call('GET', '/api/discord/pending');
    return { r: await t.call('GET', imageUrl(p.body.batch, t.id)), hosts: t.asked.map((a) => new URL(a.url)) };
  };
  const big = photo({ width: 4000, height: 3000 });
  let { r, hosts } = await get(big);
  assert.equal(r.status, 200);
  assert.equal(hosts[0].hostname, 'media.discordapp.net');
  assert.deepEqual(['width', 'height', 'format', 'ex'].map((k) => hosts[0].searchParams.get(k)), ['2000', '1500', 'jpeg', '1']);
  ({ r, hosts } = await get(big, (url) => (url.includes('media.') ? new Response('', { status: 415 }) : new Response(PNG, { headers: { 'Content-Type': 'image/png' } }))));
  assert.equal(r.status, 200);
  assert.deepEqual(hosts.map((u) => u.searchParams.get('width')), ['2000', '1400', null]);
  ({ r } = await get(big, () => new Response(new Uint8Array(IMAGE_MAX_BYTES + 1), { headers: { 'Content-Type': 'image/png' } })));
  assert.equal(r.status, 502);
});

test('写真: 架空の画像は、架空データの受付番号とメッセージIDで取れる', async () => {
  const { call } = makeEnv([]);
  const photos = (await call('GET', '/api/discord/pending?sample=1')).body.messages.filter((m) => m.images);
  assert.equal(photos.length, 3);
  for (const m of photos) assert.match((await call('GET', imageUrl('sample', m.message_id, m.images[0]))).body.base64, /^iVBOR/);
  assert.equal((await call('GET', '/api/discord/image?batch=sample&message_id=constructor')).status, 404);
});

test('固定シフト: 設定の曜日と時刻を pending で渡す。読めない書き方は除いて知らせる', async () => {
  const get = async (value) => (await makeEnv([], { DISCORD_FIXED_SHIFTS: value }).call('GET', '/api/discord/pending')).body;
  const ok = await get(' 月 9:00-12:30, 土曜 13:00〜18:00 ');
  assert.deepEqual(ok.fixed_shifts, [{ weekday: '月', start_time: '09:00', end_time: '12:30' }, { weekday: '土', start_time: '13:00', end_time: '18:00' }]);
  assert.deepEqual(ok.warnings, []);
  const bad = await get('月 9-12,火 18:00-17:00');
  assert.deepEqual([bad.fixed_shifts, bad.warnings.length], [[], 2]);
  assert.deepEqual((await get(undefined)).fixed_shifts, []);
});

test('勤務: start_time を開始にする。日をまたぐ勤務は start_date と合わせる。前後が逆・終わりなしは 422', async () => {
  const { call } = makeEnv([memo('2026-11-20 20:00', 'x')]);
  const p = await call('GET', '/api/discord/pending');
  const mid = p.body.messages[0].message_id;
  const send = (...list) => call('POST', '/api/discord/import?dry=1', { body: { batch: p.body.batch, result: goodResult(p.body.messages, list.map((x) => dl(mid, x))) } });
  const ok = await send({ start_time: '09:00', due_time: '17:00' }, { start_date: '2026-11-29', start_time: '21:00', due_time: '01:00' });
  assert.deepEqual(ok.body.wouldAdd.map((i) => [i.start, i.due]), [
    ['2026-11-30T00:00:00.000Z', '2026-11-30T08:00:00.000Z'], ['2026-11-29T12:00:00.000Z', '2026-11-29T16:00:00.000Z'],
  ]);
  for (const x of [{ start_time: '21:00', due_time: '01:00' }, { start_time: '09:00' }, { start_time: '25:00', due_time: '17:00' }]) {
    assert.equal((await send(x)).status, 422, JSON.stringify(x));
  }
});
