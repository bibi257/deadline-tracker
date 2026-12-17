// 自作のプルダウン（memo-style）：キーボードの動き（mselMove・mselTypeahead）と、元の select の置き換えの見張り。
// 再発検出: 置き換えの漏れ（select が直接残る）／ラベルの中に押せる部品を置いて、一覧を押すとまた開く／
// 編集中に再読み込みが入って一覧が消える（editingBusy の見張り）。
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');

/* js/app-select.js を、空の context に読み込む（先頭で document に触れないので、これだけで読める） */
const ctx = vm.createContext({});
vm.runInContext(read('js/app-select.js'), ctx);
const { mselMove, mselTypeahead } = ctx;

test('mselMove: ↑↓ は1つずつ動き、端で止まる（回り込まない）', () => {
  assert.equal(mselMove('ArrowDown', 0, 3), 1);
  assert.equal(mselMove('ArrowDown', 1, 3), 2);
  assert.equal(mselMove('ArrowDown', 2, 3), 2);
  assert.equal(mselMove('ArrowUp', 1, 3), 0);
  assert.equal(mselMove('ArrowUp', 0, 3), 0);
});

test('mselMove: Home・End は最初・最後へ。PageDown・PageUp は10個先・前で、端で止まる', () => {
  assert.equal(mselMove('Home', 2, 5), 0);
  assert.equal(mselMove('End', 1, 5), 4);
  assert.equal(mselMove('PageDown', 0, 30), 10);
  assert.equal(mselMove('PageDown', 25, 30), 29);
  assert.equal(mselMove('PageUp', 25, 30), 15);
  assert.equal(mselMove('PageUp', 5, 30), 0);
});

test('mselMove: 項目が0個のときと、関係ないキーは -1', () => {
  assert.equal(mselMove('ArrowDown', 0, 0), -1);
  assert.equal(mselMove('End', -1, 0), -1);
  for (const k of ['a', 'Enter', ' ', 'Escape', 'Tab']) assert.equal(mselMove(k, 1, 3), -1, k);
});

test('mselTypeahead: 先頭一致で探し、大文字小文字を区別しない。一致が無ければ -1', () => {
  const labels = ['課題', '授業', '手続き', 'その他'];
  assert.equal(mselTypeahead(labels, 'そ', -1), 3);
  assert.equal(mselTypeahead(labels, '授', -1), 1);
  assert.equal(mselTypeahead(labels, 'ゼ', -1), -1);
  assert.equal(mselTypeahead(['Apple', 'banana'], 'B', -1), 1);
  assert.equal(mselTypeahead([], 'a', -1), -1);
});

test('mselTypeahead: 同じ1文字の連打は、今の項目の次の一致へ回る（端は折り返す）', () => {
  const labels = ['alpha', 'apple', 'arc'];
  assert.equal(mselTypeahead(labels, 'a', 0), 1);
  assert.equal(mselTypeahead(labels, 'aa', 1), 2);
  assert.equal(mselTypeahead(labels, 'a', 2), 0);
});

test('mselTypeahead: 続けて打った文字列は、今の項目を含めて探す（「まい」→「毎週」の形）', () => {
  const labels = ['まいにち', 'まいしゅう', 'まいつき'];
  assert.equal(mselTypeahead(labels, 'まい', -1), 0);
  assert.equal(mselTypeahead(labels, 'まい', 0), 0);
  assert.equal(mselTypeahead(labels, 'まいし', 0), 1);
});

/* ---- 置き換えの見張り（index.html・js/・css） ---- */
const html = read('index.html');
const dialogJs = read('js/app-dialog.js');
const syncJs = read('js/app-sync.js');
const jsFiles = readdirSync(new URL('../../js/', import.meta.url)).filter((f) => f.endsWith('.js'));

test('index.html: ラベルの中に select を置かない（押せる部品は、ラベルのどこを押しても届くため）', () => {
  for (const m of html.matchAll(/<label\b[\s\S]*?<\/label>/g)) {
    assert.doesNotMatch(m[0], /<select\b/, m[0].slice(0, 80));
  }
});

test('置き換え漏れの見張り: 登録画面の select の id は、すべて enhanceSelect の対象に入っている', () => {
  for (const id of ['fTpl', 'fCat', 'fRep', 'fRepCount']) {
    assert.match(html, new RegExp(`<select id="${id}"`), `${id} が index.html にある`);
    assert.match(dialogJs, new RegExp(`\\["${id}",`), `${id} が app-dialog.js の enhanceSelect の対象にある`);
  }
  assert.match(dialogJs, /enhanceSelect\(document\.getElementById\(p\[0\]\)/);
});

test('置き換え漏れの見張り: js/ で select を作るファイルは、すべて enhanceSelect を呼ぶ', () => {
  for (const f of jsFiles) {
    const src = read(`js/${f}`);
    if (/<select\b|createElement\(["']select["']\)/.test(src)) {
      assert.match(src, /enhanceSelect\(/, `js/${f} は select を作るなら enhanceSelect で置き換える`);
    }
  }
});

test('js/app-sync.js: 自作のプルダウンを開いている間は、画面の描き直しを待つ（editingBusy）', () => {
  assert.match(syncJs, /\.msel-btn\[aria-expanded="true"\]/);
  assert.match(syncJs, /\.mdate-btn\[aria-expanded="true"\]/);
});

test('js/app-select.js: 名前は3つだけ（enhanceSelect・mselMove・mselTypeahead）。先頭で document に触れない', () => {
  const src = read('js/app-select.js');
  const top = src.split('\n').filter((l) => /^(function|var|let|const)\b/.test(l)).map((l) => l.match(/^(?:function|var|let|const)\s+(\w+)/)[1]);
  assert.deepEqual(top.sort(), ['enhanceSelect', 'mselMove', 'mselTypeahead']);
  assert.match(src, /^"use strict";/m);
  assert.doesNotMatch(src.split('\n').filter((l) => /^\S/.test(l)).join('\n'), /^document\./m);
});
