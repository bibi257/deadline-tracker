// アプリの名前（v5.0で「期日帳」に変更。旧名は締切トラッカー）。
// 画面の見出し・タブの題名・PWA の名前・プライバシーポリシーが新しい名前になっていること、
// 外に出る名前（メール・購読カレンダー・Discord・ウィジェット）と基盤の名前は PR4 まで・変えないものとして残っていることを確かめる。
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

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
  assert.match(html, /＋ 予定を登録/);
  assert.doesNotMatch(html, /締切を登録/);
  const manifest = JSON.parse(readFileSync(new URL('../../manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(manifest.shortcuts[0].name, '予定を登録');
  const sw = readFileSync(new URL('../../service-worker.js', import.meta.url), 'utf8');
  assert.match(sw, /deadline-tracker-/, 'CACHE_NAME の接頭辞は変えない');
});
