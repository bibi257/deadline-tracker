// WebClass ページを開いたことだけを Background へ伝える軽量・非破壊トリガー。
// 他の WebClass 拡張機能と共存するため、DOM・CSS・window グローバル変数は一切変更しない。
(() => {
  'use strict';
  try {
    if (window.top !== window) return; // iframe 内からは重複通知しない
    chrome.runtime.sendMessage({ type: 'dt-wc:page-opened', url: location.href }).catch(() => {});
  } catch { /* 拡張再読み込み直後などの一時エラーは無視 */ }
})();
