// Discord の締切一覧。正解（test/expected/digest-*.txt）と1文字まで同じになるかを確かめる。正解は、旧環境の
// send_digest.sh（bash + jq）に DRY_RUN=1 でテスト用データを読ませて作ったもの
// （アプリの URL は、テスト用の固定値に差し替えてある。bash 版にあった冒頭のメンション行は、後で取り除いた）。
// 正解は固定したスナップショット。作ったスクリプト（旧環境の send_digest.sh）は削除済みなので、作り直しはしない。
// 文面をわざと変えたときは、bash から作り直すのではなく、変更後の Worker の出力で正解を上書きする（手順は test/support/expected.js の冒頭）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildDigest, clean, discordBodies, ep, parsable, postDiscord, splitForDiscord } from '../../worker/src/digest.js';
import { parseNow } from '../../worker/src/time.js';
import { matchExpected } from '../support/expected.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const APP = 'https://example.com/app/';
const cfg = { appUrl: APP };

/** 正解のファイルと同じ形（旧スクリプトの DRY_RUN の表示）にする */
const dryRun = (bodies) => bodies.map((b) => `----- [DRY_RUN] 送信内容 -----\n${b.content}\n`).join('');
const len = (s) => Array.from(s).length;

test('clean: 改行・タブ・制御文字（\\u0000〜\\u001f と \\u007f）はすべて空白にし、通常の文字は変えない', () => {
  assert.equal(clean('a\nb\rc\u001fd\u0000e\tf\u007fg'), 'a b c d e f g');
  assert.equal(clean('通常の文字 abc'), '通常の文字 abc');
});

test('clean: Unicode の改行（U+0085・U+2028・U+2029）も空白にする。全角スペースは変えない', () => {
  assert.equal(clean('a\u0085b\u2028c\u2029d'), 'a b c d');
  assert.equal(clean('通常の文字　と全角スペース'), '通常の文字　と全角スペース');
});

test('テスト用データの締切一覧が bash 版と1文字まで同じ', () => {
  const { content } = buildDigest(JSON.parse(read('fixtures/data.json')), { now: parseNow('2026-01-30 06:47'), ...cfg });
  matchExpected(dryRun(discordBodies(content)), 'expected/digest-daily.txt');
});

test('長いデータは見出し単位で複数の投稿に分かれ、どれも2000文字以内。長すぎる見出しは、中を項目で分けて続きの投稿にする', () => {
  const { content } = buildDigest(JSON.parse(read('fixtures/data-long.json')), { now: parseNow('2026-03-15 06:47'), ...cfg });
  const bodies = discordBodies(content);
  matchExpected(dryRun(bodies), 'expected/digest-long.txt');
  assert.ok(bodies.length >= 3);
  for (const b of bodies) assert.ok(len(b.content) <= 2000, `${len(b.content)} 文字`);
  assert.doesNotMatch(bodies.map((b) => b.content).join('\n'), /省略しました/);
});

test('どの本文にも <@ の前置きは付かず、allowed_mentions は常に { parse: [], users: [] }（誰にもメンションしない）', () => {
  const items = [
    { id: 'e1', title: '<@100000000000000001> 呼び出し', due: '2026-02-01T03:00:00.000Z', cat: '課題' },
    { id: 'e2', title: '期限切れ', due: '2026-01-20T03:00:00.000Z', cat: '課題' },
  ];
  for (const data of [{ items: [] }, { items }, JSON.parse(read('fixtures/data.json')), JSON.parse(read('fixtures/data-long.json'))]) {
    const { content } = buildDigest(data, { now: parseNow('2026-01-30 06:47'), ...cfg });
    const bodies = discordBodies(content);
    assert.ok(bodies.length > 0);
    for (const b of bodies) {
      assert.doesNotMatch(b.content, /^<@/, '本文は見出しで始まる');
      assert.deepEqual(b.allowed_mentions, { parse: [], users: [] });
    }
  }
});

test('タイトルに @everyone・@here があっても、本文以外（allowed_mentions）では誰にもメンションされない', () => {
  const items = [{ id: 'e1', title: '@everyone 全員集合 @here', due: '2026-02-01T03:00:00.000Z', cat: '課題' }];
  const { content } = buildDigest({ items }, { now: parseNow('2026-01-30 06:47'), ...cfg });
  assert.match(content, /@everyone/, '本文にはそのまま入る（表示は変えない）');
  const bodies = discordBodies(content);
  assert.ok(bodies.length > 0);
  for (const b of bodies) {
    assert.deepEqual(b.allowed_mentions.parse, []);
    assert.deepEqual(b.allowed_mentions.users, []);
    assert.equal('roles' in b.allowed_mentions, false);
  }
});

test('締切が1件も無い日は「予定はありません」。メンションは付かない（bash 版と同じ）', () => {
  const { content } = buildDigest({ items: [] }, { now: parseNow('2026-01-30 06:47'), ...cfg });
  assert.match(content, /^# 📋 期日帳\n### 1月30日（金）の連絡\n\n## ⏳ 7日以内の締切\n-# 予定はありません\n/);
  assert.doesNotMatch(content, /<@/);
  assert.match(content, /\[アプリを開く\]\(<https:\/\/example\.com\/app\/>\)/);
});

test('アプリの URL が無ければ、リンクも完了リンクも出さない。DONE_LINKS をオフにすると完了リンクだけ消える', () => {
  const data = { items: [{ id: 'a', title: '期限切れ', due: '2026-01-29T00:00:00.000Z' }] };
  const now = parseNow('2026-01-30 06:47');
  const none = buildDigest(data, { now, appUrl: '' }).content;
  assert.doesNotMatch(none, /リンク|完了\]/);
  const off = buildDigest(data, { now, ...cfg, doneLinks: false }).content;
  assert.doesNotMatch(off, /完了\]/);
  assert.match(off, /## 🔗 リンク/);
  assert.match(buildDigest(data, { now, ...cfg }).content, /\[✅完了\]\(<https:\/\/example\.com\/app\/\?done=a>\)/);
});

test('完了リンクの ID は jq の @uri と同じ表記にする（空白・引用符・括弧・日本語）', () => {
  const data = { items: [{ id: "a b'c(1)*é", title: 'x', due: '2026-01-29T00:00:00.000Z' }] };
  const { content } = buildDigest(data, { now: parseNow('2026-01-30 06:47'), ...cfg });
  assert.match(content, /\?done=a%20b%27c%281%29%2A%C3%A9>/);
});

test('締切日時が読めない項目は除いて警告を返す。開始だけ壊れていれば締切のみで出す', () => {
  const data = { items: [
    { id: 'a', title: '壊れた締切', due: 'xxx' },
    { id: 'b', title: '開始が壊れた', due: '2026-02-02T03:00:00.000Z', start: 'yyy' },
    { id: 'c', title: '締切なし' },
  ] };
  const { content, warnings } = buildDigest(data, { now: parseNow('2026-01-30 06:47'), ...cfg });
  assert.deepEqual(warnings, ['締切日時が読めない項目を除外しました： 壊れた締切、締切なし']);
  assert.match(content, /\*\*開始が壊れた\*\*/);
  assert.doesNotMatch(content, /壊れた締切/);
  assert.doesNotMatch(content, /〜/);
});

test('タイトルの改行は空白にする（1項目が複数行にならない）', () => {
  const data = { items: [{ id: 'a', title: '1行目\n2行目\r3行目', due: '2026-02-02T03:00:00.000Z' }] };
  assert.match(buildDigest(data, { now: parseNow('2026-01-30 06:47'), ...cfg }).content, /\*\*1行目 2行目 3行目\*\*/);
});

test('splitForDiscord: 見出し単位でまとめ、上限を超える見出しは中を分ける', () => {
  const sec = (n) => `## ${n}\n${'あ'.repeat(10)}`;
  assert.deepEqual(splitForDiscord(`# 題\n${sec('A')}\n${sec('B')}`, 1850), [`# 題\n${sec('A')}\n${sec('B')}`]);
  const parts = splitForDiscord(`# 題\n${sec('A')}\n${sec('B')}\n${sec('C')}`, 30);
  // 「題」と A は合わせて19文字で上限内なので1通。B を足すと35文字、C を足すと31文字になるので、それぞれ別の1通
  assert.deepEqual(parts, [`# 題\n${sec('A')}`, sec('B'), sec('C')]);
  const cut = splitForDiscord(`# 題\n## 長い\n${'あ'.repeat(100)}`, 40);
  assert.match(cut[0], /^# 題\n## 長い\n/);
  for (const c of cut.slice(1)) assert.match(c, /^## 長い（続き）\n/);
  for (const c of cut) assert.ok(len(c) <= 40, c);
  assert.equal(cut.join('').match(/あ/g).length, 100, '1行が長すぎても、文字を捨てない');
});

/** 題名が16字ほどの締切を n 件。全部の題名が届いたかを確かめるため、番号を付ける */
const many = (n, at) => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, title: `架空レポート提出 その${i + 1}番`, cat: '課題', due: new Date(parseNow(at)).toISOString() }));
const titlesIn = (bodies) => new Set(bodies.flatMap((b) => b.content.match(/その\d+番/g) ?? []));

test('朝の一覧: 1つの見出しに40件あっても、全部の題名が届く。項目の途中では分けない（#219）', () => {
  for (const [at, head] of [['2026-12-21 10:00', '🔴 期限切れ'], ['2026-12-22 23:00', '⚡ 今日が締切'], ['2026-12-26 10:00', '⏳ 7日以内の締切']]) {
    const bodies = discordBodies(buildDigest({ items: many(40, at) }, { now: parseNow('2026-12-22 06:47'), ...cfg }).content);
    assert.equal(titlesIn(bodies).size, 40, head);
    for (const b of bodies) {
      assert.ok(len(b.content) <= 2000, `${head}: ${len(b.content)} 文字`);
      assert.deepEqual(b.allowed_mentions, { parse: [], users: [] });
      const lines = b.content.split('\n');
      lines.forEach((l, i) => { if (/^- \*\*架空/.test(l)) assert.match(lines[i + 1] ?? '', /^ {2}\d+\/\d+/, '題名の次の行（日時）が同じ投稿にある'); });
    }
    assert.ok(bodies.some((b) => b.content.includes(`## ${head}（40件）（続き）`)), head);
  }
});

test('朝の一覧: 多すぎる見出しは5通で止め、届かない件数を書く。後ろの見出しは送る（#219）', () => {
  const bodies = discordBodies(buildDigest({ items: many(200, '2026-12-21 10:00') }, { now: parseNow('2026-12-22 06:47'), ...cfg }).content);
  const sent = titlesIn(bodies).size;
  const over = bodies.filter((b) => b.content.includes('🔴 期限切れ'));
  assert.equal(over.length, 5);
  assert.match(over[4].content, new RegExp(`\n-# ほか ${200 - sent}件は、長くなるため省略しました。アプリでご確認ください$`));
  assert.match(bodies.at(-1).content, /## 🔗 リンク/);
  for (const b of bodies) assert.ok(len(b.content) <= 1850, `${len(b.content)} 文字`);
});

// ---- Discord への送信 ----

const WEBHOOK = 'https://discord.com/api/webhooks/123/SECRET-TOKEN';
const ok = () => new Response(null, { status: 204 });

test('postDiscord: 本文を順番に送る。allowed_mentions も一緒に送る', async () => {
  const calls = [];
  const fetchFn = async (url, init) => { calls.push({ url, body: JSON.parse(init.body), type: init.headers['Content-Type'] }); return ok(); };
  const bodies = discordBodies(buildDigest(JSON.parse(read('fixtures/data-long.json')), { now: parseNow('2026-03-15 06:47'), ...cfg }).content);
  assert.equal(await postDiscord(WEBHOOK, bodies, { fetchFn }), bodies.length);
  assert.deepEqual(calls.map((c) => c.body), bodies);
  assert.ok(calls.every((c) => c.url === WEBHOOK && c.type === 'application/json'));
});

test('postDiscord: 429（回数制限）だけやり直す。5xx・通信エラー・4xx はやり直さない（届いた可能性があるものは二重に送らない）', async () => {
  const slept = [];
  const sleep = async (ms) => { slept.push(ms); };
  const seq = (...r) => { const q = [...r]; return async () => { const x = q.shift(); if (x instanceof Error) throw x; return new Response(null, { status: x }); }; };
  await postDiscord(WEBHOOK, [{ content: 'a' }], { fetchFn: seq(429, 429, 204), sleep });
  assert.deepEqual(slept, [2000, 2000]);
  for (const bad of [500, 503]) {
    let n = 0;
    await assert.rejects(postDiscord(WEBHOOK, [{ content: 'a' }], { fetchFn: async () => { n++; return new Response(null, { status: bad }); }, sleep }), new RegExp(`HTTP ${bad}`));
    assert.equal(n, 1, `${bad} は1回だけ送る`);
  }
  let m = 0;
  await assert.rejects(postDiscord(WEBHOOK, [{ content: 'a' }], { fetchFn: async () => { m++; throw new Error('reset'); }, sleep }), /通信エラー/);
  assert.equal(m, 1, '通信エラーは1回だけ送る');
  let n = 0;
  await assert.rejects(postDiscord(WEBHOOK, [{ content: 'a' }], { fetchFn: async () => { n++; return new Response(null, { status: 404 }); }, sleep }), /HTTP 404/);
  assert.equal(n, 1);
  await assert.rejects(postDiscord(WEBHOOK, [{ content: 'a' }], { fetchFn: seq(429, 429, 429, 429), sleep }), /HTTP 429/);
});

test('postDiscord: エラー文に Webhook の URL（トークン）を含めない', async () => {
  const e = await postDiscord(WEBHOOK, [{ content: 'a' }], { fetchFn: async () => { throw new Error(`failed ${WEBHOOK}`); }, sleep: async () => {}, retries: 1 }).catch((x) => x);
  assert.ok(e instanceof Error);
  assert.doesNotMatch(e.message, /SECRET-TOKEN|webhooks/);
});

// ---- 自動完了の予定は、見出しの件数に数えない ----
const AUTO_NOW = parseNow('2026-01-30 06:47'); // 2026-01-29T21:47Z
const mk = (id, due, extra = {}) => ({ id, title: `予定${id}`, due, cat: '課題', ...extra });
const digestOf = (items) => buildDigest({ items }, { now: AUTO_NOW, ...cfg }).content;

test('自動完了の予定は、今日が締切・7日以内・それ以降の件数に数えない。一覧には出し、「＋自動完了N件」と分けて書く', () => {
  const content = digestOf([
    mk('t1', '2026-01-30T03:00:00.000Z'),
    mk('t2', '2026-01-30T05:00:00.000Z', { autoComplete: true }),
    mk('s1', '2026-02-02T03:00:00.000Z'),
    mk('s2', '2026-02-03T03:00:00.000Z', { autoComplete: true }),
    mk('s3', '2026-02-04T03:00:00.000Z', { autoComplete: true }),
    mk('l1', '2026-03-01T03:00:00.000Z', { autoComplete: true }),
    mk('l2', '2026-03-02T03:00:00.000Z'),
  ]);
  assert.match(content, /## ⚡ 今日が締切（1件＋自動完了1件）/);
  assert.match(content, /## ⏳ 7日以内の締切（1件＋自動完了2件）/);
  assert.match(content, /## 🗓️ それ以降の予定（1件＋自動完了1件）/);
  for (const t of ['予定t2', '予定s2', '予定l1']) assert.match(content, new RegExp(t), '一覧には出る');
});

test('自動完了が無ければ、従来どおりの「N件」。自動完了だけなら「0件＋自動完了N件」', () => {
  assert.match(digestOf([mk('s1', '2026-02-02T03:00:00.000Z')]), /## ⏳ 7日以内の締切（1件）/);
  assert.match(digestOf([mk('s1', '2026-02-02T03:00:00.000Z', { autoComplete: true })]), /## ⏳ 7日以内の締切（0件＋自動完了1件）/);
});

test('期限切れ: 自動完了の予定は件数に数えず、「長く残っています」の警告にも入れない', () => {
  const content = digestOf([
    mk('o1', '2026-01-28T03:00:00.000Z'),
    mk('o2', '2026-01-10T03:00:00.000Z', { autoComplete: true }), // 20日前: 自動完了なので放置ではない
    mk('o3', '2026-01-09T03:00:00.000Z'), // 21日前: 放置
  ]);
  assert.match(content, /## 🔴 期限切れ（2件＋自動完了1件）/);
  assert.match(content, /## ⚠️ 長く残っています（1件）/);
  assert.doesNotMatch(content.split('## 🔴')[0], /予定o2/, '警告の欄に自動完了を入れない');
});

// ---- 今日の一手（項目17） ----
const withPick = (pick, extra = {}) => ({
  items: [
    { id: 'p1', title: '入稿データ', cat: '部活A', due: '2026-02-03T08:00:00.000Z', pick, ...extra },
    { id: 'p2', title: 'シフト提出', cat: 'バイト', due: '2026-01-30T08:00:00.000Z' },
  ],
});

test('今日の一手：今日の印がある締切は、見出しのすぐ後の節に出て、完了リンクが付く。下の節の行の頭には ◎ が付く', () => {
  const { content } = buildDigest(withPick('2026-01-30'), { now: parseNow('2026-01-30 06:47'), ...cfg });
  assert.match(content, /### 1月30日（金）の連絡\n\n## ◎ 今日の一手（1件）\n- \*\*入稿データ\*\*　`部活A`　\[✅完了\]\(<https:\/\/example\.com\/app\/\?done=p1>\)\n  2\/3（火） 17:00　── 4日後\n/);
  assert.ok(content.indexOf('◎ 今日の一手') < content.indexOf('今日が締切'), '最上段に出る');
  assert.match(content, /\n- ◎ \*\*入稿データ\*\*　`部活A`\n/, '下の節の行（7日以内）の頭に ◎');
  assert.doesNotMatch(content, /- ◎ \*\*シフト提出/, '印の無い行には付かない');
});

test('今日の一手：昨日の日付・明日の日付の印は朝の一覧に出ない。印が無ければ今までの文面と1文字も変わらない', () => {
  const now = parseNow('2026-01-30 06:47');
  const base = buildDigest(withPick(undefined), { now, ...cfg }).content;
  for (const day of ['2026-01-29', '2026-01-31']) {
    assert.equal(buildDigest(withPick(day), { now, ...cfg }).content, base, day);
  }
  assert.doesNotMatch(base, /今日の一手|◎/);
  // 完了済みの締切の印も出さない
  assert.equal(buildDigest(withPick('2026-01-30', { done: true }), { now, ...cfg }).content.includes('今日の一手'), false);
});

test('今日の一手：予定が1件も無い日でも、印があれば節が出る（締切が7日より先で、他に予定が無い場合）', () => {
  const data = { items: [{ id: 'f1', title: '合宿申込', cat: '部活B', due: '2026-03-20T03:00:00.000Z', pick: '2026-01-30' }] };
  const { content } = buildDigest(data, { now: parseNow('2026-01-30 06:47'), ...cfg });
  assert.match(content, /## ◎ 今日の一手（1件）\n- \*\*合宿申込\*\*/);
  assert.match(content, /## ⏳ 7日以内の締切\n-# 予定はありません/);
});

// ---- 残り日数の「明日」（1日後だけ）。締切の一覧は今から数えるので、明日でよい ----
const DAYS_NOW = parseNow('2026-01-30 06:47'); // 金曜
const one = (due, extra = {}) => buildDigest({ items: [{ id: 'd1', title: '課題', cat: '課題', due, ...extra }] }, { now: DAYS_NOW, ...cfg }).content;

test('残り1日は「明日」、0日は「今日」、2日以上は「N 日後」のまま', () => {
  assert.match(one('2026-01-31T06:00:00.000Z'), /1\/31（土） 15:00　── 明日\n/, '1日後');
  assert.doesNotMatch(one('2026-01-31T06:00:00.000Z'), /1日後/);
  assert.match(one('2026-01-30T06:00:00.000Z'), /1\/30（金） 15:00　── 今日\n/, '0日');
  assert.match(one('2026-02-01T06:00:00.000Z'), /2\/1（日） 15:00　── 2日後\n/, '2日後');
});

test('時間帯の予定（同じ日の開始〜締切）は、日付を1つにして「M/D（曜） 14:00〜15:00」と書く。日が違う期間は今までどおり「開始 〜 締切」', () => {
  const block = one('2026-02-02T06:00:00.000Z', { start: '2026-02-02T05:00:00.000Z' }); // 2/2（月）14:00〜15:00 JST
  assert.match(block, /\n  2\/2（月） 14:00〜15:00　── 3日後に開始\n/);
  assert.doesNotMatch(block, /2\/2（月）[^\n]*2\/2/, '日付が2つ並ばない');
  assert.match(one('2026-02-03T06:00:00.000Z', { start: '2026-02-02T05:00:00.000Z' }), /\n  2\/2（月） 14:00 〜 2\/3（火） 15:00　/, '日が違うときは今までどおり');
});

test('開始が明日の期間つきは「明日から開始」（今日から開始と同じ形）。締切も明日なら「明日」だけ。開始が2日後以降は今までどおり', () => {
  const tomorrowStart = one('2026-02-03T03:00:00.000Z', { start: '2026-01-31T01:00:00.000Z' });
  assert.match(tomorrowStart, /── 明日から開始\n/);
  assert.match(one('2026-01-31T06:00:00.000Z', { start: '2026-01-31T01:00:00.000Z' }), /── 明日\n/, '締切も明日なら「明日から開始」は書かない');
  assert.doesNotMatch(one('2026-01-31T06:00:00.000Z', { start: '2026-01-31T01:00:00.000Z' }), /明日から開始|明日に開始/);
  assert.match(one('2026-02-03T03:00:00.000Z', { start: '2026-02-01T01:00:00.000Z' }), /── 2日後に開始\n/);
});

test('定期予定の次の回が明日なら「次は … ── 明日」。今日・2日後は今までどおり', () => {
  const rep = (due) => buildDigest({ items: [{ id: 'r1', title: '定例', cat: 'サークル', due, rep: 'weekly' }] }, { now: DAYS_NOW, ...cfg }).content;
  assert.match(rep('2026-01-31T06:00:00.000Z'), /次は 1\/31（土） 15:00　── 明日\n/);
  assert.match(rep('2026-02-01T06:00:00.000Z'), /次は 2\/1（日） 15:00　── 2日後\n/);
});

// ---- ほか N 件の日付の範囲（それ以降の予定を10件で打ち切ったときの、隠れた件数） ----
const later = (dues) => buildDigest({ items: dues.map((due, i) => ({ id: `L${i}`, title: `先の予定${i}`, cat: '課題', due })) }, { now: DAYS_NOW, ...cfg }).content;
const tenPlusTwo = (lastTwo) => [
  ...Array.from({ length: 10 }, (_, i) => `2026-03-${String(i + 1).padStart(2, '0')}T03:00:00.000Z`), // 3/1〜3/10 の10件（表示される）
  ...lastTwo,
];

test('ほか N 件の案内に、隠れた件数の締切日の範囲（早い方〜遅い方）を付ける', () => {
  const content = later(tenPlusTwo(['2026-03-20T03:00:00.000Z', '2026-03-11T03:00:00.000Z']));
  assert.match(content, /-# ほか 2件 · 3\/11（水）〜3\/20（金）\n/);
});

test('隠れた件数の締切日がすべて同じ日なら、日付は1つだけ書く', () => {
  const content = later(tenPlusTwo(['2026-03-20T03:00:00.000Z', '2026-03-20T08:00:00.000Z']));
  assert.match(content, /-# ほか 2件 · 3\/20（金）\n/);
  assert.doesNotMatch(content, /-# ほか 2件 · 3\/20（金）〜/);
});

// ---- 長く残っています の「ほか N 件」にも、隠れた件数の締切日の範囲を付ける（それ以降と同じ形） ----
const staleItems = (dues) => dues.map((due, i) => ({ id: `S${i}`, title: `滞留${i}`, cat: '課題', due }));

test('長く残っています の「ほか N 件」に、隠れた件数の締切日の範囲（早い方〜遅い方）を付ける', () => {
  // 表示は先頭の3件。残り2件（1/20・1/15）の範囲を書く（全件とも7日以上過ぎたものだけが対象）
  const content = buildDigest({ items: staleItems(['2026-01-10T03:00:00.000Z', '2026-01-11T03:00:00.000Z', '2026-01-12T03:00:00.000Z', '2026-01-20T03:00:00.000Z', '2026-01-15T03:00:00.000Z']) }, { now: DAYS_NOW, ...cfg }).content;
  assert.match(content, /## ⚠️ 長く残っています（5件）/);
  assert.match(content, /-# ほか 2件 · 1\/15（木）〜1\/20（火）\n-# 完了か削除をおすすめします\n/);
});

test('長く残っています の隠れた件数の締切日がすべて同じ日なら、日付は1つだけ書く', () => {
  const content = buildDigest({ items: staleItems(['2026-01-10T03:00:00.000Z', '2026-01-11T03:00:00.000Z', '2026-01-12T03:00:00.000Z', '2026-01-20T03:00:00.000Z', '2026-01-20T08:00:00.000Z']) }, { now: DAYS_NOW, ...cfg }).content;
  assert.match(content, /-# ほか 2件 · 1\/20（火）\n/);
  assert.doesNotMatch(content, /1\/20（火）〜/);
});

test('隠れた件数が無ければ「ほか」の行は出ない', () => {
  const content = later(Array.from({ length: 10 }, (_, i) => `2026-03-${String(i + 1).padStart(2, '0')}T03:00:00.000Z`));
  assert.doesNotMatch(content, /ほか \d+件 ·/);
  assert.doesNotMatch(content, /-# ほか/);
});

test('日時の読み取り: 末尾が Z か ±HH:MM のオフセットの形を読む（ミリ秒は切り捨て）。範囲外のオフセットと、Z もオフセットも無い形は読めない', () => {
  const base = ep('2026-01-30T09:00:00Z');
  for (const s of ['2026-01-30T09:00:00.500Z', '2026-01-30T18:00:00+09:00', '2026-01-30T18:00:00.250+09:00', '2026-01-30T04:00:00-05:00']) {
    assert.equal(parsable(s), true, s);
    assert.equal(ep(s), base, s);
  }
  for (const s of ['2026-01-30T18:00:00+24:00', '2026-01-30T18:00:00+09:60', '2026-01-30T18:00:00+99:99', '2026-01-30T18:00:00', '2026-01-30T18:00', '2026-01-30']) {
    assert.equal(parsable(s), false, s);
  }
});

test('朝の一覧: オフセット付きの締切も、日本時間の日付で分類する（UTC では前日になる時刻・期間つき・繰り返しと取りやめた回）', () => {
  const data = { items: [
    { id: 'a', title: '今日の夕方', due: '2026-01-30T18:00:00+09:00', cat: '課題' },
    { id: 'b', title: '明日の朝', due: '2026-01-31T08:00:00+09:00', cat: '課題' }, // UTC では 1/30 23:00
    { id: 'c', title: '期間つき', start: '2026-01-29T09:00:00+09:00', due: '2026-02-02T00:00:00.000Z', cat: '課題' },
    { id: 'd', title: '毎週', due: '2026-01-23T10:00:00+09:00', rep: 'weekly', skip: ['2026-01-30'], autoComplete: true, cat: '課題' },
  ] };
  const { content, warnings } = buildDigest(data, { now: parseNow('2026-01-30 06:47'), ...cfg });
  assert.deepEqual(warnings, [], '読めない項目として外さない');
  const parts = content.split('## ⚡ 今日が締切');
  assert.equal(parts.length, 2, '「今日が締切」の節が1つある');
  const today = parts[1].split('\n## ')[0];
  assert.match(today, /今日の夕方/);
  assert.doesNotMatch(today, /明日の朝/, 'UTC の日付（1/30）ではなく、日本時間の日付（1/31）で分ける');
  assert.match(content, /明日の朝[\s\S]*?1\/31（土） 08:00/);
  assert.match(content, /期間つき[\s\S]*?1\/29（木） 09:00 〜 2\/2（月） 09:00/, 'オフセット付きの開始と Z の締切が混ざっても読める');
  assert.match(content, /毎週[\s\S]*?次は 2\/6（金） 10:00/, '取りやめた回（1/30）を飛ばす');
});

test('朝の一覧: WebClass の締切が早まった予定だけを先頭で知らせる。延びたもの・完了したもの・期限切れ・繰り返し・読めない値は出さない（#227）', () => {
  const now = parseNow('2026-01-30 06:47');
  const it = (id, title, due, wcNewDue, extra = {}) => ({ id, title, due, cat: '課題', rep: 'none', done: false, wcNewDue, ...extra });
  const items = [
    it('a', '架空レポート', '2026-02-20T14:59:00.000Z', '2026-02-18T14:59:00.000Z'), // 対象の日数より先でも出す
    it('b', '延びた課題', '2026-02-01T14:59:00.000Z', '2026-02-05T14:59:00.000Z'),
    it('c', '済んだ課題', '2026-02-20T14:59:00.000Z', '2026-02-18T14:59:00.000Z', { done: true }),
    it('d', '壊れた値', '2026-02-20T14:59:00.000Z', 'あした'),
    it('e', '両方過ぎた課題', '2026-01-29T14:59:00.000Z', '2026-01-28T14:59:00.000Z'), // 「期限切れ」に出る
    it('f', '繰り返しにした課題', '2026-02-20T14:59:00.000Z', '2026-02-18T14:59:00.000Z', { rep: 'weekly' }),
  ];
  const { content } = buildDigest({ items }, { now, ...cfg });
  const section = content.split('\n## ').find((s) => s.startsWith('⚠️ WebClass'));
  assert.equal(section, '⚠️ WebClass の締切が早まりました（1件）\n- **架空レポート**\n  2/18（水） 23:59（期日帳は 2/20（金） 23:59 のまま）\n-# アプリのカードで「この締切にする」か「このまま」を選ぶと消えます\n');
  assert.ok(content.indexOf('⚠️ WebClass') < content.indexOf('日以内の締切'));
  const without = buildDigest({ items: items.map(({ wcNewDue, ...rest }) => rest) }, { now, ...cfg }).content;
  assert.equal(content.replace(`\n## ${section}`, ''), without, 'ほかの節は変わらない');
});
