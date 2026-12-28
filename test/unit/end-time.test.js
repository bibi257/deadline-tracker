// 終了時刻（v4.11）：同じ日の「開始〜締切」を時間帯の予定として扱う。
// isTimeBlock・buildDueStart（app-calc.js）と、その判定を使う timeRangeOf（app-calendar.js）の境目を表にして確かめる。
// 登録画面の配線（#fEndTime・ラベル・自動完了の既定）は、画面のファイルの中身で確かめる。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appSourceAll, loadAppFunctions } from '../support/appFns.js';

process.env.TZ = 'Asia/Tokyo'; // 端末の時刻（ローカル）で計算する。日本時間に固定する

const calcCtx = vm.createContext({});
vm.runInContext(readFileSync(new URL('../../js/app-calc.js', import.meta.url), 'utf8'), calcCtx);
const { isTimeBlock, buildDueStart } = calcCtx.DTCalc;

const iso = (y, m, d, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi).toISOString();

test('isTimeBlock: 同じ日の開始〜締切だけを時間帯として数える', () => {
  const same = { due: iso(2026, 12, 1, 14, 30), start: iso(2026, 12, 1, 13, 0) };
  assert.equal(isTimeBlock(same), true);
  assert.equal(isTimeBlock({ due: iso(2026, 12, 1, 14, 30) }), false, '開始がなければ時間帯ではない');
  assert.equal(isTimeBlock({ ...same, allDay: true }), false, '終日は時間帯ではない');
  assert.equal(isTimeBlock({ due: iso(2026, 12, 3, 9), start: iso(2026, 12, 1, 9) }), false, '数日にまたがる期間は時間帯ではない');
  assert.equal(isTimeBlock({ due: iso(2026, 12, 2, 0, 0), start: iso(2026, 12, 1, 23, 0) }), false, '日付が変わるだけでも別の日');
});

test('buildDueStart: 終了があれば、時刻欄が開始・終了が締切（同じ日）になる', () => {
  const r = buildDueStart({ date: '2026-12-01', time: '13:00', endTime: '14:30' });
  assert.equal(r.start.toISOString(), new Date(2026, 11, 1, 13, 0).toISOString());
  assert.equal(r.due.toISOString(), new Date(2026, 11, 1, 14, 30).toISOString());
  assert.equal(isTimeBlock({ due: r.due.toISOString(), start: r.start.toISOString() }), true);
});

test('buildDueStart: 終了がなく期間の開始があれば、その開始を使う。どちらもなければ開始なし', () => {
  const span = buildDueStart({ date: '2026-12-03', time: '18:00', endTime: '', spanStart: { date: '2026-12-01', time: '09:00' } });
  assert.equal(span.start.toISOString(), new Date(2026, 11, 1, 9, 0).toISOString());
  assert.equal(span.due.toISOString(), new Date(2026, 11, 3, 18, 0).toISOString());
  const plain = buildDueStart({ date: '2026-12-03', time: '18:00', endTime: '' });
  assert.equal(plain.start, null);
  assert.equal(plain.due.toISOString(), new Date(2026, 11, 3, 18, 0).toISOString());
});

test('buildDueStart: 終了が開始と同じか前なら、締切が開始以下になる（登録画面はこれを弾く）', () => {
  const same = buildDueStart({ date: '2026-12-01', time: '13:00', endTime: '13:00' });
  assert.ok(same.start >= same.due);
  const before = buildDueStart({ date: '2026-12-01', time: '13:00', endTime: '12:00' });
  assert.ok(before.start > before.due);
});

test('timeRangeOf: 時間帯の予定は「開始〜締切」、開始のない単発は「締切の30分前〜締切」、それ以外は対象外', () => {
  const ctx = loadAppFunctions(['timeRangeOf'], {}, ['EVENT_MINUTES']);
  const block = ctx.timeRangeOf({ due: iso(2026, 12, 1, 14, 30), start: iso(2026, 12, 1, 13, 0) });
  assert.equal(block.start.getTime(), new Date(2026, 11, 1, 13, 0).getTime());
  assert.equal(block.end.getTime(), new Date(2026, 11, 1, 14, 30).getTime());
  const single = ctx.timeRangeOf({ due: iso(2026, 12, 1, 14, 30) });
  assert.equal(single.start.getTime(), new Date(2026, 11, 1, 14, 0).getTime());
  assert.equal(ctx.timeRangeOf({ due: iso(2026, 12, 3, 9), start: iso(2026, 12, 1, 9) }), null, '数日にまたがる期間');
  assert.equal(ctx.timeRangeOf({ due: iso(2026, 12, 1, 23, 59), allDay: true }), null, '終日');
});

test('timeRangeOf: 開始＝締切の同じ日の予定でも、時間帯を返す（古い予定の扱いを変えない）', () => {
  const ctx = loadAppFunctions(['timeRangeOf'], {}, ['EVENT_MINUTES']);
  const r = ctx.timeRangeOf({ due: iso(2026, 12, 1, 14, 30), start: iso(2026, 12, 1, 14, 30) });
  assert.equal(r.start.getTime(), new Date(2026, 11, 1, 14, 30).getTime());
  assert.equal(r.end.getTime(), new Date(2026, 11, 1, 14, 30).getTime());
});

test('timeRangeOf / rangesOverlap: 0:00〜0:29 締切の単発予定は当日 0:00 に丸め、0:00 どうし・0:00〜0:15 とも対称に重なりを検出する', () => {
  const ctx = loadAppFunctions(['timeRangeOf', 'rangesOverlap'], {}, ['EVENT_MINUTES']);
  const r15 = ctx.timeRangeOf({ due: iso(2026, 12, 2, 0, 15) });
  assert.equal(r15.start.getTime(), new Date(2026, 11, 2, 0, 0).getTime());
  assert.equal(r15.end.getTime(), new Date(2026, 11, 2, 0, 15).getTime());
  const r00 = ctx.timeRangeOf({ due: iso(2026, 12, 2, 0, 0) });
  assert.equal(r00.start.getTime(), new Date(2026, 11, 2, 0, 0).getTime());
  assert.equal(r00.end.getTime(), new Date(2026, 11, 2, 0, 0).getTime());
  assert.equal(ctx.rangesOverlap(r00, r00), true, '0:00 締切どうしは重なる');
  assert.equal(ctx.rangesOverlap(r00, r15), true, '0:00 締切と 0:15 締切は重なる');
  assert.equal(ctx.rangesOverlap(r15, r00), true, '0:15 締切と 0:00 締切も対称に重なる');
  const rLater = ctx.timeRangeOf({ due: iso(2026, 12, 2, 1, 0) });
  assert.equal(ctx.rangesOverlap(r00, rLater), false, '離れた時間帯とは重ならない');
});

test('登録画面: 終了（任意）の欄 #fEndTime があり、値があるときは時刻の欄を「開始」と呼ぶ。日付の欄は期間でなければ「日付」で、締切の注記を付ける', () => {
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  assert.match(html, /<div class="field endTimeCell"><span id="endTimeLabel">終了（任意）<\/span><input type="time" id="fEndTime"><\/div>/);
  assert.match(html, /<span id="timeLabel">時刻<\/span>/, '時刻のラベルに id が付いている');
  assert.match(html, /<span id="dueLabel">日付<\/span>/, '日付の欄の既定の文言は「日付」');
  assert.match(html, /<p class="note note-tight" id="dueNote">締切のある予定は、この日時が締切になります<\/p>/, '日付の欄の下の注記');
  const src = appSourceAll();
  assert.match(src, /span\?"終了日":"日付"/, 'syncDialogRows の日付ラベル（期間でなければ「日付」。締切日とは呼ばない）');
  assert.match(src, /endVal\?"開始":"時刻"/, 'syncDialogRows の時刻ラベル');
  assert.match(src, /endVal\?"締切のある予定は、終了の時刻が締切になります"/, '終了があるときは注記も終了の時刻を指す');
  assert.match(src, /endOn=!allDay && !span/, '終日・期間つきでは終了の欄を出さない');
});

test('登録画面: 新規登録で終了を入れたら自動完了を既定でオンにし、編集では変えない', () => {
  const src = appSourceAll();
  assert.match(src, /if\(this\.value && !editingId && !endAutoDone\)/, '新規・一度だけ');
  assert.match(src, /endAutoDone=false;/, '新規のダイアログを開くたびに戻す');
});

test('登録画面: 保存と重なりの警告は、同じ buildDueStart を通る（表示と保存が食い違わない）', () => {
  const src = appSourceAll();
  const uses = src.match(/buildDueStart\(\{/g) || []; // 定義（buildDueStart(o)）は数えない
  assert.equal(uses.length, 2, '重なりの警告と保存の2か所だけ');
});
