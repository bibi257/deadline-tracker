// スマホの誤操作対策：ダブルタップでの拡大・入力欄の自動拡大を抑え、ピンチでの拡大は残しているかを確かめる。
// あわせて、全端末（PC を含む）でスクロールバーを隠す指定も、ここで見る。
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
const CSS = read('css/styles.css');
const HTML = read('index.html');

/** セレクタ sel の、最初のルールの中身（{} の内側）を返す。from 以降から探す */
function body(sel, from = 0) {
  const i = CSS.indexOf(sel + '{', from);
  assert.notEqual(i, -1, `${sel} のルールがない`);
  const start = i + sel.length + 1;
  return CSS.slice(start, CSS.indexOf('}', start));
}

/** (pointer:coarse) のうち、入力欄の対策（--font-size-input-touch）を入れたブロックの位置。ブロック内の並び順には頼らない */
const coarse = CSS.lastIndexOf('@media (pointer:coarse){', CSS.indexOf('font-size:var(--font-size-input-touch)'));
/** コメントを除いた CSS（書式やコメントの文言に頼らず、指定だけを見るため） */
const RULES = CSS.replace(/\/\*[\s\S]*?\*\//g, '');

test('スマホ: 全要素でダブルタップ拡大を止める', () => {
  assert.match(CSS, /\*\{[^}]*touch-action:\s*manipulation/);
});

test('スクロールバーは、PC・スマホを問わず隠す（メディアクエリの外の * の指定）', () => {
  const top = RULES.slice(0, RULES.indexOf('@media'));
  assert.match(top, /(^|[};\s])\*\s*\{[^}]*scrollbar-width\s*:\s*none/);
  assert.match(top, /\*::-webkit-scrollbar\s*\{[^}]*display\s*:\s*none/);
  // スクロールバーの指定は、この全体の2つだけ（端末ごとのブロックや .tabs などに重ねて書かない）
  assert.equal((RULES.match(/scrollbar/g) || []).length, 2);
});

test('スマホ: 指で操作する端末では、文字を打つ欄を 16px にして自動拡大を防ぐ', () => {
  const block = CSS.slice(coarse, CSS.indexOf('\n}', coarse));
  for (const sel of ['input[type=text]', 'input[type=date]', 'input[type=time]', 'select', 'textarea']) {
    assert.ok(block.includes(sel), `${sel} が対象にない`);
  }
  assert.ok(!block.includes('type=file') && !block.includes('type=color'));
  assert.match(block, /font-size:\s*var\(--font-size-input-touch\)\s*!important/);
  assert.match(CSS, /--font-size-input-touch:\s*16px/);
});

test('スマホ: ピンチでの拡大は止めない（viewport で拡大を禁じない）', () => {
  const vp = HTML.match(/<meta name="viewport" content="([^"]*)"/)[1];
  assert.doesNotMatch(vp, /user-scalable\s*=\s*(no|0)\b/);
  const max = vp.match(/maximum-scale\s*=\s*([\d.]+)/);
  if (max) assert.ok(Number(max[1]) > 1, `maximum-scale=${max[1]} では拡大できない`);
});
