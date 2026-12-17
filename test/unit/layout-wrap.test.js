// 狭い画面（320px）などで見つけた崩れの直しについて、CSS の規則が残っているかだけを確かめる（描画や幅は確かめない。見た目は画面で確認する）。
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const CSS = readFileSync(new URL('../../css/styles.css', import.meta.url), 'utf8');
/** セレクタがちょうど sel の1行の規則の中身（最初の1件）。セレクタや書き方を変えたら、このテストも合わせて直す */
function rule(sel) {
  const i = CSS.indexOf('\n' + sel + '{');
  assert.ok(i >= 0, `${sel} の規則がない（styles.css のセレクタを変えたら、このテストも直す）`);
  return CSS.slice(i, CSS.indexOf('}', i));
}

test('CSS：かんたん入力の「登録へ」は右の角を丸め、欄の角の枠線を覆わない', () => {
  assert.match(rule('.quick button'), /border-radius:0 calc\(var\(--radius-element\) - 1px\) calc\(var\(--radius-element\) - 1px\) 0/);
});

test('CSS：設定のカテゴリの行だけ名前を縮めない。折り返さない行（ゴミ箱など）の名前は縮む', () => {
  const wrap = rule('.cat-row-wrap .cat-name');
  assert.match(wrap, /flex:1 0 auto/);
  assert.match(wrap, /max-width:100%/);
  assert.match(rule('.cat-row-wrap'), /flex-wrap:wrap/);
  assert.match(rule('.cat-name'), /flex:1;/);
});

test('CSS：一覧の下の書き出しボタンと .act-lg は、最後の1文字だけを次の行に落とさない', () => {
  const r = rule('.list-foot .act,.act-lg');
  assert.match(r, /text-wrap:balance/);
  assert.match(r, /word-break:auto-phrase/);
});

test('CSS：滞留の注意文は、末尾だけを次の行に落とさない', () => {
  const r = rule('.card .stale-note');
  assert.match(r, /text-wrap:pretty/);
  assert.match(r, /word-break:auto-phrase/);
});
