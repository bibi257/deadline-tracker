// 場所（place・v4.12）の Worker 側。.ics の LOCATION、メールの「場所：」行、Discord は「今日が締切」の行だけ、保存の検査。
// アプリ側（登録・検索・.ics の veventOf・端末内の型の補正）は app-logic.test.js で確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIcs } from '../../worker/src/ics.js';
import { buildMailBody } from '../../worker/src/mail.js';
import { buildDigest } from '../../worker/src/digest.js';
import { itemValueProblems } from '../../worker/src/itemrules.js';
import { checkData } from '../../worker/src/index.js';
import { parseNow } from '../../worker/src/time.js';

const NOW = parseNow('2026-01-30 06:47');
const base = { id: 'p1', title: '面接', due: '2026-02-02T10:00:00+09:00', cat: '仕事', done: false };
const lines = (ics) => ics.split(/\r?\n/);

test('ics: 場所があれば LOCATION を入れる（カンマはエスケープ）。無ければ入れない', () => {
  const withPlace = buildIcs({ items: [{ ...base, place: '第2会議室, 3F' }] }, { now: NOW, dayHour: 9 }).ics;
  assert.ok(lines(withPlace).includes('LOCATION:第2会議室\\, 3F'), 'LOCATION がエスケープされて入る');
  const without = buildIcs({ items: [base] }, { now: NOW, dayHour: 9 }).ics;
  assert.ok(!without.includes('LOCATION'), '場所が無ければ LOCATION は無い（既存の出力と同じ）');
});

test('ics: 購読用（noMemo）でも場所は出す（場所はメモではない。メモだけを外す）', () => {
  const data = { items: [{ ...base, place: 'オンライン', memo: '秘密のメモ' }] };
  const ics = buildIcs(data, { now: NOW, dayHour: 9, noMemo: true }).ics;
  assert.ok(lines(ics).includes('LOCATION:オンライン'));
  assert.ok(!ics.includes('秘密のメモ'), 'メモの中身は出さない（通知の DESCRIPTION とは別）');
});

test('メール: 場所があれば「場所：」の行を、メモより前に出す。無ければ行ごと出さない', () => {
  const entry = { title: '面接', due_date: '2026-01-30', due_time: '10:00', category: '仕事', recurring: false };
  const body = buildMailBody({ items: [{ ...entry, place: '第2会議室', memo: '持ち物' }] }, '2026-01-30');
  assert.match(body, /\n {4}場所： 第2会議室\n {4}メモ： 持ち物/);
  const plain = buildMailBody({ items: [entry] }, '2026-01-30');
  assert.ok(!plain.includes('場所'), '場所が無ければ行を出さない');
});

test('Discord: 場所は「今日が締切」の行だけに出す。期限切れ・それ以降の行には出さない', () => {
  const data = {
    items: [
      { ...base, id: 't1', title: '今日の件', due: '2026-01-30T10:00:00+09:00', place: '本館101' },
      { ...base, id: 's1', title: '来週の件', due: '2026-02-02T10:00:00+09:00', place: '別館' },
    ],
  };
  const { content } = buildDigest(data, { now: NOW, appUrl: '' });
  const today = content.slice(content.indexOf('## ⚡ 今日が締切'), content.indexOf('## ⏳'));
  assert.ok(today.includes('📍 本館101'), '今日が締切の行には出る');
  assert.ok(!content.includes('別館'), '今日が締切でない行には出ない');
});

test('Discord: 場所に改行があっても、1行にまとめて出す（行が分断されない）', () => {
  const data = { items: [{ ...base, title: '今日', due: '2026-01-30T10:00:00+09:00', place: '一行目\n二行目' }] };
  const { content } = buildDigest(data, { now: NOW, appUrl: '' });
  assert.ok(content.includes('📍 一行目 二行目'));
});

test('保存の検査: 場所が文字列でなければ 400（ITEM_STRING_KEYS）', () => {
  assert.throws(() => checkData({ items: [{ ...base, place: 5 }] }), /place/);
  assert.doesNotThrow(() => checkData({ items: [{ ...base, place: '第2会議室' }] }));
});

test('itemValueProblems: 場所は 100 字まで。101 字は合わない理由になる（登録の欄の上限と同じ）', () => {
  assert.deepEqual(itemValueProblems({ ...base, place: 'あ'.repeat(100) }), []);
  assert.ok(itemValueProblems({ ...base, place: 'あ'.repeat(101) }).some((p) => p.startsWith('place')));
});

test('feed: buildFeed を通して場所が載る。文字列でない場所は載らない（メールの材料）', async () => {
  const { buildFeed } = await import('../../worker/src/feed.js');
  const { parseNow } = await import('../../worker/src/time.js');
  const now = parseNow('2026-01-30 06:47');
  const { feed } = buildFeed({ items: [{ ...base, place: '第2会議室' }, { ...base, id: 'p2', place: 5 }] }, { now });
  const all = Object.values(feed).flat().filter(Boolean);
  assert.equal(all.find((e) => e.id === 'p1')?.place, '第2会議室');
  assert.ok(!('place' in (all.find((e) => e.id === 'p2') || {})), '文字列でない場所は載らない');
});

test('ics: 場所の ; と改行もエスケープする（, だけでなく）', () => {
  const ics = buildIcs({ items: [{ ...base, place: '会議室;3F\n別館' }] }, { now: NOW, dayHour: 9 }).ics;
  assert.ok(lines(ics).includes('LOCATION:会議室\\;3F\\n別館'), ' ; は \\; に、改行は \\n になる');
});

test('保存の検査: 長すぎる場所（101字）は checkData で 400 になる', () => {
  assert.throws(() => checkData({ items: [{ ...base, place: 'あ'.repeat(101) }] }), /place/);
  assert.doesNotThrow(() => checkData({ items: [{ ...base, place: 'あ'.repeat(100) }] }));
});

test('checkFile: 長すぎる場所を、合わない項目として数える（マージ前の点検の手順）', async () => {
  const { checkFile } = await import('../../scripts/check-data.mjs');
  const r = checkFile({ items: [{ ...base, place: 'あ'.repeat(101) }, base] });
  assert.equal(r.total, 2);
  assert.equal(r.bad.length, 1);
  assert.ok(r.bad[0].reasons.some((s) => s.startsWith('place')));
});
