// 狭い画面（320px）での崩れの再発を見張る：CSS の該当の規則が残っているかを確かめる。
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const CSS = readFileSync(new URL('../../css/styles.css', import.meta.url), 'utf8');
/** セレクタがちょうど sel の規則の中身（最初の1件） */
function rule(sel) {
  const i = CSS.indexOf('\n' + sel + '{');
  assert.ok(i >= 0, `${sel} の規則がない`);
  return CSS.slice(i, CSS.indexOf('}', i));
}

test('かんたん入力の「登録へ」は右の角を丸め、欄の角の枠線を覆わない', () => {
  assert.match(rule('.quick button'), /border-radius:0 calc\(var\(--radius-element\) - 1px\) calc\(var\(--radius-element\) - 1px\) 0/);
});

test('設定のカテゴリ名は縮めない（「サブスクな／ど」と割れない）。長すぎる名前だけ幅の中で折り返す', () => {
  const r = rule('.cat-name');
  assert.match(r, /flex:1 0 auto/);
  assert.match(r, /max-width:100%/);
  assert.match(rule('.cat-row-wrap'), /flex-wrap:wrap/);
});

test('一覧の下の書き出しボタンは、最後の1文字だけを次の行に落とさない', () => {
  const r = rule('.list-foot .act,.act-lg');
  assert.match(r, /text-wrap:balance/);
  assert.match(r, /word-break:auto-phrase/);
});

test('滞留の注意文は、末尾だけを次の行に落とさない', () => {
  const r = rule('.card .stale-note');
  assert.match(r, /text-wrap:pretty/);
  assert.match(r, /word-break:auto-phrase/);
});
