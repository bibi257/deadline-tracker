// 夜の再通知と週次レビュー。正解（test/expected/review/*.txt）と1文字まで同じになるかを確かめる。正解は、旧環境の
// send_digest.sh（DIGEST_MODE=evening / weekly、DRY_RUN=1）にテスト用データを読ませて作り、固定したもの
// （アプリの URL は、テスト用の固定値。bash 版にあった冒頭のメンション行は、後で取り除いた）。作ったときのスクリプトには、Worker と同じ2つの規則を入れてあった:
// 自動完了の予定は件数に数えない（夜の見出し・負荷予報）、リンクは <> で囲む。
// 正解は固定したスナップショット。作ったスクリプト（旧環境の send_digest.sh）は削除済みなので、作り直しはしない。
// 文面をわざと変えたときは、bash から作り直すのではなく、変更後の Worker の出力で正解を上書きする（手順は test/support/expected.js の冒頭）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { discordBodies } from '../../worker/src/digest.js';
import { buildEvening, buildWeekly } from '../../worker/src/review.js';
import { parseNow } from '../../worker/src/time.js';
import { matchExpected } from '../support/expected.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const cfg = { appUrl: 'https://example.com/app/' };
const dryRun = (bodies) => bodies.map((b) => `----- [DRY_RUN] 送信内容 -----\n${b.content}\n`).join('');
const evening = (data, at, extra = {}) => buildEvening(data, { now: parseNow(at), ...cfg, ...extra });
const weekly = (data, at, extra = {}) => buildWeekly(data, { now: parseNow(at), ...cfg, ...extra });
const bodiesOf = (contents) => [].concat(contents).flatMap((c) => discordBodies(c));

const CASES = [
  ['evening-noon', 'evening', 'fixtures/data.json', '2026-01-30 12:00'], // 今日の締切（17:00）と、繰り返しの今日の回（二重に出ない）
  ['evening-night', 'evening', 'fixtures/data.json', '2026-01-30 20:23'], // 17:00 の締切を過ぎた夜
  ['evening-many', 'evening', 'fixtures/data.json', '2026-02-10 08:00'], // 期限切れが並ぶ日
  ['evening-old-data', 'evening', 'fixtures/data-old.json', '2026-02-03 09:00'],
  ['weekly-first-sunday', 'weekly', 'fixtures/data.json', '2026-02-01 20:23'], // 月の最初の日曜: 支出まとめあり
  ['weekly-mid-month', 'weekly', 'fixtures/data.json', '2026-02-15 20:23'], // 8日以降: 支出まとめなし
  ['weekly-long', 'weekly', 'fixtures/data-long.json', '2026-03-15 20:23'],
  ['weekly-no-completions', 'weekly', 'fixtures/data-old.json', '2026-02-01 20:23'], // 完了の記録が無い古いデータ
  ['weekly-ties', 'weekly', 'fixtures/data-ties.json', '2026-02-01 20:23'], // 同じ値が並んだとき（一番早い・多い時間帯）は後のものを選ぶ（jq の max_by と同じ）
];

for (const [name, kind, file, at] of CASES) {
  test(`${kind === 'evening' ? '夜の再通知' : '週次レビュー'}（${name}）が bash 版と1文字まで同じ`, () => {
    const data = JSON.parse(read(file));
    const out = kind === 'evening' ? evening(data, at) : weekly(data, at);
    matchExpected(dryRun(bodiesOf(out)), `expected/review/${name}.txt`);
  });
}

test('夜の再通知: 期限切れも今日の締切も無ければ null（送らない）。bash 版は「対象なし」と表示して送らない', () => {
  assert.equal(evening(JSON.parse(read('fixtures/data-old.json')), '2026-01-10 08:00'), null);
  assert.equal(evening({ items: [] }, '2026-01-30 20:23'), null);
  assert.equal(evening({ items: [{ id: 'x', title: '来週', due: '2026-02-05T03:00:00.000Z' }] }, '2026-01-30 20:23'), null);
  assert.equal(evening({ items: [{ id: 'd', title: '終わった', due: '2026-01-29T03:00:00.000Z', done: true }] }, '2026-01-30 20:23'), null);
});

test('夜の再通知: 自動完了の予定は件数に数えず「N件＋自動完了M件」と分けて書く。一覧には出す', () => {
  const items = [
    { id: 'a', title: '通常', due: '2026-01-29T03:00:00.000Z' },
    { id: 'b', title: '自動で完了', due: '2026-01-29T04:00:00.000Z', autoComplete: true },
  ];
  const text = evening({ items }, '2026-01-30 20:23');
  assert.match(text, /# 🌙 まだ終わっていません（1件＋自動完了1件）/);
  assert.match(text, /\*\*自動で完了\*\*/);
  assert.match(evening({ items: [items[1]] }, '2026-01-30 20:23'), /（0件＋自動完了1件）/);
  assert.match(evening({ items: [items[0]] }, '2026-01-30 20:23'), /（1件）/);
});

test('週次レビューの負荷予報: 自動完了の予定は数えない', () => {
  const mk = (n, auto) => Array.from({ length: n }, (_, i) => ({ id: `w${auto ? 'a' : 'n'}${i}`, title: `予定${i}`, cat: '課題', due: '2026-02-03T03:00:00.000Z', ...(auto ? { autoComplete: true } : {}) }));
  const [, second] = weekly({ items: [...mk(2, false), ...mk(5, true)] }, '2026-02-01 20:23');
  assert.match(second, /- 来週 2\/2〜2\/8：2件　課題 2\n/);
  assert.doesNotMatch(second, /⚠️/);
});

test('本文は見出しで始まり、メンションの前置きは付かない。完了リンクはアプリの URL が無ければ出さない', () => {
  const data = { items: [{ id: 'a b', title: '期限切れ', due: '2026-01-29T03:00:00.000Z' }] };
  assert.match(evening(data, '2026-01-30 20:23'), /^# 🌙/);
  assert.match(evening(data, '2026-01-30 20:23'), /\?done=a%20b>\)/);
  const bare = evening(data, '2026-01-30 20:23', { appUrl: '' });
  assert.doesNotMatch(bare, /<@|完了\]|アプリで完了/);
  assert.doesNotMatch(weekly(data, '2026-02-01 20:23').join('\n'), /<@/);
  assert.doesNotMatch(weekly(data, '2026-02-01 20:23', { appUrl: '' }).join('\n'), /リンク/);
  assert.equal(evening(data, '2026-01-30 20:23', { doneLinks: false }).includes('完了]('), false);
});

test('壊れたデータでも止まらない: 締切が読めない・型が違う項目は除く', () => {
  const data = {
    items: [null, 5, { id: 'x', title: 'due なし' }, { id: 'y', title: 'due 壊れ', due: 'あした' }, { id: 'z', title: '正常', due: '2026-01-29T03:00:00.000Z', memo: 5, rep: 'weekly', start: 5 }],
    completions: [null, 'x', { doneAt: 5 }, { doneAt: 'いつか', lead: 'x', exp: [] }, { doneAt: '2026-01-31T03:00:00.000Z', lead: '3', exp: '10', kind: 'early', title: 7 }],
    expCarry: 'abc',
  };
  assert.doesNotThrow(() => { evening(data, '2026-01-30 20:23'); weekly(data, '2026-02-01 20:23'); });
  assert.match(weekly(data, '2026-02-01 20:23')[0], /獲得EXP：\+10（Lv\.1・累計 10 EXP）/);
});

test('どちらの本文も、Discord の上限（2000文字）に収まる大きさに分けて送る。@everyone でも誰にもメンションしない', () => {
  const items = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, title: `@everyone ${'長いタイトル'.repeat(8)}${i}`, cat: '課題', due: '2026-01-25T03:00:00.000Z' }));
  const bodies = bodiesOf([evening({ items }, '2026-01-30 20:23'), ...weekly({ items }, '2026-02-01 20:23')]);
  assert.ok(bodies.length >= 2);
  for (const b of bodies) {
    assert.ok(Array.from(b.content).length <= 2000);
    assert.deepEqual(b.allowed_mentions, { parse: [], users: [] });
    assert.doesNotMatch(b.content, /<@/);
  }
});

test('夜の再通知・週次レビュー: オフセット付きの締切（+09:00 など）も、Z の形と同じ時刻として出す', () => {
  const data = { items: [{ id: 'o', title: 'オフセットの締切', due: '2026-01-30T18:00:00+09:00', cat: '課題' }] };
  const night = evening(data, '2026-01-30 12:00');
  assert.match(night, /オフセットの締切/);
  assert.match(night, /今日 18:00 まで/);
  assert.match(weekly(data, '2026-01-29 20:23')[0], /オフセットの締切/);
});

// 負荷予報の回の数え方（残り回数・取りやめ）。毎週の予定も、2回目以降を残り回数と取りやめに従って数える
test('負荷予報: 残り回数を超える回は数えない（残り1回の毎週の予定は来週だけ）', () => {
  const due = new Date(parseNow('2026-12-07 10:00')).toISOString();
  const lines = weekly({ items: [{ id: 'a', title: '残り1回', cat: '課題', rep: 'weekly', repCount: 1, due, done: false }], completions: [] }, '2026-12-06 20:00')[1].split('\n');
  assert.match(lines.find((l) => l.startsWith('- 来週')), /：1件/);
  assert.match(lines.find((l) => l.startsWith('- 再来週')), /：0件/);
});

test('サブスクなど: 金額があり繰り返しなし（単発）の項目は、月あたりに混ぜず「単発」として金額と件数を出す', () => {
  const data = JSON.parse(read('fixtures/data.json'));
  data.items.push({ id: 'one', title: 'ドメイン', cat: 'サブスクなど', due: '2026-02-20T14:59:00.000Z', allDay: true, rep: 'none', memo: '年払い ¥6,000', done: false, created: '2026-01-20T00:00:00.000Z', repCount: 0, seq: 99 });
  data.items.push({ id: 'two', title: '未記入', cat: 'サブスクなど', due: '2026-02-21T14:59:00.000Z', allDay: true, rep: 'none', memo: '', done: false, created: '2026-01-20T00:00:00.000Z', repCount: 0, seq: 100 });
  const text = weekly(data, '2026-02-01 20:23').join('\n');
  assert.match(text, /- 単発 1件 合計6000円（月あたりには含めない）\n  - ドメイン：6000円/);
  assert.doesNotMatch(text, /ドメイン：6000円\/月/);
  assert.match(text, /金額が未記入：未記入/); // 金額が無いものは従来どおり未記入に出す
});

test('サブスクなど: 単発は締切が「今月の1日〜来月の末日」の範囲にあるものだけ出す（先月以前・再来月以降は出さない）', () => {
  const data = JSON.parse(read('fixtures/data.json'));
  const single = (id, title, due, yen) => ({ id, title, cat: 'サブスクなど', due, allDay: true, rep: 'none', memo: `¥${yen}`, done: false, created: '2026-01-20T00:00:00.000Z', repCount: 0, seq: 90 });
  // 2026-02-01 20:23（JST）の週次。今月は2月、範囲は 2/1〜3/31（JST）
  data.items.push(single('before', '先月の末日', '2026-01-31T14:59:00.000Z', 100)); // JST 1/31 23:59
  data.items.push(single('first', '今月の1日', '2026-01-31T15:00:00.000Z', 1000)); // JST 2/1 0:00（範囲の最初）
  data.items.push(single('lastNext', '来月の末日', '2026-03-31T14:59:00.000Z', 2000)); // JST 3/31 23:59（範囲の最後）
  data.items.push(single('after', '再来月の1日', '2026-03-31T15:00:00.000Z', 4000)); // JST 4/1 0:00（範囲の外）
  const text = weekly(data, '2026-02-01 20:23').join('\n');
  assert.match(text, /- 単発 2件 合計3000円（月あたりには含めない）\n  - 来月の末日：2000円\n  - 今月の1日：1000円/);
  assert.doesNotMatch(text, /先月の末日|再来月の1日/);
});

test('負荷予報: 取りやめた回（skip）は数えない（2回目以降も）', () => {
  const due = new Date(parseNow('2026-12-07 10:00')).toISOString();
  const data = { items: [{ id: 'b', title: '毎週', cat: '課題', rep: 'weekly', repCount: 0, due, skip: ['2026-12-14'], done: false }], completions: [] };
  const lines = weekly(data, '2026-12-06 20:00')[1].split('\n');
  assert.match(lines.find((l) => l.startsWith('- 来週')), /：1件/);
  assert.match(lines.find((l) => l.startsWith('- 再来週')), /：0件/);
});
