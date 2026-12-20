// 自作の時刻の選択（js/app-timepick.js）：候補の作り方と、元の input type="time" の置き換えの見張り。
// 再発検出: ブラウザの時刻の部品が直接残る（置き換えの漏れ）／ラベルの中に押せる部品を置いて、パネルを押すとまた開く／
// 時と分が別々のボタンに戻る（びびさんの指示「時刻はくっつけて」）。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');

/* 先頭で document に触れないので、空の context に読み込める（enhanceTime は DOM が無ければ何もしない） */
const ctx = vm.createContext({});
vm.runInContext(read('js/app-timepick.js'), ctx);
const { mtimeHours, mtimeMinutes, enhanceTime } = ctx;

test('mtimeHours: 00〜23 の24個（2桁）', () => {
  const h = Array.from(mtimeHours());
  assert.equal(h.length, 24);
  assert.equal(h[0], '00');
  assert.equal(h[9], '09');
  assert.equal(h[23], '23');
});

test('mtimeMinutes: 5分おきの12個。今の分が5分おきでなければ足して並べ直す', () => {
  assert.deepEqual(Array.from(mtimeMinutes('')), ['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55']);
  assert.deepEqual(Array.from(mtimeMinutes('30')).length, 12);
  const m = Array.from(mtimeMinutes('42'));
  assert.equal(m.length, 13);
  assert.equal(m.indexOf('42'), m.indexOf('40') + 1);
  assert.ok(Array.from(mtimeMinutes('59')).includes('59'));
  assert.equal(Array.from(mtimeMinutes('99')).length, 12, '分でない値は足さない');
});

test('enhanceTime: DOM が無い環境では何もしない（例外を出さない）', () => {
  assert.doesNotThrow(() => enhanceTime(null));
});

test('js/app-timepick.js: 名前は3つだけ（enhanceTime・mtimeHours・mtimeMinutes）。先頭で document に触れない', () => {
  const src = read('js/app-timepick.js');
  const top = src.split('\n').filter((l) => /^(function|var|let|const)\b/.test(l)).map((l) => l.match(/^(?:function|var|let|const)\s+(\w+)/)[1]);
  assert.deepEqual(top.sort(), ['enhanceTime', 'mtimeHours', 'mtimeMinutes']);
  assert.match(src, /^"use strict";/m);
  assert.doesNotMatch(src.split('\n').filter((l) => /^\S/.test(l)).join('\n'), /^document\./m);
  // ボタンを開いている間は、画面の描き直しを待つ（editingBusy が見る .msel-btn[aria-expanded]）
  assert.match(src, /btn\.className="msel-btn"/);
  assert.match(src, /aria-expanded/);
});

test('登録画面の時刻の3つの欄は、すべて自作の時刻の選択に置き換える。ラベル（label）の中には置かない', () => {
  const html = read('index.html');
  const dialog = read('js/app-dialog.js');
  for (const [id, lbl] of [['fStartTime', 'startTimeLabel'], ['fTime', 'timeLabel'], ['fEndTime', 'endTimeLabel']]) {
    assert.match(html, new RegExp(`<div class="field [\\w]+"><span id="${lbl}">[^<]+</span><input type="time" id="${id}"`), id);
    assert.match(dialog, new RegExp(`\\["${id}","${lbl}"\\]`), `${id} を enhanceTime に渡す`);
  }
  assert.match(dialog, /enhanceTime\(document\.getElementById\(p\[0\]\),\{labelledby:p\[1\]\}\)/);
  assert.doesNotMatch(html, /<label[^>]*>(?:(?!<\/label>)[\s\S])*type="time"/, 'label の中に時刻の欄がない');
});

test('時間割の設定の時刻も、1つの input type="time" を enhanceTime で置き換える（時と分を別々のプルダウンにしない）', () => {
  const src = read('js/app-timetable.js');
  assert.match(src, /<input type="time" class="'\+cls\+'" required>/);
  assert.match(src, /enhanceTime\(r\.querySelector\("\.tt-s"\)/);
  assert.match(src, /enhanceTime\(r\.querySelector\("\.tt-e"\)/);
  assert.doesNotMatch(src, /tt-hh|tt-mm/);
});

test('アプリの中の input type="time" は、すべて enhanceTime で置き換える（数が合う）', () => {
  const html = read('index.html');
  const tt = read('js/app-timetable.js');
  const inHtml = (html.match(/type="time"/g) || []).length;
  const dialog = read('js/app-dialog.js');
  const listed = (dialog.match(/\["f\w*Time","\w+"\]/g) || []).length;
  assert.equal(inHtml, listed, 'index.html の時刻の欄と、app-dialog.js で置き換える数が同じ');
  assert.equal((tt.match(/type="time"/g) || []).length - (tt.match(/値の置き場は input type="time"/g) || []).length, 1);
});

test('ドラムロール時刻ピッカー: プリセット・ガラス帯・完了ボタン・右端のはみ出し防止を持つ', () => {
  const src = read('js/app-timepick.js');
  const css = read('css/styles.css');
  assert.match(src, /PRESETS=\["09:00","12:00","17:00","23:59"\]/);
  assert.match(src, /mtime-presets/);
  assert.match(src, /mtime-wheel/);
  assert.match(src, /mtime-band/);
  assert.match(src, /mtime-done/);
  assert.match(src, /is-right/);
  assert.match(css, /\.mtime-wheel\{/);
  assert.match(css, /\.mtime-band\{/);
  assert.match(css, /\.mtime-col\{[^}]*scroll-snap-type:y mandatory/);
  assert.match(css, /\.msel\.is-right \.mtime-pop\{left:auto;right:0\}/);
});


test('ドラムロール: 分の一覧を作り直したら、前のスクロール位置ではなく、選んでいる分を帯に合わせる（5分おきでない値が消えると項目がずれ、帯の数字と値が食い違うため）', () => {
  const src = read('js/app-timepick.js');
  const at = src.indexOf('if(minsKey!==lastMinsKey){');
  assert.ok(at >= 0, '分の一覧を作り直す箇所がある');
  const block = src.slice(at, src.indexOf('\n    }', at));
  assert.match(block, /scrollToVal\(colM,\s*p\[1\],\s*false\)/);
  assert.doesNotMatch(block, /^\s*colM\.scrollTop=sm;\s*$/m, '値があるときに、前の位置をそのまま戻さない');
});

test('ドラムロール: 空の欄は、スクロールが止まっても「完了」を押しても値を入れない（任意の「終了」に勝手に 09:00 が入らない）', () => {
  const src = read('js/app-timepick.js');
  const snap = src.slice(src.indexOf('function wireSnap('), src.indexOf('/* パネル：開く・閉じる'));
  assert.doesNotMatch(snap, /if\(!p\s*\|\|/, '空のとき（!p）に put しない');
  assert.equal((snap.match(/if\(p && p\[[01]\]!==v\) put\(/g) || []).length, 2, '時と分のどちらも、値があるときだけ合わせる');
  const done = src.slice(src.indexOf('e.target.closest(".mtime-done")'), src.indexOf('e.target.closest(".mtime-clear")'));
  assert.doesNotMatch(done, /put\(/, '「完了」は値を入れずに閉じる');
});
