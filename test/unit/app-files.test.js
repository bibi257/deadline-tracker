// 画面のスクリプトを機能ごとのファイル（app-*.js）に分けたあとの構造を守る。
// 再発検出: 新しいファイルを足したときに index.html・service-worker.js・APP_SCRIPTS のどれかを直し忘れる／
// 分けたファイルが即時関数で包まれて名前が共有できなくなる／同じ名前を2つのファイルで宣言して、後から読んだほうで黙って上書きされる／
// 名前が window の既存の名前（location・name など）とぶつかって、ブラウザの機能を壊す。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { APP_SCRIPTS } from '../../scripts/build.mjs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
// 分けたファイル：app-*.js のうち app-calc.js（即時関数で DTCalc だけを出す）を除き、app.js を含める
const SPLIT = APP_SCRIPTS.filter((f) => (f.startsWith('app-') && f !== 'app-calc.js') || f === 'app.js');

test('index.html の script の並び（?v= を除く）は APP_SCRIPTS と同じ（読み込み順が一覧と食い違わない）', () => {
  const tags = [...read('index.html').matchAll(/<script src="([^"?]+)\?v=[^"]*"><\/script>/g)].map((m) => m[1]);
  assert.deepEqual(tags, APP_SCRIPTS);
});

test('service-worker.js の CORE_FILES に、画面のスクリプトがすべて入っている（オフラインで開けるように）', () => {
  const core = /const CORE_FILES = \[([\s\S]*?)\];/.exec(read('service-worker.js'));
  assert.ok(core, 'CORE_FILES が見つからない');
  const files = [...core[1].matchAll(/"\.\/([^"]+)"/g)].map((m) => m[1]);
  for (const f of APP_SCRIPTS) assert.ok(files.includes(f), `${f} が CORE_FILES に無い`);
});

test('分けたファイル: 先頭の文は "use strict";（説明のコメントの後）。即時関数で包まない。それ単独で構文として読める', () => {
  for (const f of SPLIT) {
    const src = read(f);
    const body = src.replace(/^(\s*\/\/[^\n]*\n)*/, '');
    assert.match(body, /^"use strict";/, `${f}: 先頭が "use strict"; ではない`);
    assert.doesNotMatch(src, /^\(function/m, `${f}: 即時関数で包んでいる（名前が共有できなくなる）`);
    assert.doesNotMatch(src, /^\}\)\(\);\s*$/m, `${f}: 即時関数の閉じが残っている`);
    new vm.Script(src, { filename: f }); // 構文の誤りがあれば SyntaxError
  }
});

// 行頭の宣言（function・var・let・const）の名前を取り出す。var の1行に並ぶ名前（a=1, b=2）も、深さ0のカンマで分けて取る。
// 文字列とコメントは先に消す（中のカンマや = を名前と取り違えないため）
function topLevelNames(src) {
  const names = [];
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const fn = /^function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(lines[i]);
    if (fn) { names.push(fn[1]); continue; }
    if (!/^(var|let|const)\s/.test(lines[i])) continue;
    let stmt = '';
    for (let j = i; j < lines.length; j++) {
      stmt += `${lines[j]}\n`;
      if (/;\s*(\/\/.*)?$/.test(lines[j])) break;
    }
    const clean = stmt
      .replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""')
      .replace(/^(\s*\/\/[^\n]*)$/gm, '')
      .replace(/\/\/[^\n]*/g, '');
    const decl = clean.replace(/^\s*(var|let|const)\s+/, '');
    let depth = 0, seg = '';
    const segs = [];
    for (const ch of decl) {
      if ('([{'.includes(ch)) depth++;
      if (')]}'.includes(ch)) depth--;
      if (ch === ',' && depth === 0) { segs.push(seg); seg = ''; } else seg += ch;
    }
    segs.push(seg.replace(/;\s*$/, ''));
    for (const s of segs) {
      const m = /^\s*([A-Za-z_$][\w$]*)/.exec(s);
      if (m) names.push(m[1]);
    }
  }
  return names;
}

test('一番上で宣言した名前（function・var）は、ファイルをまたいで重ならない（重なると後のファイルが黙って上書きする）', () => {
  const owner = new Map();
  for (const f of SPLIT) {
    for (const name of topLevelNames(read(f))) {
      assert.ok(!owner.has(name) || owner.get(name) === f, `${name} が ${owner.get(name)} と ${f} の両方で宣言されている`);
      owner.set(name, f);
    }
  }
  assert.ok(owner.has('render') && owner.has('db') && owner.has('playSfx'), '名前を読み取れている（取り出しの確かめ）');
});

test('一番上で宣言した名前は、window の既存の名前（location・name・open など）とぶつからない', () => {
  const WINDOW_NAMES = ['addEventListener', 'alert', 'blur', 'caches', 'close', 'closed', 'confirm', 'console', 'crypto', 'document', 'event', 'fetch', 'find', 'focus', 'frames', 'history', 'length', 'localStorage', 'location', 'name', 'navigator', 'opener', 'origin', 'parent', 'performance', 'print', 'prompt', 'screen', 'scroll', 'self', 'sessionStorage', 'status', 'stop', 'top', 'window', 'open', 'external', 'Image', 'Audio', 'Option', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'matchMedia', 'getComputedStyle', 'requestAnimationFrame', 'postMessage', 'scrollTo', 'scrollBy', 'undefined', 'NaN', 'Infinity', 'eval', 'Date', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Promise', 'Intl', 'Symbol', 'Map', 'Set'];
  const clash = [];
  for (const f of SPLIT) for (const name of topLevelNames(read(f))) if (WINDOW_NAMES.includes(name)) clash.push(`${name}（${f}）`);
  assert.deepEqual(clash, [], '窓の既存の名前と同じ宣言がある');
});
