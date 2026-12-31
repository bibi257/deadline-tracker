// app.js の日付・繰り返し・入力解析・完了の計算（残り日数・EXP・.ics）。コードは変えず、境目のケースを表にして確かめる。
// 画面まわりに依存しない関数だけを test/support/appFns.js で取り出して、「今」を固定した vm の中で動かす。
// 月末・うるう年・取りやめた回・回数指定は、間違えやすい境目。Worker の .ics（buildIcs）とのずれも、ここで気づけるようにする。
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIcs } from '../../worker/src/ics.js';
import { parseNow } from '../../worker/src/time.js';
import { appSourceAll, extractFunction, extractVar, loadAppFunctions } from '../support/appFns.js';

process.env.TZ = 'Asia/Tokyo'; // app.js は端末の時刻（ローカル）で計算する。日本時間に固定する

const FNS = [
  'pad', 'toLocalISO', 'startOfDay', 'daysBetween', 'parseItemDate', 'refDate', 'isRepeating', 'statusOf', 'remainText', 'tileNumClass', 'fmtDay', 'groupTitle', 'listGroupOf', 'matchesKw', 'isAiAdded', 'aiFilter', 'aiTagHtml', 'listConds', 'itemsOnDay', 'nearestDue', 'hiddenNotes', 'hiddenNoteText', 'emptyListHtml',
  'anchorDayOf', 'nextOccurrence', 'advanceRepeating', 'expandOccurrences', 'upcomingDue', 'monthEndRule',
  'toHalfWidth', 'parseQuick', 'trimCompletions', 'logCompletion', 'applyCompletionCore', 'levelOf', 'rewardOf',
  'normalizeItemTypes', 'cleanCompletions', 'parseChecklist', 'toggleChecklist', 'checklistProgress', 'picksFor', 'canPick', 'addPickDay', 'pickDaysIn', 'sanitizeIncomingItems', 'activeItems', 'sortByDue', 'refDate', 'overdueDays', 'isStale', 'todayItems', 'headerCount', 'overdueItems', 'needsKeyCard', 'versionInfo', 'metaContent', 'escHtml', 'prevOccurrence', 'progressOf', 'cardStateOf', 'esc', 'utc', 'dateOnly', 'fold', 'alarm', 'relAlarm', 'remindersFor', 'reminderLabel', 'veventOf', 'buildICS',
];
const VARS = ['AI_SRCS', 'CHECK_RE', 'PICK_MAX', 'DOW', 'QUICK_DOW', 'EXP_PER_LEVEL', 'KIND_LABEL', 'REMINDER_DEFAULT', 'COMPLETION_LIMIT', 'STATE_STAMP'];

/** 「今」を固定した Date（引数なしの new Date() と Date.now() だけが固定される） */
function fixedDate(nowMs) {
  return class FixedDate extends Date {
    constructor(...a) { if (a.length === 0) super(nowMs); else super(...a); }
    static now() { return nowMs; }
  };
}

/** app.js の関数を、今（JST の "YYYY-MM-DD HH:MM"）と db を指定して読み込む */
function load(now = '2026-01-30 12:00', dbExtra = {}) {
  const db = {
    items: [], templates: [], trash: [], completions: [], expCarry: 0, categories: ['仕事', 'バイト', '課題', 'その他'],
    catReminders: {}, settings: { dayHour: 9, theme: 'auto' }, ...dbExtra,
  };
  const app = loadAppFunctions(FNS, { Date: fixedDate(parseNow(now)), db }, VARS);
  return { app, db, now: new Date(parseNow(now)) };
}
/** 端末の時刻（JST）での ISO 文字列。app.js は締切を toISOString() で持つ */
const iso = (y, m, d, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi).toISOString();
/** vm の中で作られた値（配列・オブジェクト）を、deepEqual で比べられる形にする */
const plain = (x) => JSON.parse(JSON.stringify(x));
const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const keyTime = (d) => `${key(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;


test('isAiAdded・aiFilter: Discord AI の出所を判定し、未設定・不正値・AI項目なしを安全に all とする', () => {
  const item = { src: 'discord-ai' };
  assert.equal(load().app.isAiAdded(item), true);
  for (const bad of [{}, { src: 'bonus' }, { src: 1 }, { src: null }, { src: undefined }, null]) assert.equal(load().app.isAiAdded(bad), false);
  for (const [stored, items, expected] of [[null, [item], 'all'], ['odd', [item], 'all'], ['only', [item], 'only'], ['hide', [item], 'hide'], ['only', [], 'all']]) {
    const ctx = loadAppFunctions(['isAiAdded', 'aiFilter'], { db: { items }, store: { get: () => stored } }, ['AI_SRCS']);
    assert.equal(ctx.aiFilter(), expected);
  }
});

test('listConds: AI の only と hide は逆の条件になり、all は無効', () => {
  const { app } = load();
  const ai = { src: 'discord-ai' }, normal = {};
  const cond = (state) => app.listConds({ showRoutine: true, filter: 'ALL', kw: '', ai: state }).find((c) => c.key === 'ai');
  assert.equal(cond('all').on, false);
  assert.deepEqual(['only', 'hide'].map((s) => [cond(s).pass(ai), cond(s).pass(normal)]), [[true, false], [false, true]]);
});

test('aiTagHtml: AI 出所のタグを返し、通常項目は空文字（cardOf 側の条件付けは対象外）', () => {
  const { app } = load();
  assert.match(app.aiTagHtml({ src: 'discord-ai' }), /class="badge ai"/);
  assert.match(app.aiTagHtml({ src: 'discord-ai', done: true, isExpanded: true }), /AI追加/);
  assert.equal(app.aiTagHtml({ src: 'manual' }), '');
});

// ---- 取り出しの仕組み ----

test('取り出しの仕組み: 1行で書かれた関数も、そこで終わる（後ろの関数まで巻き込まない）。見つからなければ失敗する', () => {
  const code = extractFunction('esc');
  assert.match(code, /^function esc\(s\)\{.*\}$/s);
  assert.equal(code.split('\n').length, 1, '1行');
  assert.throws(() => extractFunction('noSuchFunction'), /見つかりません/);
  // 取り出した範囲は、読み込むとちょうどその関数が1つ定義される
  const { app } = load();
  for (const n of FNS) assert.equal(typeof app[n], 'function', n);
});

test('STATE_STAMP: 日表示とカードの状態記号・文言が一致する', () => {
  const ctx = {};
  vm.runInNewContext(extractVar('STATE_STAMP'), ctx);
  assert.deepEqual(plain(ctx.STATE_STAMP), {
    over: ['!', '期限切れ'], today: ['●', '今日'], soon: ['▲', '3日以内'], near: ['◆', '7日以内'],
  });
});

test('cardStateOf: 状態の判子は付けない（日数の列の「超過／あと」と同じことを言うため）。進行中だけ文字の印を付ける', () => {
  const { app, now } = load();
  for (const [state, days] of [['over', -1], ['today', 0], ['soon', 2], ['near', 5]]) {
    const due = new Date(now.getTime() + days * 86400000);
    const got = app.cardStateOf({ due: due.toISOString() });
    assert.equal(got.cls, state);
    assert.equal(got.badge, null, state);
  }
  const start = new Date(now.getTime() - 86400000);
  const ongoing = app.cardStateOf({ start: start.toISOString(), due: new Date(now.getTime() + 86400000).toISOString() });
  assert.deepEqual(plain(ongoing.badge), ['→', '進行中', 'ok']);
});

// ---- 繰り返しの次の回 ----

test('nextOccurrence: 週・隔週は日数どおり。月・年は基準日を保ち、その月に無い日は月末に丸める（1/31 の翌月が 3/3 にならない）', () => {
  const { app } = load();
  const t = (d, rep, anchor) => keyTime(app.nextOccurrence(d, rep, anchor));
  const d = (y, m, day, h = 17, mi = 30) => new Date(y, m - 1, day, h, mi);
  const table = [
    // [起点, 繰り返し, 基準日, 期待]
    [d(2026, 1, 30), 'weekly', undefined, '2026-02-06 17:30'],
    [d(2026, 1, 30), 'biweekly', undefined, '2026-02-13 17:30'],
    [d(2026, 12, 28), 'weekly', undefined, '2027-01-04 17:30'], // 年またぎ
    [d(2026, 1, 31), 'monthly', 31, '2026-02-28 17:30'],       // 2月は月末
    [d(2026, 2, 28), 'monthly', 31, '2026-03-31 17:30'],       // 基準日 31 に戻る
    [d(2026, 3, 31), 'monthly', 31, '2026-04-30 17:30'],
    [d(2028, 1, 31), 'monthly', 31, '2028-02-29 17:30'],       // うるう年の2月
    [d(2026, 1, 30), 'monthly', 30, '2026-02-28 17:30'],
    [d(2026, 1, 31), 'monthly', undefined, '2026-02-28 17:30'], // 基準日が無ければ起点の日
    [d(2026, 12, 31), 'monthly', 31, '2027-01-31 17:30'],      // 年またぎ
    [d(2028, 2, 29), 'yearly', 29, '2029-02-28 17:30'],        // うるう日の翌年は 2/28
    [d(2029, 2, 28), 'yearly', 29, '2030-02-28 17:30'],
    [d(2031, 2, 28), 'yearly', 29, '2032-02-29 17:30'],        // 次のうるう年は 2/29 に戻る
    [d(2026, 5, 15, 0, 0), 'yearly', undefined, '2027-05-15 00:00'],
  ];
  for (const [from, rep, anchor, want] of table) assert.equal(t(from, rep, anchor), want, `${keyTime(from)} ${rep} 基準${anchor}`);
  assert.equal(keyTime(app.nextOccurrence(d(2026, 1, 30), 'none')), '2026-01-30 17:30', '繰り返しでなければ動かさない');
});

test('anchorDayOf: 基準日（repDay）があればそれ、無ければ締切の日', () => {
  const { app } = load();
  assert.equal(app.anchorDayOf({ due: iso(2026, 2, 28, 10), repDay: 31 }), 31);
  assert.equal(app.anchorDayOf({ due: iso(2026, 2, 28, 10) }), 28);
});

test('advanceRepeating: 1回分進める。月末の丸めのあとも基準日（repDay）で元の日に戻れる。seq が1つ増える', () => {
  const { app } = load();
  const it = { id: 'm', rep: 'monthly', due: iso(2026, 1, 31, 17, 0), seq: 0 };
  assert.equal(app.advanceRepeating(it), true);
  assert.equal(keyTime(new Date(it.due)), '2026-02-28 17:00');
  assert.equal(it.repDay, 31, '基準日を覚える');
  assert.equal(it.seq, 1);
  app.advanceRepeating(it);
  assert.equal(keyTime(new Date(it.due)), '2026-03-31 17:00', '基準日 31 に戻る');
  assert.equal(it.seq, 2);
  // 週次は基準日を持たない
  const w = { id: 'w', rep: 'weekly', due: iso(2026, 1, 30, 9, 0) };
  app.advanceRepeating(w);
  assert.equal(w.repDay, undefined);
  assert.equal(keyTime(new Date(w.due)), '2026-02-06 09:00');
});

test('advanceRepeating: 取りやめた回（skip）は飛ばす。続けて取りやめていれば、その先まで進む', () => {
  const { app } = load();
  const it = { id: 'w', rep: 'weekly', due: iso(2026, 1, 30, 9, 0), skip: ['2026-02-06', '2026-02-13'] };
  app.advanceRepeating(it);
  assert.equal(keyTime(new Date(it.due)), '2026-02-20 09:00');
  assert.equal(it.seq, 1, '飛ばしても seq は1回分だけ増える');
});

test('advanceRepeating: 回数指定（repCount は今の回を含む残り回数）。最終回は false を返し、何も変えない。取りやめた回も回数を使う', () => {
  const { app } = load();
  const it = { id: 'c', rep: 'weekly', due: iso(2026, 1, 30, 9, 0), repCount: 3 };
  assert.equal(app.advanceRepeating(it), true);
  assert.equal(it.repCount, 2);
  assert.equal(app.advanceRepeating(it), true);
  assert.equal(it.repCount, 1);
  const before = plain(it);
  assert.equal(app.advanceRepeating(it), false, '残り1回＝今の回が最終回');
  assert.deepEqual(plain(it), before, '最終回では何も変えない');
  // 取りやめた回も1回分として数える
  const s = { id: 's', rep: 'weekly', due: iso(2026, 1, 30, 9, 0), repCount: 3, skip: ['2026-02-06'] };
  assert.equal(app.advanceRepeating(s), true);
  assert.equal(keyTime(new Date(s.due)), '2026-02-13 09:00');
  assert.equal(s.repCount, 1, '2回分進んだので、残りは3 → 1');
  // 取りやめで回数を使い切るなら、進めない
  const e = { id: 'e', rep: 'weekly', due: iso(2026, 1, 30, 9, 0), repCount: 2, skip: ['2026-02-06'] };
  assert.equal(app.advanceRepeating(e), false);
});

test('advanceRepeating: 期間つき（start）は、開始と締切の間隔を保って進む', () => {
  const { app } = load();
  const it = { id: 'p', rep: 'weekly', start: iso(2026, 1, 30, 9, 0), due: iso(2026, 1, 30, 17, 0) };
  app.advanceRepeating(it);
  assert.equal(keyTime(new Date(it.start)), '2026-02-06 09:00');
  assert.equal(keyTime(new Date(it.due)), '2026-02-06 17:00');
});

// ---- 展開（カレンダー表示用） ----

test('expandOccurrences: 繰り返しでなければそのまま。週次は範囲内の回だけ、複製には isExpanded が付く（元は変えない）', () => {
  const { app, now } = load();
  const once = { id: 'o', due: iso(2026, 2, 1, 10) };
  assert.deepEqual(plain(app.expandOccurrences(once, now, new Date(2026, 5, 1))), [once]);
  const it = { id: 'w', rep: 'weekly', due: iso(2026, 1, 30, 17, 0), title: 't', src: 'discord-ai' };
  const out = app.expandOccurrences(it, new Date(2026, 1, 1), new Date(2026, 1, 28, 23, 59));
  assert.deepEqual(Array.from(out, (o) => keyTime(new Date(o.due))), ['2026-02-06 17:00', '2026-02-13 17:00', '2026-02-20 17:00', '2026-02-27 17:00']);
  assert.ok(out.every((o) => o.isExpanded === true && o.title === 't' && o.src === 'discord-ai'));
  assert.equal(it.due, iso(2026, 1, 30, 17, 0), '元のデータは変えない');
  assert.equal(it.isExpanded, undefined);
});

test('expandOccurrences: 古い締切の無期限の繰り返しも、範囲の手前まで送って数える（60回分が過去で尽きない）', () => {
  const { app } = load();
  const it = { id: 'old', rep: 'weekly', due: iso(2020, 1, 3, 9, 0) }; // 6年前から放置
  const out = app.expandOccurrences(it, new Date(2026, 1, 1), new Date(2026, 1, 28, 23, 59));
  assert.deepEqual(Array.from(out, (o) => key(new Date(o.due))), ['2026-02-06', '2026-02-13', '2026-02-20', '2026-02-27']);
});

test('expandOccurrences: 回数指定の上限。無期限でも60回で打ち切る。取りやめた回は出ない。月末の丸め・期間つきの start も保つ', () => {
  const { app } = load();
  const far = new Date(2040, 0, 1);
  const counted = { id: 'c', rep: 'weekly', due: iso(2026, 1, 30, 9, 0), repCount: 3 };
  assert.equal(app.expandOccurrences(counted, new Date(2026, 0, 1), far).length, 3);
  const endless = { id: 'e', rep: 'weekly', due: iso(2026, 1, 30, 9, 0) };
  assert.equal(app.expandOccurrences(endless, new Date(2026, 0, 1), far).length, 60);
  const skipped = { id: 's', rep: 'weekly', due: iso(2026, 1, 30, 9, 0), skip: ['2026-02-06'] };
  assert.deepEqual(Array.from(app.expandOccurrences(skipped, new Date(2026, 0, 1), new Date(2026, 1, 20, 23, 59)), (o) => key(new Date(o.due))),
    ['2026-01-30', '2026-02-13', '2026-02-20']);
  const monthly = { id: 'm', rep: 'monthly', due: iso(2026, 1, 31, 23, 59) };
  assert.deepEqual(Array.from(app.expandOccurrences(monthly, new Date(2026, 0, 1), new Date(2026, 4, 31, 23, 59)), (o) => key(new Date(o.due))),
    ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31']);
  const period = { id: 'p', rep: 'weekly', start: iso(2026, 1, 30, 9, 0), due: iso(2026, 1, 30, 17, 0) };
  const [a, b] = app.expandOccurrences(period, new Date(2026, 0, 1), new Date(2026, 1, 8));
  assert.equal(keyTime(new Date(b.start)), '2026-02-06 09:00');
  assert.equal(keyTime(new Date(b.due)), '2026-02-06 17:00');
  assert.equal(a.occurrence, undefined);
  assert.equal(b.occurrence, 1, '2回目以降は occurrence が付き、未完了として扱う');
  assert.equal(b.done, false);
});

test('upcomingDue: 完了し忘れて過ぎた繰り返しは「今より先の最初の回」を返す。元は変えない。回数を使い切っていれば null', () => {
  const { app } = load('2026-01-30 12:00');
  const it = { id: 'w', rep: 'weekly', due: iso(2026, 1, 9, 9, 0) };
  assert.equal(keyTime(app.upcomingDue(it)), '2026-02-06 09:00');
  assert.equal(it.due, iso(2026, 1, 9, 9, 0), '元のデータは変えない');
  const future = { id: 'f', rep: 'weekly', due: iso(2026, 2, 3, 9, 0) };
  assert.equal(keyTime(app.upcomingDue(future)), '2026-02-03 09:00', 'まだ先ならそのまま');
  assert.equal(app.upcomingDue({ id: 'x', rep: 'weekly', due: iso(2026, 1, 9, 9, 0), repCount: 1 }), null);
});

// ---- 完了と EXP ----

test('logCompletion: 前倒し（1日以上前）・期限内・遅れ・自動の EXP と種類。前倒しは 10＋5×日数（最大 +40）', () => {
  const H = 3600000;
  const table = [
    // [締切までの時間, 種類, EXP]
    [-0.1, 'late', 5],
    [-100, 'late', 5],
    [0, 'ontime', 10],        // ちょうど今は遅れではない
    [23.9, 'ontime', 10],
    [24, 'early', 15],        // 24時間前から前倒し（10 + 5×1）
    [47.9, 'early', 15],
    [48, 'early', 20],
    [24 * 8, 'early', 50],    // 上限（10 + 40）
    [24 * 30, 'early', 50],
  ];
  for (const [hours, kind, exp] of table) {
    const { app, db, now } = load();
    const it = { id: 'i', title: 'T', due: new Date(now.getTime() + hours * H).toISOString(), cat: '課題' };
    const c = app.logCompletion(it, 'manual');
    assert.deepEqual([c.kind, c.exp], [kind, exp], `${hours}時間前`);
    assert.equal(c.lead, Math.round(hours * 10) / 10);
    assert.equal(c.itemId, 'i');
    assert.equal(c.src, 'manual');
    assert.equal(db.completions.length, 1);
  }
  const { app, now } = load();
  const auto = app.logCompletion({ id: 'a', title: 'A', due: new Date(now.getTime() - 5 * H).toISOString() }, 'auto');
  assert.deepEqual([auto.kind, auto.exp, auto.cat], ['auto', 0, 'その他'], '自動完了は記録だけで EXP は付けない。カテゴリが無ければ「その他」');
  const rep = app.logCompletion({ id: 'r', title: 'R', rep: 'weekly', due: new Date(now.getTime() + 2 * H).toISOString() }, 'manual');
  assert.equal(rep.rep, true, '繰り返しの記録には rep が付く');
});

test('logCompletion: 記録が上限（500件）を超えたら、古いものから EXP を繰越に移して消す', () => {
  const { app, db, now } = load('2026-01-30 12:00', { completions: Array.from({ length: 500 }, (_, i) => ({ id: `c${i}`, exp: 10 })), expCarry: 7 });
  app.logCompletion({ id: 'n', title: 'N', due: new Date(now.getTime() + 3600000).toISOString() }, 'manual');
  assert.equal(db.completions.length, 500);
  assert.equal(db.completions[0].id, 'c1', '最も古い1件が消える');
  assert.equal(db.expCarry, 17, '消した分の EXP（10）が繰越に入る');
});

test('applyCompletionCore: 通常は完了に。繰り返しは完了にせず次の回へ進む。最終回は完了になる', () => {
  const { app, now } = load('2026-01-30 12:00');
  const once = { id: 'o', due: iso(2026, 2, 1, 10, 0) };
  assert.deepEqual(plain(app.applyCompletionCore(once)), { repeating: false });
  assert.equal(once.done, true);
  assert.equal(once.doneAt, now.toISOString());

  const w = { id: 'w', rep: 'weekly', due: iso(2026, 1, 30, 17, 0) };
  const r = app.applyCompletionCore(w);
  assert.equal(r.repeating, true);
  assert.equal(keyTime(r.next), '2026-02-06 17:00');
  assert.equal(w.done, false, '繰り返しは完了のままにしない');
  assert.equal(w.doneAt, undefined);

  const last = { id: 'l', rep: 'weekly', due: iso(2026, 1, 30, 17, 0), repCount: 1 };
  assert.deepEqual(plain(app.applyCompletionCore(last)), { repeating: true, final: true });
  assert.equal(last.done, true, '最終回は完了になる');
});

test('applyCompletionCore: 自動完了の繰り返しは、しばらく開かなかった間の回も含めて「今より先の回」まで一度に進む', () => {
  const { app } = load('2026-01-30 12:00');
  const it = { id: 'a', rep: 'weekly', autoComplete: true, due: iso(2026, 1, 2, 9, 0), seq: 0 };
  const r = app.applyCompletionCore(it);
  assert.equal(keyTime(r.next), '2026-02-06 09:00');
  assert.equal(it.seq, 6, '1/9・1/16・1/23・1/30・2/6 と5回進み、完了で版も1つ進む');
  // 自動完了でなければ、1回分だけ（過ぎたままの回が残る）
  const manual = { id: 'm', rep: 'weekly', due: iso(2026, 1, 2, 9, 0) };
  app.applyCompletionCore(manual);
  assert.equal(keyTime(new Date(manual.due)), '2026-01-09 09:00');
});

test('levelOf・rewardOf: 100 EXP ごとにレベルが1上がる。上がったか・ゲージの位置も返す', () => {
  const { app } = load();
  const lv = (e) => app.levelOf(e);
  assert.deepEqual([lv(0), lv(99), lv(100), lv(199), lv(200), lv(undefined), lv(250)], [1, 1, 2, 2, 3, 1, 3]);
  assert.deepEqual(plain(app.rewardOf({ exp: 10, kind: 'early' }, 95)),
    { gain: 10, bonus: '前倒しボーナス', level: 2, levelUp: true, into: 5, fromInto: 95 });
  assert.deepEqual(plain(app.rewardOf({ exp: 5, kind: 'late' }, 10)),
    { gain: 5, bonus: '遅れてもクリア', level: 1, levelUp: false, into: 15, fromInto: 10 });
  assert.equal(app.rewardOf({ exp: 0, kind: 'auto' }, 0).bonus, '自動完了');
  assert.equal(app.rewardOf({ exp: 0, kind: 'other' }, 0).bonus, '', '知らない種類は空');
});

// ---- 残り日数・状態 ----

test('remainText・statusOf: 今日・明日・期間の途中・期限切れ（今日の過ぎた時刻・何日超過）の表示と状態', () => {
  const { app } = load('2026-01-30 12:00'); // 金曜の昼
  const R = (it) => plain(app.remainText(it));
  const S = (it) => app.statusOf(it);
  const t = (d, h = 0, mi = 0) => iso(2026, 1, d, h, mi);
  const table = [
    // [項目, 残り日数の表示, 状態]
    [{ due: t(30, 9) }, { n: '—', u: '期限切れ' }, 'over'],                 // 今日の過ぎた時刻
    [{ due: t(27, 9) }, { n: 3, u: '日超過' }, 'over'],
    [{ due: t(30, 17), allDay: false }, { n: 5, u: '時間後', w: '今日' }, 'today'],
    [{ due: t(30, 12, 30) }, { n: 0, u: '時間後', w: '今日' }, 'today'],           // 1時間未満は 0
    [{ due: t(30, 23, 59), allDay: true }, { n: '今日', u: '締切' }, 'today'],
    [{ due: t(30, 23, 59), allDay: true, start: t(30, 0) }, { n: '今日', u: '開始' }, 'today'],
    [{ due: t(31, 9) }, { n: '明日', u: '締切' }, 'soon'],                       // 1日後は「明日」（今日と同じ語の表示）
    [{ due: t(31, 17), start: t(31, 8) }, { n: '明日', u: '開始' }, 'soon'],
    [{ due: iso(2026, 2, 1, 9) }, { n: 2, u: '日後', w: '日曜' }, 'soon'],       // 2/1 = あと2日、日曜（曜日は別の行）
    [{ due: iso(2026, 2, 2, 9) }, { n: 3, u: '日後', w: '月曜' }, 'soon'],       // 2/2 = あと3日
    [{ due: iso(2026, 2, 3, 9) }, { n: 4, u: '日後', w: '火曜' }, 'near'],
    [{ due: iso(2026, 2, 5, 9) }, { n: 6, u: '日後', w: '木曜' }, 'near'],       // 2/5 = あと6日
    [{ due: iso(2026, 2, 6, 9) }, { n: 7, u: '日後' }, 'near'],                 // 7日後からは曜日を付けない
    [{ due: iso(2026, 2, 7, 9) }, { n: 8, u: '日後' }, 'far'],
    [{ due: iso(2026, 2, 10, 9), start: iso(2026, 2, 3, 9) }, { n: 4, u: '日後開始', w: '火曜' }, 'near'], // 期間つきは開始日まで（曜日も開始日、別の行）
    [{ due: iso(2026, 2, 5, 9), start: t(29, 9) }, { n: '—', u: '進行中' }, 'today'],           // 期間の途中
  ];
  for (const [it, remain, status] of table) {
    assert.deepEqual(R(it), remain, JSON.stringify(it));
    assert.equal(S(it), status, JSON.stringify(it));
  }
});

test('remainText: 開始時刻のある予定（時間帯・数日期間）は、開始後〜締切前を「進行中」、開始前は開始までの時間を出す', () => {
  const { app } = load('2026-01-30 12:00'); // 金曜の昼
  const R = (it) => plain(app.remainText(it));
  const t = (d, h = 0, mi = 0) => iso(2026, 1, d, h, mi);
  assert.deepEqual(R({ due: t(30, 13, 30), start: t(30, 11) }), { n: '—', u: '進行中' }, '開始の後・締切の前');
  assert.deepEqual(R({ due: t(30, 14), start: t(30, 12) }), { n: '—', u: '進行中' }, '開始ちょうど');
  assert.deepEqual(R({ due: t(30, 15), start: t(30, 13) }), { n: 1, u: '時間後', w: '今日' }, '開始の1時間前は開始までを数える');
  assert.deepEqual(R({ due: iso(2026, 2, 2, 17), start: t(30, 9) }), { n: '—', u: '進行中' }, '今日始まった数日の予定も進行中になる');
  assert.equal(app.statusOf({ due: t(30, 14), start: t(30, 12) }), 'today', '状態は今までどおり');
});

test('remainText: 3桁境界と超過・期間の単位', () => {
  const { app } = load('2026-01-30 12:00');
  const day = (n) => { const d = new Date(2026, 0, 30 + n); return iso(d.getFullYear(), d.getMonth() + 1, d.getDate(), 9); };
  const past = (n) => { const d = new Date(2026, 0, 30 - n); return iso(d.getFullYear(), d.getMonth() + 1, d.getDate(), 9); };
  const R = (it) => plain(app.remainText(it));
  assert.deepEqual(R({ due: day(170), start: day(170) }), { n: 170, u: '日後開始' });
  assert.deepEqual(R({ due: past(120) }), { n: 120, u: '日超過' });
  assert.deepEqual(R({ due: past(999) }), { n: 999, u: '日超過' });
  assert.deepEqual(R({ due: past(1000) }), { n: '999+', u: '日超過' });
  assert.deepEqual(R({ due: day(999) }), { n: 999, u: '日後' });
  assert.deepEqual(R({ due: day(1000) }), { n: '999+', u: '日後' });
  assert.deepEqual(R({ due: day(1000), start: day(1000) }), { n: '999+', u: '日後開始' });
  assert.equal(app.tileNumClass({ n: 7 }), '');
  assert.equal(app.tileNumClass({ n: 99 }), '');
  assert.equal(app.tileNumClass({ n: 100 }), 'long');
  assert.equal(app.tileNumClass({ n: 999 }), 'long');
  for (const n of ['今日', '—', '999+']) assert.equal(app.tileNumClass({ n }), 'word');
});

test('タイルの文字が欄に収まる形になっている', () => {
  const { app } = load('2026-01-30 12:00');
  const cases = [
    { due: iso(2026, 1, 30, 9) }, { due: iso(2026, 1, 30, 17) },
    { due: iso(2026, 1, 30, 23, 59), allDay: true },
    { due: iso(2026, 1, 30, 23, 59), allDay: true, start: iso(2026, 1, 30, 0) },
    { due: iso(2026, 1, 31, 9) }, { due: iso(2026, 2, 1, 9) },
    { due: iso(2026, 2, 10, 9), start: iso(2026, 2, 3, 9) },
    { due: iso(2026, 2, 20, 9), start: iso(2026, 2, 10, 9) },
    { due: iso(2027, 1, 1, 9) }, { due: iso(2026, 1, 29, 9) },
    { due: iso(2026, 1, 30, 9), start: iso(2026, 1, 29, 9) },
  ];
  for (const it of cases) {
    const r = app.remainText(it);
    for (const s of [r.u, r.w].filter(Boolean)) assert.ok([...s].length <= 4, `${s} は4字以下`);
    if (typeof r.n === 'number') assert.ok(r.n <= 999);
    else assert.ok([...r.n].length <= 4);
  }
});

// ---- 一覧の見出し（グループの日付の範囲） ----

test('groupTitle: 見出しに、グループの項目の日付の範囲を付ける（1日だけなら1日、これからは「〜」で終わる）', () => {
  const { app } = load('2026-11-16 12:00'); // 月曜の昼
  const G = (label, dues, openEnded) => app.groupTitle(label, dues.map((d) => ({ due: d })), openEnded);
  assert.equal(G('今日', [iso(2026, 11, 16, 9), iso(2026, 11, 16, 18)], false), '今日 · 11/16（月）', '同じ日の複数件は1日だけ');
  assert.equal(G('明日', [iso(2026, 11, 17, 9)], false), '明日 · 11/17（火）');
  assert.equal(G('今週（7日以内）', [iso(2026, 11, 23, 9), iso(2026, 11, 18, 9)], false), '今週（7日以内） · 11/18（水）〜11/23（月）', '並びに依らず、一番早い日から一番遅い日');
  assert.equal(G('今週（7日以内）', [iso(2026, 11, 18, 9), iso(2026, 11, 18, 17)], false), '今週（7日以内） · 11/18（水）', '範囲が1日だけなら1日');
  assert.equal(G('これから', [iso(2026, 11, 24, 9), iso(2026, 12, 3, 9)], true), 'これから · 11/24（火）〜', 'これからは終わりを出さず「〜」');
  assert.equal(G('これから', [iso(2026, 11, 24, 9)], true), 'これから · 11/24（火）〜', '1日だけでも「〜」');
  assert.equal(G('期限切れ', [iso(2026, 10, 1, 9), iso(2026, 10, 3, 9)], false), '期限切れ · 10/1（木）〜10/3（土）');
  // 期限切れの見出しは締切の日付で出す（期間つきは開始日ではなく締切）。開始 10/1・締切 11/10 の予定は 11/10 から
  const overdueSpan = { start: iso(2026, 10, 1, 9), due: iso(2026, 11, 10, 9) };
  assert.equal(app.groupTitle('期限切れ', [overdueSpan], false, app.parseItemDate), '期限切れ · 11/10（火）', '期限切れは締切の日付');
  assert.equal(app.groupTitle('今週（7日以内）', [overdueSpan], false, app.refDate), '今週（7日以内） · 10/1（木）', 'ほかのグループは残り日数の基準（開始日）');
});

test('groupTitle: 今日の見出しは、開始日が過ぎた期間（進行中）があっても今日の日付だけを出す', () => {
  const { app, now } = load('2026-01-30 12:00'); // 金曜の昼
  const items = [
    { start: iso(2026, 1, 27, 9), due: iso(2026, 2, 4, 9) }, // 3日前に始まった期間（今日のグループ）
    { due: iso(2026, 1, 30, 17) },                           // 今日の締切
  ];
  // 今日のグループの見出しは renderListBody と同じ dateOf（今日より前は今日に丸める）で出す
  const clampToToday = (i) => { const d = app.refDate(i), t = app.startOfDay(now); return d < t ? t : d; };
  assert.equal(app.groupTitle('今日', items, false, clampToToday), '今日 · 1/30（金）', '過去の開始日は今日に丸め、範囲も出さない');
  assert.equal(app.groupTitle('今日', items, false), '今日 · 1/27（火）〜1/30（金）', '丸めないと開始日から範囲が出る（今日の見出しでは使わない）');
});

// ---- 一覧のグループ（どのグループにも入らない項目が出ないように） ----

test('listGroupOf: 期間の途中（開始日が過ぎて締切が先）は「今日」に入る。期限切れは締切で決まる', () => {
  const { app, now } = load('2026-01-30 12:00'); // 金曜の昼
  const G = (it) => app.listGroupOf(it, now);
  assert.equal(G({ due: iso(2026, 2, 4, 9), start: iso(2026, 1, 27, 9) }), 'today', '3日前に始まり5日後に終わる期間は「今日」（以前は、どのグループにも入らなかった）');
  assert.equal(G({ due: iso(2026, 2, 5, 9), start: iso(2026, 1, 30, 9) }), 'today', '今日始まる期間は「今日」');
  assert.equal(G({ due: iso(2026, 2, 5, 9), start: iso(2026, 1, 31, 9) }), 'tomorrow', '明日始まる期間は「明日」');
  assert.equal(G({ due: iso(2026, 1, 30, 9) }), 'over', '今日の過ぎた時刻の締切は「期限切れ」（今日ではない）');
  assert.equal(G({ due: iso(2026, 1, 29, 9), start: iso(2026, 1, 20, 9) }), 'over', '締切が過ぎた期間は「期限切れ」');
});

test('listGroupOf: 単発の締切は、今日・明日・5日後（今週）・10日後（これから）に分かれる', () => {
  const { app, now } = load('2026-01-30 12:00');
  const G = (it) => app.listGroupOf(it, now);
  assert.equal(G({ due: iso(2026, 1, 30, 17) }), 'today');
  assert.equal(G({ due: iso(2026, 1, 31, 9) }), 'tomorrow');
  assert.equal(G({ due: iso(2026, 2, 4, 9) }), 'week', '5日後');
  assert.equal(G({ due: iso(2026, 2, 9, 9) }), 'later', '10日後');
  assert.equal(G({ due: iso(2026, 1, 29, 9) }), 'over', '期限が過ぎた単発');
});

test('listGroupOf: 単発の締切は、ちょうど7日後で「今週」、8日後で「これから」（境界）', () => {
  const { app, now } = load('2026-01-30 12:00');
  const G = (it) => app.listGroupOf(it, now);
  assert.equal(G({ due: iso(2026, 2, 6, 9) }), 'week', 'ちょうど7日後は「今週（7日以内）」');
  assert.equal(G({ due: iso(2026, 2, 6, 23) }), 'week', '7日後の終わりの時刻でも「今週」');
  assert.equal(G({ due: iso(2026, 2, 7, 0) }), 'later', '8日後の0時は「これから」');
  assert.equal(G({ due: iso(2026, 2, 7, 9) }), 'later', 'ちょうど8日後は「これから」');
});

test('listGroupOf: 期間つきの項目は、どれもちょうど1つのグループに入る（落ちる項目がない）', () => {
  const { app, now } = load('2026-01-30 12:00');
  const GROUPS = ['over', 'today', 'tomorrow', 'week', 'later'];
  // [開始, 締切, 期待]
  const table = [
    [iso(2026, 1, 20, 9), iso(2026, 1, 29, 9), 'over'],   // 期間が終わった
    [iso(2026, 1, 20, 9), iso(2026, 1, 30, 9), 'over'],   // 締切が今日の過ぎた時刻
    [iso(2026, 1, 27, 9), iso(2026, 2, 4, 9), 'today'],   // 途中
    [iso(2026, 1, 30, 9), iso(2026, 1, 30, 17), 'today'], // 今日だけの期間
    [iso(2026, 1, 31, 9), iso(2026, 2, 1, 9), 'tomorrow'],
    [iso(2026, 2, 2, 9), iso(2026, 2, 5, 9), 'week'],
    [iso(2026, 2, 6, 9), iso(2026, 2, 10, 9), 'week'],    // 7日後に始まる
    [iso(2026, 2, 7, 9), iso(2026, 2, 10, 9), 'later'],   // 8日後に始まる
  ];
  for (const [start, due, want] of table) {
    const got = app.listGroupOf({ start, due }, now);
    assert.ok(GROUPS.includes(got), `${start} → ${due}: どのグループにも入らない（${got}）`);
    assert.equal(got, want, `${start} → ${due}`);
  }
});

// ---- 空の一覧の案内（隠れている項目があるかで言い方を変える） ----

test('emptyListHtml: 締切が1件もなければ今までどおり。締切はあるのに表示が空なら、「登録されていない」とは言わない', () => {
  const { app } = load();
  // 引数: (検索語, 有効な締切が1件以上あるか, 隠している理由の案内があるか)
  const text = (kw, hasItems, hasNotes) => app.emptyListHtml(kw, hasItems, hasNotes).replace(/<[^>]+>/g, '');
  assert.equal(text('', false, false), '登録された予定はありません下のボタンから最初の予定を登録してください。', '予定が無ければ今までどおり');
  assert.equal(text('レポート', false, false), '見つかりませんでした「レポート」に一致する予定はありません。', '検索だけで空なら今までどおり');
  assert.equal(text('', true, true), '表示中の予定はありません絞り込みで隠れている予定があります（下の案内から表示できます）。');
  assert.equal(text('', true, false), '表示中の予定はありません絞り込みを解除すると表示されます。', '案内が無いときは、解除すれば見えると言う');
  assert.equal(text('レポート', true, true), '表示中の予定はありませんこの絞り込みでは「レポート」に一致する予定はありません。下の案内から表示できます。');
  assert.equal(text('レポート', true, false), '表示中の予定はありませんこの絞り込みでは「レポート」に一致する予定はありません。', '検索で空でも、予定があるなら「登録されていない」とは言わない');
});

test('emptyListHtml: 2つの理由で隠れた締切だけのとき（案内は出ない）も、「登録されていない」とは言わず、絞り込みを解除すると言う', () => {
  const { app, now } = load('2026-11-16 12:00');
  // 唯一の締切は、バイトの定期予定。定期予定を隠していて、カテゴリは「課題」に絞っている → 2つの理由で隠れる
  const only = { id: 'x', title: 'バイト定期', cat: 'バイト', due: new Date(2026, 10, 20, 9).toISOString(), rep: 'weekly' };
  const conds = app.listConds({ showRoutine: false, filter: '課題', kw: '' });
  const visible = [only].filter((i) => conds.every((c) => !c.on || c.pass(i)));
  const notes = app.hiddenNotes([only], conds, now);
  assert.deepEqual(visible, [], '一覧は空');
  assert.deepEqual(plain(notes), [], '2つの理由で隠れるので、案内は出ない');
  const html = app.emptyListHtml('', true, notes.length > 0).replace(/<[^>]+>/g, '');
  assert.equal(html, '表示中の予定はありません絞り込みを解除すると表示されます。', '予定はあるのに「登録されていない」と言わない');
});

// ---- 一覧で隠れている件数の案内（ほかN件） ----

test('hiddenNotes: 定期予定を隠しているとき、件数と次の回を言う（隠れた件数は、その理由を外したときに増える数）', () => {
  const { app, now } = load('2026-11-16 12:00'); // 月曜の昼
  const item = (id, title, cat, m, d, extra = {}) => ({ id, title, cat, due: iso(2026, m, d, 9), ...extra });
  const routineA = item('a', '定期A', '課題', 11, 20, { rep: 'weekly' });
  const routineB = item('b', '定期B', 'バイト', 11, 17, { rep: 'weekly' });
  const reportC = item('c', 'レポート', '課題', 11, 25);
  const presentD = item('d', '発表', '課題', 11, 18);
  const shiftE = item('e', 'シフト', 'バイト', 11, 19);
  const ITEMS = [routineA, routineB, reportC, presentD, shiftE];
  const texts = (st) => [...app.hiddenNotes(ITEMS, app.listConds(st), now).map((n) => app.hiddenNoteText(n, now))];

  assert.deepEqual(texts({ showRoutine: false, filter: 'ALL', kw: '' }), ['ほかに定期予定 2件（次は 11/17（火））']);
  assert.deepEqual(texts({ showRoutine: true, filter: 'ALL', kw: '' }), [], '定期予定を出していれば、何も隠していない');
});

test('hiddenNotes: 絞り込み（カテゴリ・検索）でも、件数と最も近い締切を言う', () => {
  const { app, now } = load('2026-11-16 12:00');
  const item = (id, title, cat, m, d, extra = {}) => ({ id, title, cat, due: iso(2026, m, d, 9), ...extra });
  const routineA = item('a', '定期A', '課題', 11, 20, { rep: 'weekly' });
  const routineB = item('b', '定期B', 'バイト', 11, 17, { rep: 'weekly' });
  const reportC = item('c', 'レポート', '課題', 11, 25);
  const presentD = item('d', '発表', '課題', 11, 18);
  const shiftE = item('e', 'シフト', 'バイト', 11, 19);
  const ITEMS = [routineA, routineB, reportC, presentD, shiftE];
  const texts = (st) => [...app.hiddenNotes(ITEMS, app.listConds(st), now).map((n) => app.hiddenNoteText(n, now))];

  // 「課題」に絞ると、バイトの2件（定期予定の1件を含む）が隠れる。最も近いのは 11/17
  assert.deepEqual(texts({ showRoutine: true, filter: '課題', kw: '' }), ['「課題」以外に 2件（最も近いのは 11/17（火））']);
  // 「レポート」で検索すると、一致しない4件が隠れる
  assert.deepEqual(texts({ showRoutine: true, filter: 'ALL', kw: 'レポート' }), ['「レポート」に合わない 4件（最も近いのは 11/17（火））']);
});

test('hiddenNotes: 複数の理由が同時に効くとき、理由ごとに1行。件数は、その理由だけで隠れた項目の数', () => {
  const { app, now } = load('2026-11-16 12:00');
  const item = (id, title, cat, m, d, extra = {}) => ({ id, title, cat, due: iso(2026, m, d, 9), ...extra });
  const routineA = item('a', '定期A', '課題', 11, 20, { rep: 'weekly' });
  const routineB = item('b', '定期B', 'バイト', 11, 17, { rep: 'weekly' });
  const reportC = item('c', 'レポート', '課題', 11, 25);
  const shiftE = item('e', 'シフト', 'バイト', 11, 19);
  const notes = app.hiddenNotes([routineA, routineB, reportC, shiftE], app.listConds({ showRoutine: false, filter: '課題', kw: '' }), now);
  assert.deepEqual([...notes.map((n) => app.hiddenNoteText(n, now))], [
    'ほかに定期予定 1件（次は 11/20（金））',   // 定期A（課題）は、定期予定を外すと出てくる。定期B（バイト）は両方の理由で隠れるので、どちらの件数にも入らない
    '「課題」以外に 1件（最も近いのは 11/19（木））', // シフト（バイト・定期予定ではない）は、カテゴリを外すと出てくる
  ]);
});


test('hiddenNotes: AI の絞り込み解除案内とカテゴリ併用時の件数', () => {
  const { app, now } = load('2026-11-16 12:00');
  const items = [
    { id: 'a', title: 'AI課題', cat: '課題', due: iso(2026, 11, 20, 9), src: 'discord-ai' },
    { id: 'b', title: '通常課題', cat: '課題', due: iso(2026, 11, 21, 9) },
    { id: 'c', title: 'AIバイト', cat: 'バイト', due: iso(2026, 11, 18, 9), src: 'discord-ai' },
  ];
  const notes = (st) => [...app.hiddenNotes(items, app.listConds(st), now).map((n) => app.hiddenNoteText(n, now))];
  assert.deepEqual(notes({ showRoutine: true, filter: 'ALL', kw: '', ai: 'hide' }), ['AIが追加した予定 2件（最も近いのは 11/18（水））']);
  assert.deepEqual(notes({ showRoutine: true, filter: '課題', kw: '', ai: 'only' }), ['「課題」以外に 1件（最も近いのは 11/18（水））', 'AIの追加以外に 1件（最も近いのは 11/21（土））']);
});

test('itemsOnDay: AI 条件が指定されない重なり判定では AI 項目を含め、指定時だけ絞る', () => {
  const db = { items: [
    { id: 'ai', due: iso(2026, 11, 20, 9), src: 'discord-ai' },
    { id: 'normal', due: iso(2026, 11, 20, 10) },
  ] };
  const ctx = loadAppFunctions(['itemsOnDay', 'isAiAdded'], { db, Date, toLocalISO: (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }, ['AI_SRCS']);
  assert.deepEqual([...ctx.itemsOnDay('2026-11-20').map((i) => i.id)], ['ai', 'normal']);
  assert.deepEqual([...ctx.itemsOnDay('2026-11-20', { ai: 'hide' }).map((i) => i.id)], ['normal']);
});

test('findOverlaps: 保存設定が AI 非表示でも、AI が追加した項目を重なりとして返す', () => {
  const db = { items: [
    { id: 'ai', due: iso(2026, 11, 20, 9, 30), src: 'discord-ai' },
  ] };
  const ctx = loadAppFunctions(
    ['findOverlaps', 'itemsOnDay', 'timeRangeOf', 'rangesOverlap', 'sortByDue', 'isAiAdded', 'aiFilter'],
    {
      db,
      store: { get: (name) => name === 'ui-ai-filter' ? 'hide' : null },
      Date,
      toLocalISO: (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      refDate: (i) => new Date(i.due),
    },
    ['AI_SRCS', 'EVENT_MINUTES'],
  );
  const hits = ctx.findOverlaps(
    { start: new Date(2026, 10, 20, 9, 15), end: new Date(2026, 10, 20, 9, 45) },
    '2026-11-20',
  );
  assert.equal(ctx.aiFilter(), 'hide');
  assert.deepEqual([...hits.map((i) => i.id)], ['ai']);
});

test('hiddenNotes: 隠れた項目がすべて期限切れなら、いちばん最近の締切を言う。何も隠れていなければ何も出さない', () => {
  const { app, now } = load('2026-11-16 12:00');
  const item = (id, title, cat, m, d, extra = {}) => ({ id, title, cat, due: iso(2026, m, d, 9), ...extra });
  const old1 = item('f', '古い', 'バイト', 11, 10, { rep: 'weekly' });
  const old2 = item('g', '少し前', 'バイト', 11, 13, { rep: 'weekly' });
  const notes = app.hiddenNotes([old1, old2], app.listConds({ showRoutine: false, filter: 'ALL', kw: '' }), now);
  assert.deepEqual([...notes.map((n) => app.hiddenNoteText(n, now))], ['ほかに定期予定 2件（直近は 11/13（金）・期限切れ）'], '過ぎた締切は「次は」と言わない');
  assert.deepEqual([...app.hiddenNotes([old2], app.listConds({ showRoutine: true, filter: 'ALL', kw: '' }), now)], []);
  // 期限切れのとき、カテゴリ・検索の案内も「最も近いのは」の中で「・期限切れ」と言う
  const cat = app.hiddenNotes([old1, old2], app.listConds({ showRoutine: true, filter: '課題', kw: '' }), now);
  assert.deepEqual([...cat.map((n) => app.hiddenNoteText(n, now))], ['「課題」以外に 2件（最も近いのは 11/13（金）・期限切れ）']);
  // 期限内の締切が混ざるなら、一番近い未来の締切を言い、期限切れとは言わない
  const mixed = item('h', '先の', 'バイト', 11, 20, { rep: 'weekly' });
  const soon = app.hiddenNotes([old1, mixed], app.listConds({ showRoutine: false, filter: 'ALL', kw: '' }), now);
  assert.deepEqual([...soon.map((n) => app.hiddenNoteText(n, now))], ['ほかに定期予定 2件（次は 11/20（金））']);
});

test('hiddenNotes: 3つの理由（定期予定オフ・カテゴリ・検索）が同時に効くとき、理由ごとの件数はその理由だけで隠れた数', () => {
  const { app, now } = load('2026-11-16 12:00');
  const item = (id, title, cat, m, d, extra = {}) => ({ id, title, cat, due: iso(2026, m, d, 9), ...extra });
  const routineA = item('a', '定期レポート', '課題', 11, 20, { rep: 'weekly' }); // 定期予定だけで隠れる
  const catB = item('b', 'レポート清書', 'バイト', 11, 18);                       // カテゴリだけで隠れる
  const searchC = item('c', '発表', '課題', 11, 19);                              // 検索だけで隠れる
  const allD = item('d', '定期シフト', 'バイト', 11, 17, { rep: 'weekly' });      // 3つとも満たさない（どの件数にも入らない）
  const allF = item('f', '発表2', 'バイト', 11, 21);                              // カテゴリと検索で隠れる（どの件数にも入らない）
  const shown = item('e', 'レポート本番', '課題', 11, 25);                        // 3つとも通る（一覧に出る）
  const routineG = item('g', 'レポート定期2', '課題', 11, 27, { rep: 'weekly' }); // 定期予定だけで隠れる（定期予定の件数に入る）
  const ITEMS = [routineA, catB, searchC, allD, allF, shown, routineG];
  const st = { showRoutine: false, filter: '課題', kw: 'レポート' };
  const conds = app.listConds(st); // 一覧の判定は renderListBody と同じ listConds で行う
  const visible = ITEMS.filter((i) => conds.every((c) => !c.on || c.pass(i)));
  assert.deepEqual(visible.map((i) => i.id), ['e'], '3つの条件を通るのは1件だけ');
  assert.deepEqual([...app.hiddenNotes(ITEMS, conds, now).map((n) => app.hiddenNoteText(n, now))], [
    'ほかに定期予定 2件（次は 11/20（金））',              // 定期A と 定期G（ほかの理由では隠れない）
    '「課題」以外に 1件（最も近いのは 11/18（水））',      // レポート清書だけ
    '「レポート」に合わない 1件（最も近いのは 11/19（木））', // 発表だけ
  ]);
});

// ---- クイック入力 ----

test('toHalfWidth: 全角の数字・英字・記号と全角スペースを半角にする', () => {
  const { app } = load();
  assert.equal(app.toHalfWidth('１７：３０　Ａｂ／＃'), '17:30 Ab/#');
  assert.equal(app.toHalfWidth('明日 17時'), '明日 17時');
});

test('parseQuick: 日付・時刻・繰り返し・カテゴリ・テンプレートを1行から読み取る（README・入力欄の書き方の例）', () => {
  const { app, now } = load('2026-01-30 12:00', { templates: [{ id: 'tp1', name: '週報' }] }); // 金曜の昼
  const P = (text) => {
    const r = app.parseQuick(text, now);
    return { title: r.title, date: r.date ? key(r.date) : null, time: r.time, allDay: r.allDay, rep: r.rep, cat: r.cat, tpl: r.tpl ? r.tpl.name : null };
  };
  const base = { title: '', date: null, time: null, allDay: false, rep: 'none', cat: null, tpl: null };
  const table = [
    ['明日 17時 レポート提出', { title: 'レポート提出', date: '2026-01-31', time: '17:00' }],
    ['毎週水曜 17:00 バイト #バイト', { title: 'バイト', date: '2026-02-04', time: '17:00', rep: 'weekly', cat: 'バイト' }],
    ['10/20 レポート提出', { title: 'レポート提出', date: '2026-10-20', allDay: true }],
    ['10月15日 提出', { title: '提出', date: '2026-10-15', allDay: true }],
    ['2027/1/5 提出', { title: '提出', date: '2027-01-05', allDay: true }],
    ['2027年1月5日 提出', { title: '提出', date: '2027-01-05', allDay: true }],
    ['1/5 提出', { title: '提出', date: '2027-01-05', allDay: true }],         // 過ぎた日付は来年
    ['1/30 提出', { title: '提出', date: '2026-01-30', allDay: true }],        // 今日はそのまま
    ['今日 提出', { title: '提出', date: '2026-01-30', allDay: true }],
    ['きょう 提出', { title: '提出', date: '2026-01-30', allDay: true }],
    ['明後日 提出', { title: '提出', date: '2026-02-01', allDay: true }],
    ['あさって 提出', { title: '提出', date: '2026-02-01', allDay: true }],
    ['あした 提出', { title: '提出', date: '2026-01-31', allDay: true }],
    ['3日後 提出', { title: '提出', date: '2026-02-02', allDay: true }],
    ['金曜 提出', { title: '提出', date: '2026-01-30', allDay: true }],        // 曜日だけなら今日を含めて次のその曜日
    ['月曜 提出', { title: '提出', date: '2026-02-02', allDay: true }],
    ['来週水曜 提出', { title: '提出', date: '2026-02-04', allDay: true }],     // 週は月曜はじまり
    ['再来週月曜 提出', { title: '提出', date: '2026-02-09', allDay: true }],
    ['今週日曜 提出', { title: '提出', date: '2026-02-01', allDay: true }],
    ['明日 17時半 会議', { title: '会議', date: '2026-01-31', time: '17:30' }],
    ['明日 17:30 会議', { title: '会議', date: '2026-01-31', time: '17:30' }],
    ['明日 午後5時 会議', { title: '会議', date: '2026-01-31', time: '17:00' }],
    ['明日 午前12時 会議', { title: '会議', date: '2026-01-31', time: '00:00' }],
    ['明日 午前9時15分 会議', { title: '会議', date: '2026-01-31', time: '09:15' }],
    ['明日 正午 会議', { title: '会議', date: '2026-01-31', time: '12:00' }],
    ['明日 24:00 会議', { title: '会議', date: '2026-01-31', time: '23:59' }],
    ['明日 １７：３０ 会議', { title: '会議', date: '2026-01-31', time: '17:30' }], // 全角
    ['明日 終日 出張', { title: '出張', date: '2026-01-31', allDay: true }],
    ['毎月 15日 支払い', { title: '15日 支払い', rep: 'monthly' }],             // 「15日」は日付として読まない
    ['毎年 3/1 記念日', { title: '記念日', date: '2026-03-01', allDay: true, rep: 'yearly' }],
    ['17時 会議', { title: '会議', date: '2026-01-30', time: '17:00' }],        // 時刻だけ: まだ来ていなければ今日
    ['9時 会議', { title: '会議', date: '2026-01-31', time: '09:00' }],         // 過ぎていれば明日
    ['明日 週報', { title: '週報', date: '2026-01-31', tpl: '週報' }],           // テンプレート名だけなら、テンプレートの設定を使う（終日にしない）
    ['週報', { title: '週報', tpl: '週報' }],
    ['2/30 提出', { title: '2/30 提出' }],                                       // 無い日付は読まない
    ['明日 25時 会議', { title: '25時 会議', date: '2026-01-31', allDay: true }], // 無い時刻は読まない
    ['#未登録 提出', { title: '#未登録 提出' }],                                 // 登録していないカテゴリは読まない
    ['明日までにレポート', { title: 'レポート', date: '2026-01-31', allDay: true }],
    ['', {}],
  ];
  for (const [text, want] of table) assert.deepEqual(P(text), { ...base, ...want }, JSON.stringify(text));
});

// ---- .ics ----

const ICS_ITEMS = [
  { id: 'i1', title: 'レポート提出', due: iso(2026, 2, 3, 17, 0), cat: '課題', memo: '範囲;1章,2章\n3章\\終わり', seq: 3 },
  { id: 'i2', title: '終日の締切', due: iso(2026, 2, 10, 23, 59), allDay: true, cat: 'その他' },
  { id: 'i3', title: '合宿', start: iso(2026, 2, 12, 9, 0), due: iso(2026, 2, 14, 17, 0), cat: '仕事' },
  { id: 'i4', title: '週次の定例', rep: 'weekly', due: iso(2026, 2, 4, 18, 0), skip: ['2026-02-11', '2026-02-18'], seq: 2, cat: '仕事' },
  { id: 'i5', title: '月末の支払い', rep: 'monthly', repDay: 31, due: iso(2026, 1, 31, 23, 59), allDay: true, cat: '課題' },
  { id: 'i6', title: 'うるう日の更新', rep: 'yearly', due: iso(2028, 2, 29, 23, 59), allDay: true, cat: 'その他' },
  { id: 'i7', title: '隔週・5回まで', rep: 'biweekly', repCount: 5, due: iso(2026, 2, 6, 9, 30), cat: '課題' },
  { id: 'i8', title: 'とても長い日本語のタイトルの予定で、一行が75オクテットを超えるので折り返される必要があります', due: iso(2026, 3, 1, 8, 0), cat: '仕事', memo: 'メモ' },
  { id: 'i9', title: '期間つきの週次', rep: 'weekly', start: iso(2026, 2, 5, 9, 0), due: iso(2026, 2, 5, 17, 0), skip: ['2026-02-12'], cat: '課題' },
  { id: 'i10', title: '終日の期間つき', start: iso(2026, 3, 3, 0, 0), due: iso(2026, 3, 5, 23, 59), allDay: true, cat: 'その他' },
];
const CAT_REMINDERS = { 課題: [3, 1, 0], 仕事: [14, 3, 0] };

test('buildICS: UID・RRULE・EXDATE・VALARM の行が、予定の種類ごとに期待どおり（月末の丸め・取りやめた回・通知の相対/絶対）', () => {
  const { app } = load('2026-01-30 12:00', { catReminders: CAT_REMINDERS });
  const ics = app.buildICS(ICS_ITEMS);
  const lines = ics.replace(/\r\n /g, '').split('\r\n');
  const events = [];
  for (const l of lines) { if (l === 'BEGIN:VEVENT') events.push([]); else if (events.length && l !== 'END:VEVENT') events[events.length - 1].push(l); }
  assert.equal(events.length, ICS_ITEMS.length);
  const ev = (id) => events.find((e) => e.includes(`UID:${id}@deadline-tracker`));
  // 日本時間 17:00 = UTC 08:00
  assert.ok(ev('i1').includes('SEQUENCE:3'));
  assert.ok(ev('i1').includes('DTSTART:20260203T073000Z'), '17:00 の締切は 30 分前（UTC 07:30）から');
  assert.ok(ev('i1').includes('DTEND:20260203T080000Z'));
  assert.ok(ev('i1').includes('DESCRIPTION:範囲\\;1章\\,2章\\n3章\\\\終わり'), 'メモは ; , 改行 \\ をエスケープする');
  assert.equal(ev('i1').filter((l) => l.startsWith('TRIGGER')).length, 3, '課題は 3日前・前日・当日');
  assert.ok(ev('i1').includes('TRIGGER;VALUE=DATE-TIME:20260131T080000Z'), '3日前は締切と同じ時刻（絶対時刻）');
  assert.ok(ev('i1').includes('TRIGGER;VALUE=DATE-TIME:20260203T000000Z'), '当日は 9:00（UTC 0:00）');
  // 終日
  assert.ok(ev('i2').includes('DTSTART;VALUE=DATE:20260210') && ev('i2').includes('DTEND;VALUE=DATE:20260211'), '終日の DTEND は翌日');
  // 月末の丸め（毎月・基準日31）
  assert.ok(ev('i5').includes('RRULE:FREQ=MONTHLY;BYMONTHDAY=31,-1;BYSETPOS=1'));
  assert.ok(ev('i6').includes('RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29,-1;BYSETPOS=1'));
  assert.ok(ev('i7').includes('RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=5'));
  // 終日の繰り返しの通知: 終了（DTEND）は翌日 0 時なので、締切（23:59）との差 1 分を足して、繰り返しでない予定と同じ時刻に鳴らす
  assert.ok(ev('i5').includes('TRIGGER;RELATED=END:-PT4321M'), '3日前: 3×1440 + 1');
  assert.ok(ev('i5').includes('TRIGGER;RELATED=END:-PT900M'), '当日 9:00: 14時間59分 + 1');
  // 取りやめた回は EXDATE（開始時刻に合わせる。17:30〜18:00 の定例は 17:30 開始 = UTC 09:00 ではなく 08:30）
  assert.deepEqual(ev('i4').filter((l) => l.startsWith('EXDATE')), ['EXDATE:20260211T083000Z', 'EXDATE:20260218T083000Z']);
  assert.ok(ev('i4').includes('RRULE:FREQ=WEEKLY'));
  assert.ok(ev('i4').every((l) => !l.startsWith('TRIGGER;VALUE=DATE-TIME')), '繰り返しの通知は相対時間（毎回鳴る）');
  assert.ok(ev('i4').includes('TRIGGER;RELATED=END:-PT20160M'), '14日前（= 20160 分）');
  // 折り返し: どの行も 75 オクテット以内
  for (const l of ics.split('\r\n')) assert.ok(Buffer.byteLength(l) <= 75, `${Buffer.byteLength(l)} バイト: ${l.slice(0, 30)}`);
  assert.ok(ics.includes('\r\n '), '長い行は折り返す');
  assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
});

test('buildICS: アプリの .ics と Worker（購読用）の .ics が、同じデータで1文字まで同じ。ずれたら二重実装（項目8）が崩れている', () => {
  const { app } = load('2026-01-30 12:00', { catReminders: CAT_REMINDERS });
  // Worker はアプリと同じ並び順（期間つきは開始日、同じなら締切の早い順）で書き出す
  const sorted = [...ICS_ITEMS].sort((a, b) => (new Date(a.start || a.due) - new Date(b.start || b.due)) || (new Date(a.due) - new Date(b.due)));
  const fromApp = app.buildICS(sorted);
  const { ics: fromWorker } = buildIcs({ items: ICS_ITEMS, catReminders: CAT_REMINDERS }, { now: parseNow('2026-01-30 12:00'), dayHour: 9 });
  assert.equal(fromApp, fromWorker);
});

test('buildICS: 締切に秒がある繰り返しでも、取りやめた回の EXDATE が DTSTART と一致する（アプリと Worker が同じ）', () => {
  const { app } = load('2026-01-30 12:00', { catReminders: CAT_REMINDERS });
  // 2026-02-03 17:00:30（JST）締切・毎週。30分前開始 = 16:30:30 JST = UTC 07:30:30。取りやめた 2026-02-10 は秒も 30 秒
  const item = { id: 's1', title: '秒つき', due: new Date(2026, 1, 3, 17, 0, 30).toISOString(), rep: 'weekly', repCount: 0, skip: ['2026-02-10'], cat: '課題' };
  const ics = app.buildICS([item]);
  const lines = ics.replace(/\r\n /g, '').split('\r\n');
  assert.ok(lines.includes('DTSTART:20260203T073030Z'));
  assert.ok(lines.includes('EXDATE:20260210T073030Z'), '秒（30）を落とさない');
  const { ics: fromWorker } = buildIcs({ items: [item], catReminders: CAT_REMINDERS }, { now: parseNow('2026-01-30 12:00'), dayHour: 9 });
  assert.equal(ics, fromWorker);
});

test('通知の文言（アプリ）: 締切の日付を付ける。1日前は「明日 …が締切」。日付なし（繰り返し）は相対の文言だけ', () => {
  const { app } = load('2026-01-30 12:00', { catReminders: CAT_REMINDERS });
  const due = new Date(2026, 1, 3, 17, 0); // 2/3（火）17:00
  assert.equal(app.reminderLabel(7, due), '2/3（火）が締切・あと1週間');
  assert.equal(app.reminderLabel(3, due), '2/3（火）が締切・あと3日');
  assert.equal(app.reminderLabel(1, due), '明日 2/3（火）が締切');
  assert.equal(app.reminderLabel(0, due), '今日 2/3（火）が締切');
  assert.equal(app.reminderLabel(7), 'あと1週間');
  assert.equal(app.reminderLabel(1), '明日が締切');
});

test('通知の文言（開始のある予定）: 「締切」を「予定」と言う。アプリと Worker の .ics で、同じ文字列になる', () => {
  const { app } = load('2026-01-30 12:00', { catReminders: CAT_REMINDERS });
  const due = new Date(2026, 1, 3, 17, 0); // 2/3（火）17:00
  assert.equal(app.reminderLabel(7, due, true), '2/3（火）の予定・あと1週間');
  assert.equal(app.reminderLabel(3, due, true), '2/3（火）の予定・あと3日');
  assert.equal(app.reminderLabel(1, due, true), '明日 2/3（火）の予定');
  assert.equal(app.reminderLabel(0, due, true), '今日 2/3（火）の予定');
  assert.equal(app.reminderLabel(1, null, true), '明日の予定', '繰り返しは相対の文言だけ');
  assert.equal(app.reminderLabel(3, due), '2/3（火）が締切・あと3日', '開始のない締切は今のまま');

  // 同じ日の時間帯の予定（開始日＝締切日）。同じ予定を両方の実装で書き出し、通知の行（DESCRIPTION）が1文字まで同じ。文面も確かめる
  const item = { id: 's1', title: '面談', start: iso(2026, 2, 3, 9, 0), due: iso(2026, 2, 3, 17, 0), cat: '仕事' };
  const fromApp = app.buildICS([item]);
  const { ics: fromWorker } = buildIcs({ items: [item], catReminders: CAT_REMINDERS }, { now: parseNow('2026-01-30 12:00'), dayHour: 9 });
  assert.equal(fromApp, fromWorker);
  assert.ok(fromWorker.includes('DESCRIPTION:面談：2/3（火）の予定・あと3日\r\n'), '3日前');
  assert.ok(fromWorker.includes('DESCRIPTION:面談：今日 2/3（火）の予定\r\n'), '当日');
});

test('通知の文言（期間の予定）: 開始日と締切日が違うと「まで」の形。日付つきの3形と、繰り返しの相対形。アプリと Worker の .ics が同じになる', () => {
  const { app } = load('2026-01-30 12:00', { catReminders: CAT_REMINDERS });
  const due = new Date(2026, 1, 3, 23, 59); // 2/3（火）
  assert.equal(app.reminderLabel(7, due, true, true), '2/3（火）まで・あと1週間');
  assert.equal(app.reminderLabel(3, due, true, true), '2/3（火）まで・あと3日');
  assert.equal(app.reminderLabel(1, due, true, true), '明日 2/3（火）まで');
  assert.equal(app.reminderLabel(0, due, true, true), '今日 2/3（火）まで');
  assert.equal(app.reminderLabel(7, null, true, true), 'あと1週間', '繰り返しは相対の文言だけ');
  assert.equal(app.reminderLabel(3, null, true, true), 'あと3日');
  assert.equal(app.reminderLabel(1, null, true, true), '明日まで', '繰り返しの前日');
  assert.equal(app.reminderLabel(0, null, true, true), '今日まで', '繰り返しの当日');

  // 期間の単発（1/30〜2/3）と、期間の繰り返し（2/1〜2/3 の週次）を、両方の実装で書き出す
  const once = { id: 's2', title: '期末考査', start: iso(2026, 1, 30, 0, 0), due: iso(2026, 2, 3, 23, 59), cat: '課題' };
  const rep = { id: 's3', title: '期間の定例', rep: 'weekly', start: iso(2026, 2, 1, 9, 0), due: iso(2026, 2, 3, 17, 0), cat: '課題' };
  const fromApp = app.buildICS([once, rep]);
  const { ics: fromWorker } = buildIcs({ items: [once, rep], catReminders: CAT_REMINDERS }, { now: parseNow('2026-01-30 12:00'), dayHour: 9 });
  assert.equal(fromApp, fromWorker);
  assert.ok(fromWorker.includes('DESCRIPTION:期末考査：2/3（火）まで・あと3日\r\n'), '3日前');
  assert.ok(fromWorker.includes('DESCRIPTION:期末考査：明日 2/3（火）まで\r\n'), '前日');
  assert.ok(fromWorker.includes('DESCRIPTION:期末考査：今日 2/3（火）まで\r\n'), '当日');
  assert.ok(fromWorker.includes('DESCRIPTION:期間の定例：あと3日\r\n'), '繰り返しの3日前は相対形のまま');
  assert.ok(fromWorker.includes('DESCRIPTION:期間の定例：明日まで\r\n'), '繰り返しの前日');
  assert.ok(fromWorker.includes('DESCRIPTION:期間の定例：今日まで\r\n'), '繰り返しの当日');
});

test('通知の文言（繰り返しで開始のある予定）: 相対の文言で、アプリと Worker の .ics が同じになる', () => {
  const { app } = load('2026-01-30 12:00', { catReminders: CAT_REMINDERS });
  const item = { id: 's2', title: '定例', start: iso(2026, 2, 1, 9, 0), due: iso(2026, 2, 1, 11, 0), cat: '仕事', rep: 'weekly' };
  const fromApp = app.buildICS([item]);
  const { ics: fromWorker } = buildIcs({ items: [item], catReminders: CAT_REMINDERS }, { now: parseNow('2026-01-30 12:00'), dayHour: 9 });
  assert.equal(fromApp, fromWorker);
  assert.ok(fromWorker.includes('DESCRIPTION:定例：今日の予定'), '繰り返しは日付なしの相対形');
});

// ---- ヘッダーの件数（D1: 「7日以内 0」なのに一覧に定期予定が並んで、食い違って見えないように） ----

test('headerCount: 7日以内は繰り返さない締切だけを数え、定期予定は「＋定期 N」と添える。数え方は変えない', () => {
  const { app, now } = load('2026-01-30 12:00');
  const it = (id, due, extra = {}) => ({ id, title: id, due: iso(...due), rep: 'none', ...extra });
  const items = [
    it('once-soon', [2026, 2, 3, 9]),                          // 締切: 数える
    it('once-far', [2026, 3, 1, 9]),                           // 8日より先: 数えない
    it('rep-soon', [2026, 2, 2, 9], { rep: 'weekly' }),        // 定期: 数字には入れず、補足に
    it('rep-soon2', [2026, 2, 4, 9], { rep: 'monthly' }),
    it('rep-far', [2026, 3, 5, 9], { rep: 'weekly' }),         // 7日より先の定期: 補足にも入れない
  ];
  assert.deepEqual(plain(app.headerCount(items, now, 'list')), { num: 1, label: '予定 7日以内', sub: '＋定期 2' });
  // 定期が無ければ補足は空（「＋定期 0」とは出さない）
  assert.deepEqual(plain(app.headerCount(items.filter((i) => i.rep === 'none'), now, 'list')), { num: 1, label: '予定 7日以内', sub: '' });
  // 何も無い日: 0 と、補足なし
  assert.deepEqual(plain(app.headerCount([], now, 'list')), { num: 0, label: '予定 7日以内', sub: '' });
});

test('headerCount: 期限切れがあれば期限切れの数を出す。超過・定期予定の画面は、それぞれの数のまま', () => {
  const { app, now } = load('2026-01-30 12:00');
  const it = (id, due, extra = {}) => ({ id, title: id, due: iso(...due), rep: 'none', ...extra });
  const items = [
    it('late', [2026, 1, 29, 9]),                              // 期限切れ（完了にし忘れた定期も含める）
    it('late-rep', [2026, 1, 28, 9], { rep: 'weekly' }),
    it('soon', [2026, 2, 1, 9]),
    it('rep', [2026, 2, 2, 9], { rep: 'weekly' }),
  ];
  assert.deepEqual(plain(app.headerCount(items, now, 'list')), { num: 2, label: '期限切れ', sub: '' });
  assert.deepEqual(plain(app.headerCount(items, now, 'over')), { num: 2, label: '超過', sub: '' });
  assert.deepEqual(plain(app.headerCount(items, now, 'rep')), { num: 2, label: '定期予定', sub: '' });
});

test('期限切れの集計とヘッダーは同じ3件を数え、7日以上は2件', () => {
  const now = new Date();
  const ago = (days) => new Date(now.getTime() - days * 86400000).toISOString();
  const localNow = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
  const { app } = load(localNow, { items: [
    { id: 'a', due: ago(10), rep: 'none' },
    { id: 'b', due: ago(8), rep: 'weekly' },
    { id: 'c', due: ago(1), rep: 'none' },
    { id: 'future', due: new Date(now.getTime() + 86400000).toISOString(), rep: 'none' },
  ] });
  const today = app.todayItems();
  assert.equal(today.over.length, 3);
  assert.equal(today.over.filter((i) => app.isStale(i)).length, 2);
  assert.equal(app.headerCount(app.activeItems(), now).num, 3);
});

// ---- 初めての端末の案内カード（D6） ----

test('needsKeyCard: Cloudflare 配信で、キー未入力（またはキー違いと分かった）端末にだけ出す。読み込めたら消す', () => {
  const { app } = load();
  const t = (...a) => app.needsKeyCard(...a);
  //      (CF,    キー保存済み, 認証停止, 読み込み済み)
  assert.equal(t(true, false, false, false), true, '初めての端末');
  assert.equal(t(true, true, true, false), true, 'キーが違うと分かった端末');
  assert.equal(t(true, true, false, false), false, 'キーがあって通れている端末には出さない');
  assert.equal(t(true, false, false, true), false, '読み込めた後は、保存できない端末でも消す');
  assert.equal(t(true, true, true, true), false, '入れ直して読み込めたら消す');
  assert.equal(t(false, false, false, false), false, 'GitHub 配信では出さない');
  assert.equal(t(null, false, false, false), false, '保存先の判定前は出さない');
});

// ---- 登録画面の「詳しい設定」（D4: たまにしか使わない項目は閉じておく。設定済みなら開いて、見えないまま効かせない） ----

test('dlgMoreActive: 期間・自動完了・この締切だけの色・帯を隠す、のどれかが既定から変わっていれば開く', () => {
  const state = { fSpan: false, fAutoComplete: false, fRep: 'none', fCalShow: true };
  const doc = { getElementById: (id) => ({ checked: state[id], value: state[id] }) };
  const run = (over = {}, color = null) => {
    Object.assign(state, { fSpan: false, fAutoComplete: false, fRep: 'none', fCalShow: true }, over);
    return loadAppFunctions(['dlgMoreActive'], { document: doc, dlgColor: color }).dlgMoreActive();
  };
  assert.equal(run(), false, '既定のまま');
  assert.equal(run({ fSpan: true }), true, '期間つき');
  assert.equal(run({ fAutoComplete: true }), true, '自動完了');
  assert.equal(run({}, '#336699'), true, 'この締切だけの色');
  assert.equal(run({ fRep: 'weekly', fCalShow: false }), true, '繰り返しで帯を隠している');
  assert.equal(run({ fRep: 'none', fCalShow: false }), false, '繰り返さない予定では、帯の設定は効かない');
  assert.equal(run({ fRep: 'weekly', fCalShow: true }), false, '繰り返しでも、帯を出すのは既定');
});

// ---- 経過メーター（D11: 繰り返しの予定は「前の回から次の回まで」で測る） ----

test('prevOccurrence: nextOccurrence の逆。月・年は基準日を保ち、その月に無い日は月末に丸める', () => {
  const { app } = load();
  const t = (d, rep, anchor) => keyTime(app.prevOccurrence(d, rep, anchor));
  assert.equal(t(new Date(2026, 1, 6, 12), 'weekly'), '2026-01-30 12:00');
  assert.equal(t(new Date(2026, 1, 6, 12), 'biweekly'), '2026-01-23 12:00');
  assert.equal(t(new Date(2026, 2, 31, 9), 'monthly', 31), '2026-02-28 09:00', '3/31 の前は 2/28（うるう年でなければ）');
  assert.equal(t(new Date(2028, 2, 31, 9), 'monthly', 31), '2028-02-29 09:00', 'うるう年');
  assert.equal(t(new Date(2026, 0, 15, 9), 'monthly', 15), '2025-12-15 09:00', '年をまたぐ');
  assert.equal(t(new Date(2028, 1, 29, 9), 'yearly', 29), '2027-02-28 09:00', '2/29 の前の年');
  // nextOccurrence と往復できる
  const d = new Date(2026, 4, 20, 8, 30);
  for (const rep of ['weekly', 'biweekly', 'monthly', 'yearly']) {
    assert.equal(keyTime(app.prevOccurrence(app.nextOccurrence(d, rep, 20), rep, 20)), keyTime(d), rep);
  }
});

test('progressOf: 繰り返さない予定は登録日から締切まで（登録日が無ければ14日前）。繰り返す予定は前の回から次の回まで', () => {
  const { app } = load('2026-02-03 12:00');
  const it = (extra) => ({ id: 'x', title: 'x', due: iso(2026, 2, 6, 12), rep: 'none', ...extra });
  // 繰り返さない
  assert.equal(app.progressOf(it({ created: iso(2026, 1, 24, 12) }), new Date(2026, 1, 3, 12)), 77, '登録から締切まで13日のうち10日が過ぎた（10/13）');
  assert.equal(app.progressOf(it({}), new Date(2026, 1, 3, 12)), 79, '登録日なし: 14日前から。11/14');
  // 繰り返す: 毎週の締切 2/6 の前の回は 1/30。2/3 は 7日のうち4日
  const weekly = it({ rep: 'weekly', created: iso(2025, 6, 1, 12) }); // 登録は何か月も前。ここから測ると毎回ほぼいっぱいになる
  assert.equal(app.progressOf(weekly, new Date(2026, 1, 3, 12)), 57, '毎週: 4/7');
  assert.equal(app.progressOf(it({ rep: 'biweekly', created: iso(2025, 6, 1, 12) }), new Date(2026, 1, 3, 12)), 79, '隔週: 11/14');
  // 範囲外は 0〜100 に収める。完了は 100
  assert.equal(app.progressOf(weekly, new Date(2026, 1, 7, 12)), 100, '締切を過ぎた');
  assert.equal(app.progressOf(weekly, new Date(2026, 0, 20, 12)), 0, '前の回より前（カレンダーの先の回）');
  assert.equal(app.progressOf({ ...weekly, done: true }, new Date(2026, 1, 3, 12)), 100);
});

// ---- 設定の「バージョン」の表示（日時と v3.1。ハッシュは表に出さない） ----

test('versionInfo: 「日時 v版」の文字を作る。ハッシュ（[…]）と説明は表に出さず、ビルドの特定用に返す', () => {
  const { app } = load();
  const t = (stamp, v) => plain(app.versionInfo(stamp, v));
  assert.deepEqual(t('2026-10-31 08:00 [d21065ddfb] 達成カレンダーを草のように', '3.1'), { label: '2026-10-31 08:00 v3.1', build: 'd21065ddfb' });
  assert.deepEqual(t('2026-10-31 08:00 [d21065ddfb]', '3.1'), { label: '2026-10-31 08:00 v3.1', build: 'd21065ddfb' });
  assert.deepEqual(t('2026-10-30 07:00 手書きの説明', '3.1'), { label: '2026-10-30 07:00 v3.1', build: '' }, 'ハッシュが無い（旧環境・手書き）');
  assert.deepEqual(t('2026-10-31 08:00 [d21065ddfb]', undefined), { label: '2026-10-31 08:00', build: 'd21065ddfb' }, '版番号が無いときは日時だけ');
  assert.deepEqual(t('不明', '3.1'), { label: '不明', build: '' }, '読めないときはそのまま');
  assert.deepEqual(t('', '3.1'), { label: '不明', build: '' });
});

test('metaContent: HTML の meta の値を取り出す（サーバー上の版の比較に使う）', () => {
  const { app } = load();
  const html = '<meta name="build-stamp" content="2026-10-31 08:00 [abc]">\n<meta name="app-version" content="3.1">';
  assert.equal(app.metaContent(html, 'app-version'), '3.1');
  assert.equal(app.metaContent(html, 'build-stamp'), '2026-10-31 08:00 [abc]');
  assert.equal(app.metaContent(html, 'nothing'), '');
});

// ---- 今日の一手（項目17・19） ----

test('picksFor / canPick: その日の印の付いた未完了だけを締切の早い順に返す。昨日の印・完了済みは数えない。1日3件まで', () => {
  const { app } = load();
  const items = [
    { id: 'a', title: 'a', due: iso(2026, 2, 5, 10), pick: '2026-01-30' },
    { id: 'b', title: 'b', due: iso(2026, 2, 1, 10), pick: '2026-01-30' },
    { id: 'c', title: 'c', due: iso(2026, 2, 2, 10), pick: '2026-01-29' },   // 昨日の印は無視
    { id: 'd', title: 'd', due: iso(2026, 2, 3, 10), pick: '2026-01-30', done: true }, // 完了済み
    { id: 'e', title: 'e', due: iso(2026, 2, 4, 10) },
  ];
  assert.deepEqual(plain(app.picksFor(items, '2026-01-30')).map((i) => i.id), ['b', 'a']);
  assert.deepEqual(plain(app.picksFor(items, '2026-01-31')), []);
  assert.deepEqual(plain(app.picksFor(undefined, '2026-01-30')), []);
  assert.equal(app.canPick(items, '2026-01-30'), true, '2件なので、あと1件');
  assert.equal(app.canPick(items.concat({ id: 'f', title: 'f', due: iso(2026, 2, 6), pick: '2026-01-30' }), '2026-01-30'), false, '3件で上限');
  assert.equal(app.canPick(items, '2026-01-30', 1), false, '済んだ一手1件を数えると上限');
  assert.equal(app.canPick(items, '2026-01-29'), true);
});

test('addPickDay / pickDaysIn: 印の日付を重ねず足し、新しい60日分だけ残す。直近n日（今日を含む）の日数を数える', () => {
  const { app } = load();
  assert.deepEqual(plain(app.addPickDay(['2026-01-28'], '2026-01-30', 60)), ['2026-01-28', '2026-01-30']);
  assert.deepEqual(plain(app.addPickDay(['2026-01-30'], '2026-01-30', 60)), ['2026-01-30'], '同じ日は重ねない');
  const many = Array.from({ length: 70 }, (_, i) => `2025-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`);
  const kept = plain(app.addPickDay(many, '2026-01-30', 60));
  assert.equal(kept.length, 60);
  assert.equal(kept[59], '2026-01-30');
  assert.equal(kept[0] > many[0], true, '古いものから捨てる');
  const days = ['2026-01-16', '2026-01-18', '2026-01-30', '2026-01-31', '2026-01-30', 'x'];
  assert.equal(app.pickDaysIn(days, '2026-01-30', 14), 2, '16日は14日の外（30日から13日前の17日までが入る）。明日の31日・重複・壊れた値は数えない');
  assert.equal(app.pickDaysIn(['2026-01-17'], '2026-01-30', 14), 1, '13日前は入る');
  assert.equal(app.pickDaysIn([], '2026-01-30', 14), 0);
  assert.equal(app.pickDaysIn(undefined, '2026-01-30', 14), 0);
});

test('sanitizeIncomingItems: pick は "YYYY-MM-DD" の文字列だけ残す', () => {
  const { app } = load();
  const base = { id: 'x', title: 't', due: iso(2026, 2, 1, 10) };
  const keep = (pick) => plain(app.sanitizeIncomingItems([{ ...base, pick }]).kept[0]).pick;
  assert.equal(keep('2026-01-30'), '2026-01-30');
  for (const bad of [5, '', 'あした', '2026-1-3', ['2026-01-30'], null]) assert.equal(keep(bad), undefined, String(bad));
});

test('applyCompletionCore: 完了・繰り返しで次の回へ進んだときは、今日の一手の印を消す', () => {
  const { app } = load();
  const one = { id: 'a', title: 'a', due: iso(2026, 2, 1, 10), pick: '2026-01-30' };
  app.applyCompletionCore(one);
  assert.equal(one.done, true);
  assert.equal('pick' in one, false);
  const rep = { id: 'b', title: 'b', due: iso(2026, 2, 1, 10), rep: 'weekly', pick: '2026-01-30' };
  const r = app.applyCompletionCore(rep);
  assert.equal(r.repeating, true);
  assert.equal(rep.done, false);
  assert.equal('pick' in rep, false);
});

// ---- メモ内チェックリスト（項目18） ----

test('parseChecklist: チェックの行（- / * の箇条・[ ] [x] [X]・行頭の空白）を見つけ、ふつうの行はそのまま返す', () => {
  const { app } = load();
  const p = (m) => plain(app.parseChecklist(m));
  assert.deepEqual(p('提出先：職員室\n- [ ] 写真のクレジット\n- [x] 見出しの字数\n  * [X] PDF の書き出し\n終わり'), [
    { line: 0, check: false, text: '提出先：職員室' },
    { line: 1, check: true, checked: false, text: '写真のクレジット' },
    { line: 2, check: true, checked: true, text: '見出しの字数' },
    { line: 3, check: true, checked: true, text: 'PDF の書き出し' },
    { line: 4, check: false, text: '終わり' },
  ]);
  // チェックの行ではないもの：箇条が無い・カッコの中が空白でも x でもない・] の後に空白が無い・文の途中
  for (const memo of ['[ ] 手順', '- [] 手順', '- [-] 手順', '- [ ]手順', '- [ ]', '文の途中に - [ ] がある', '- [xx] 手順']) {
    assert.equal(p(memo).some((r) => r.check), false, memo);
  }
  assert.deepEqual(p('- [ ] a\r\n- [x] b\r\n'), [
    { line: 0, check: true, checked: false, text: 'a' },
    { line: 1, check: true, checked: true, text: 'b' },
    { line: 2, check: false, text: '' },
  ], '\\r\\n でも本文に \\r が混ざらない');
  for (const bad of ['', undefined, null, 5, ['- [ ] a'], {}]) assert.deepEqual(p(bad), [], String(bad));
});

test('toggleChecklist: その行の [ ] と [x] だけを入れ替える。他の行・空白・改行コードは1文字も変えない', () => {
  const { app } = load();
  const memo = '手順\n- [ ] a\n  * [x] b  \n\n- [X] c\nおわり';
  assert.equal(app.toggleChecklist(memo, 1), '手順\n- [x] a\n  * [x] b  \n\n- [X] c\nおわり');
  assert.equal(app.toggleChecklist(memo, 2), '手順\n- [ ] a\n  * [ ] b  \n\n- [X] c\nおわり', '末尾の空白も保つ');
  assert.equal(app.toggleChecklist(memo, 4), '手順\n- [ ] a\n  * [x] b  \n\n- [ ] c\nおわり', '大文字 X は外す');
  // 2回押すと元に戻る（大文字 X は小文字になるので、小文字の [x] で確かめる）
  assert.equal(app.toggleChecklist(app.toggleChecklist(memo, 1), 1), memo);
  // チェックの行でない・範囲外・メモが文字列でないときは何もしない
  for (const line of [0, 3, 5, 99, -1]) assert.equal(app.toggleChecklist(memo, line), memo, String(line));
  assert.equal(app.toggleChecklist(undefined, 0), undefined);
  assert.equal(app.toggleChecklist(5, 0), 5);
  assert.equal(app.toggleChecklist('', 0), '');
  // 改行コード \r\n は保つ
  assert.equal(app.toggleChecklist('- [ ] a\r\n- [ ] b\r\n', 1), '- [ ] a\r\n- [x] b\r\n');
});

test('checklistProgress: {done, total}。チェックの行が無ければ null', () => {
  const { app } = load();
  const p = (m) => { const r = app.checklistProgress(m); return r && plain(r); };
  assert.deepEqual(p('- [x] a\n- [ ] b\n- [X] c\n普通の文'), { done: 2, total: 3 });
  assert.deepEqual(p('- [x] a'), { done: 1, total: 1 });
  for (const m of ['', '普通のメモ', undefined, null, 5, '- 箇条書きだけ']) assert.equal(p(m), null, String(m));
});

test('チェックを押しても、他の行のメモの文字は変わらない（全行を順に押して確かめる）', () => {
  const { app } = load();
  const memo = '見出し\n- [ ] a\n- [x] b\n途中の文\n- [ ] c\n  - [ ] d\n';
  const rows = plain(app.parseChecklist(memo)).filter((r) => r.check);
  for (const r of rows) {
    const next = app.toggleChecklist(memo, r.line);
    const before = memo.split('\n'), after = next.split('\n');
    assert.equal(after.length, before.length);
    after.forEach((l, i) => { if (i !== r.line) assert.equal(l, before[i], `行 ${i}`); });
    assert.notEqual(after[r.line], before[r.line]);
  }
});

test('編集の保存: 開いたあとに項目が別の更新（版 seq が進んだ）で変わっていたら上書きしない。同じ版・版の無い項目は保存してよい', () => {
  const { editConflict } = loadAppFunctions(['editConflict']);
  const items = [{ id: 'a', seq: 3 }, { id: 'b' }];
  assert.equal(editConflict(items, 'a', 3), false, '開いたときと同じ版なら、保存してよい');
  assert.equal(editConflict(items, 'a', 2), true, '開いたあとに版が進んでいれば、古い内容で上書きしない');
  assert.equal(editConflict(items, 'b', 0), false, '版の無い項目は 0 と同じ扱い');
  assert.equal(editConflict(items, 'x', 1), false, '項目が無いのは「削除された」の扱い（別の処理）');
});

test('取り込み: Z の無い締切日時は端末の時刻（JST）として読み、Z の付いた形にそろえて残す', () => {
  const { sanitizeIncomingItems } = loadAppFunctions(['sanitizeIncomingItems', 'normalizeItemTypes']);
  const { kept, quarantined } = sanitizeIncomingItems([{ id: 'a', title: 't', due: '2026-10-25T09:00', start: '2026-10-24T10:00', src: 'discord-ai' }]);
  assert.equal(kept[0].src, 'discord-ai');
  assert.equal(quarantined.length, 0);
  assert.equal(kept[0].due, '2026-10-25T00:00:00.000Z');
  assert.equal(kept[0].start, '2026-10-24T01:00:00.000Z');
});

test('取り込み: 保存の検査に合わない古い型の項目は、直して残す（1件の型のずれで全体の保存が止まらないように）', () => {
  const { sanitizeIncomingItems } = loadAppFunctions(['sanitizeIncomingItems', 'normalizeItemTypes']);
  const { kept } = sanitizeIncomingItems([{ id: 'a', title: 't', due: '2026-11-01T00:00:00.000Z', seq: '2', repCount: '3', repDay: 1.5, skip: ['2026/1/1', '2026-01-02'], allDay: 1, autoComplete: 'true', calHide: true }]);
  assert.equal(kept[0].seq, undefined);
  assert.equal(kept[0].repCount, undefined);
  assert.equal(kept[0].repDay, undefined);
  assert.deepEqual(kept[0].skip, ['2026-01-02']);
  assert.equal(kept[0].allDay, undefined);
  assert.equal(kept[0].autoComplete, undefined);
  assert.equal(kept[0].calHide, true);
});

// ---- アプリと Worker の繰り返しの計算が、月末・うるう年でも同じになること（旧: 別々に実装されている） ----

test('繰り返しの次の回: アプリ（advanceRepeating）と Worker（addRep）が、2024〜2025 年の毎日を起点に、12回先まで同じ日時になる（月末・2/29・隔週・毎年を含む）', async () => {
  const { addRep } = await import('../../worker/src/recurrence.js');
  const { dateStr, timeStr } = await import('../../worker/src/time.js');
  const { app } = load();
  const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const diffs = [];
  let compared = 0;
  for (const rep of ['weekly', 'biweekly', 'monthly', 'yearly']) {
    for (let day = 0; day < 366 + 365; day++) {
      const start = new Date(2024, 0, 1 + day, 9, 30);
      const it = { id: 'x', title: 't', due: start.toISOString(), rep, repCount: 0, seq: 0 };
      const baseMs = Date.parse(it.due);
      for (let n = 1; n <= 12; n++) {
        assert.equal(app.advanceRepeating(it), true);
        const w = addRep(baseMs, rep, n, it.repDay || start.getDate());
        compared++;
        if (key(app.parseItemDate(it)) !== `${dateStr(w)} ${timeStr(w)}`) diffs.push(`${rep} ${key(start)} n=${n}`);
      }
    }
  }
  assert.deepEqual(diffs.slice(0, 5), [], '食い違い');
  assert.equal(compared, 4 * 731 * 12);
});

// ---- 端末内の古い型の項目（項目21） ----

test('normalizeItemTypes: 保存（Worker）の検査に通る形にそろえる。項目は消さず、id・title・due は見ない。元のオブジェクトは変えない', () => {
  const { app } = load();
  const old = { id: 'a', title: 't', due: '2026-02-01T00:00:00.000Z', seq: '3', repCount: 1.5, repDay: '15', skip: ['x', '2026-01-05', 5], allDay: 'true', autoComplete: 1, calHide: 'no', pick: 7, rep: 'daily', done: undefined, memo: 5, cat: 9 };
  const copy = JSON.stringify(old);
  const f = plain(app.normalizeItemTypes(old));
  assert.equal(JSON.stringify(old), copy, '元のオブジェクトは変えない');
  assert.deepEqual(f, { id: 'a', title: 't', due: '2026-02-01T00:00:00.000Z', skip: ['2026-01-05'], rep: 'none', done: false, cat: 'その他' });
  // 正しい形のものは変えない（done が無い古い項目だけ、done:false が足される）
  const ok = { id: 'b', title: 't', due: '2026-02-01T00:00:00.000Z', rep: 'weekly', repCount: 3, repDay: 15, seq: 2, skip: ['2026-01-05'], allDay: true, done: false, pick: '2026-01-30', memo: 'm', cat: 'c' };
  assert.deepEqual(plain(app.normalizeItemTypes(ok)), ok);
  // id・title・due が壊れていても、ここでは消さない（隔離は取り込みのときだけ）
  assert.deepEqual(plain(app.normalizeItemTypes({ id: 5, title: null, due: 'x' })), { id: 5, title: null, due: 'x', done: false });
});

test('normalizeItemTypes: 移した予定の fromRep・fromRepKey は、文字列でなければ外す（place と同じ扱い）。文字列なら残す', () => {
  const { app } = load();
  const base = { id: 'a', title: 'x', due: '2026-02-10T09:00:00.000Z', done: false };
  assert.equal('fromRep' in plain(app.normalizeItemTypes({ ...base, fromRep: 5 })), false, '数値の fromRep は外す');
  assert.equal('fromRepKey' in plain(app.normalizeItemTypes({ ...base, fromRepKey: { a: 1 } })), false, '文字列でない fromRepKey は外す');
  assert.equal(plain(app.normalizeItemTypes({ ...base, fromRep: 'w', fromRepKey: '2026-02-17' })).fromRep, 'w', '文字列の fromRep は残す');
  assert.equal(plain(app.normalizeItemTypes({ ...base, fromRep: 'w', fromRepKey: '2026-02-17' })).fromRepKey, '2026-02-17');
});

test('sanitizeIncomingItems は、normalizeItemTypes と同じ補正をした上で、壊れた項目を隔離する（動きは変わらない）', () => {
  const { app } = load();
  const r = app.sanitizeIncomingItems([{ id: 'a', title: 't', due: '2026-02-01T00:00:00.000Z', seq: '3', skip: ['x'], allDay: 'true' }, { id: 'b', title: '', due: '2026-02-01T00:00:00.000Z' }]);
  assert.equal(r.kept.length, 1);
  assert.equal(r.quarantined.length, 1);
  assert.deepEqual(plain(r.kept[0]), { id: 'a', title: 't', due: '2026-02-01T00:00:00.000Z', skip: [], done: false });
});

// ---- 場所（v4.12）：端末内の型の補正・検索・.ics の LOCATION ----

test('場所: 文字列でない場所は外し、100字を超える分は切り詰める（Worker の検査と同じ上限）', () => {
  const { app } = load();
  const base = { id: 'a', title: 't', due: '2026-02-01T00:00:00.000Z' };
  assert.equal(plain(app.normalizeItemTypes({ ...base, place: 5 })).place, undefined, '数値は外す');
  assert.equal(plain(app.normalizeItemTypes({ ...base, place: '第2会議室' })).place, '第2会議室', '普通の場所は変えない');
  assert.equal(plain(app.normalizeItemTypes({ ...base, place: 'あ'.repeat(120) })).place.length, 100, '100字に切り詰める');
});

test('場所: 検索の対象になる（タイトル・場所・メモのどれかに含まれれば一致）', () => {
  const { app } = load();
  const it = { title: '面接', place: '第2会議室', memo: '持ち物' };
  assert.equal(app.matchesKw(it, '第2'), true, '場所で一致');
  assert.equal(app.matchesKw(it, '面接'), true, 'タイトルで一致（従来どおり）');
  assert.equal(app.matchesKw(it, '持ち'), true, 'メモで一致（従来どおり）');
  assert.equal(app.matchesKw({ title: '面接' }, '第2'), false, '場所が無ければ一致しない');
});

test('場所: .ics（アプリ側 veventOf）に LOCATION を入れる。無ければ入れない', () => {
  const { app } = load();
  const due = iso(2026, 2, 2, 10, 0);
  const withPlace = app.veventOf({ id: 'a', title: '面接', due, cat: '仕事', place: '本館, 1F', done: false });
  assert.ok(withPlace.includes('LOCATION:本館\\, 1F'), 'LOCATION がエスケープされて入る');
  const without = app.veventOf({ id: 'b', title: '面接', due, cat: '仕事', done: false });
  assert.ok(!without.some((l) => l.startsWith('LOCATION')), '場所が無ければ入れない');
});

// ---- 自動完了の記録・未送信の変更の印（項目29） ----

test('自動完了の記録の id は「auto:締切のid:その回の締切日時」で決まる。同じ締切を2台で自動完了しても同じ id になり、手動の完了は今までどおり別々の id', () => {
  const { app, db } = load('2026-01-30 12:00');
  const it = { id: 'sub1', title: 'サブスク', cat: 'その他', due: iso(2026, 1, 29, 9), rep: 'none', autoComplete: true };
  const a = plain(app.logCompletion(it, 'auto'));
  const b = plain(load('2026-01-30 18:30').app.logCompletion(it, 'auto')); // 別の端末・別の時刻
  assert.equal(a.id, `auto:sub1:${new Date(iso(2026, 1, 29, 9)).toISOString()}`);
  assert.equal(b.id, a.id);
  assert.equal(a.kind, 'auto');
  assert.equal(a.exp, 0);
  const m1 = plain(app.logCompletion({ ...it, id: 'm' }, 'manual'));
  const m2 = plain(app.logCompletion({ ...it, id: 'm' }, 'manual'));
  assert.match(m1.id, /^c/);
  assert.notEqual(m1.id, m2.id, '手動は乱数');
  assert.ok(db.completions.length >= 3);
});

test('cleanCompletions: 同じ id の記録は1件だけ残す（先に出たもの）。壊れた記録は捨てる', () => {
  const { app } = load();
  const c = (id, extra = {}) => ({ id, itemId: 'x', title: 't', doneAt: '2026-01-30T00:00:00.000Z', exp: 0, kind: 'auto', ...extra });
  const out = plain(app.cleanCompletions([c('auto:a:1'), c('auto:a:1', { title: '後から' }), c('c1'), { id: 5 }, null, c('auto:b:1', { doneAt: 'x' })]));
  assert.deepEqual(out.map((x) => x.id), ['auto:a:1', 'c1']);
  assert.equal(out[0].title, 't', '先に出たものを残す');
});

// ---- 効果音の土台（D15） ----
const SFX_FNS = ['jitter', 'sfxGain', 'soundOn', 'audioCtx', 'audioOut', 'noiseBuffer', 'noiseShot', 'playSfx', 'stampTap', 'pageTurn', 'stampSound', 'kaisaiSound', 'knockSound', 'pencilSound', 'tickSound', 'pitaSound', 'tonPair', 'crumpleSound', 'nightHour', 'sealLevel', 'techoStyle', 'techoCompleteSfx', 'sfxDay', 'bumpManualCount'];
/** 偽の AudioContext：作った部品と、つなぎ先を記録する */
function fakeAudio() {
  const log = { created: [], buffers: 0, connects: [], starts: [], stops: [], ctxCount: 0 };
  const node = (type, extra = {}) => {
    const n = { type, gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, frequency: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
      threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 }, attack: { value: 0 }, release: { value: 0 }, Q: { value: 0 },
      connect(to) { log.connects.push([n, to]); return to; }, start(...a) { log.starts.push([n, ...a]); }, stop(t) { log.stops.push([n, t]); }, ...extra };
    log.created.push(type);
    return n;
  };
  class FakeCtx {
    constructor() { log.ctxCount += 1; this.sampleRate = 8000; this.currentTime = 0; this.state = 'running'; this.destination = { type: 'destination' }; }
    createGain() { return node('gain'); }
    createOscillator() { return node('osc'); }
    createDynamicsCompressor() { return node('compressor'); }
    createBiquadFilter() { return node('filter'); }
    createBufferSource() { return node('source'); }
    createBuffer(ch, n) { log.buffers += 1; return { getChannelData: () => new Float32Array(n) }; }
    resume() { return Promise.resolve(); }
  }
  return { FakeCtx, log };
}
function sfxWorld(sound = 'on', { motion = 'techo', hour = 12, store, nightQuiet = false } = {}) {
  const { FakeCtx, log } = fakeAudio();
  class FixedDate extends Date { constructor(...a) { if (a.length) super(...a); else super(2026, 0, 5, hour, 0); } }
  const mem = new Map();
  const ctx = loadAppFunctions(SFX_FNS, {
    Date: FixedDate, store: store || { get: (k) => (mem.has(k) ? mem.get(k) : null), set: (k, v) => mem.set(k, String(v)) }, toLocalISO: (d) => d.toISOString().slice(0, 10),
    window: { AudioContext: FakeCtx }, db: { settings: { sound, motion } }, TECHO_SIDE_KINDS: ['seal', 'knock', 'pencil', 'tick', 'pita', 'turn', 'ton', 'crumple', 'unfold'], SEAL_MODE: 'first', NIGHT_QUIET: nightQuiet,
    _audioCtx: null, _sfxOut: null, _noiseBuf: null, _lastSfxAt: 0,
    SFX: { done: [[523.25, 0, .8], [659.25, .12, .9]] }, // 音の表は複数行の定義なので、テスト用の小さな表を渡す
  });
  // 複数行で書いてある音の値（手帳風の「ぺたっ」「どん」）は、app.js のソースからそのまま取り出して読み込む
  const appSrc = appSourceAll();
  for (const name of ['SEAL_PARAMS', 'DON_PARAMS']) vm.runInContext(new RegExp(`\\nvar ${name}=\\{[\\s\\S]*?\\n\\};`).exec(appSrc)[0], ctx);
  return { ctx, log };
}

test('sfxGain: 1秒以内に続けて鳴らすと半分。初めてと、1秒以上あいたときは等倍', () => {
  const { ctx } = sfxWorld();
  assert.equal(ctx.sfxGain(0, 5000), 1, '初めて');
  assert.equal(ctx.sfxGain(4200, 5000), .5, '0.8秒あき');
  assert.equal(ctx.sfxGain(3900, 5000), 1, '1.1秒あき');
});

test('jitter: ±ratio の範囲でばらつく。乱数 0.5 なら変わらない', () => {
  const { ctx } = sfxWorld();
  assert.equal(ctx.jitter(100, .1, () => .5), 100);
  assert.ok(Math.abs(ctx.jitter(100, .1, () => 0) - 90) < 1e-9);
  assert.ok(Math.abs(ctx.jitter(100, .1, () => 1) - 110) < 1e-9);
  for (let i = 0; i < 200; i++) { const v = ctx.jitter(100, .15); assert.ok(v >= 85 && v <= 115); }
});

test('音が「なし」のとき、AudioContext を作らず何も鳴らさない', () => {
  const { ctx, log } = sfxWorld('off');
  ctx.playSfx('done'); ctx.playSfx('tap');
  assert.equal(log.ctxCount, 0);
});

test('すべての音は、マスター→コンプレッサー→出力 を通る（出力へ直接つながない）。雑音は1回だけ作って使い回す', () => {
  const { ctx, log } = sfxWorld();
  ctx.playSfx('done'); ctx.playSfx('tap'); ctx.playSfx('tap'); ctx.playSfx('turn');
  const direct = log.connects.filter(([, to]) => to && to.type === 'destination');
  assert.equal(direct.length, 1, '出力につながるのはコンプレッサーだけ');
  assert.equal(direct[0][0].type, 'compressor');
  const comp = log.connects.find(([from]) => from.type === 'gain' && from.gain.value === .6);
  assert.ok(comp, 'マスター（0.6）がある');
  assert.equal(comp[1].type, 'compressor');
  assert.equal(log.buffers, 1, '雑音のバッファは1回だけ');
  assert.equal(log.created.filter((t) => t === 'compressor').length, 1, 'コンプレッサーも1つだけ');
});

test('opts.delay で、鳴らす時刻を遅らせられる', () => {
  const { ctx, log } = sfxWorld();
  ctx.playSfx('done', { delay: .5 });
  const firstStart = Math.min(...log.starts.filter(([n]) => n.type === 'osc').map(([, t]) => t));
  assert.ok(firstStart >= .5, `遅らせた時刻から始まる（${firstStart}）`);
});

test('ボタンの共通の音は、専用の音がある操作（data-sfx="own"）と、タブでは鳴らさない', () => {
  const src = appSourceAll();
  assert.match(src, /t\.closest\('\[inert\], \.tab, \[data-sfx="own"\]'\)/, '共通の音の除外に data-sfx="own" がある');
  assert.match(src, /label==="完了にする"\|\|label==="削除"\|\|\(techoStyle\(\) && \["今日の一手にする","明日の一手にする","明日に延期","この回は休み","別の日へ"\]\.indexOf\(label\)>=0\)\) b\.setAttribute\("data-sfx","own"\)/, '完了・削除（と、手帳風のときの一手・延期・休み・別の日へ）のボタンに印が付く');
  assert.match(src, /dlgSave\.setAttribute\("data-sfx","own"\)/, '新しく登録する保存ボタンに印が付く');
});

// ---- 手帳風の完了：動きを減らす設定でも印を出す（D19） ----
function completeWorld({ reduced }) {
  const events = [], timers = [];
  const ctx = loadAppFunctions(['complete', 'techoStyle', 'motionOn'], {
    db: { items: [{ id: 'a' }], settings: { motion: 'techo' } },
    window: { matchMedia: () => ({ matches: reduced }) },
    applyCompletion: () => ({ log: { exp: 5, kind: 'manual' }, repeating: false }),
    grantAllClearBonus: () => null, totalExp: () => 0, toLocalISO: () => 'k', parseItemDate: () => new Date(),
    rewardOf: () => ({ gain: 5 }), save() {}, scheduleAutoSync() {}, bumpManualCount: () => 1,
    techoCompleteSfx: (n, delay) => events.push(['sfx', 'seal', delay]), playSfx: (kind) => events.push(['sfx', kind]),
    render: () => events.push('render'), toast: () => events.push('toast'), playKaisai() {},
    stampCard: () => events.push('stamp'), foldCard: (c, fn) => { events.push('fold'); timers.push(fn); },
    setTimeout: (fn, ms) => { timers.push(fn); events.push(`timer${ms}`); },
  });
  const card = { querySelectorAll: () => [{ disabled: false }] };
  return { ctx, events, timers, card };
}

test('手帳風・動きを減らす設定で完了：印を先に出し、畳まずに、あとから一覧を描き直す（音の遅れは 0）', () => {
  const w = completeWorld({ reduced: true });
  w.ctx.complete({ id: 'a' }, w.card);
  assert.deepEqual(w.events, [['sfx', 'seal', 0], 'stamp', 'timer400'], '印が先で、描き直しはまだ。手帳風の完了の音は「ぺたっ」（その日の1回目）');
  assert.ok(!w.events.includes('fold'), '畳まない');
  w.timers.forEach((f) => f());
  assert.deepEqual(w.events.slice(-2), ['render', 'toast'], '印を見せたあとに描き直す');
});

test('手帳風・動きありで完了：今までどおり印を押してから畳む（音は印の着地に 0.04 秒合わせる）', () => {
  const w = completeWorld({ reduced: false });
  w.ctx.complete({ id: 'a' }, w.card);
  assert.deepEqual(w.events, [['sfx', 'seal', .04], 'stamp', 'fold']);
});

test('手帳風の音：ぺたっ（完了）・とんとん…どん（皆済）・こつ（ボタン）は、決めた長さを超えない', () => {
  const lengthOf = (kind) => {
    const { ctx, log } = sfxWorld();
    ctx.playSfx(kind);
    const ends = [
      ...log.starts.filter(([n]) => n.type === 'source').map(([, when, , dur]) => when + dur),
      ...log.stops.filter(([n]) => n.type === 'osc').map(([, t]) => t),
    ];
    assert.ok(ends.length > 0, `${kind} が鳴る`);
    return Math.max(...ends) - .02; // 鳴らし始めの 0.02 秒を除く
  };
  assert.ok(lengthOf('seal') <= .16, `ぺたっ は約0.15秒以内（${lengthOf('seal')}）`);
  assert.ok(lengthOf('kaisai') <= .6, `皆済は約0.55秒以内（${lengthOf('kaisai')}）`);
  assert.ok(lengthOf('knock') <= .05, `こつ は40ms前後（${lengthOf('knock')}）`);
});

test('手帳風の音も、マスター→コンプレッサー経由で、出力へ直接つながない。皆済の「どん」には 320・480・640Hz の倍音が入る', () => {
  const { ctx, log } = sfxWorld();
  ['seal', 'kaisai', 'knock'].forEach((k) => ctx.playSfx(k));
  assert.equal(log.connects.filter(([, to]) => to && to.type === 'destination').length, 1, '出力につながるのはコンプレッサーだけ');
  const partials = Array.from(ctx.DON_PARAMS.partials, (p) => p[0]);
  assert.ok(partials.every((f) => f >= 200 && f <= 800), '倍音は 200〜800Hz');
  assert.deepEqual(partials, [320, 480, 640]);
});

test('皆済のボーナスは1日1回だけ：完了→戻す→もう一度完了しても、2回目は皆済にならない（皆済の音は2回鳴らない）', () => {
  const db = { completions: [] };
  const { grantAllClearBonus } = loadAppFunctions(['grantAllClearBonus'], {
    db, todayItems: () => ({ due: [], routines: [] }), toLocalISO: () => 'd', ALL_CLEAR_BONUS: 20, trimCompletions() {}, save() {},
  });
  assert.ok(grantAllClearBonus(), '1回目はボーナスが付く');
  assert.equal(grantAllClearBonus(), null, '同じ日の2回目は付かない');
});

test('手帳風の完了：皆済の日（印が出るカードがあるとき）は「ぺたっ」を鳴らさず、皆済の音だけ。ゲーム風は今の「done」のまま', () => {
  const run = (motion, allClear, card) => {
    const events = [];
    const ctx = loadAppFunctions(['complete', 'techoStyle', 'motionOn'], {
      db: { items: [{ id: 'a' }], settings: { motion } }, window: { matchMedia: () => ({ matches: false }) },
      applyCompletion: () => ({ log: { exp: 5, kind: 'manual' }, repeating: false }),
      grantAllClearBonus: () => (allClear ? { exp: 20 } : null), totalExp: () => 0, toLocalISO: () => 'k', parseItemDate: () => new Date(),
      rewardOf: (l) => ({ gain: l.exp }), save() {}, scheduleAutoSync() {},
      bumpManualCount: () => 1, techoCompleteSfx: () => events.push('seal'), playSfx: (kind) => events.push(kind), render() {}, toast() {}, playKaisai() {}, stampCard() {}, foldCard() {}, playQuestClear() {}, playAllClear() {},
      setTimeout() {},
    });
    ctx.complete({ id: 'a' }, card ? { querySelectorAll: () => [] } : null);
    return events;
  };
  assert.deepEqual(run('techo', false, true), ['seal']);
  assert.deepEqual(run('on', false, true), ['done'], 'ゲーム風は今のまま');
  // 皆済：rewardOf が allClear を返す形にして、皆済の日は seal を鳴らさない
  const withAllClear = (card) => {
    const events = [];
    const ctx = loadAppFunctions(['complete', 'techoStyle', 'motionOn'], {
      db: { items: [{ id: 'a' }], settings: { motion: 'techo' } }, window: { matchMedia: () => ({ matches: false }) },
      applyCompletion: () => ({ log: { exp: 5, kind: 'manual' }, repeating: false }),
      grantAllClearBonus: () => ({ exp: 20 }), totalExp: () => 0, toLocalISO: () => 'k', parseItemDate: () => new Date(),
      rewardOf: () => ({ gain: 25 }), save() {}, scheduleAutoSync() {},
      bumpManualCount: () => 1, techoCompleteSfx: () => events.push('seal'), playSfx: (kind) => events.push(kind), render() {}, toast() {}, playKaisai() { events.push('kaisai-pop'); }, stampCard() {}, foldCard(c, fn) { fn(); },
      setTimeout() {},
    });
    ctx.complete({ id: 'a' }, card ? { querySelectorAll: () => [] } : null);
    return events;
  };
  assert.deepEqual(withAllClear(true), ['kaisai-pop'], 'カードがあるとき：皆済の印（と音）だけ。ぺたっ は鳴らさない');
  assert.deepEqual(withAllClear(false), ['seal'], 'カードが無い（リンクからの完了）：皆済の印が出ないので、ぺたっ');
});

test('手帳風の細かい音：鉛筆「カリカリ」・レ点「シュッ」・「ぴたっ」は、決めた長さを超えない。出力へ直接つながない', () => {
  const lengthOf = (kind) => {
    const { ctx, log } = sfxWorld();
    ctx.playSfx(kind);
    const ends = [
      ...log.starts.filter(([n]) => n.type === 'source').map(([, when, , dur]) => when + dur),
      ...log.stops.filter(([n]) => n.type === 'osc').map(([, t]) => t),
    ];
    assert.ok(ends.length > 0, `${kind} が鳴る`);
    return Math.max(...ends) - .02;
  };
  for (let i = 0; i < 30; i++) assert.ok(lengthOf('pencil') <= .45, `カリカリは約0.3秒（乱数で最大でも0.45秒以内）: ${lengthOf('pencil')}`);
  assert.ok(lengthOf('tick') <= .08, `シュッは60ms前後（${lengthOf('tick')}）`);
  assert.ok(lengthOf('pita') <= .05, `ぴたっは25ms前後（${lengthOf('pita')}）`);
  const { ctx, log } = sfxWorld();
  ['pencil', 'tick', 'pita'].forEach((k) => ctx.playSfx(k));
  assert.equal(log.connects.filter(([, to]) => to && to.type === 'destination').length, 1, '出力につながるのはコンプレッサーだけ');
});

test('カリカリの粒は4〜6個（数は乱数）で、粒ごとに中心の高さは 3〜5.5kHz', () => {
  const counts = new Set();
  for (let i = 0; i < 80; i++) {
    const { ctx, log } = sfxWorld();
    ctx.playSfx('pencil');
    const grains = log.starts.filter(([n]) => n.type === 'source').length;
    counts.add(grains);
    assert.ok(grains >= 4 && grains <= 6, `粒は4〜6個（${grains}）`);
  }
  assert.ok(counts.size > 1, '粒の数は毎回同じではない');
});

// ---- 手帳風の音の追加分（D18）：完了の回数・朱肉・夜・削除・皆済の件数連動 ----
test('sealLevel: その日の完了の回数ごとに、鳴らす音と音量が決まる（既定は "first"：初回だけ「ぺたっ」、以降は無音）', () => {
  const { ctx } = sfxWorld();
  const lv = (n, m) => JSON.parse(JSON.stringify(ctx.sealLevel(n, m)));
  assert.deepEqual([1, 2, 3, 10].map((n) => lv(n, 'first').kind), ['seal', null, null, null]);
  assert.deepEqual([1, 5].map((n) => lv(n, 'kaisai-only').kind), [null, null]);
  assert.deepEqual([1, 3, 4, 9].map((n) => lv(n, 'fade').vol), [1, 1, .5, .5]);
  assert.deepEqual([1, 2].map((n) => lv(n, 'knock').kind), ['seal', 'knock']);
  assert.deepEqual([1, 3, 4].map((n) => lv(n, 'three').kind), ['seal', 'seal', null]);
});

test('nightHour: 22時〜7時が夜。境目は 21→昼、22→夜、6→夜、7→昼', () => {
  const { ctx } = sfxWorld();
  assert.deepEqual([0, 6, 7, 12, 21, 22, 23].map(ctx.nightHour), [true, true, false, false, false, true, true]);
});

test('夜（22時〜7時）の手帳風：脇役の音は鳴らさず、皆済は半分の音量で鳴る。確認音（always）は鳴る。ゲーム風は夜でも変わらない', () => {
  const night = sfxWorld('on', { hour: 23, nightQuiet: true });
  ['seal', 'knock', 'pencil', 'tick', 'pita', 'turn', 'ton', 'crumple', 'unfold'].forEach((k) => night.ctx.playSfx(k));
  assert.equal(night.log.ctxCount, 0, '脇役は、AudioContext も作らず鳴らさない');
  night.ctx.playSfx('seal', { always: true });
  assert.ok(night.log.starts.length > 0, '確認音は夜でも鳴る');
  const k = sfxWorld('on', { hour: 23, nightQuiet: true }); k.ctx.playSfx('kaisai', { count: 1 });
  const busK = k.log.connects.find(([from, to]) => from.type === 'gain' && from.gain.value !== .6 && to.gain && to.gain.value === .6);
  assert.ok(busK && busK[0].gain.value <= .5 * 1.15 + 1e-9, `皆済は半分の音量（${busK && busK[0].gain.value}）`);
  const day = sfxWorld('on', { hour: 12, nightQuiet: true }); day.ctx.playSfx('kaisai', { count: 1 });
  const busD = day.log.connects.find(([from, to]) => from.type === 'gain' && from.gain.value !== .6 && to.gain && to.gain.value === .6);
  assert.ok(busD[0].gain.value > .5 * 1.15, '昼は半分にならない');
  const game = sfxWorld('on', { hour: 23, motion: 'on', nightQuiet: true }); game.ctx.playSfx('tap');
  assert.ok(game.log.starts.length > 0, 'ゲーム風は夜でも鳴る');
});

test('皆済「ぺたぺた…どん」：件数ぶん（上限3）の「ぺたっ」のあとに「どん」。0.8秒以内', () => {
  const lengthOf = (count) => {
    const { ctx, log } = sfxWorld();
    ctx.playSfx('kaisai', { count });
    const ends = [...log.starts.filter(([n]) => n.type === 'source').map(([, w, , d]) => w + d), ...log.stops.filter(([n]) => n.type === 'osc').map(([, t]) => t)];
    return Math.max(...ends) - .02;
  };
  [1, 2, 3, 9].forEach((c) => assert.ok(lengthOf(c) <= .8, `件数${c}でも0.8秒以内（${lengthOf(c)}）`));
  assert.ok(lengthOf(3) > lengthOf(1), '件数が多いほど「どん」が後ろに延びる');
  const grains = (c) => { const w = sfxWorld(); w.ctx.playSfx('kaisai', { count: c }); return w.log.starts.filter(([n]) => n.type === 'source').length; };
  assert.ok(grains(3) > grains(1), '件数ぶん「ぺたっ」の粒が増える');
  assert.equal(grains(9), grains(3), '上限は3');
});

test('朱肉「とんとん」は2回（90ms 間隔）。削除「くしゃっ」は12〜16粒・0.15秒以内で、粒の間に粒の2倍以上の無音。戻す「かさっ」は6粒', () => {
  const t = sfxWorld(); t.ctx.playSfx('ton');
  const tons = t.log.starts.filter(([n]) => n.type === 'source');
  assert.equal(tons.length, 2);
  assert.ok(Math.abs((tons[1][1] - tons[0][1]) - .09) < 1e-9, '90ms 間隔');
  for (let i = 0; i < 40; i++) {
    const c = sfxWorld(); c.ctx.playSfx('crumple');
    const starts = c.log.starts.filter(([n]) => n.type === 'source').map(([, w]) => w).sort((a, b) => a - b);
    assert.ok(starts.length >= 12 && starts.length <= 16, `くしゃっ：${starts.length}粒`);
    assert.ok(starts[starts.length - 1] - starts[0] <= .15 + .003, '0.15秒以内');
    for (let j = 1; j < starts.length; j++) assert.ok(starts[j] - starts[j - 1] >= .006 - 1e-9, `粒の間は 6ms 以上（${starts[j] - starts[j - 1]}）`);
  }
  const u = sfxWorld(); u.ctx.playSfx('unfold');
  assert.equal(u.log.starts.filter(([n]) => n.type === 'source').length, 6);
});

test('完了の回数：その日の手動の完了を端末内で数え、日付が変わると0に戻る。5の倍数のとき朱肉が先に鳴り、続けて「ぺたっ」（初回以外は無音）', () => {
  const mem = new Map();
  const store = { get: (k) => (mem.has(k) ? mem.get(k) : null), set: (k, v) => mem.set(k, String(v)) };
  const a = sfxWorld('on', { store });
  assert.deepEqual([1, 2, 3].map(() => a.ctx.bumpManualCount()), [1, 2, 3]);
  mem.set('sfx-day', JSON.stringify({ date: '2025-12-31', manual: 7 })); // 昨日の記録
  assert.equal(a.ctx.bumpManualCount(), 1, '日付が変わったので 1 から');
  const five = sfxWorld(); five.ctx.techoCompleteSfx(5, 0);
  assert.equal(five.log.starts.filter(([n]) => n.type === 'source').length, 2, '5回目：初回ではないので「ぺたっ」は無音、朱肉の2回だけ');
  const first = sfxWorld(); first.ctx.techoCompleteSfx(1, 0);
  assert.ok(first.log.starts.length > 0, '初回は「ぺたっ」');
  const second = sfxWorld(); second.ctx.techoCompleteSfx(2, 0);
  assert.equal(second.log.starts.length, 0, '2回目は無音');
});

test('夜の静音は既定でオフ：夜（23時）でも、手帳風の音は昼と同じに鳴る', () => {
  const src = appSourceAll();
  assert.match(src, /\nvar NIGHT_QUIET=false;/, '既定はオフ');
  const w = sfxWorld('on', { hour: 23 });
  ['seal', 'knock', 'pencil', 'tick', 'pita', 'turn', 'ton', 'crumple', 'unfold'].forEach((k) => w.ctx.playSfx(k));
  assert.ok(w.log.ctxCount > 0 && w.log.starts.length > 0, '夜でも鳴る');
});

test('shiftDateKey: 日付を前日・翌日へずらす（月と年の境目）', () => {
  const { app } = load();
  assert.equal(app.shiftDateKey('2026-02-12', 1), '2026-02-13');
  assert.equal(app.shiftDateKey('2026-02-12', -1), '2026-02-11');
  assert.equal(app.shiftDateKey('2026-01-31', 1), '2026-02-01', '月をまたぐ');
  assert.equal(app.shiftDateKey('2026-03-01', -1), '2026-02-28', '前月へ戻る');
  assert.equal(app.shiftDateKey('2026-12-31', 1), '2027-01-01', '年をまたぐ');
});

test('shiftToDay: 日を移しても時刻を保ち、開始〜締切の間隔も保つ（開始なし・期間つき・終日）', () => {
  const { app } = load();
  const single = app.shiftToDay({ due: iso(2026, 2, 10, 14, 30) }, '2026-02-12');
  assert.equal(single.due, iso(2026, 2, 12, 14, 30));
  assert.equal(single.start, undefined, '開始が無いときは start を作らない');
  const timed = app.shiftToDay({ due: iso(2026, 2, 10, 14, 30), start: iso(2026, 2, 10, 13, 0) }, '2026-02-12');
  assert.equal(timed.due, iso(2026, 2, 12, 14, 30));
  assert.equal(timed.start, iso(2026, 2, 12, 13, 0), '同じ日の時間帯は、そのまま日だけ移る');
  const span = app.shiftToDay({ due: iso(2026, 2, 10, 14, 30), start: iso(2026, 2, 8, 10, 0) }, '2026-02-20');
  assert.equal(span.due, iso(2026, 2, 20, 14, 30));
  assert.equal(span.start, iso(2026, 2, 18, 10, 0), '期間の長さ（2日と4時間半）を保つ');
  const allDay = app.shiftToDay({ due: iso(2026, 2, 10, 23, 59), allDay: true }, '2026-03-01');
  assert.equal(allDay.due, iso(2026, 3, 1, 23, 59), '終日は締切の 23:59 のまま');
});

/** moveToDay を、偽の保存・描き直し・音・トーストを渡した vm で読み込む。呼び出しは calls に残す */
function loadMove(items, { techo = false } = {}) {
  const db = { items, trash: [], completions: [], categories: ['仕事', 'その他'] };
  const calls = { save: 0, render: 0, sync: 0, sfx: [], toasts: [] };
  const app = loadAppFunctions(['moveToDay', 'fmtDay'], {
    Date: fixedDate(parseNow('2026-02-01 09:00')), db,
    save() { calls.save++; }, render() { calls.render++; }, scheduleAutoSync() { calls.sync++; },
    playSfx(kind) { calls.sfx.push(kind); }, techoStyle() { return techo; },
    toast(msg, label, fn) { calls.toasts.push({ msg, label, fn }); },
  }, ['DOW']);
  return { app, db, calls };
}

test('moveToDay: 単発の予定を別の日へ移す。時刻と間隔を保ち、今日の一手は外し、版を進める。元に戻すと元の値へ戻る', () => {
  const it = { id: 'a', title: '会議', due: iso(2026, 2, 10, 14, 30), start: iso(2026, 2, 10, 13, 0), pick: '2026-02-01', seq: 3 };
  const { app, db, calls } = loadMove([it], { techo: true });
  app.moveToDay('a', '2026-02-12');
  const cur = db.items[0];
  assert.equal(cur.due, iso(2026, 2, 12, 14, 30));
  assert.equal(cur.start, iso(2026, 2, 12, 13, 0));
  assert.equal(cur.pick, undefined, '今日の一手は外す');
  assert.equal(cur.seq, 4, '版を進める');
  assert.equal(calls.save, 1);
  assert.equal(calls.render, 1);
  assert.equal(calls.sync, 1);
  assert.deepEqual(calls.sfx, ['pita'], '手帳風なら「ぴたっ」');
  assert.equal(calls.toasts[0].msg, '2/12（木）へ移しました');
  assert.equal(calls.toasts[0].label, '元に戻す');
  calls.toasts[0].fn();
  assert.equal(cur.due, iso(2026, 2, 10, 14, 30));
  assert.equal(cur.start, iso(2026, 2, 10, 13, 0));
  assert.equal(cur.pick, '2026-02-01', '元に戻すと今日の一手も戻る');
  assert.equal(cur.seq, 5);
});

test('moveToDay: 開始の無い予定は start を作らず、元に戻すと締切だけが戻る。手帳風でなければ音は鳴らさない', () => {
  const it = { id: 'b', title: '提出', due: iso(2026, 2, 10, 9, 0) };
  const { app, db, calls } = loadMove([it]);
  app.moveToDay('b', '2026-02-11');
  assert.equal(db.items[0].due, iso(2026, 2, 11, 9, 0));
  assert.equal('start' in db.items[0], false);
  assert.deepEqual(calls.sfx, []);
  calls.toasts[0].fn();
  assert.equal(db.items[0].due, iso(2026, 2, 10, 9, 0));
  assert.equal('start' in db.items[0], false);
});

test('moveToDay: 定期予定とその回は移さずトーストで知らせる。完了済みも移さない。同じ日・不正な日付・無い id は何もしない', () => {
  const rep = { id: 'r', title: '朝礼', due: iso(2026, 2, 10, 9, 0), rep: 'weekly', repCount: 0 };
  const done = { id: 'd', title: '済んだ', due: iso(2026, 2, 10, 9, 0), done: true };
  const single = { id: 's', title: '単発', due: iso(2026, 2, 10, 9, 0) };
  const { app, db, calls } = loadMove([rep, done, single]);
  app.moveToDay('r', '2026-02-12');
  assert.equal(rep.due, iso(2026, 2, 10, 9, 0), '定期予定は変えない');
  assert.equal(rep.seq, undefined);
  assert.equal(calls.toasts[0].msg, '定期予定の回は「この回だけ別の日へ」から移せます');
  app.moveToDay('r', '2026-02-12');
  app.moveToDay('d', '2026-02-12');
  assert.equal(done.due, iso(2026, 2, 10, 9, 0), '完了済みは変えない');
  assert.equal(calls.toasts[calls.toasts.length - 1].msg, '完了した予定は移せません');
  const saves = calls.save;
  app.moveToDay('s', '2026-02-10');
  app.moveToDay('s', 'not-a-date');
  app.moveToDay('s', '');
  assert.equal(calls.save, saves, '同じ日・不正な日付では保存しない');
  assert.equal(single.due, iso(2026, 2, 10, 9, 0));
  const renders = calls.render;
  app.moveToDay('nope', '2026-02-12');
  assert.equal(calls.render, renders + 1, '無い予定は描き直すだけ');
  assert.equal(db.items.length, 3);
});

/** 「この回だけ別の日へ」（取りやめ・保存・削除・取り消し・ゴミ箱から戻す）を、偽の保存・描き直し・トーストを渡した vm で読み込む */
function loadOcc(items, trash = []) {
  const db = { items, trash, completions: [], categories: ['仕事', 'その他'], dcDropped: [], wcExcluded: [] };
  const calls = { save: 0, render: 0, sync: 0, sfx: [], toasts: [] };
  const WC = { wcExcludeForDelete: (ex) => ({ excluded: ex, addedDue: undefined, prev: undefined }), wcRestoreAfterDelete: (ex) => ex };
  const app = loadAppFunctions(['skipOccurrenceQuiet', 'unskipOccurrenceQuiet', 'skipOccurrence', 'unskipOccurrence', 'keyMD', 'moveOccurrenceInto',
    'unskipMovedFrom', 'occurrenceShownAgain', 'rewindToOccurrence', 'deleteItem', 'moveToTrash', 'undoDelete', 'undoDcDropWithTrash', 'restoreFromTrash',
    'applyCompletion', 'logCompletion', 'applyCompletionCore', 'trimCompletions'], {
    Date: fixedDate(parseNow('2026-02-01 09:00')), db, WC,
    save() { calls.save++; }, render() { calls.render++; }, scheduleAutoSync() { calls.sync++; },
    playSfx(kind) { calls.sfx.push(kind); }, techoStyle() { return false; }, notePickDone() {}, unnotePickDone() {},
    toast(msg, label, fn) { calls.toasts.push({ msg, label, fn }); },
  }, ['lastDeleted', 'COMPLETION_LIMIT']);
  return { app, db, calls };
}

test('この回だけ別の日へ（取りやめ）: 取りやめた回は skip に入り、次の回なら締切を進める。音・トースト・保存は出さない（呼び手が行う）。戻すと skip から外れる', () => {
  const w = { id: 'w', title: '朝礼', rep: 'weekly', due: iso(2026, 2, 10, 9, 0), seq: 1 };
  const { app, calls } = loadOcc([w]);
  assert.equal(app.skipOccurrenceQuiet('w', '2026-02-10'), false, '最終回ではない');
  assert.deepEqual([...w.skip], ['2026-02-10']);
  assert.equal(w.due, iso(2026, 2, 17, 9, 0), '次の回を取りやめたので、締切を次の回へ進める');
  assert.equal(w.seq, 3, 'skip の追加と advanceRepeating で版が2つ進む（skipOccurrence と同じ）');
  assert.equal(calls.save + calls.render + calls.sync + calls.sfx.length + calls.toasts.length, 0);
  app.unskipOccurrenceQuiet('w', '2026-02-10');
  assert.deepEqual([...w.skip], []);
  const last = { id: 'f', title: '最後', rep: 'weekly', repCount: 1, due: iso(2026, 2, 10, 9, 0) };
  const loaded = loadOcc([last]);
  assert.equal(loaded.app.skipOccurrenceQuiet('f', '2026-02-10'), true, '最終回だったら true');
  assert.equal(last.done, true);
});

test('この回だけ別の日へ（保存）: 新しい予定に元の id と回の日付を付け、元の回を休みにする。元が繰り返しでなければ、何も付けない', () => {
  const w = { id: 'w', title: '朝礼', rep: 'weekly', due: iso(2026, 2, 10, 9, 0) };
  const single = { id: 's', title: '単発', due: iso(2026, 2, 10, 9, 0) };
  const { app, db } = loadOcc([w, single]);
  const moved = { id: 'n1', title: '朝礼（ずらし）', due: iso(2026, 2, 12, 9, 0) };
  app.moveOccurrenceInto(moved, { id: 'w', key: '2026-02-10' });
  assert.equal(moved.fromRep, 'w');
  assert.equal(moved.fromRepKey, '2026-02-10');
  assert.deepEqual([...w.skip], ['2026-02-10']);
  assert.equal(w.due, iso(2026, 2, 17, 9, 0), '次の回だったので、元は次の回へ進む');
  const other = { id: 'n2', title: '別', due: iso(2026, 2, 12, 9, 0) };
  app.moveOccurrenceInto(other, { id: 's', key: '2026-02-10' });
  app.moveOccurrenceInto(other, { id: 'nope', key: '2026-02-10' });
  app.moveOccurrenceInto(other, null);
  assert.equal('fromRep' in other, false, '繰り返しでない・無い予定・mv が無いときは何も付けない');
  assert.equal(single.skip, undefined);
  assert.equal(db.items.length, 2);
});

test('この回だけ別の日へ（削除と取り消し）: 移した予定を消すと元の回の休みを戻し、トーストで知らせる。取り消しでまた休みにする', () => {
  const w = { id: 'w', title: '朝礼', rep: 'weekly', due: iso(2026, 2, 10, 9, 0), skip: ['2026-02-17'], seq: 1 };
  const moved = { id: 'n1', title: '朝礼（ずらし）', due: iso(2026, 2, 12, 9, 0), fromRep: 'w', fromRepKey: '2026-02-17' };
  const { app, db, calls } = loadOcc([w, moved]);
  app.deleteItem(moved);
  assert.deepEqual([...(w.skip||[])], [], '元の回（2/17）の休みを戻す');
  assert.equal(db.items.some((x) => x.id === 'n1'), false);
  // 締切は 2/10 のままでも、2/17 の回は展開で出るようになる（休みが唯一の抑制だった）ので、トーストに回を添える
  assert.equal(calls.toasts[0].msg, '「朝礼（ずらし）」を削除しました（2/17 の回を戻しました）');
  calls.toasts[0].fn(); // 「元に戻す」
  assert.deepEqual([...(w.skip||[])], ['2026-02-17'], '取り消しで、また休みにする');
  assert.equal(db.items.some((x) => x.id === 'n1'), true);
  assert.equal(calls.toasts[1].msg, '「朝礼（ずらし）」を元に戻しました（2/17 の回は休みに戻しました）');
});

test('この回だけ別の日へ（カード）: 操作は繰り返しの本体と表示用の複製の両方に出し、「から移した回」の印は fromRep があるときだけ付ける', () => {
  const src = appSourceAll();
  assert.equal(src.split('add("この回だけ別の日へ"').length - 1, 2, '本体と複製の2か所');
  assert.match(src, /\(it\.fromRep\?'<span class="cat fromrep"><i aria-hidden="true">↻<\/i>から移した回<\/span>':''\)/);
});

test('この回だけ別の日へ（登録画面）: 繰り返しの欄は選べなくし、自動完了は元の回から写す。重なりの判定は元の回を相手にしない。保存のトーストは休みにした回を言う', () => {
  const src = appSourceAll();
  assert.match(src, /document\.getElementById\("fRep"\)\.disabled=true;/, '移すときは繰り返しの欄を選べなくする');
  assert.match(src, /document\.getElementById\("fRep"\)\.disabled=false;/, '開き直したら元に戻す');
  assert.match(src, /document\.getElementById\("fAutoComplete"\)\.checked=!!src\.autoComplete;/);
  assert.match(src, /findOverlaps\(range, dv, editingId \|\| \(occMove && occMove\.id\)\)/);
  assert.match(src, /var mv=moveOccurrenceInto\(it, occMove\);/);
  assert.match(src, /の回は休みにしました"\+\(mv\.ended\?"。これが最終回だったので、元の繰り返しは完了になりました":""\)/);
  assert.match(src, /if\(motionOn\(\) && !techoStyle\(\) && !mv\) playQuestAccept\(it\);/, '休みにしたときは、クエストの帯の代わりにトーストで知らせる');
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  assert.match(html, /<p id="moveOccNote" class="note note-tight" hidden><\/p>/, '案内は警告色（dlg-note）にしない');
});

test('この回だけ別の日へ（巻き戻しの一覧）: 戻すかどうかは rewindToOccurrence が決め、戻したら締切と残り回数を変える', () => {
  const w = { id: 'w', title: '朝礼', rep: 'weekly', due: iso(2026, 2, 17, 9, 0), skip: [] };
  const { app } = loadOcc([w]);
  assert.equal(app.rewindToOccurrence(w, '2026-02-10'), false, '休みに入っていない回は戻さない');
  w.skip = ['2026-02-10'];
  assert.equal(app.rewindToOccurrence(w, '2026-02-10'), true);
  assert.equal(w.due, iso(2026, 2, 10, 9, 0));
});

test('この回だけ別の日へ（削除の例外）: 元の回が休みでない・元の予定が無い・普通の予定のときは、何も戻さず、トーストも普通のまま', () => {
  const w = { id: 'w', title: '朝礼', rep: 'weekly', due: iso(2026, 2, 10, 9, 0), skip: [] };
  const moved = { id: 'n1', title: '移', due: iso(2026, 2, 12, 9, 0), fromRep: 'w', fromRepKey: '2026-02-17' };
  const orphan = { id: 'n2', title: '残り', due: iso(2026, 2, 12, 9, 0), fromRep: 'gone', fromRepKey: '2026-02-17' };
  const plain = { id: 'p', title: '単発', due: iso(2026, 2, 13, 9, 0) };
  const { app, calls } = loadOcc([w, moved, orphan, plain]);
  app.deleteItem(moved);
  assert.deepEqual([...w.skip], []);
  assert.equal(calls.toasts[0].msg, '「移」を削除しました');
  app.deleteItem(orphan);
  assert.equal(calls.toasts[1].msg, '「残り」を削除しました');
  app.deleteItem(plain);
  assert.equal(calls.toasts[2].msg, '「単発」を削除しました');
});

test('この回だけ別の日へ（ゴミ箱から戻す）: 削除で戻した休みを、復元でまた付ける。トーストにも回を添える。削除で戻していなければ、復元でも休みを付けない', () => {
  const w = { id: 'w', title: '朝礼', rep: 'weekly', due: iso(2026, 2, 10, 9, 0), skip: ['2026-02-17'] };
  const moved = { id: 'n1', title: '移', due: iso(2026, 2, 12, 9, 0), fromRep: 'w', fromRepKey: '2026-02-17' };
  const { app, db, calls } = loadOcc([w, moved]);
  app.deleteItem(moved);
  assert.deepEqual([...w.skip], []);
  assert.equal(db.trash[0].restoredOcc.id, 'w', 'ゴミ箱の項目に、戻した休みを残す');
  assert.equal(db.trash[0].restoredOcc.key, '2026-02-17');
  app.restoreFromTrash(db.trash[0].trashId);
  assert.deepEqual([...(w.skip||[])], ['2026-02-17'], 'ゴミ箱から戻すと、元の回をまた休みにする');
  assert.equal(calls.toasts[1].msg, '「移」を元に戻しました（2/17 の回は休みに戻しました）');
  assert.equal(app.keyMD('2026-02-05'), '2/5');

  // 削除で休みを戻していない（移した予定が完了していた）なら、復元でも休みを付けない
  const w2 = { id: 'w2', title: '朝礼', rep: 'weekly', due: iso(2026, 2, 10, 9, 0), skip: [] };
  const done = { id: 'n2', title: '済', due: iso(2026, 2, 12, 9, 0), fromRep: 'w2', fromRepKey: '2026-02-17', done: true };
  const second = loadOcc([w2, done]);
  second.app.deleteItem(done);
  assert.equal(second.db.trash[0].restoredOcc, undefined);
  second.app.restoreFromTrash(second.db.trash[0].trashId);
  assert.deepEqual(w2.skip, [], '戻していないので、復元でも休みを付けない');
  assert.equal(second.calls.toasts[1].msg, '「済」を元に戻しました');
});

test('この回だけ別の日へ（次の回を移して消す）: 元の回は次の回へ進んでいたので、消すと締切も移した回へ戻り、その回がまた見える', () => {
  const w = { id: 'w', title: '朝礼', rep: 'weekly', due: iso(2026, 2, 10, 9, 0), seq: 1 };
  const moved = { id: 'n1', title: '朝礼（ずらし）', due: iso(2026, 2, 12, 9, 0) };
  const { app, db, calls } = loadOcc([w, moved]);
  app.moveOccurrenceInto(moved, { id: 'w', key: '2026-02-10' });
  assert.equal(w.due, iso(2026, 2, 17, 9, 0), '移したので、元は次の回へ進む');
  app.deleteItem(moved);
  assert.deepEqual([...(w.skip||[])], [], '休みを戻す');
  assert.equal(w.due, iso(2026, 2, 10, 9, 0), '締切も 2/10 へ戻る（戻さないと 2/10 の回が一覧に出ない）');
  assert.equal(calls.toasts[0].msg, '「朝礼（ずらし）」を削除しました（2/10 の回を戻しました）');
  calls.toasts[0].fn(); // 「元に戻す」で、また休みにする
  assert.deepEqual([...(w.skip||[])], ['2026-02-10']);
  assert.equal(w.due, iso(2026, 2, 17, 9, 0), '取り消しでは、また次の回へ進む');
  assert.equal(db.items.some((x) => x.id === 'n1'), true);
});

test('この回だけ別の日へ（最終回を移した後の手の完了）: 最終回を移して完了になった元の予定を未完了に戻し、手で完了にしてから移した予定を消しても、元の予定は完了のまま', () => {
  const w = { id: 'w', title: '朝礼', rep: 'weekly', repCount: 1, due: iso(2026, 2, 10, 9, 0), seq: 1 };
  const moved = { id: 'n1', title: '朝礼（ずらし）', due: iso(2026, 2, 12, 9, 0) };
  const { app, db, calls } = loadOcc([w, moved]);
  app.moveOccurrenceInto(moved, { id: 'w', key: '2026-02-10' });
  assert.equal(w.done, true, '最終回を移したので、元は休みで完了になる');
  assert.equal(w.doneLog, undefined, '休みで完了になった回には、完了の記録の対応は付かない');
  // 未完了に戻す（完了を外す。skip の 2/10 はそのまま）→ 手で完了にする
  w.done = false;
  delete w.doneAt;
  app.applyCompletion(w, 'manual');
  assert.equal(w.done, true);
  assert.notEqual(w.doneLog, undefined, '手で完了にした最終回には、記録の対応が付く');
  // 移した予定を消しても、手で完了にした元の予定は未完了に戻らない
  app.deleteItem(moved);
  assert.equal(w.done, true, '元の予定は完了のまま');
  assert.equal(calls.toasts[0].msg, '「朝礼（ずらし）」を削除しました', '回を戻したとは言わない');
  assert.equal(db.completions.some((c) => c.id === w.doneLog), true, '完了の記録も残る');
});

test('この回だけ別の日へ（巻き戻しの条件）: 次の回を取りやめて戻すとき、途中が完了で進んでいたり、今日より前だったり、完了済みだったりすれば、締切は戻さない', () => {
  // 完了で進んだ（途中の 2/17 が休みでない）→ 戻さない
  const a = { id: 'a', title: 'A', rep: 'weekly', due: iso(2026, 2, 10, 9, 0), skip: [] };
  const aLoaded = loadOcc([a]);
  aLoaded.app.skipOccurrenceQuiet('a', '2026-02-10'); // 2/10 を休み → 2/17
  a.due = iso(2026, 2, 24, 9, 0); // 2/17 を完了して 2/24 へ進んだ、という状態
  aLoaded.app.unskipOccurrenceQuiet('a', '2026-02-10');
  assert.deepEqual([...(a.skip||[])], []);
  assert.equal(a.due, iso(2026, 2, 24, 9, 0), '途中の 2/17 は休みでないので、締切は動かさない');

  // 今日より前の回 → 戻さない（古い休みを戻して急に超過にしない）
  const b = { id: 'b', title: 'B', rep: 'weekly', due: iso(2026, 1, 27, 9, 0), skip: [] };
  const bLoaded = loadOcc([b]);
  bLoaded.app.skipOccurrenceQuiet('b', '2026-01-27'); // 今日は 2/1 なので、1/27 は過去
  bLoaded.app.unskipOccurrenceQuiet('b', '2026-01-27');
  assert.equal(b.due, iso(2026, 2, 3, 9, 0), '過去の回は戻さない');

  // 完了済み → 戻さない
  const c = { id: 'c', title: 'C', rep: 'weekly', due: iso(2026, 2, 10, 9, 0), skip: [] };
  const cLoaded = loadOcc([c]);
  cLoaded.app.skipOccurrenceQuiet('c', '2026-02-10');
  c.done = true;
  cLoaded.app.unskipOccurrenceQuiet('c', '2026-02-10');
  assert.equal(c.due, iso(2026, 2, 17, 9, 0), '完了済みの予定は戻さない');
});

test('この回だけ別の日へ（残り回数）: 回数指定の予定は、戻した回数ぶん残り回数も増える。戻さないときは増えない', () => {
  const w = { id: 'w', title: '朝礼', rep: 'weekly', repCount: 3, due: iso(2026, 2, 10, 9, 0), skip: [] };
  const { app } = loadOcc([w]);
  app.skipOccurrenceQuiet('w', '2026-02-10');
  assert.equal(w.repCount, 2);
  assert.equal(w.due, iso(2026, 2, 17, 9, 0));
  app.unskipOccurrenceQuiet('w', '2026-02-10');
  assert.equal(w.repCount, 3, '戻した1回ぶん増える');
  assert.equal(w.due, iso(2026, 2, 10, 9, 0));
});

test('この回だけ別の日へ（時刻と期間）: 戻すときは、期間つきの開始日も締切と同じだけ戻す', () => {
  // 2/10 の回（期間 2/8 9:00 〜 2/10 18:00）を休みにしたので、締切は 2/17 の回へ進んでいる
  const w = { id: 'w', title: '出張', rep: 'weekly', due: iso(2026, 2, 17, 18, 0), start: iso(2026, 2, 15, 9, 0), skip: ['2026-02-10'] };
  const { app } = loadOcc([w]);
  app.unskipOccurrenceQuiet('w', '2026-02-10');
  assert.equal(w.due, iso(2026, 2, 10, 18, 0), '締切は 2/10 の 18:00');
  assert.equal(w.start, iso(2026, 2, 8, 9, 0), '開始日も同じ 2 日だけ前へ（期間の長さは変えない）');
});

test('この回だけ別の日へ（回が「なし」になった元の予定）: 削除で戻した回を、元の予定を繰り返しなしに変えたあとでゴミ箱から戻しても止まらず、締切は変えない', () => {
  // 削除のときは回が休みだった（締切と同じ日）→ 繰り返しなしに変えた → 復元で休みを付け直そうとする
  const w = { id: 'w', title: '朝礼', rep: 'none', due: iso(2026, 2, 17, 9, 0), skip: [] };
  const moved = { id: 'n1', title: '移', due: iso(2026, 2, 12, 9, 0), fromRep: 'w', fromRepKey: '2026-02-17' };
  const { app, db } = loadOcc([w], [{ trashId: 't1', item: moved, deletedAt: '2026-02-01T00:00:00.000Z', restoredOcc: { id: 'w', key: '2026-02-17' } }]);
  app.restoreFromTrash('t1'); // 以前は、ここで無限ループしていた
  assert.equal(db.items.some((x) => x.id === 'n1'), true, '移した予定は戻る');
  assert.equal(w.due, iso(2026, 2, 17, 9, 0), '締切は変えない');
  assert.equal(w.skip.length, 0, '繰り返しでない予定には休みを付けない');
});

test('この回だけ別の日へ（最終回を移して消す）: 最終回を移すと元は完了になるので、消したら未完了に戻し、締切の回を見せる。今日より前の回なら完了のまま', () => {
  const w = { id: 'w', title: '朝礼', rep: 'weekly', repCount: 1, due: iso(2026, 2, 10, 9, 0) };
  const moved = { id: 'n1', title: '朝礼（ずらし）', due: iso(2026, 2, 12, 9, 0) };
  const { app, db, calls } = loadOcc([w, moved]);
  assert.equal(app.moveOccurrenceInto(moved, { id: 'w', key: '2026-02-10' }).ended, true, '最終回を移したので、元は完了');
  assert.equal(w.done, true);
  app.deleteItem(moved);
  assert.equal(w.done, false, '未完了に戻る');
  assert.equal('doneAt' in w, false, '完了の時刻も外す');
  assert.equal(w.due, iso(2026, 2, 10, 9, 0), '締切は最終回のまま');
  assert.deepEqual([...(w.skip || [])], []);
  assert.equal(calls.toasts[0].msg, '「朝礼（ずらし）」を削除しました（2/10 の回を戻しました）', '戻せたのでトーストに回を添える');
  assert.equal(db.items.some((x) => x.id === 'w'), true);

  // 今日より前の最終回（2/1 より前）は、完了のまま（古い回を急に超過にしない）
  const old = { id: 'o', title: '過去', rep: 'weekly', repCount: 1, due: iso(2026, 1, 27, 9, 0) };
  const oldMoved = { id: 'n2', title: '移2', due: iso(2026, 2, 12, 9, 0) };
  const second = loadOcc([old, oldMoved]);
  second.app.moveOccurrenceInto(oldMoved, { id: 'o', key: '2026-01-27' });
  assert.equal(old.done, true);
  second.app.deleteItem(oldMoved);
  assert.equal(old.done, true, '今日より前の回は、完了のまま');
  assert.equal(second.calls.toasts[0].msg, '「移2」を削除しました', '戻していないのでトーストに回を添えない');
});

test('この回だけ別の日へ（トーストの回の表示）: 巻き戻せなかった回（途中の回が完了で進んでいた）は、トーストに「回を戻しました」を添えない', () => {
  // 2/10 を休みにしたあと、2/17 が完了で進んで締切は 2/24 になっている → 2/10 へは戻せない
  const w = { id: 'w', title: '朝礼', rep: 'weekly', due: iso(2026, 2, 24, 9, 0), skip: ['2026-02-10'] };
  const moved = { id: 'n1', title: '移', due: iso(2026, 2, 12, 9, 0), fromRep: 'w', fromRepKey: '2026-02-10' };
  const { app, calls } = loadOcc([w, moved]);
  app.deleteItem(moved);
  assert.equal(w.due, iso(2026, 2, 24, 9, 0), '締切は動かさない');
  assert.equal(calls.toasts[0].msg, '「移」を削除しました', '回は画面に出ないので添えない');
});

test('この回だけ別の日へ（トーストの回の表示）: 戻せた回は、締切がその回に戻り、未完了になったときだけ添える', () => {
  const w = { id: 'w', title: '朝礼', rep: 'weekly', due: iso(2026, 2, 17, 9, 0), skip: ['2026-02-10'] };
  const moved = { id: 'n1', title: '移', due: iso(2026, 2, 12, 9, 0), fromRep: 'w', fromRepKey: '2026-02-10' };
  const { app, calls } = loadOcc([w, moved]);
  app.deleteItem(moved);
  assert.equal(w.due, iso(2026, 2, 10, 9, 0));
  assert.equal(calls.toasts[0].msg, '「移」を削除しました（2/10 の回を戻しました）');
});

test('今週ビューのドラッグの約束：つかむまでは 0.4 秒・動いてよいのは 8px まで。touchmove は最初から passive:false で付ける（iOS は触れた時点で受け手の有無を決める）。繰り返しの回には data-id を付けない', () => {
  const src = appSourceAll();
  assert.match(src, /var WEEK_HOLD_MS=400, WEEK_SLOP=8;/);
  assert.match(src, /addEventListener\("touchmove",\s*weekTouch,\s*\{passive:false\}\)/);
  assert.match(src, /\(isRepeating\(i\)\?"":' data-id="'\+escHtml\(i\.id\)\+'"'\)/, '繰り返しの回は data-id を付けない');
  assert.ok(src.includes('!e.altKey || (e.key!=="ArrowUp" && e.key!=="ArrowDown")'), 'キーボードは Alt+↑／Alt+↓ だけ');
});

test('月表示のドラッグは広い画面（960px 以上）だけ付ける。「別の日へ」は繰り返しの予定に出さない', () => {
  const src = appSourceAll();
  assert.match(src, /matchMedia\("\(min-width: 960px\)"\)/);
  assert.match(src, /if\(!isRepeating\(it\)\) add\("別の日へ"/);
});

test('postpone: 元に戻すは、同期で項目が差し替わっていても、ID で探して元の締切へ戻す', () => {
  const db = { items: [{ id: 'p', title: '延期する', due: iso(2026, 2, 1, 17, 0), seq: 1 }], trash: [], completions: [] };
  const calls = { save: 0, toasts: [] };
  const app = loadAppFunctions(['postpone'], {
    Date: fixedDate(parseNow('2026-02-01 18:00')), db,
    parseItemDate: (it) => new Date(it.due), fmtDue: () => '2/2 17:00', allDay: false,
    save() { calls.save++; }, render() {}, scheduleAutoSync() {}, techoStyle() { return false; }, playSfx() {},
    toast(msg, label, fn) { calls.toasts.push({ msg, label, fn }); },
  }, []);
  app.postpone(db.items[0]);
  const moved = db.items[0].due;
  assert.notEqual(moved, iso(2026, 2, 1, 17, 0), '延期された');
  db.items = [{ id: 'p', title: '延期する', due: moved, seq: 2 }]; // 同期で項目の入れ物が差し替わった
  calls.toasts[0].fn();
  assert.equal(db.items[0].due, iso(2026, 2, 1, 17, 0), '差し替え後の項目が元の締切へ戻る');
});

test('postpone: 元に戻すとき項目が同期で消えていたら、戻せなかったと知らせ、保存はしない', () => {
  const db = { items: [{ id: 'p', title: '延期する', due: iso(2026, 2, 1, 17, 0), seq: 1 }], trash: [], completions: [] };
  const calls = { save: 0, toasts: [] };
  const app = loadAppFunctions(['postpone'], {
    Date: fixedDate(parseNow('2026-02-01 18:00')), db,
    parseItemDate: (it) => new Date(it.due), fmtDue: () => '2/2 17:00', allDay: false,
    save() { calls.save++; }, render() {}, scheduleAutoSync() {}, techoStyle() { return false; }, playSfx() {},
    toast(msg, label, fn) { calls.toasts.push({ msg, label, fn }); },
  }, []);
  app.postpone(db.items[0]);
  const saves = calls.save;
  db.items = []; // 同期で項目が消えた
  calls.toasts[0].fn();
  assert.equal(calls.save, saves, '保存は増えない');
  assert.match(calls.toasts[1].msg, /元に戻せませんでした/);
});

test('linkParts: https の URL だけを取り出す。日本語の続き・文末の記号・対になっていない閉じかっこは含めない', () => {
  const { linkParts } = loadAppFunctions(['linkParts'], { URL });
  const urls = (t) => plain(linkParts(t)).filter((p) => typeof p !== 'string').map((p) => p.url);
  assert.deepEqual(urls('資料はhttps://example.com/a?b=1&c=2を見る。'), ['https://example.com/a?b=1&c=2']);
  assert.deepEqual(urls('（https://example.com/a）と(https://example.com/b)。'), ['https://example.com/a', 'https://example.com/b']);
  assert.deepEqual(urls('https://example.com/wiki/Foo_(bar), https://example.com/x.'), ['https://example.com/wiki/Foo_(bar)', 'https://example.com/x']);
  assert.deepEqual(urls('http://example.com/a javascript:alert(1) https:// data:text/html,x'), [], 'https 以外と、壊れた URL はリンクにしない');
  assert.deepEqual(urls('https://example.com/"onmouseover="x'), ['https://example.com/'], '引用符で切る');
  assert.deepEqual(urls('[https://example.com/a] https://example.com/x[1] https://example.com/b)).'), ['https://example.com/a', 'https://example.com/x[1]', 'https://example.com/b']);
  for (const t of ['前 https://example.com/a 後', 'https://', '', '普通の文']) {
    assert.equal(plain(linkParts(t)).map((p) => (typeof p === 'string' ? p : p.text)).join(''), t, '元の文字を失わない');
  }
});

test('memoLinks: 前の文字か、すぐ上の【見出し】を名前にする。同じ URL は1つ。どちらも無ければ URL を短くして出す', () => {
  const { memoLinks } = loadAppFunctions(['memoLinks'], { URL });
  const long = `https://example.com/${'x'.repeat(60)}`;
  const memo = `・要項.pdf: https://example.com/1\n・要項の写し: https://example.com/1\n次回までに読む。参考: https://example.com/3\n【WebClassリンク】\nhttps://example.com/2\n【見出し】\nふつうの行\n${long}`;
  assert.deepEqual(plain(memoLinks(memo)), [
    { url: 'https://example.com/1', label: '要項.pdf' },
    { url: 'https://example.com/3', label: '参考' },
    { url: 'https://example.com/2', label: 'WebClassリンク' },
    { url: long, label: `example.com/${'x'.repeat(27)}…` },
  ]);
  assert.deepEqual(plain(memoLinks('')), []);
  assert.equal(plain(memoLinks(`${'長い説明'.repeat(20)}: https://example.com/a`))[0].label.length, 40, '前の文が長ければ省く');
  // 入力のたびに呼ぶので、上限（4000字）まで閉じかっこが続いても重くならない（1文字ごとに数え直していたときは約90ms）
  const started = performance.now();
  memoLinks(`https://example.com/${')'.repeat(3970)}`);
  assert.ok(performance.now() - started < 40);
});

test('stripAutoMarks: Worker が書く、自動取得の区切りの行だけを除く', async () => {
  const { WC_AUTO_END, WC_AUTO_START } = await import('../../worker/src/webclass-sync.js');
  const { stripAutoMarks } = loadAppFunctions(['stripAutoMarks']);
  assert.equal(stripAutoMarks(`自分のメモ\n${WC_AUTO_START}\n【科目】架空\n${WC_AUTO_END}\n追記`), '自分のメモ\n【科目】架空\n追記');
});

test('wcNewDueOf: 知らせる締切があるときだけ Date を返す（#227）', () => {
  const { wcNewDueOf } = loadAppFunctions(['wcNewDueOf'], {});
  const base = { due: '2026-12-20T14:59:00.000Z', done: false, wcNewDue: '2026-12-18T14:59:00.000Z' };
  assert.equal(wcNewDueOf(base).toISOString(), base.wcNewDue);
  for (const other of [{ done: true }, { rep: 'weekly' }, { wcNewDue: undefined }, { wcNewDue: 'あした' }, { wcNewDue: 5 }, { wcNewDue: base.due }]) {
    assert.equal(wcNewDueOf({ ...base, ...other }), null, JSON.stringify(other));
  }
  assert.equal(wcNewDueOf(undefined), null);
});

test('buildICS / buildIcs: 毎月・毎年1日の早朝の予定は UTC で前月末日になるため、BYMONTHDAY=-1 で毎回の締切日が日本時間の1日にそろう（#245）', () => {
  const { app } = load('2026-11-20 12:00', { catReminders: CAT_REMINDERS });
  const now = parseNow('2026-11-20 12:00');
  const items = [
    // 毎月 12/1 8:30 締切（開始なし -> DTSTART は 11/30 23:00Z）
    { id: 'f1', title: '毎月1日早朝', rep: 'monthly', due: iso(2026, 12, 1, 8, 30), skip: ['2027-03-01', '2028-03-01'], cat: '課題' },
    // 毎月 1/1 9:00 締切（開始なし -> DTSTART は 12/31 23:30Z）
    { id: 'f2', title: '毎月1日9時', rep: 'monthly', due: iso(2026, 1, 1, 9, 0), cat: '課題' },
    // 毎月 12/1 10:00 締切だが開始が 8:30（DTSTART は 11/30 23:30Z）
    { id: 'f3', title: '毎月1日開始早朝', rep: 'monthly', start: iso(2026, 12, 1, 8, 30), due: iso(2026, 12, 1, 10, 0), cat: '仕事' },
    // 毎年 2027/3/1 8:30 締切（うるう年の 2028/3/1 も 2/29 23:00Z になる）
    { id: 'f4', title: '毎年3月1日早朝', rep: 'yearly', due: iso(2027, 3, 1, 8, 30), skip: ['2028-03-01'], cat: '課題' },
    // 毎年 2027/1/1 8:30 締切（DTSTART は前年 12/31 23:00Z）
    { id: 'f5', title: '毎年1月1日早朝', rep: 'yearly', due: iso(2027, 1, 1, 8, 30), cat: '課題' },
    // 毎月 12/1 10:00 締切（開始なし -> DTSTART は 12/1 00:30Z なので BYMONTHDAY=-1 を付けない）
    { id: 'f6', title: '毎月1日10時', rep: 'monthly', due: iso(2026, 12, 1, 10, 0), cat: '課題' },
    // 毎月 12/1 終日（DATE 形式なので BYMONTHDAY=-1 を付けない）
    { id: 'f7', title: '毎月1日終日', rep: 'monthly', due: iso(2026, 12, 1, 23, 59), allDay: true, cat: '課題' },
  ];
  const sorted = [...items].sort((a, b) => (new Date(a.start || a.due) - new Date(b.start || b.due)) || (new Date(a.due) - new Date(b.due)));
  const fromApp = app.buildICS(sorted);
  const { ics: fromWorker } = buildIcs({ items, catReminders: CAT_REMINDERS }, { now, dayHour: 9 });
  assert.equal(fromApp, fromWorker, 'アプリと Worker の .ics が1文字まで一致する');

  const events = [];
  for (const l of fromWorker.replace(/\r\n /g, '').split('\r\n')) {
    if (l === 'BEGIN:VEVENT') events.push([]);
    else if (events.length && l !== 'END:VEVENT') events[events.length - 1].push(l);
  }
  const ev = (id) => events.find((e) => e.includes(`UID:${id}@deadline-tracker`));

  assert.ok(ev('f1').includes('DTSTART:20261130T230000Z'));
  assert.ok(ev('f1').includes('RRULE:FREQ=MONTHLY;BYMONTHDAY=-1'));
  // 2027-03-01（非うるう年 -> 2/28 23:00Z）と 2028-03-01（うるう年 -> 2/29 23:00Z）の EXDATE が、展開される月末と一致する
  assert.deepEqual(ev('f1').filter((l) => l.startsWith('EXDATE')), ['EXDATE:20270228T230000Z', 'EXDATE:20280229T230000Z']);
  assert.ok(ev('f2').includes('DTSTART:20251231T233000Z'));
  assert.ok(ev('f2').includes('RRULE:FREQ=MONTHLY;BYMONTHDAY=-1'));
  assert.ok(ev('f3').includes('DTSTART:20261130T233000Z'));
  assert.ok(ev('f3').includes('RRULE:FREQ=MONTHLY;BYMONTHDAY=-1'));
  assert.ok(ev('f4').includes('DTSTART:20270228T230000Z'));
  assert.ok(ev('f4').includes('RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1'));
  assert.deepEqual(ev('f4').filter((l) => l.startsWith('EXDATE')), ['EXDATE:20280229T230000Z']);
  assert.ok(ev('f5').includes('DTSTART:20261231T230000Z'));
  assert.ok(ev('f5').includes('RRULE:FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=-1'));
  assert.ok(ev('f6').includes('RRULE:FREQ=MONTHLY'));
  assert.ok(ev('f7').includes('RRULE:FREQ=MONTHLY'));

  // 実際の展開（UTC の毎月末日 / 毎年2月末日 + 9時間30分 = JST の締切）がすべて JST 1日になることも確かめる
  const expandMonthlyLast = (startUtcIso, count, durMs) => {
    const start = new Date(startUtcIso);
    const out = [];
    for (let i = 0; i < count; i++) {
      const y = start.getUTCFullYear();
      const m = start.getUTCMonth() + i;
      const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      const occ = new Date(Date.UTC(y, m, lastDay, start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds()));
      const dueJst = new Date(occ.getTime() + durMs + 9 * 3600000);
      out.push(dueJst.toISOString().slice(0, 16).replace('T', ' '));
    }
    return out;
  };
  assert.deepEqual(
    expandMonthlyLast('2026-11-30T23:00:00Z', 6, 30 * 60000),
    ['2026-12-01 08:30', '2027-01-01 08:30', '2027-02-01 08:30', '2027-03-01 08:30', '2027-04-01 08:30', '2027-05-01 08:30']
  );
  // 毎年 3/1 8:30（BYMONTH=2;BYMONTHDAY=-1）はうるう年 2028 も 3/1 8:30 になる
  const yearlyMar1 = [2027, 2028, 2029].map((y) => {
    const lastFeb = new Date(Date.UTC(y, 2, 0)).getUTCDate();
    const occ = new Date(Date.UTC(y, 1, lastFeb, 23, 0, 0));
    return new Date(occ.getTime() + 30 * 60000 + 9 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
  });
  assert.deepEqual(yearlyMar1, ['2027-03-01 08:30', '2028-03-01 08:30', '2029-03-01 08:30']);
});

