// Offscreen Document：DOMParser を使って HTML 文字列を安全に静的解析する（リモート JS は一切実行されない）。
import { MSG } from './constants.js';
import { adapterRegistry } from './adapters/index.js';

const parser = new DOMParser();

async function runAdapterMethod(adapter, method, doc, args) {
  if (method === 'detectLoginRequired') return adapter.detectLoginRequired({ ...(args || {}), doc });
  if (method === 'parseCourseList') return adapter.parseCourseList(doc, args || {});
  if (method === 'parseCoursePage') return adapter.parseCoursePage(doc, args || {});
  if (method === 'parseDetailPage') return adapter.parseDetailPage(doc, args || {});
  throw new Error(`未知の解析メソッド: ${method}`);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;
  if (message.type !== MSG.parseHtml && message.type !== MSG.parsePage) return false;

  (async () => {
    const adapter = adapterRegistry.get(message.adapterId);
    if (!adapter) throw new Error(`未知のアダプター: ${message.adapterId}`);
    const doc = message.html ? parser.parseFromString(message.html, 'text/html') : null;

    if (message.type === MSG.parsePage) {
      const loginRequired = !!(await adapter.detectLoginRequired({ ...(message.loginArgs || {}), doc }));
      if (loginRequired || !doc) return { ok: true, loginRequired, data: null };
      const data = await runAdapterMethod(adapter, message.method, doc, message.parseArgs || {});
      return { ok: true, loginRequired: false, data };
    }

    const data = await runAdapterMethod(adapter, message.method, doc, message.args || {});
    return { ok: true, data };
  })()
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));

  return true;
});
