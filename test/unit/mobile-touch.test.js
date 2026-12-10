// スマホの誤操作対策：ダブルタップでの拡大・スクロールバー・入力欄の自動拡大を抑え、ピンチでの拡大は残しているかを確かめる。
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
const CSS = read('css/styles.css');
const HTML = read('index.html');

test('スマホ: 全要素でダブルタップ拡大を止め、スクロールバーを隠す', () => {
  assert.match(CSS, /\*\{touch-action:manipulation;scrollbar-width:none\}/);
  assert.match(CSS, /\*::-webkit-scrollbar\{display:none\}/);
});

test('スマホ: 指で操作する端末では、入力欄の文字を 16px 以上にして自動拡大を防ぐ', () => {
  assert.match(CSS, /@media \(hover:none\) and \(pointer:coarse\)\{\s*input[^{]*,select,textarea\{font-size:max\(16px,1em\)!important\}/);
});

test('スマホ: ピンチでの拡大は止めない（viewport で拡大を禁じない）', () => {
  const vp = HTML.match(/<meta name="viewport" content="([^"]*)"/)[1];
  assert.doesNotMatch(vp, /user-scalable\s*=\s*(no|0)/);
  assert.doesNotMatch(vp, /maximum-scale\s*=\s*1(\.0)?\b/);
});
