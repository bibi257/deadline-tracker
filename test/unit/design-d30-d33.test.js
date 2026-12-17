// D30〜D33 の見た目・アクセシビリティ要件の再発を防ぐ。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const jsFiles = (dir = 'js') => readdirSync(new URL(`../../${dir}/`, import.meta.url), { withFileTypes: true })
  .flatMap((entry) => entry.isDirectory() ? jsFiles(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]);

test('D30: 自動割り当ての色順は赤（濃・中・淡）を含まない', () => {
  const source = read('js/app-view.js');
  const palette = JSON.parse(/var CAT_PALETTE=(\[[^\]]*\])/.exec(source)[1]);
  const ctx = {};
  vm.runInNewContext(source.split('\n').filter((line) => /^var AUTO_(ORDER|SEQ)=/.test(line)).join('\n') + '\nthis.seq=AUTO_SEQ;', ctx);
  assert.equal(ctx.seq.length, 33);
  assert.ok(!ctx.seq.includes(0));
  assert.ok(!ctx.seq.includes(12));
  assert.ok(!ctx.seq.includes(24));
  assert.deepEqual([palette[0], palette[12], palette[24]], ['#7E2A31', '#B2343E', '#CD7A81']);
});

test('D30: 授業用の色順は36色で重複せず、既知の題名の色を保つ', () => {
  const source = read('js/app-view.js');
  const palette = JSON.parse(/var CAT_PALETTE=(\[[^\]]*\])/.exec(source)[1]);
  const ctx = {};
  vm.runInNewContext(source.split('\n').filter((line) => /^var TT_SEQ=/.test(line)).join('\n') + '\nthis.seq=TT_SEQ;', ctx);
  const seq = Array.from(ctx.seq);
  assert.equal(seq.length, 36);
  assert.equal(new Set(seq).size, 36);
  // D30 前の順で「数学」は index 10 → palette[19]。
  assert.equal(palette[seq[10]], '#22A8C3');
  assert.match(read('js/app-timetable.js'), /TT_SEQ\[TT\.colorIndex\(cls\.title, TT_SEQ\.length\)\]/);
});

test('D31: 滞留は文字だけで示し、超過カードのメーターと赤い左面を表示しない', () => {
  const css = read('css/styles.css'), view = read('js/app-view.js');
  assert.match(css, /\.card\.over \.rail\{display:none\}/);
  assert.match(css, /\.card\.stale \.left\{background-image:repeating-linear-gradient/);
  assert.match(view, /<b>滞留<\/b> '\+overdueDays/);
  assert.match(css, /\.stale-note\{font-size:var\(--font-size-s\);color:var\(--color-status-overdue-text\);margin:6px 0 0;line-height:1\.5\}/);
});

test('D32: js/ の全ファイルから定期・注意の絵文字表記をなくす', () => {
  for (const path of jsFiles()) assert.doesNotMatch(read(path), /🔁|⚠️/, `${path} に対象の絵文字が残っている`);
});

test('D33: 通知チップを1行の6列に並べ、短い表示と元の日数の読み上げ名を保つ', () => {
  const css = read('css/styles.css'), settings = read('js/app-settings.js');
  assert.match(css, /\.rem-row\{[^}]*display:grid;grid-template-columns:auto repeat\(6,minmax\(0,1fr\)\)/);
  assert.match(settings, /通知（何日前）/);
  assert.match(settings, /b\.setAttribute\("aria-label", n===0\?"当日":n===1\?"前日":n\+"日前"\)/);
});
