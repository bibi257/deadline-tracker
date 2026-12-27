// Discord から AI が足した項目（src: 'discord-ai'）をアプリで扱う部分（docs/DISCORD-IMPORT.md のフェーズ5）:
// 削除の記録（dcDropped）、未確認の項目の表示（根拠・確度など）。データはすべて架空。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadAppFunctions } from '../support/appFns.js';
import { newOnly } from '../../worker/src/discord-import.js';

const calcCtx = vm.createContext({});
vm.runInContext(readFileSync(new URL('../../js/app-calc.js', import.meta.url), 'utf8'), calcCtx);
const { dcCleanDropped, dcDropAdd, dcDropUndo, DC_DROPPED_MAX } = calcCtx.DTCalc;

const AI = { id: 'dc1', title: '架空の提出', due: '2026-12-01T14:59:00.000Z', allDay: true, src: 'discord-ai', unverified: true, dmid: '1000000000000000001', ev: '12/1 までに提出', conf: 'low', aiNote: '「月初」とだけある', sender: '架空さん', srv: '架空サーバー', memo: '根拠：12/1 までに提出' };

test('dcCleanDropped: 数字だけの文字列を残し、重複を除き、上限を超えたら古いものから捨てる', () => {
  assert.deepEqual([...dcCleanDropped(['1', '1', 'x', 5, null, '2', '12345678901234567890123456'])], ['1', '2']);
  for (const bad of [null, undefined, 'x', { a: 1 }]) assert.deepEqual([...dcCleanDropped(bad)], []);
  const many = Array.from({ length: DC_DROPPED_MAX + 3 }, (_, i) => String(i + 1));
  const out = dcCleanDropped(many);
  assert.equal(out.length, DC_DROPPED_MAX);
  assert.equal(out[0], '4');
});

test('dcDropAdd・dcDropUndo: dmid のある項目だけ記録し、元に戻すときは足した分を取り除く。前からあった記録は残す', () => {
  const r = dcDropAdd(['9'], AI);
  assert.equal(r.added, true);
  assert.deepEqual([...r.list], ['9', AI.dmid]);
  assert.deepEqual([...dcDropUndo(r.list, AI, r)], ['9']);
  const again = dcDropAdd([AI.dmid], AI);
  assert.equal(again.added, false);
  assert.deepEqual([...dcDropUndo(again.list, AI, again)], [AI.dmid]);
  // dmid のない（ふつうの）項目は何も記録しない
  assert.equal(dcDropAdd([], { id: 'd1', title: 't' }).added, false);
  assert.equal(dcDropAdd([], { id: 'd2', dmid: 'abc' }).added, false);
});

const fullList = () => Array.from({ length: DC_DROPPED_MAX }, (_, i) => String(i + 1));

test('dcDropAdd・dcDropUndo: 上限のときに足すと一番古い記録を捨てるが、元に戻すとその記録も戻る', () => {
  const full = fullList();
  const atCap = dcDropAdd(full, AI);
  assert.deepEqual([...atCap.evicted], ['1']);
  assert.equal(atCap.list.length, DC_DROPPED_MAX);
  assert.deepEqual([...dcDropUndo(atCap.list, AI, atCap)], full);
});

function appWith(items, dcDropped = []) {
  const toasts = [];
  const ctx = loadAppFunctions(['undoDcDropWithTrash', 'deleteItem', 'moveToTrash', 'undoDelete', 'restoreFromTrash', 'purgeTrashItem', 'commitChange',
    'unskipMovedFrom', 'occurrenceShownAgain', 'rewindToOccurrence', 'skipOccurrenceQuiet', 'unskipOccurrenceQuiet', 'keyMD'], {
    db: { items, trash: [], wcExcluded: [], dcDropped },
    WC: { wcExcludeForDelete: (ex) => ({ excluded: ex, addedDue: null, prev: null }), wcRestoreAfterDelete: (ex) => ex },
    save() {}, render() {}, playSfx() {}, techoStyle: () => false, scheduleAutoSync() {},
    toast: (m) => toasts.push(m),
  }, ['lastDeleted']);
  return { ctx, toasts };
}

test('削除: AI が足した項目を消すと dcDropped に記録され、次の取り込みで同じ締切は足されない', () => {
  const { ctx } = appWith([{ ...AI }]);
  ctx.deleteItem(AI);
  assert.deepEqual([...ctx.db.dcDropped], [AI.dmid]);
  // ゴミ箱から完全に消したあとも、記録が残るので足されない（Worker の取り込みと同じ判定）
  ctx.purgeTrashItem(ctx.db.trash[0].trashId);
  const next = [{ ...AI, id: 'dc2' }, { ...AI, id: 'dc3', dmid: '1000000000000000002' }];
  const data = JSON.parse(JSON.stringify({ items: ctx.db.items, trash: ctx.db.trash, dcDropped: ctx.db.dcDropped }));
  assert.deepEqual(newOnly(next, data).map((it) => it.id), ['dc3']);
});

test('削除: 「元に戻す」・ゴミ箱からの復元では、その削除で足した記録を取り消す', () => {
  const { ctx } = appWith([{ ...AI }]);
  ctx.deleteItem(AI);
  ctx.undoDelete();
  assert.deepEqual([...ctx.db.dcDropped], []);
  assert.equal(ctx.db.items.length, 1);
  ctx.deleteItem(ctx.db.items[0]);
  ctx.lastDeleted = null; // トーストが消えたあと、ゴミ箱から戻す
  ctx.restoreFromTrash(ctx.db.trash[0].trashId);
  assert.deepEqual([...ctx.db.dcDropped], []);
  assert.equal(ctx.db.items.length, 1);
});

// 1つのメッセージから2件（a・b）できた場合。上限まで記録がある状態で両方を消し、どちらの順番で戻しても、
// 削除の前の記録（捨てた一番古い記録を含む）に戻ること。1件だけ戻したあいだは、残りの1件のために記録を残すこと
for (const order of [['dcA', 'dcB'], ['dcB', 'dcA']]) {
  test(`削除: 同じ元メッセージの2件を消して ${order.join('→')} の順に戻すと、削除の前の記録に戻る`, () => {
    const full = fullList();
    const { ctx } = appWith([{ ...AI, id: 'dcA' }, { ...AI, id: 'dcB' }], full);
    ctx.deleteItem(ctx.db.items[0]);
    ctx.deleteItem(ctx.db.items[0]);
    ctx.lastDeleted = null; // トーストが消えたあと、ゴミ箱から戻す
    const restore = (id) => ctx.restoreFromTrash(ctx.db.trash.find((t) => t.item.id === id).trashId);
    restore(order[0]);
    assert.ok(ctx.db.dcDropped.includes(AI.dmid), '1件目を戻したあいだは、残りの1件のために記録を残す');
    // 残りの1件がゴミ箱から消えても、取り込みは足さない（一覧に戻した1件は除き、記録だけで止まることを見る）
    const onlyRecord = JSON.parse(JSON.stringify({ items: [], trash: [], dcDropped: ctx.db.dcDropped }));
    assert.deepEqual(newOnly([{ ...AI, id: 'dcC' }], onlyRecord), []);
    restore(order[1]);
    assert.deepEqual([...ctx.db.dcDropped], full);
  });
}

test('削除: 同じ元メッセージの2件を消し、ゴミ箱から1件目を戻してから、トーストの「元に戻す」で2件目を戻しても、削除の前の記録に戻る', () => {
  const full = fullList();
  const { ctx } = appWith([{ ...AI, id: 'dcA' }, { ...AI, id: 'dcB' }], full);
  ctx.deleteItem(ctx.db.items[0]); // a（上限なので、一番古い記録を捨てる）
  ctx.deleteItem(ctx.db.items[0]); // b（トーストの「元に戻す」の対象）
  ctx.restoreFromTrash(ctx.db.trash.find((t) => t.item.id === 'dcA').trashId);
  ctx.undoDelete();
  assert.deepEqual([...ctx.db.dcDropped], full);
  assert.equal(ctx.db.trash.length, 0);
});

test('削除: 引き継ぎ先がすでに取り消しの役目を持っていても、捨てた記録は両方戻る', () => {
  // 同期などで途中に記録が消え、同じ元メッセージの2件の削除が、どちらも記録を足した（そして古い記録を捨てた）場合
  const { ctx } = appWith([]);
  ctx.db.dcDropped = [AI.dmid, '5'];
  ctx.db.trash = [
    { trashId: 't1', item: { ...AI, id: 'dcA' }, dcDropAdded: true, dcDropEvicted: ['1'] },
    { trashId: 't2', item: { ...AI, id: 'dcB' }, dcDropAdded: true, dcDropEvicted: ['2'] },
  ];
  ctx.restoreFromTrash('t1');
  ctx.restoreFromTrash('t2');
  assert.deepEqual([...ctx.db.dcDropped].sort(), ['1', '2', '5']);
});

test('削除: ふつうの項目（dmid なし）は何も記録しない', () => {
  const it = { id: 'd1', title: '手で登録', due: '2026-12-01T00:00:00.000Z' };
  const { ctx } = appWith([it]);
  ctx.deleteItem(it);
  assert.deepEqual([...ctx.db.dcDropped], []);
});

test('aiInfoHtml: 根拠・確度・補足・送り主・サーバーを出し、文字は必ずエスケープする', () => {
  const ctx = loadAppFunctions(['escHtml', 'aiInfoHtml'], {}, ['CONF_LABEL']);
  const html = ctx.aiInfoHtml({ ...AI, ev: '<img src=x onerror=alert(1)>', conf: 'low' });
  assert.ok(html.includes('読み取りの根拠'));
  assert.ok(html.includes('確度 低') && html.includes('class="ai-conf low"'));
  assert.ok(html.includes('「月初」とだけある') && html.includes('架空さん') && html.includes('架空サーバー'));
  assert.ok(!html.includes('<img') && html.includes('&lt;img'));
  // 想定外の確度は出さない（属性にも入れない）。空の欄は行ごと出さない
  const odd = ctx.aiInfoHtml({ ev: '根拠', conf: 'toString" onclick="x', sender: '' });
  assert.ok(!odd.includes('確度') && !odd.includes('onclick') && !odd.includes('送り主'));
});
