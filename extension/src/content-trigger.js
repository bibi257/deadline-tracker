// WebClass ページを開いたことだけを Background へ伝える軽量・非破壊トリガー。
// 他の WebClass 拡張機能と共存するため、DOM・CSS・window グローバル変数は一切変更しない。
// ※ chrome.scripting.registerContentScripts は古典スクリプトとして実行されるため、constants.js を import せず名前空間文字列を直接使う。
(() => {
  'use strict';
  try {
    if (window.top !== window) return; // iframe 内からは重複通知しない
    // ログイン画面自体では自動トリガーを発火させず、ログイン切れ誤計上や直後のクールダウン抑止を防ぐ
    if (/\/login(?:\.php|\/|$)/i.test(location.pathname)) return;
    if (document.querySelector('input[type="password"], form[action*="login"]')) return;
    chrome.runtime.sendMessage({ type: 'dt-wc:page-opened', url: location.href }).catch(() => {});
  } catch { /* 拡張再読み込み直後などの一時エラーは無視 */ }
})();
