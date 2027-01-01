import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const read=(f)=>readFileSync(new URL(`../../${f}`,import.meta.url),'utf8');
const ctx=vm.createContext({}); vm.runInContext(read('js/app-datepick.js'),ctx);
const {ddateCells,ddateOffsetKey,ddateAddMonths,enhanceDate}=ctx;
test('ddateCells: 月曜始まりではなく日曜始まりの42マス。月初・末を含む',()=>{
  const c=Array.from(ddateCells(2026,11));
  assert.equal(c.length,42); assert.equal(c[0].key,'2026-11-29'); assert.equal(c[2].key,'2026-12-01'); assert.equal(c[33].key,'2027-01-01');
  assert.equal(c.filter(x=>x.current).length,31);
});
test('ddateOffsetKey: 月末・年末・うるう年を正しく繰り上げる',()=>{
  assert.equal(ddateOffsetKey(new Date(2026,11,20),0),'2026-12-20');
  assert.equal(ddateOffsetKey(new Date(2026,11,31),1),'2027-01-01');
  assert.equal(ddateOffsetKey(new Date(2024,1,28),1),'2024-02-29');
  assert.equal(ddateOffsetKey(new Date(2026,11,20),7),'2026-12-27');
  assert.equal(ddateOffsetKey(new Date(2026,11,28),7),'2027-01-04');
});
test('ddateAddMonths: PageUp/PageDown で月末を丸め、年をまたいでも正しく計算する（#256）',()=>{
  assert.equal(ddateAddMonths(2026,0,31,1),'2026-02-28');
  assert.equal(ddateAddMonths(2024,0,31,1),'2024-02-29');
  assert.equal(ddateAddMonths(2026,2,31,-1),'2026-02-28');
  assert.equal(ddateAddMonths(2026,0,15,-1),'2025-12-15');
  assert.equal(ddateAddMonths(2026,11,31,1),'2027-01-31');
});
test('ddateCells: 2026年12月1日は火曜列（週が行、曜日が列）に配置される',()=>{
  const cells=Array.from(ddateCells(2026,11)), first=cells.findIndex(x=>x.key==='2026-12-01');
  assert.equal(first%7,2,'日曜始まりの火曜列');
  const src=read('js/app-datepick.js');
  const css=read('css/styles.css');
  assert.match(src,/weeks\.appendChild\(row\)[\s\S]*?weeks\.lastChild\.appendChild\(b\)/,'日付ボタンは週の行に追加する');
  assert.match(css,/\.mdate-weekdays,\.mdate-week\{display:grid;grid-template-columns:repeat\(7,minmax\(0,1fr\)\)/,'見出しと各週を7列で描画する');
});
test('ddateCells: うるう年の2月を正しく計算する',()=>{
  const c=Array.from(ddateCells(2024,1)); assert.equal(c.filter(x=>x.current).length,29); assert.ok(c.some(x=>x.key==='2024-02-29'));
});
test('enhanceDate: DOM が無い環境では何もしない',()=>assert.doesNotThrow(()=>enhanceDate(null)));
test('登録ダイアログと回移動の日付欄を自作ピッカーに渡す',()=>{
  const d=read('js/app-dialog.js'),v=read('js/app-view.js');
  assert.match(d,/\[\["fStart","startDateLabel"\],\["fDate","dueLabel"\]\][\s\S]*?enhanceDate/);
  assert.match(v,/enhanceDate\(inp0,\{labelledby:labelId\}\)/);
  assert.match(v,/inp\.openDatePicker\(\)/);
  assert.match(read('js/app-sync.js'),/\.mdate-btn\[aria-expanded="true"\]/);
  assert.match(read('js/app-datepick.js'),/aria-current","date"/);
  assert.match(read('js/app-datepick.js'),/PageUp/);
  assert.match(read('css/styles.css'),/\.two>\.mdate/);
  assert.match(read('css/styles.css'),/\.two>\.field:has\(\.mdate-btn\[aria-expanded="true"\]\)/);
  assert.match(read('index.html'),/<script src="js\/app-datepick\.js\?v=dev"><\/script>/);
});
test('日付ピッカー: 上部に 今日 / 明日 / 1週間後 のショートカットピルと 今月へ戻る を備え、見出しの今日ボタンは残さない',()=>{
  const src=read('js/app-datepick.js');
  const css=read('css/styles.css');
  assert.match(src,/mdate-shortcuts/);
  assert.match(src,/mdate-sc/);
  assert.match(src,/\["今日",0\],\["明日",1\],\["1週間後",7\]/);
  assert.match(src,/mdate-jump/);
  assert.match(src,/今月へ戻る/);
  assert.match(src,/render\(true\);var b=grid\.querySelector\("\.today"\);if\(b\)b\.focus\(\);syncActions\(\);/,'今月へ戻るで focusout が閉じてしまわないよう focus 後に hidden にする');
  assert.doesNotMatch(src,/todayBtn/);
  assert.match(css,/\.mdate-shortcuts\{/);
  assert.match(css,/\.mdate-sc\{[^}]*white-space:nowrap/);
  assert.match(css,/\.mdate-jump\{/);
});

