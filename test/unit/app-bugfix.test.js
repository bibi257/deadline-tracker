// 2026-12-09 のバグチェックの修正（画面のスクリプト）の回帰テスト。
// A1: 削除済みカテゴリの予定を編集すると、カテゴリが消える / A2: 定期予定オフのとき goToCard が無反応 / A4: 取り込みでゴミ箱が整理されない
// 画面の関数はソースから取り出して、偽の画面まわり（document・store など）を渡した vm の中で動かす（appFns.js の loadAppFunctions）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadAppFunctions } from '../support/appFns.js';

const DAY = 86400000;

/** 選択肢（option）の並びと選ばれている値を持つ、最小限の select。value の設定は、無い値なら「選ばれていない」（値は ""）になる */
function fakeSelect() {
  const sel = { options: [] };
  Object.defineProperty(sel, 'innerHTML', { get: () => '', set: () => { sel.options = []; } });
  sel.appendChild = (o) => { sel.options.push(o); return o; };
  Object.defineProperty(sel, 'value', {
    get: () => { const s = sel.options.find((o) => o.selected); return s ? s.value : ''; },
    set: (v) => { sel.options.forEach((o) => { o.selected = o.value === v; }); },
  });
  return sel;
}

/** 画面の要素を返す偽の document。何を読んでも・書いても落ちない汎用の要素と、fCat だけ select にする */
function fakeDocument() {
  const els = Object.create(null);
  const generic = (id) => ({
    id, value: '', checked: false, disabled: false, hidden: false, open: false, textContent: '', innerHTML: '',
    removeAttribute() {}, setAttribute() {}, appendChild(c) { return c; }, reset() {}, addEventListener() {},
    querySelector() { return generic(`${id}>`); },
  });
  return {
    getElementById(id) {
      if (!els[id]) els[id] = id === 'fCat' ? fakeSelect() : generic(id);
      return els[id];
    },
    createElement() { return { value: '', textContent: '', selected: false }; },
  };
}

/* ---- A1 ---- */

function openDialogWith(db, item) {
  const doc = fakeDocument();
  const ctx = loadAppFunctions(['openDialog'], {
    document: doc, db, dlg: { showModal() {} }, dlgForm: doc.getElementById('dlgForm'),
    parseItemDate: () => new Date(2026, 0, 15, 9, 0), toLocalISO: () => '2026-01-15', pad: (n) => String(n).padStart(2, '0'),
    isTimeBlock: () => false, setRepCountValue() {}, normHex: () => null, colorPicker: () => ({ refresh() {} }),
    catColorRaw: () => '', syncDialogRows() {}, applyTemplate() {}, fillClassSelect() {}, filter: 'ALL', selDay: null,
  });
  ctx.openDialog(item);
  return doc.getElementById('fCat');
}

test('A1 編集: 設定から消えたカテゴリの予定を開くと、そのカテゴリが選択肢に残り、保存で消えない', () => {
  const db = { categories: ['仕事', '課題'], templates: [] };
  const cat = openDialogWith(db, { id: 'a1', title: '旧', due: '2026-01-15T09:00:00.000Z', cat: '削除したカテゴリ' });
  assert.equal(cat.value, '削除したカテゴリ', '元の値が選ばれている（"" にならない）');
  assert.deepEqual(cat.options.map((o) => o.value), ['仕事', '課題', '削除したカテゴリ']);
  assert.deepEqual(db.categories, ['仕事', '課題'], '設定のカテゴリ一覧は変えない');
});

test('A1 編集: 今あるカテゴリの予定は、選択肢を増やさない', () => {
  const db = { categories: ['仕事', '課題'], templates: [] };
  const cat = openDialogWith(db, { id: 'a2', title: '今の', due: '2026-01-15T09:00:00.000Z', cat: '課題' });
  assert.equal(cat.value, '課題');
  assert.deepEqual(cat.options.map((o) => o.value), ['仕事', '課題']);
});

test('A1 編集: カテゴリの無い予定は、従来どおり先頭のカテゴリを選ぶ（選択肢は増やさない）', () => {
  const db = { categories: ['仕事', '課題'], templates: [] };
  const cat = openDialogWith(db, { id: 'a3', title: '無し', due: '2026-01-15T09:00:00.000Z' });
  assert.equal(cat.value, '仕事');
  assert.deepEqual(cat.options.map((o) => o.value), ['仕事', '課題']);
});

test('A1 新規登録: 選択肢は設定のカテゴリだけ（消えたカテゴリを足さない）', () => {
  const db = { categories: ['仕事', '課題'], templates: [] };
  const cat = openDialogWith(db, null);
  assert.equal(cat.value, '仕事');
  assert.deepEqual(cat.options.map((o) => o.value), ['仕事', '課題']);
});

test('A1b 回の移動（openOccurrenceMove）: 設定から消えたカテゴリの回を写すときも、そのカテゴリが選択肢に残る', () => {
  const doc = fakeDocument();
  const db = { categories: ['仕事', '課題'], templates: [] };
  const d0 = new Date(2026, 0, 15, 9, 0);
  const ctx = loadAppFunctions(['openDialog', 'openOccurrenceMove', 'refreshDlgColor'], {
    document: doc, db, dlg: { showModal() {} }, dlgForm: doc.getElementById('dlgForm'),
    parseItemDate: () => d0, toLocalISO: () => '2026-01-15', pad: (n) => String(n).padStart(2, '0'),
    isTimeBlock: () => false, setRepCountValue() {}, normHex: () => null, colorPicker: () => ({ refresh() {}, setValue() {} }),
    catColorRaw: () => '', syncDialogRows() {}, applyTemplate() {}, fillClassSelect() {}, filter: 'ALL', selDay: null,
    shiftDateKey: (k) => k, daysBetween: () => 0, keyMD: () => '1/15',
  });
  ctx.openOccurrenceMove({ id: 'm1', title: '移す回', due: '2026-01-15T09:00:00.000Z', cat: '削除したカテゴリ' });
  const cat = doc.getElementById('fCat');
  assert.equal(cat.value, '削除したカテゴリ', '元の値が選ばれている（"" にならない）');
  assert.deepEqual(cat.options.map((o) => o.value), ['仕事', '課題', '削除したカテゴリ']);
});

/* ---- A2 ---- */

/**
 * goToCard を、偽の一覧の画面で動かす。描き直したあとにカードが見えるかは visibleAfter（表示の設定を受け取る）で決める。
 * 戻り値: 設定の最後の値・描き直したときの定期表示・カードまで寄せたか・画面の変数
 */
function runGoToCard(id, { items, routine, visibleAfter }) {
  const state = { 'list-show-routine': routine, 'ui-ai-filter': 'only' };
  let rendered = false;
  let routineAtRender = null;
  let scrolled = false;
  const card = { classList: { add() {}, remove() {} }, scrollIntoView() { scrolled = true; } };
  const ctx = loadAppFunctions(['goToCard'], {
    window: {},
    db: { items },
    document: { querySelector: () => (rendered && visibleAfter(state) ? card : null) },
    store: { get: (k) => state[k] ?? null, set: (k, v) => { state[k] = v; } },
    render() { rendered = true; routineAtRender = state['list-show-routine']; },
    motionOn: () => false,
    filter: '仕事', searchKw: '会議',
  });
  ctx.goToCard(id);
  return { state, ctx, routineAtRender, scrolled };
}

test('A2 goToCard: 対象が定期予定でカードが見つからないとき、定期予定を表示に戻してから描き直し、カードへ寄せる', () => {
  const { state, ctx, routineAtRender, scrolled } = runGoToCard('r1', {
    items: [{ id: 'r1', title: '定期', rep: 'weekly' }],
    routine: '0',
    visibleAfter: (s) => s['list-show-routine'] === '1',
  });
  assert.equal(routineAtRender, '1', '描き直すときには定期予定が表示に戻っている');
  assert.equal(state['list-show-routine'], '1');
  assert.equal(state['ui-ai-filter'], 'all');
  assert.equal(ctx.filter, 'ALL');
  assert.equal(ctx.searchKw, '');
  assert.equal(scrolled, true, 'カードまで寄せられる');
});

test('A2 goToCard: 対象が定期予定でない（rep なし・none）ときは、定期予定の表示を戻さない。絞り込みなどは外す', () => {
  for (const item of [{ id: 'n1', title: '単発' }, { id: 'n1', title: '単発', rep: 'none' }]) {
    const { state, ctx, routineAtRender, scrolled } = runGoToCard('n1', {
      items: [item],
      routine: '0',
      visibleAfter: () => true,
    });
    assert.equal(routineAtRender, '0', '描き直すときも、定期予定の表示はオフのまま');
    assert.equal(state['list-show-routine'], '0');
    assert.equal(state['ui-ai-filter'], 'all');
    assert.equal(ctx.filter, 'ALL');
    assert.equal(scrolled, true, 'カードまで寄せられる');
  }
});

test('A2 goToCard: 対象が db.items に無いときは、定期予定の表示を戻さない', () => {
  const { state, ctx, routineAtRender, scrolled } = runGoToCard('missing', {
    items: [{ id: 'r1', title: '定期', rep: 'weekly' }],
    routine: '0',
    visibleAfter: () => false,
  });
  assert.equal(routineAtRender, '0');
  assert.equal(state['list-show-routine'], '0');
  assert.equal(state['ui-ai-filter'], 'all');
  assert.equal(ctx.filter, 'ALL');
  assert.equal(scrolled, false, '見つからなければ寄せない');
});

test('A2 goToCard: カードが最初から見えているときは、表示の設定を変えない', () => {
  const state = { 'list-show-routine': '0' };
  let renders = 0;
  const card = { classList: { add() {}, remove() {} }, scrollIntoView() {} };
  const ctx = loadAppFunctions(['goToCard'], {
    window: {}, document: { querySelector: () => card },
    store: { get: (k) => state[k] ?? null, set: (k, v) => { state[k] = v; } },
    render() { renders += 1; }, motionOn: () => false, filter: '仕事', searchKw: '',
  });
  ctx.goToCard('x1');
  assert.equal(renders, 0);
  assert.equal(state['list-show-routine'], '0');
  assert.equal(ctx.filter, '仕事');
});

/* ---- A4 ---- */

test('A4 取り込み（adoptIncoming）で、30日を過ぎたゴミ箱と、60件を超えた古いものを整理する（起動時の load と同じ）', () => {
  const db = { items: [], templates: [], trash: [], quarantine: [], completions: [], categories: ['仕事'], catReminders: {}, catColors: {}, catIcons: {}, wcExcluded: [], dcDropped: [], settings: {}, updatedAt: null };
  const ctx = loadAppFunctions(
    ['adoptIncoming', 'tidyTrash', 'normalizeTrash', 'sanitizeIncomingItems', 'normalizeItemTypes', 'sanitizeIncomingMeta', 'adoptCompletions', 'cleanCompletions'],
    { db, WC: { wcCleanExcluded: (x) => x }, dcCleanDropped: (x) => x },
  );
  const old = new Date(Date.now() - 40 * DAY).toISOString();
  const recent = new Date(Date.now() - 1 * DAY).toISOString();
  const trash = [
    { trashId: 'old1', deletedAt: old, item: { id: 'o1', title: '古い' } },
    { trashId: 'bad', deletedAt: recent }, // 元の項目（item）が無いものは除く
    ...Array.from({ length: 62 }, (_, k) => ({ trashId: `r${k}`, deletedAt: recent, item: { id: `r${k}`, title: '新しい' } })),
  ];
  ctx.adoptIncoming({ items: [], trash });
  const ids = db.trash.map((t) => t.trashId);
  assert.equal(db.trash.length, 60, '上限は60件');
  assert.ok(!ids.includes('old1'), '30日を過ぎたものは残さない');
  assert.ok(!ids.includes('bad'), '元の項目の無いものは除く');
  assert.equal(ids[0], 'r2', '上限を超えた古いものから捨てる');
  assert.equal(ids[59], 'r61');
});

/* ---- R6 ---- */

test('R6 取り込み（adoptIncoming）で、同じ重複 id の隔離を取り込み直しても重ねない。他の理由の隔離は従来どおり足す', () => {
  const db = { items: [], templates: [], trash: [], quarantine: [], completions: [], categories: ['仕事'], catReminders: {}, catColors: {}, catIcons: {}, wcExcluded: [], dcDropped: [], settings: {}, updatedAt: null };
  const ctx = loadAppFunctions(
    ['adoptIncoming', 'tidyTrash', 'normalizeTrash', 'sanitizeIncomingItems', 'normalizeItemTypes', 'sanitizeIncomingMeta', 'adoptCompletions', 'cleanCompletions'],
    { db, WC: { wcCleanExcluded: (x) => x }, dcCleanDropped: (x) => x },
  );
  const due = '2026-11-01T00:00:00.000Z';
  const incoming = {
    items: [
      { id: 'a', title: '一件目', due },
      { id: 'a', title: '重複（同じ id）', due }, // 「idが重複している」で隔離される
      { id: 'b', title: '', due }, // 「タイトルが無い」で隔離される（取り込み直すたびに増えるのは従来どおり）
    ],
  };
  ctx.adoptIncoming(incoming);
  const reasons = () => db.quarantine.map((q) => q.reason);
  assert.equal(db.items.length, 1);
  assert.equal(db.quarantine.length, 2);
  assert.equal(reasons().filter((r) => r === 'idが重複している').length, 1);
  // 同じデータをもう一度取り込んでも、重複 id の隔離は増えない
  ctx.adoptIncoming(incoming);
  assert.equal(reasons().filter((r) => r === 'idが重複している').length, 1, '重複の隔離は重ならない');
  assert.equal(reasons().filter((r) => r.startsWith('タイトル')).length, 2, '他の理由の隔離は従来どおり足す');
  assert.equal(db.quarantine.length, 3);
});

test('A4 取り込み（adoptIncoming）で、整理の範囲内のゴミ箱はそのまま残す（trashId の無い古い形式には振る）', () => {
  const db = { items: [], templates: [], trash: [], quarantine: [], completions: [], categories: ['仕事'], catReminders: {}, catColors: {}, catIcons: {}, wcExcluded: [], dcDropped: [], settings: {}, updatedAt: null };
  const ctx = loadAppFunctions(
    ['adoptIncoming', 'tidyTrash', 'normalizeTrash', 'sanitizeIncomingItems', 'normalizeItemTypes', 'sanitizeIncomingMeta', 'adoptCompletions', 'cleanCompletions'],
    { db, WC: { wcCleanExcluded: (x) => x }, dcCleanDropped: (x) => x },
  );
  const recent = new Date(Date.now() - 2 * DAY).toISOString();
  ctx.adoptIncoming({ items: [], trash: [{ deletedAt: recent, item: { id: 'k1', title: 'x' } }] });
  assert.equal(db.trash.length, 1);
  assert.equal(typeof db.trash[0].trashId, 'string', 'trashId を補う');
});

test('playQuestAccept: 24時間以内でも暦が明日の締切を「今日が締切」と出さない', () => {
  let renderedHtml = '';
  const RealDate = Date;
  const fixedNow = new RealDate('2026-12-22T20:00:00+09:00');
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow.getTime()])); }
    static now() { return fixedNow.getTime(); }
  }
  const ctx = loadAppFunctions(['playQuestAccept'], {
    Date: FakeDate,
    document: { querySelector: () => null, body: { appendChild: () => {} } },
    h: (html) => { renderedHtml = html; return { classList: { add() {} }, remove() {} }; },
    escHtml: (s) => s,
    fmtDue: () => '12/23（水） 10:00',
    setTimeout: () => 0,
  });
  ctx.playQuestAccept({ title: '明朝の予定', due: new RealDate('2026-12-23T10:00:00+09:00').toISOString(), rep: 'none' });
  assert.doesNotMatch(renderedHtml, /今日が締切/, '明日の締切を今日と出さない');
  assert.match(renderedHtml, /明日が締切|あと1日/);
});
