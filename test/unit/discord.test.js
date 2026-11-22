// Discord の転送用チャンネルからの取得（フェーズ2）。Discord の API は偽の fetch で受ける。メッセージはすべて架空。
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import {
  MAX_PAGES, cmpId, collect, discordConfig, fetchChannel, pairComments, parsePairs, saveCursors, snowflakeAt, toIntermediate,
} from '../../worker/src/discord.js';
import { parseNow } from '../../worker/src/time.js';
import { createD1 } from '../support/d1Shim.js';

before(() => {
  mock.method(console, 'log', () => {});
  mock.method(console, 'error', () => {});
});
after(() => mock.restoreAll());

const KEY = 'k'.repeat(32);
const NOW = parseNow('2026-11-20 23:37');
const CH = '900000000000000001';
const ME = '500000000000000001';
const GUILD = '700000000000000001';

/** 時刻（JST "YYYY-MM-DD HH:MM"）からメッセージIDを作る（同じ時刻なら seq で並べる） */
const idAt = (jst, seq = 0) => (BigInt(snowflakeAt(parseNow(jst))) + BigInt(seq)).toString();
const iso = (jst) => new Date(parseNow(jst)).toISOString();

const forward = (jst, { comment = '', text = '', origin = '2026-11-20 10:00', files = [], guild = GUILD, seq = 0 } = {}) => ({
  id: idAt(jst, seq), type: 0, author: { id: ME, bot: false }, content: comment, timestamp: iso(jst),
  message_reference: { type: 1, guild_id: guild, channel_id: '800000000000000001', message_id: idAt(origin, 7) },
  message_snapshots: [{ message: { content: text, timestamp: iso(origin), attachments: files, embeds: [] } }],
});
const memo = (jst, text, seq = 0) => ({ id: idAt(jst, seq), type: 0, author: { id: ME }, content: text, timestamp: iso(jst), attachments: [] });

/** 偽の Discord API。チャンネルごとのメッセージを持ち、after と limit に従って返す（並びはわざと新しい順） */
function fakeApi(byChannel, { statuses = [] } = {}) {
  const calls = [];
  const q = [...statuses];
  const fetchFn = async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.Authorization });
    if (q.length) {
      const st = q.shift();
      if (st !== 200) return new Response(JSON.stringify({ retry_after: 0.1 }), { status: st });
    }
    const m = /channels\/(\d+)\/messages\?after=(\d+)&limit=(\d+)/.exec(String(url));
    const list = (byChannel[m[1]] || []).filter((x) => cmpId(x.id, m[2]) > 0).sort((a, b) => cmpId(a.id, b.id)).slice(0, Number(m[3]));
    return new Response(JSON.stringify(list.reverse()), { status: 200 });
  };
  return { calls, fetchFn };
}

function makeEnv(api, extra = {}) {
  return {
    DB: createD1(), APP_KEY: KEY, NOW: () => NOW / 1000, FETCH: api.fetchFn, SLEEP: async () => {},
    DISCORD_BOT_TOKEN: 'bot-token-for-test', DISCORD_CHANNELS: `${CH}:締切`, DISCORD_SERVERS: `${GUILD}:新聞委員会`, ...extra,
  };
}

async function preview(env, query = '') {
  await worker.fetch(new Request('https://x.test/api/health'), env);
  const res = await worker.fetch(new Request(`https://x.test/api/discord/preview${query}`, {
    headers: { Authorization: `Bearer ${KEY}`, 'CF-Connecting-IP': '1.1.1.1' },
  }), env);
  return { status: res.status, body: await res.json() };
}

test('設定: 「ID:表示名」を読み、ID の形でないものは捨てる。値は外に出さない', () => {
  assert.deepEqual(parsePairs(` ${CH}:締切 , 123:連絡,abc:だめ,,456`), [
    { id: CH, name: '締切' }, { id: '123', name: '連絡' }, { id: '456', name: '456' },
  ]);
  assert.equal(discordConfig({}).ok, false);
  assert.equal(discordConfig({ DISCORD_BOT_TOKEN: 't' }).ok, false);
  const cfg = discordConfig({ DISCORD_BOT_TOKEN: 't', DISCORD_CHANNELS: `${CH}:締切`, DISCORD_SERVERS: `${GUILD}:ゼミ` });
  assert.equal(cfg.ok, true);
  assert.equal(cfg.servers[GUILD], 'ゼミ');
});

test('snowflake: 時刻の順とIDの順がそろう', () => {
  assert.equal(cmpId(snowflakeAt(1_700_000_000_000), snowflakeAt(1_700_000_000_001)), -1);
  assert.equal(cmpId('99', '100'), -1); // 文字列の比較だと逆になる桁違い
  assert.equal(snowflakeAt(0), '0');
});

test('中間データ: 転送はコメント・本文・添付・元のサーバー名・元の日時・転送日時を取り出す', () => {
  const m = forward('2026-11-20 12:30', {
    comment: '早野さん / 12/1締切', text: '旭祭の入稿データは12/1 17時までに提出してください',
    files: [{ filename: '入稿要項.pdf', url: 'https://cdn.example/a.pdf' }],
  });
  const it = toIntermediate(m, '締切', { [GUILD]: '新聞委員会' });
  assert.equal(it.kind, 'forward');
  assert.equal(it.message_id, m.id);
  assert.equal(it.origin_message_id, m.message_reference.message_id);
  assert.equal(it.channel, '締切');
  assert.equal(it.origin_server, '新聞委員会');
  assert.equal(it.comment, '早野さん / 12/1締切');
  assert.match(it.content, /12\/1 17時/);
  assert.deepEqual(it.attachments, [{ name: '入稿要項.pdf', url: 'https://cdn.example/a.pdf' }]);
  assert.equal(it.origin_posted_at, '2026-11-20 10:00');
  assert.equal(it.forwarded_at, '2026-11-20 12:30');
  // 対応表にないサーバーは ID のまま
  assert.equal(toIntermediate(forward('2026-11-20 12:31', { guild: '711111111111111111' }), '締切', {}).origin_server, '711111111111111111');
});

test('中間データ: 直接書いたメモも取り込む。Bot・webhook・空の投稿は除く', () => {
  const it = toIntermediate(memo('2026-11-20 13:00', '金曜までに部費を払う'), '連絡', {});
  assert.equal(it.kind, 'memo');
  assert.equal(it.content, '金曜までに部費を払う');
  assert.equal(it.origin_message_id, '');
  assert.equal(toIntermediate({ ...memo('2026-11-20 13:01', 'x'), author: { id: '1', bot: true } }, '連絡', {}), null);
  assert.equal(toIntermediate({ ...memo('2026-11-20 13:02', 'x'), webhook_id: '1' }, '連絡', {}), null);
  assert.equal(toIntermediate(memo('2026-11-20 13:03', ''), '連絡', {}), null);
});

test('コメントが別のメッセージで届いたときは、直後のメモを転送のコメントにする', () => {
  const f = toIntermediate(forward('2026-11-20 12:30', { text: '本文' }), '締切', {});
  const c = toIntermediate(memo('2026-11-20 12:30', '早野さん / メモ', 1), '締切', {});
  const later = toIntermediate(memo('2026-11-20 12:40', '別のメモ'), '締切', {});
  const out = pairComments([f, c, later]);
  assert.equal(out.length, 2);
  assert.equal(out[0].comment, '早野さん / メモ');
  assert.equal(out[1].content, '別のメモ');
  assert.equal('_author' in out[0], false); // 内部の値は残さない
  // 時間が離れていれば組み合わせない
  const far = toIntermediate(memo('2026-11-20 12:35', '5分後'), '締切', {});
  assert.equal(pairComments([toIntermediate(forward('2026-11-20 12:30', { text: '本文' }), '締切', {}), far]).length, 2);
});

test('取得: 多いときは分けて取り、上限に達したら truncated。古い順に返す', async () => {
  const many = Array.from({ length: 250 }, (_, i) => memo('2026-11-20 20:00', `m${i}`, i));
  const api = fakeApi({ [CH]: many });
  const opts = { token: 't', fetchFn: api.fetchFn, sleep: async () => {} };
  const r = await fetchChannel(CH, '0', opts);
  assert.equal(r.messages.length, 250);
  assert.equal(r.truncated, false);
  assert.equal(api.calls.length, 3);
  assert.equal(r.messages[0].content, 'm0');
  assert.equal(api.calls[0].auth, 'Bot t');
  const huge = Array.from({ length: 100 * MAX_PAGES + 1 }, (_, i) => memo('2026-11-20 20:00', `m${i}`, i));
  const r2 = await fetchChannel(CH, '0', { ...opts, fetchFn: fakeApi({ [CH]: huge }).fetchFn });
  assert.equal(r2.truncated, true);
  assert.equal(r2.messages.length, 100 * MAX_PAGES);
});

test('取得: 回数制限と一時的な失敗はやり直す。権限がないときは原因の分かるエラー', async () => {
  const api = fakeApi({ [CH]: [memo('2026-11-20 20:00', 'a')] }, { statuses: [429, 503, 200] });
  const slept = [];
  const r = await fetchChannel(CH, '0', { token: 't', fetchFn: api.fetchFn, sleep: async (ms) => slept.push(ms) });
  assert.equal(r.messages.length, 1);
  assert.equal(slept.length, 2);
  const denied = fakeApi({}, { statuses: [403] });
  await assert.rejects(fetchChannel(CH, '0', { token: 't', fetchFn: denied.fetchFn, sleep: async () => {} }), /権限がありません/);
});

test('続き: 初回は過去24時間分。保存した位置があればその次から取る', async () => {
  const old = memo('2026-11-19 20:00', '2日前'); // 24時間より前
  const a = memo('2026-11-20 09:00', '今朝');
  const b = memo('2026-11-20 22:00', '今夜');
  const api = fakeApi({ [CH]: [old, a, b] });
  const env = makeEnv(api);
  await worker.fetch(new Request('https://x.test/api/health'), env);
  const first = await collect(env, NOW);
  assert.deepEqual(first.messages.map((m) => m.content), ['今朝', '今夜']);
  assert.equal(first.channels[0].from, 'first-run');
  assert.deepEqual(first.cursors, { [CH]: b.id });
  // 保存しなければ、次も同じ範囲（失敗した日の分を取りこぼさない）
  assert.equal((await collect(env, NOW)).messages.length, 2);
  await saveCursors(env, { [CH]: a.id }, NOW / 1000);
  const next = await collect(env, NOW);
  assert.deepEqual(next.messages.map((m) => m.content), ['今夜']);
  assert.equal(next.channels[0].from, 'cursor');
  // 新しいものがなければ空で、位置も変えない
  await saveCursors(env, first.cursors, NOW / 1000);
  const none = await collect(env, NOW);
  assert.equal(none.messages.length, 0);
  assert.deepEqual(none.cursors, {});
});

test('API: /api/discord/preview は認証つきで中間データを返し、続きの位置は保存しない', async () => {
  const msgs = [
    forward('2026-11-20 12:30', { comment: '早野さん / 入稿', text: '12/1 17時締切', seq: 0 }),
    memo('2026-11-20 18:00', '月末までに書類'),
  ];
  const env = makeEnv(fakeApi({ [CH]: msgs }));
  const r = await preview(env);
  assert.equal(r.status, 200);
  assert.equal(r.body.count, 2);
  assert.equal(r.body.messages[0].origin_server, '新聞委員会');
  assert.deepEqual(r.body.channels, [{ name: '締切', fetched: 2, used: 2, truncated: false, from: 'first-run' }]);
  assert.equal(r.body.shapes, undefined);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM discord_cursor').first('n')), 0);
  // ?raw=1 は欄の名前だけ（本文は返さない）
  const raw = await preview(env, '?raw=1');
  assert.equal(raw.body.shapes.length, 2);
  assert.equal(raw.body.shapes[0].reference.type, 1);
  assert.ok(raw.body.shapes[0].snapshot.message.includes('content'));
  assert.ok(!JSON.stringify(raw.body.shapes).includes('12/1 17時締切'));
  // 期間の指定
  assert.equal((await preview(env, '?hours=0')).status, 400);
  assert.equal((await preview(env, '?hours=2')).body.count, 0);
  // 認証なしは 401、設定がなければ 400
  const noAuth = await worker.fetch(new Request('https://x.test/api/discord/preview', { headers: { 'CF-Connecting-IP': '2.2.2.2' } }), env);
  assert.equal(noAuth.status, 401);
  const unset = await preview(makeEnv(fakeApi({}), { DISCORD_BOT_TOKEN: '' }));
  assert.equal(unset.status, 400);
  assert.match(unset.body.error, /DISCORD_BOT_TOKEN/);
});

test('API: Discord 側のエラーは 502 で、トークンは応答に出さない', async () => {
  const env = makeEnv(fakeApi({}, { statuses: [401] }));
  const r = await preview(env);
  assert.equal(r.status, 502);
  assert.match(r.body.error, /トークンが違います/);
  assert.ok(!JSON.stringify(r.body).includes('bot-token-for-test'));
});

test('Message Content Intent がオフらしいとき（人の投稿の本文・添付・転送の中身がすべて空）は警告を出す', async () => {
  const empty = [{ ...memo('2026-11-20 20:00', ''), attachments: [] }, forward('2026-11-20 21:00', { text: '' })];
  const r = await preview(makeEnv(fakeApi({ [CH]: empty })));
  assert.equal(r.status, 200);
  assert.equal(r.body.warnings.length, 1);
  assert.match(r.body.warnings[0], /Message Content Intent/);
  // 本文があれば警告しない。webhook の投稿しかないときも判断しない
  assert.deepEqual((await preview(makeEnv(fakeApi({ [CH]: [memo('2026-11-20 20:00', 'ある')] })))).body.warnings, []);
  const hookOnly = [{ ...memo('2026-11-20 20:00', ''), webhook_id: '1' }];
  assert.deepEqual((await preview(makeEnv(fakeApi({ [CH]: hookOnly })))).body.warnings, []);
});

test('取得のエラーには、どのチャンネルで止まったか（表示名）を付ける', async () => {
  const env = makeEnv(fakeApi({}, { statuses: [403] }), { DISCORD_CHANNELS: `${CH}:連絡` });
  const r = await preview(env);
  assert.equal(r.status, 502);
  assert.match(r.body.error, /^「連絡」: Bot にこのチャンネルを読む権限がありません/);
  assert.ok(!r.body.error.includes(CH)); // チャンネルID は出さない
});

test('一部だけ伏せられているとき（中身が空の転送がある）も警告を出す', async () => {
  const list = [memo('2026-11-20 20:00', '@Bot あて（メンションしたものは見える）'), forward('2026-11-20 21:00', { text: '' })];
  const r = await preview(makeEnv(fakeApi({ [CH]: list })));
  assert.equal(r.body.warnings.length, 1);
  assert.match(r.body.warnings[0], /中身が空の転送が1件/);
  // 中身のある転送なら警告しない
  const ok = await preview(makeEnv(fakeApi({ [CH]: [forward('2026-11-20 21:00', { text: '本文' })] })));
  assert.deepEqual(ok.body.warnings, []);
});
