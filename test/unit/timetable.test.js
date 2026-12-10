// 時間割の計算（timetable-calc.js）。授業の名前は架空のもの
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const ctx = vm.createContext({ Date, Math, Number });
vm.runInContext(readFileSync(new URL('../../js/timetable-calc.js', import.meta.url), 'utf8'), ctx);
const T = ctx.DTTimetable;
const plain = (v) => JSON.parse(JSON.stringify(v));

test('empty: 月〜金・既定の6コマ・授業なし。呼ぶたびに別の配列（既定の時限を書き換えない）', () => {
  const a = T.empty(), b = T.empty();
  assert.equal(a.days, 5);
  assert.equal(a.periods.length, 6);
  assert.deepEqual(plain(a.classes), []);
  a.periods[0].s = '08:00';
  assert.equal(b.periods[0].s, '09:00');
  assert.equal(T.DEFAULT_PERIODS[0].s, '09:00');
});

test('clean: 壊れた値は既定に戻す（null・配列・文字列・days が 5/6 以外）', () => {
  for (const raw of [null, undefined, [], 'x', 5]) assert.deepEqual(plain(T.clean(raw)), plain(T.empty()));
  assert.equal(T.clean({ days: 7 }).days, 5);
  assert.equal(T.clean({ days: 6 }).days, 6);
});

test('clean: 壊れた時限はその番号の既定に置き換え（番号をずらさない）、既定も無ければそこで切る。上限まで', () => {
  const tt = T.clean({ periods: [{ s: '08:50', e: '10:20' }, { s: '10:30', e: '10:00' }, { s: '9:00', e: '10:00' }, null] });
  assert.deepEqual(plain(tt.periods), [{ s: '08:50', e: '10:20' }, { s: '10:40', e: '12:10' }, { s: '13:00', e: '14:30' }, { s: '14:40', e: '16:10' }]);
  const seven = [...T.DEFAULT_PERIODS.map((p) => ({ ...p })), { s: '19:40', e: '21:10' }, { s: 'x', e: 'y' }, { s: '21:20', e: '22:50' }];
  assert.equal(T.clean({ periods: seven }).periods.length, 7, '既定の無い8限が壊れていれば、そこで切る');
  assert.deepEqual(plain(T.clean({ periods: [{ s: 'x', e: 'y' }] }).periods), [{ s: '09:00', e: '10:30' }]);
  const many = Array.from({ length: 15 }, () => ({ s: '09:00', e: '10:00' }));
  assert.equal(T.clean({ periods: many }).periods.length, T.PERIODS_MAX);
});

test('clean: 授業は題名・id・コマがそろったものだけ。同じコマは先の授業が取り、空白は削り、色は大文字にそろえる', () => {
  const tt = T.clean({ classes: [
    { id: 'a1', title: '  線形代数  ', room: ' 1号館101 ', color: '#a1b2c3', slots: [{ d: 0, p: 1 }, { d: 3, p: 1 }] },
    { id: 'a2', title: '英語', slots: [{ d: 0, p: 1 }] }, // 月2はもう線形代数 → コマが残らないので落とす
    { id: 'a3', title: '', slots: [{ d: 1, p: 0 }] },
    { id: 'a1', title: '重複id', slots: [{ d: 2, p: 0 }] },
    { id: 'bad id', title: 'x', slots: [{ d: 2, p: 0 }] },
    { id: 'a4', title: '実験', color: 'red', slots: [{ d: 6, p: 0 }, { d: 4, p: 2 }, { d: 4, p: 1.5 }] },
  ] });
  assert.deepEqual(plain(tt.classes), [
    { id: 'a1', title: '線形代数', slots: [{ d: 0, p: 1 }, { d: 3, p: 1 }], room: '1号館101', color: '#A1B2C3' },
    { id: 'a4', title: '実験', slots: [{ d: 4, p: 2 }] },
  ]);
  assert.equal(T.clean({ classes: [{ id: 'l', title: 'あ'.repeat(60), slots: [{ d: 0, p: 0 }] }] }).classes[0].title.length, T.TEXT_MAX);
});

test('clean: 授業は上限の数まで', () => {
  const classes = Array.from({ length: 90 }, (_, i) => ({ id: `c${i}`, title: `授業${i}`, slots: [{ d: i % 6, p: Math.floor(i / 6) % 10 }] }));
  assert.equal(T.clean({ days: 6, classes }).classes.length, 60); // 6曜日×10時限 = 60コマ。重なる分は落ちる
  assert.ok(T.CLASSES_MAX >= 60);
});

test('classAt・classById・classByTitle・slotsLabel', () => {
  const tt = T.clean({ classes: [{ id: 'e', title: '英語', slots: [{ d: 3, p: 1 }, { d: 0, p: 1 }] }, { id: 'm', title: '数学', slots: [{ d: 1, p: 0 }] }] });
  assert.equal(T.classAt(tt, 3, 1).id, 'e');
  assert.equal(T.classAt(tt, 2, 2), null);
  assert.equal(T.classById(tt, 'm').title, '数学');
  assert.equal(T.classById(tt, 5), null);
  assert.equal(T.classByTitle(tt, ' 英語 ').id, 'e');
  assert.equal(T.classByTitle(tt, '英語', 'e'), null, '自分は除ける');
  assert.equal(T.slotsLabel(tt.classes[0]), '月2・木2');
});

test('dayIndex: 月=0〜土=5、日曜は -1', () => {
  assert.equal(T.dayIndex(new Date(2026, 11, 7)), 0); // 2026/12/7 は月曜
  assert.equal(T.dayIndex(new Date(2026, 11, 12)), 5);
  assert.equal(T.dayIndex(new Date(2026, 11, 13)), -1);
});

test('nextClassStart: いまより後で最初のコマの開始。授業中・授業後は次の週のコマ、設定に無い時限は数えない', () => {
  const periods = T.empty().periods;
  const cls = { slots: [{ d: 0, p: 1 }, { d: 3, p: 1 }] }; // 月2・木2（10:40）
  const at = (d) => T.nextClassStart(cls, periods, d);
  assert.deepEqual(at(new Date(2026, 11, 7, 9, 0)), new Date(2026, 11, 7, 10, 40), '月曜の朝 → 当日');
  assert.deepEqual(at(new Date(2026, 11, 7, 10, 40)), new Date(2026, 11, 10, 10, 40), 'ちょうど開始 → 木曜');
  assert.deepEqual(at(new Date(2026, 11, 10, 12, 0)), new Date(2026, 11, 14, 10, 40), '木曜の授業後 → 翌週の月曜');
  assert.equal(T.nextClassStart({ slots: [{ d: 0, p: 8 }] }, periods, new Date(2026, 11, 7)), null);
});

test('colorIndex: 同じ題名は同じ番号、範囲は 0〜n-1', () => {
  assert.equal(T.colorIndex('英語', 8), T.colorIndex('英語', 8));
  for (const t of ['英語', '数学', 'Physics', '']) { const i = T.colorIndex(t, 7); assert.ok(i >= 0 && i < 7); }
  assert.equal(T.colorIndex('x', 0), 0);
});

test('clean で整えた時間割は、Worker の検査（checkTimetable）を通る', async () => {
  const { checkData } = await import('../../worker/src/index.js');
  const tt = T.clean({ days: 6, classes: [{ id: 'z', title: '情報処理', room: 'B棟', teacher: '山田', color: '#123abc', slots: [{ d: 5, p: 9 }] }] });
  assert.doesNotThrow(() => checkData({ items: [], timetable: plain(tt) }));
  assert.doesNotThrow(() => checkData({ items: [], timetable: plain(T.empty()) }));
});

test('nextPeriod: 既定の並びが前の時限より後ならそれ、無ければ前の終了の10分後から90分（23:59 まで）', () => {
  const d = T.DEFAULT_PERIODS.map((p) => ({ ...p }));
  assert.deepEqual(plain(T.nextPeriod(d.slice(0, 2))), { s: '13:00', e: '14:30' });
  assert.deepEqual(plain(T.nextPeriod(d)), { s: '19:40', e: '21:10' }, '7限');
  assert.deepEqual(plain(T.nextPeriod([{ s: '09:00', e: '13:30' }])), { s: '13:40', e: '15:10' }, '既定の2限が前の時限と重なる');
  assert.deepEqual(plain(T.nextPeriod([{ s: '22:00', e: '23:00' }])), { s: '23:10', e: '23:59' });
  assert.deepEqual(plain(T.nextPeriod([])), { s: '09:00', e: '10:30' });
});

test('学期: 新しい学期を作ると今の学期はしまわれ、曜日と時限は引き継ぐか既定。授業は空', () => {
  const base = T.clean({ days: 6, periods: [{ s: '08:50', e: '10:20' }], classes: [{ id: 'a1', title: '線形代数', slots: [{ d: 0, p: 0 }] }] });
  const t = T.addTerm(base, '2027年 前期', true);
  assert.equal(t.name, '2027年 前期');
  assert.equal(t.days, 6);
  assert.equal(t.periods[0].s, '08:50');
  assert.equal(t.classes.length, 0);
  assert.equal(t.terms.length, 1);
  assert.equal(t.terms[0].name, T.UNNAMED, '名前の無かった今の学期は「今の学期」としてしまう');
  assert.equal(t.terms[0].classes[0].id, 'a1');
  const fresh = T.addTerm(base, '', false);
  assert.equal(fresh.days, 5);
  assert.equal(fresh.periods.length, 6);
  assert.equal(fresh.name, T.UNNAMED);
});

test('学期: 切り替えは入れ替えるだけ（授業・時限はそのまま）。一覧は名前の順で今の学期に印', () => {
  const a = T.clean({ name: '2026年 後期', classes: [{ id: 'a1', title: '英語', slots: [{ d: 1, p: 1 }] }] });
  const b = T.addTerm(a, '2026年 前期', true);
  const back = T.switchTerm(b, b.terms[0].id);
  assert.equal(back.name, '2026年 後期');
  assert.equal(back.classes[0].id, 'a1');
  assert.equal(back.terms.length, 1);
  assert.equal(back.terms[0].name, '2026年 前期');
  assert.deepEqual(plain(T.termList(back)).map((x) => [x.name, x.current]), [['2026年 前期', false], ['2026年 後期', true]]);
  assert.equal(T.switchTerm(back, 'nope'), null);
});

test('学期: どの学期の授業も classAnyTerm で探せる。消すと、消えた授業の id を返す', () => {
  const a = T.clean({ name: '前期', classes: [{ id: 'a1', title: '英語', slots: [{ d: 1, p: 1 }] }] });
  const b = T.addTerm(a, '後期', true);
  assert.equal(T.classAnyTerm(b, 'a1').cls.title, '英語');
  assert.equal(T.classAnyTerm(b, 'a1').term.name, '前期');
  assert.equal(T.classAnyTerm(b, 'zz'), null);
  const r = T.removeTerm(b, b.terms[0].id);
  assert.deepEqual(plain(r.classIds), ['a1']);
  assert.equal(r.tt.terms, undefined);
  assert.equal(T.removeTerm(b, 'nope'), null);
});

test('学期: clean はしまってある学期も整える（名前・id が無い・重なるものは捨てる）。上限まで。Worker の検査を通る', async () => {
  const { checkData } = await import('../../worker/src/index.js');
  const one = { days: 5, periods: [{ s: '09:00', e: '10:30' }], classes: [] };
  const t = T.clean({ name: '後期', terms: [{ id: 't1', name: '前期', ...one }, { id: 't1', name: '重複', ...one }, { id: 't2', ...one }, { name: 'x', ...one }, null] });
  assert.equal(t.terms.length, 1);
  assert.equal(t.terms[0].name, '前期');
  assert.ok(t.id, '今の学期にも id が付く');
  const many = T.clean({ terms: Array.from({ length: 20 }, (_, i) => ({ id: `t${i}`, name: `学期${i}`, ...one })) });
  assert.equal(many.terms.length, T.TERMS_MAX);
  assert.doesNotThrow(() => checkData({ items: [], timetable: plain(many) }));
  assert.doesNotThrow(() => checkData({ items: [], timetable: plain(T.addTerm(T.empty(), '2027年 前期', true)) }));
});

test('画面: 学期の切り替えは見出しのボタンから。ほかの学期の授業につないだ締切も、授業名と選択肢を失わない', () => {
  const src = readFileSync(new URL('../../js/app-timetable.js', import.meta.url), 'utf8');
  assert.match(src, /\.tt-term-btn"\)\.onclick=openTermSheet/);
  assert.match(src, /function itemClass\(it\)\{ var f=it && typeof it\.classId==="string" \? TT\.classAnyTerm/);
  assert.match(src, /return v && TT\.classAnyTerm\(db\.timetable, v\) \? v : "";/);
  assert.match(src, /other\.cls\.title\+"（"\+other\.term\.name\+"）"/);
});
