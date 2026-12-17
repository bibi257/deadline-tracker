// Offscreen Document：DOMParser を使って HTML 文字列を安全に静的解析する（リモート JS は一切実行されない）。
import { MSG } from './constants.js';
import { adapterRegistry } from './adapters/index.js';

const parser = new DOMParser();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen' || message.type !== MSG.parseHtml) return false;
  try {
    const adapter = adapterRegistry.get(message.adapterId);
    if (!adapter) {
      sendResponse({ ok: false, error: `未知のアダプター: ${message.adapterId}` });
      return false;
    }
    const doc = message.html ? parser.parseFromString(message.html, 'text/html') : null;
    let data = null;
    if (message.method === 'detectLoginRequired') {
      data = adapter.detectLoginRequired({ ...(message.args || {}), doc });
    } else if (message.method === 'parseCourseList') {
      data = adapter.parseCourseList(doc, message.args || {});
    } else if (message.method === 'parseCoursePage') {
      data = adapter.parseCoursePage(doc, message.args || {});
    } else if (message.method === 'parseDetailPage') {
      data = adapter.parseDetailPage(doc, message.args || {});
    } else {
      sendResponse({ ok: false, error: `未知の解析メソッド: ${message.method}` });
      return false;
    }
    sendResponse({ ok: true, data });
  } catch (e) {
    sendResponse({ ok: false, error: e?.message || String(e) });
  }
  return false;
});
