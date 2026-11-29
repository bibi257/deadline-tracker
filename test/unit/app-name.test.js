// アプリの名前（v5.0で「期日帳」に変更。旧名は締切トラッカー）。
// 画面の見出し・タブの題名・PWA の名前・プライバシーポリシーが新しい名前になっていること（v5.0）、
// 外に出る名前（メール・購読カレンダー・Discord）は worker/src/brand.js の APP_NAME から作ること（v5.1）、
// 基盤の名前（リポジトリ・Worker・localStorage のキーなど）は変えないものとして残っていることを確かめる。
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_NAME } from '../../worker/src/brand.js';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('アプリ名（Worker）: APP_NAME は「期日帳」の1つだけ。外に出る文言の出どころは brand.js に揃う', () => {
  assert.equal(APP_NAME, '期日帳');
  // メール・Discord・購読カレンダー・フィードは、名前を直接書かず APP_NAME を使う（名前を変えても漏れないように）
  for (const f of ['mail', 'digest', 'ics', 'discord-import', 'feed']) {
    assert.match(read(`worker/src/${f}.js`), /from '\.\/brand\.js'/, `${f}.js が brand.js を読む`);
  }
  // Worker の中に、旧名の「締切トラッカー」は残さない（旧名の読み取りはウィジェットだけ）
  for (const f of ['mail', 'digest', 'ics', 'discord-import', 'feed', 'review']) {
    assert.doesNotMatch(read(`worker/src/${f}.js`), /締切トラッカー/, `${f}.js に旧名が残っている`);
  }
});

test('アプリ名（ウィジェット）: 購読カレンダーは新旧どちらの名前でも探す。未購読の案内は新しい名前', () => {
  const src = read('widgets/scriptable/deadlines.js');
  assert.match(src, /const CAL_NAMES = \['期日帳', '締切トラッカー'\];/);
  assert.match(src, /CAL_NAMES\.includes\(c\.title\)/);
});

test('アプリ名: 画面の題名・見出し・PWA の名前が「期日帳」（旧名の「締切トラッカー」は残さない）', () => {
  const html = read('index.html');
  assert.match(html, /<title>期日帳<\/title>/, '<title>');
  assert.match(html, /<h1 class="brand">期日帳<\/h1>/, 'ヘッダーの見出し');
  assert.match(html, /<meta name="apple-mobile-web-app-title" content="期日帳">/, 'ホーム画面に追加したときの名前');
  assert.doesNotMatch(html, /締切トラッカー/, 'index.html に旧名が残っている');

  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.name, '期日帳');
  assert.equal(manifest.short_name, '期日帳');
  assert.doesNotMatch(read('manifest.webmanifest'), /締切トラッカー/, 'manifest に旧名が残っている');
});

test('アプリ名: プライバシーポリシーは「期日帳」を名乗り、旧名は括弧の中で1度だけ書く', () => {
  const privacy = read('privacy.html');
  assert.match(privacy, /<h1>期日帳 プライバシーポリシー<\/h1>/);
  assert.match(privacy, /「期日帳」（旧名：締切トラッカー。以下「本アプリ」）/);
});

test('アプリ名: 基盤の名前（localStorage のキー・Worker 名など）は変えない', () => {
  assert.match(read('js/app-store.js'), /KEY="deadline-tracker-v1"/, 'localStorage のキー');
  assert.match(read('package.json'), /"name": "deadline-tracker"/, 'package.json の name');
});

test('登録ボタンと manifest の shortcuts は「予定を登録」。CACHE_NAME の接頭辞は基盤の名前のまま', () => {
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  assert.match(html, /<span class="fab-plus"[^>]*>＋<\/span>/);
  assert.match(html, /<span class="fab-text">予定を登録<\/span>/);
  assert.doesNotMatch(html, /締切を登録/);
  const manifest = JSON.parse(readFileSync(new URL('../../manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(manifest.shortcuts[0].name, '予定を登録');
  const sw = readFileSync(new URL('../../service-worker.js', import.meta.url), 'utf8');
  assert.match(sw, /deadline-tracker-/, 'CACHE_NAME の接頭辞は変えない');
});
