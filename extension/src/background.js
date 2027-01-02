// MV3 Background Service Worker：スケジュール管理・モジュール実行・Offscreen 解析仲介。
// 取り込みを始めるのは、毎日の自動実行（alarms）とポップアップのボタンだけ。WebClass のページを開いたこと・ログインしたことでは始めない。
import {
  DAILY_ALARM_NAME, DEFAULT_SETTINGS, MSG, MSG_PREFIX, RATE_LIMIT, STORAGE_KEYS,
} from './constants.js';
import { adapterRegistry } from './adapters/index.js';
import { moduleRegistry } from './modules/index.js';
import { runDeadlineSync } from './modules/deadline-sync.js';

let running = false;
let creatingOffscreen = null;

async function loadSettings() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.settings);
  return { ...DEFAULT_SETTINGS, ...(data[STORAGE_KEYS.settings] || {}) };
}

function originPattern(origin) {
  if (!origin) return '';
  try {
    const u = new URL(origin);
    if (u.protocol !== 'https:') return '';
    return `${u.origin}/*`;
  } catch {
    return '';
  }
}

async function ensureAlarm() {
  const existing = await chrome.alarms.get(DAILY_ALARM_NAME);
  if (!existing) {
    await chrome.alarms.create(DAILY_ALARM_NAME, { periodInMinutes: 60 });
  }
}

const OFFSCREEN_TIMEOUT_MS = 15000;

async function ensureOffscreen() {
  const url = chrome.runtime.getURL('src/offscreen.html');
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
    if (contexts.length) return;
  } else if (typeof self !== 'undefined' && typeof self.clients?.matchAll === 'function') {
    const clients = await self.clients.matchAll({ includeUncontrolled: true });
    if (clients.some((c) => c.url === url)) return;
  }
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: 'src/offscreen.html',
      reasons: ['DOM_PARSER'],
      justification: '取得した WebClass の HTML 文字列を安全に静的 DOM 解析するため（スクリプト非実行）。',
    }).catch((e) => {
      // getContexts 非対応ブラウザで既に Offscreen が開いている場合の重複作成エラーは無視する
      if (/single offscreen/i.test(String(e?.message || e))) return;
      throw e;
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

async function closeOffscreenQuietly() {
  try {
    if (typeof chrome.offscreen?.closeDocument === 'function') await chrome.offscreen.closeDocument();
  } catch { /* 既に閉じていれば無視 */ }
}

async function parsePageViaOffscreen({ adapterId, html, method, loginArgs, parseArgs }, timeoutMs = OFFSCREEN_TIMEOUT_MS) {
  await ensureOffscreen();
  let timer = null;
  let timedOut = false;
  try {
    const res = await Promise.race([
      chrome.runtime.sendMessage({
        target: 'offscreen',
        type: MSG.parsePage,
        adapterId,
        html,
        method,
        loginArgs,
        parseArgs,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('Offscreen 解析がタイムアウトしました'));
        }, timeoutMs);
      }),
    ]);
    if (!res || !res.ok) throw new Error(res?.error || 'Offscreen 解析に失敗しました');
    return { loginRequired: !!res.loginRequired, data: res.data ?? null };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (timedOut) await closeOffscreenQuietly();
  }
}

function jstNowParts(ms = Date.now()) {
  const d = new Date(ms + 9 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    day: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    hour: d.getUTCHours(),
  };
}

async function updateBadge(result) {
  try {
    if (result?.ok) {
      await chrome.action.setBadgeText({ text: '' });
    } else if (result && !['not_configured', 'busy', 'permission_missing'].includes(result.reason)) {
      await chrome.action.setBadgeBackgroundColor({ color: '#b42318' });
      await chrome.action.setBadgeText({ text: '!' });
    }
  } catch { /* badge API 非対応環境は無視 */ }
}

async function executeSync(opts = {}) {
  if (running) return { ok: false, reason: 'busy', error: '別の同期が実行中です' };
  running = true;
  try {
    const settings = await loadSettings();
    const wcPat = originPattern(settings.webclassOrigin);
    const trPat = originPattern(settings.trackerOrigin);
    if (!wcPat || !trPat) return { ok: false, reason: 'not_configured', error: '設定画面から WebClass URL と期日帳 URL を入力してください' };
    const granted = await chrome.permissions.contains({ origins: [wcPat, trPat] });
    if (!granted) return { ok: false, reason: 'permission_missing', error: '設定画面を開き「保存して接続先権限を許可」を押してください' };

    const result = await runDeadlineSync(settings, {
      fetchFn: fetch,
      parsePage: parsePageViaOffscreen,
      storage: chrome.storage.local,
      adapters: adapterRegistry,
    }, opts);
    if (!opts.dry) await updateBadge(result);
    return result;
  } finally {
    running = false;
    await closeOffscreenQuietly();
  }
}

async function buildModuleContext(opts = {}) {
  const settings = await loadSettings();
  const data = await chrome.storage.local.get(STORAGE_KEYS.lastRun);
  const lastRun = data[STORAGE_KEYS.lastRun] || null;
  const rawHour = Number(settings.dailyHourJst);
  const dailyHour = Number.isInteger(rawHour) && rawHour >= 0 && rawHour <= 23 ? rawHour : 8;
  return {
    settings,
    lastRun,
    opts,
    runNow: (runOpts) => executeSync(runOpts),
    async runIfDailyDue() {
      if (!settings.dailyEnabled) return { skipped: true, reason: 'daily_disabled' };
      const nowMs = Date.now();
      const jst = jstNowParts(nowMs);
      if (jst.hour < dailyHour) return { skipped: true, reason: 'before_hour' };
      if (lastRun?.ok && jstNowParts(lastRun.at).day === jst.day) {
        return { skipped: true, reason: 'already_done_today' };
      }
      if (lastRun && (nowMs - lastRun.at) < RATE_LIMIT.dailyRetryCooldownMs) {
        return { skipped: true, reason: 'daily_cooldown' };
      }
      return executeSync({ trigger: 'daily' });
    },
  };
}

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm().catch(console.error);
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm().catch(console.error);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== DAILY_ALARM_NAME) return;
  buildModuleContext().then((ctx) => moduleRegistry.dispatch('onAlarm', ctx, ctx.settings.enabledModules)).catch(console.error);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id !== chrome.runtime.id) return false;
  if (!message || typeof message.type !== 'string' || !message.type.startsWith(MSG_PREFIX)) return false;

  if (message.type === MSG.runSync) {
    buildModuleContext({ trigger: 'manual', dry: !!message.dry, forceDetail: !!message.forceDetail })
      .then((ctx) => moduleRegistry.dispatch('onManualRun', ctx, ctx.settings.enabledModules))
      .then((results) => sendResponse({ ok: true, results }))
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }
  if (message.type === MSG.getState) {
    Promise.all([loadSettings(), chrome.storage.local.get([STORAGE_KEYS.lastRun, STORAGE_KEYS.lastDryRun])])
      .then(([settings, d]) => sendResponse({
        ok: true,
        running,
        configured: !!(settings.webclassOrigin && settings.trackerOrigin && settings.syncToken && settings.term),
        term: settings.term,
        dailyEnabled: !!settings.dailyEnabled,
        adapterId: settings.adapterId,
        adapters: adapterRegistry.list(),
        modules: moduleRegistry.list(),
        lastRun: d[STORAGE_KEYS.lastRun] || null,
        lastDryRun: d[STORAGE_KEYS.lastDryRun] || null,
      }))
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }
  if (message.type === MSG.parseHtml || message.type === MSG.parsePage) return false;

  // 追加モジュール向けメッセージ（onMessage フック）へ中継
  buildModuleContext({ message, sender })
    .then((ctx) => moduleRegistry.dispatch('onMessage', ctx, ctx.settings.enabledModules))
    .then((results) => sendResponse({ ok: true, results }))
    .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
  return true;
});
