// 壊れたデータ（型が違う値・制御文字・巨大な日本語）で、定時ジョブ・.ics・保存 API が落ちないことを確かめる。
// 再発検出: digest の start / mail の memo / ics の UID・改行 / 保存の型検査 / D1 の上限（バイト）/ app.js の取り込み検査
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { createD1 } from '../support/d1Shim.js';
import { loadAppFunctions } from '../support/appFns.js';
import { buildDigest } from '../../worker/src/digest.js';
import { buildFeed } from '../../worker/src/feed.js';
import { buildIcs } from '../../worker/src/ics.js';
import { buildMailBody } from '../../worker/src/mail.js';
import { parseNow } from '../../worker/src/time.js';

const NOW = parseNow('2026-01-30 06:47');
const KEY = 'k'.repeat(32);
const base = { id: 'a1', title: 'テスト課題', due: '2026-02-02T03:00:00.000Z', cat: '課題' };

before(() => { mock.method(console, 'log', () => {}); mock.method(console, 'error', () => {}); });
after(() => mock.restoreAll());

test('digest: start が文字列でない（数値・配列・オブジェクト）項目があっても落ちず、開始なしとして出る', () => {
  for (const bad of [123, [1], { a: 1 }, true]) {
    const { content } = buildDigest({ items: [{ ...base, start: bad }] }, { now: NOW });
    assert.match(content, /テスト課題/, `start=${JSON.stringify(bad)}`);
  }
});

test('feed・メール: 文字列でない memo があっても落ちず、メモは出さない', () => {
  for (const bad of [123, ['x'], { a: 1 }, true]) {
    const { feed } = buildFeed({ items: [{ ...base, memo: bad }] }, { now: NOW });
    assert.equal(feed.items.length, 1);
    assert.equal(feed.items[0].memo, undefined);
    const body = buildMailBody(feed, '2026-02-02');
    assert.match(body, /テスト課題/);
    assert.doesNotMatch(body, /メモ：/);
  }
  const ok = buildFeed({ items: [{ ...base, memo: '持ち物\n筆記用具' }] }, { now: NOW });
  assert.match(buildMailBody(ok.feed, '2026-02-02'), /メモ： 持ち物 筆記用具/, '文字列のメモは従来どおり出る');
});

test('ics: id に改行があっても、UID の行から別の行を作れない', () => {
  const evil = 'x\r\nATTENDEE:mailto:evil@example.com\r\nX-INJECT:1';
  const { ics } = buildIcs({ items: [{ ...base, id: evil }] }, { now: NOW });
  assert.doesNotMatch(ics, /^ATTENDEE/m);
  assert.doesNotMatch(ics, /^X-INJECT/m);
  const uid = ics.split('\r\n').find((l) => l.startsWith('UID:'));
  assert.equal(uid, 'UID:xATTENDEE:mailto:evil@example.comX-INJECT:1@deadline-tracker', '制御文字だけを除く');
  // 全行が改行（CRLF）で区切られ、単独の CR・LF が行の途中に残らない
  for (const line of ics.split('\r\n')) assert.doesNotMatch(line, /[\r\n]/);
});

test('ics: id が空・制御文字だけなら x になる', () => {
  const { ics } = buildIcs({ items: [{ ...base, id: '\r\n\u0000' }] }, { now: NOW });
  assert.ok(ics.split('\r\n').includes('UID:x@deadline-tracker'));
});

test('ics: タイトル・メモの単独の \\r も \\n にする（行を分断して別のプロパティを作れない）', () => {
  const { ics } = buildIcs({ items: [{ ...base, title: 'a\rX-EVIL:1', memo: 'm1\rX-EVIL2:1\r\nm3\nm4' }] }, { now: NOW });
  assert.doesNotMatch(ics, /^X-EVIL/m);
  assert.ok(ics.split('\r\n').some((l) => l.startsWith('SUMMARY:a\\nX-EVIL')), '\\r は \\n になる');
  assert.match(ics, /DESCRIPTION:m1\\nX-EVIL2:1\\nm3\\nm4/);
  for (const line of ics.split('\r\n')) assert.doesNotMatch(line, /[\r\n]/);
});

// ---- 保存 API ----

function setup() {
  const env = { DB: createD1(), APP_KEY: KEY, NOW: () => 1_000_000 };
  const put = async (body) => {
    const res = await worker.fetch(new Request('https://x.test/api/data?force=1', {
      method: 'PUT', headers: { Authorization: `Bearer ${KEY}`, 'CF-Connecting-IP': '1.1.1.1' }, body: JSON.stringify(body),
    }), env);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { env, put };
}

test('保存 API: title/due/start/memo/cat/rep が文字列でない項目は 400（保存されない）', async () => {
  const { put } = setup();
  for (const k of ['title', 'due', 'start', 'memo', 'cat', 'rep']) {
    for (const bad of [123, ['x'], { a: 1 }, true]) {
      const r = await put({ items: [{ ...base, [k]: bad }] });
      assert.equal(r.status, 400, `${k}=${JSON.stringify(bad)}`);
      assert.match(r.body.error, new RegExp(k));
    }
  }
  assert.equal((await put({ items: [{ ...base, start: '2026-02-01T00:00:00.000Z', memo: 'm', rep: 'none' }] })).status, 201, '正しい型は保存できる');
  assert.equal((await put({ items: [{ id: 'n1', title: 't', due: '2026-03-01T00:00:00.000Z', memo: null }] })).status, 200, 'null は「無い」と同じ扱い（2回目の保存は更新なので 200）');
});

test('保存 API: 日本語の巨大データはバイト数で測り、D1 の上限を超える前に 413（500 にならない）', async () => {
  const { put } = setup();
  // 70万文字 = 210万バイト。文字数（70万）だけ見ると通ってしまい、D1 の 2,000,000 バイトの上限で 500 になっていた
  const r = await put({ items: [{ ...base, memo: 'あ'.repeat(700_000) }] });
  assert.equal(r.status, 413);
  // 60万文字 = 180万バイトは上限内。計測を省く経路（文字数×3 が上限以下）でも、計測する経路でも通る
  assert.equal((await put({ items: [{ ...base, memo: 'あ'.repeat(600_000) }] })).status, 201);
  assert.equal((await put({ items: [{ ...base, memo: 'x'.repeat(1_800_000) }] })).status, 200, 'ASCII は1文字1バイト');
  assert.equal((await put({ items: [{ ...base, memo: 'x'.repeat(2_000_000) }] })).status, 413);
});

// ---- 画面のスクリプトの取り込み検査（ブラウザ用の関数なので、ソースから取り出して実行する） ----

function loadSanitize() {
  return loadAppFunctions(['sanitizeIncomingItems', 'normalizeItemTypes'], { Date, Math, Object, Array }).sanitizeIncomingItems;
}

test('app.js 取り込み: due が数値などの項目は隔離する（new Date(123) を有効にしない）', () => {
  const sanitize = loadSanitize();
  for (const bad of [123, 0, ['2026-02-02'], true]) {
    const r = sanitize([{ ...base, due: bad }]);
    assert.equal(r.kept.length, 0, `due=${JSON.stringify(bad)}`);
    assert.equal(r.quarantined.length, 1);
  }
  assert.equal(sanitize([base]).kept.length, 1, '正しい項目は取り込む');
});

test('app.js 取り込み: start・memo・cat・rep が文字列でなければ補正する', () => {
  const sanitize = loadSanitize();
  const r = sanitize([{ ...base, start: 123, memo: ['x'], cat: 5, rep: 7 }]).kept[0];
  assert.equal(r.start, undefined);
  assert.equal(r.memo, undefined);
  assert.equal(r.cat, 'その他');
  assert.equal(r.rep, 'none');
  const ok = sanitize([{ ...base, start: '2026-02-01T00:00:00.000Z', memo: 'm', rep: 'weekly' }]).kept[0];
  assert.equal(ok.start, '2026-02-01T00:00:00.000Z');
  assert.equal(ok.memo, 'm');
  assert.equal(ok.rep, 'weekly');
});

test('app.js 取り込み: 同じ id の2件目以降は隔離する（理由は「idが重複している」。保存の重複検査で同期が止まるのを防ぐ）', () => {
  const sanitize = loadSanitize();
  const r = sanitize([
    { ...base, id: 'dup', title: '一件目' },
    { ...base, id: 'other', title: '別の予定' },
    { ...base, id: 'dup', title: '二件目' },
    { ...base, id: 'dup', title: '三件目' },
  ]);
  assert.equal(r.kept.map((x) => x.title).join(','), '一件目,別の予定', '採用するのは最初の1件だけ（vm の配列なので文字列で比べる）');
  assert.equal(r.quarantined.length, 2);
  assert.ok(r.quarantined.every((q) => q.reason === 'idが重複している'));
  assert.equal(r.quarantined[0].raw.title, '二件目');
});

test('app.js 取り込み: 先に隔離された項目（締切が不正など）と同じ id の項目は、採用されていないので隔離しない', () => {
  const sanitize = loadSanitize();
  const r = sanitize([{ ...base, id: 'same', due: 'not-a-date' }, { ...base, id: 'same', title: '有効' }]);
  assert.equal(r.kept.length, 1);
  assert.equal(r.kept[0].title, '有効');
  assert.equal(r.quarantined.length, 1);
  assert.match(r.quarantined[0].reason, /締切日/);
});

test('app.js 取り込み: 開始が締切より後の項目は、締切を残して開始を外す（1件で全体の保存が 400 になるのを防ぐ。#217）', async () => {
  const sanitize = loadSanitize();
  const bad = { ...base, start: '2026-02-05T00:00:00.000Z', due: '2026-02-02T00:00:00.000Z' };
  const r = sanitize([bad, { ...base, id: 'ok', start: '2026-02-01T00:00:00.000Z', due: '2026-02-02T00:00:00.000Z' }]);
  assert.equal(r.kept.length, 2);
  assert.equal(r.quarantined.length, 0);
  assert.deepEqual([...r.startDropped], [base.title]);
  assert.equal('start' in r.kept[0], false);
  assert.equal(r.kept[0].due, bad.due);
  assert.equal(r.kept[1].start, '2026-02-01T00:00:00.000Z', '正しい開始は残す');
  const { put } = await setup();
  assert.equal((await put({ items: [bad] })).status, 400, '外さないと Worker が断る');
  assert.equal((await put({ items: JSON.parse(JSON.stringify(r.kept)) })).status, 201);
});

test('起動時に開始を外したときも、画面で知らせて保存し直す（#217）', () => {
  const said = [];
  let written = 0;
  const raw = JSON.stringify({ items: [{ ...base, start: '2026-02-05T00:00:00.000Z' }, { ...base, id: 'b', title: '正しい予定', start: '2026-02-01T00:00:00.000Z' }] });
  const ctx = loadAppFunctions(['load', 'normalizeItemTypes', 'startDropNote', 'cleanCatReminders', 'cleanCatColors', 'adoptCompletions', 'cleanCompletions', 'tidyTrash', 'normalizeTrash'], {
    KEY: 'k', store: { get: (k) => (k === 'k' ? raw : '0'), set() {} }, toast: (m) => said.push(m), writeDb: () => { written += 1; },
    db: { items: [], trash: [], completions: [], settings: {} }, WC: { wcCleanExcluded: () => [] }, TT: { clean: () => ({}) },
  });
  ctx.load();
  assert.deepEqual(said, [`「${base.title}」は、開始が締切より後だったため開始を外しました`]);
  assert.equal(written, 1);
  assert.equal('start' in ctx.db.items[0], false);
  assert.equal(ctx.db.items[1].start, '2026-02-01T00:00:00.000Z');
});

test('保存が断られた理由には、原因の項目の題名を添える。Worker の実際の応答で確かめる（#217）', async () => {
  const bad = { ...base, id: 'd'.repeat(25), title: '架空の予定' };
  const { withItemTitle } = loadAppFunctions(['withItemTitle'], { db: { items: [base, bad] } });
  const { put } = setup();
  for (const wrong of [{ start: '2026-02-05T00:00:00.000Z' }, { memo: 5 }, { seq: 1.5 }]) {
    const res = await put({ items: [base, { ...bad, ...wrong }] });
    assert.equal(res.status, 400);
    const { error } = res.body;
    assert.equal(withItemTitle(error), `${error}「架空の予定」`);
  }
  assert.equal(withItemTitle('HTTP 502'), 'HTTP 502');
});

test('WebClass の CSV で締切が開始より前に変わったら、開始を外して題名を返す（#217）', () => {
  const items = [
    { id: 'a', title: '架空レポート', start: '2026-12-20T00:00:00.000Z', due: '2026-12-25T00:00:00.000Z' },
    { id: 'b', title: '開始が前', start: '2026-12-10T00:00:00.000Z', due: '2026-12-25T00:00:00.000Z' },
  ];
  const due = '2026-12-18T00:00:00.000Z';
  const noop = () => {};
  const { webclassApply } = loadAppFunctions(['webclassApply'], {
    db: { items, categories: [], wcExcluded: [] }, save: noop, scheduleAutoSync: noop, render: noop,
    WC: { wcApplyPlan: () => ({ add: [], update: [{ id: 'a', due, wcDue: 'x' }, { id: 'b', due, wcDue: 'x' }], excluded: [], skipped: 0 }) },
  });
  const out = webclassApply([], [], new Date('2026-12-17T00:00:00Z'));
  assert.equal(out.updated, 2);
  assert.deepEqual([...out.startDropped], ['架空レポート']);
  assert.equal('start' in items[0], false);
  assert.equal(items[1].start, '2026-12-10T00:00:00.000Z');
});

test('startDropNote: 題名が空でも「（無題）」で知らせ、noteAutoSyncFailure は長いエラー文でも先に題名を添える', async () => {
  const { startDropNote } = loadAppFunctions(['startDropNote']);
  assert.equal(startDropNote(['']), '「（無題）」は、開始が締切より後だったため開始を外しました');
  assert.equal(startDropNote([undefined, 'b']), '「（無題）」など2件は、開始が締切より後だったため開始を外しました');

  const id = 'wc_long_error_item_123456';
  const msg = `${'あ'.repeat(145)}（${id.slice(0, 20)}）`;
  const said = [];
  const { noteAutoSyncFailure } = loadAppFunctions(['noteAutoSyncFailure', 'withItemTitle'], {
    db: { items: [{ id, title: '長い題名のテスト' }] },
    _autoSyncFailShown: '',
    _lastAutoSyncError: null,
    toast: (m) => said.push(m),
  });
  await noteAutoSyncFailure({ status: 400, json: async () => ({ error: msg }) });
  assert.equal(said.length, 1);
  assert.ok(said[0].includes('「長い題名のテスト」'), '150字超のエラー文でも先に題名を抽出して末尾に残す');
});

test('取り込みの検証: WebClass で変わった締切（wcNewDue）は、日時として読める文字列だけを残す（#227）', () => {
  const { sanitizeIncomingItems } = loadAppFunctions(['sanitizeIncomingItems', 'normalizeItemTypes'], { Date, Math, Object, Array });
  const ok = '2026-12-18T14:59:00.000Z';
  const items = [ok, 'あした', 5, null].map((wcNewDue, i) => ({ id: `i${i}`, title: '架空の課題', due: '2026-12-20T14:59:00.000Z', wcNewDue }));
  assert.deepEqual(Array.from(sanitizeIncomingItems(items).kept, (i) => i.wcNewDue), [ok, undefined, undefined, undefined]);
});

test('取り込みの検証: 手編集 JSON の範囲外 repDay・負数 repCount/seq・falsy な rep/skip/start・数値の dmid 等を補正して Worker 保存が通る', async () => {
  const { sanitizeIncomingItems, normalizeItemTypes } = loadAppFunctions(['sanitizeIncomingItems', 'normalizeItemTypes'], { Date, Math, Object, Array });
  const bad = {
    ...base,
    rep: 'monthly',
    repDay: 32,
    repCount: -3,
    seq: -1,
    dmid: 123456,
    wcKey: 999,
    unverified: 'yes',
    start: '',
    skip: 0,
  };
  const badFalsyRep = { ...base, id: 'b2', rep: '', skip: false, start: false };
  const badStartLoad = normalizeItemTypes({ ...base, id: 'b3', start: 123 });
  assert.equal('start' in badStartLoad, false, 'load() 経由の normalizeItemTypes でも不正な start を外す');

  const r = sanitizeIncomingItems([bad, badFalsyRep]);
  assert.equal(r.kept.length, 2);
  assert.equal('repDay' in r.kept[0], false);
  assert.equal(r.kept[0].repCount, 0);
  assert.equal('seq' in r.kept[0], false);
  assert.equal('dmid' in r.kept[0], false);
  assert.equal('wcKey' in r.kept[0], false);
  assert.equal('unverified' in r.kept[0], false);
  assert.equal('start' in r.kept[0], false);
  assert.equal('skip' in r.kept[0], false);
  assert.equal(r.kept[1].rep, 'none');
  assert.equal('skip' in r.kept[1], false);
  assert.equal('start' in r.kept[1], false);

  const { put } = await setup();
  assert.equal((await put({ items: [bad] })).status, 400, '補正前なら Worker が 400 で弾く');
  assert.equal((await put({ items: [badFalsyRep] })).status, 400, 'falsy 不正値も補正前なら Worker が 400 で弾く');
  assert.equal((await put({ items: JSON.parse(JSON.stringify(r.kept)) })).status, 201, '補正後は保存できる');
});

test('読み込み: 保存データが壊れて読めなかったときは、旧 cf-known-rev を引き継がない（空データでの上書きを防ぐ）', () => {
  const mem = new Map([['k', '{broken json'], ['cf-known-rev', '5']]);
  const ctx = loadAppFunctions(['load', 'cfKnownRev', 'tidyTrash', 'normalizeTrash'], {
    KEY: 'k', CF_REV_KEY: 'cf-known-rev',
    store: { get: (k) => (mem.has(k) ? mem.get(k) : null), set: (k, v) => { mem.set(k, String(v)); } },
    toast() {}, writeDb() {},
    db: { items: [], trash: [], completions: [], settings: {} },
    _unreadableRaw: null, _dbRev: undefined, _dbKnownAt: undefined, _dbDirty: undefined, _dbPending: undefined,
  });
  ctx.load();
  assert.equal(ctx.cfKnownRev(), null, '壊れたデータを読めなかった後は版を引き継がない');
});

test('読み込み: 他タブからの reloadFromStorage は _editSeq を進め、進行中の古い送信の markClean で他タブの未送信フラグを消さない（R-03）', () => {
  const mem = new Map();
  const ctx = loadAppFunctions(['load', 'reloadFromStorage', 'markClean', 'hasUnsyncedChanges', 'normalizeItemTypes', 'cleanCatReminders', 'cleanCatColors', 'adoptCompletions', 'cleanCompletions', 'tidyTrash', 'normalizeTrash'], {
    KEY: 'k',
    store: { get: (k) => (mem.has(k) ? mem.get(k) : null), set: (k, v) => { mem.set(k, String(v)); } },
    toast() {}, writeDb() {},
    db: { items: [], trash: [], completions: [], settings: {} },
    WC: { wcCleanExcluded: () => [] }, TT: { clean: () => ({}) },
    _unreadableRaw: null, _dbRev: '1', _dbKnownAt: null, _dbDirty: false, _dbPending: [], _editSeq: 0,
  });
  const markBefore = ctx._editSeq;
  ctx.reloadFromStorage(JSON.stringify({ items: [base], _localRev: '1', _localDirty: true }));
  assert.equal(ctx.hasUnsyncedChanges(), true);
  ctx.markClean(markBefore); // 古い送信の完了
  assert.equal(ctx.hasUnsyncedChanges(), true, '古い mark での markClean は他タブ由来の未送信フラグを消さない');
});
