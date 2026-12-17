// 期日帳 WebClass 自動同期モジュール（純粋ロジック・依存注入対応）。
// 読み取り専用 GET のみ・直列実行・ランダム間隔待機・詳細ホワイトリスト・差分スキップ・件数急減検知を実装する。
import { DEFAULT_SETTINGS, RATE_LIMIT, SCHEMA_VERSION, SOURCE_ID, STORAGE_KEYS } from '../constants.js';
import { adapterRegistry } from '../adapters/registry.js';
import { moduleRegistry } from './registry.js';

const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);

function jitter(minMs, maxMs, rand = Math.random) {
  return Math.floor(minMs + rand() * Math.max(0, maxMs - minMs));
}

function itemFingerprint(item) {
  return JSON.stringify([item.title, item.dueAt || '', item.submissionStatus, item.kind, item.bodyText || '', (item.attachments || []).length]);
}

function mergeAttachments(a = [], b = []) {
  const seen = new Set();
  const out = [];
  for (const list of [a, b]) {
    for (const item of list) {
      if (!item || !item.url || seen.has(item.url)) continue;
      seen.add(item.url);
      out.push(item);
    }
  }
  return out.slice(0, 10);
}

/** 読み取り専用 GET（一時エラー・429・5xx のみ指数バックオフ再試行。401/403 は再試行しない） */
async function safeGet(fetchFn, url, { sleep, retryDelaysMs }) {
  let lastError = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (attempt > 0) await sleep(retryDelaysMs[attempt - 1]);
    try {
      const res = await fetchFn(url, { method: 'GET', credentials: 'include', redirect: 'follow' });
      if (res.status === 401 || res.status === 403) return res;
      if (!RETRY_STATUS.has(res.status)) return res;
      lastError = new Error(`HTTP ${res.status}`);
      lastError.status = res.status;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('通信に失敗しました');
}

async function postTracker(fetchFn, settings, path, body, { dry = false } = {}) {
  const origin = settings.trackerOrigin.replace(/\/+$/, '');
  const qs = dry ? '?dry=1' : '';
  const res = await fetchFn(`${origin}${path}${qs}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.syncToken}`,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}

/**
 * WebClass から今期全科目・全種類を抽出し、期日帳 API へ送信する。
 * deps はブラウザ実行時（chrome.storage + Offscreen DOMParser）と単体テスト時（インメモリ）の双方から注入できる。
 */
export async function runDeadlineSync(rawSettings, deps, opts = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  const {
    fetchFn = fetch,
    parseHtml,
    storage,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = () => Date.now(),
    rand = Math.random,
    adapters = adapterRegistry,
    limits = RATE_LIMIT,
  } = deps;
  const { trigger = 'manual', dry = false, forceDetail = false } = opts;

  if (!settings.webclassOrigin || !settings.trackerOrigin || !settings.syncToken || !settings.term) {
    return { ok: false, reason: 'not_configured', error: '設定（WebClass URL・期日帳 URL・同期トークン・対象学期）が不足しています' };
  }
  const adapter = adapters.get(settings.adapterId);
  if (!adapter) {
    return { ok: false, reason: 'unknown_adapter', error: `アダプター ${settings.adapterId} が見つかりません` };
  }

  const startedAt = now();
  let requests = 0;
  const budgetOk = () => requests < limits.maxRequestsPerRun && (now() - startedAt) < limits.maxRunMs;
  const detailKindSet = new Set(Array.isArray(settings.detailKinds) ? settings.detailKinds : DEFAULT_SETTINGS.detailKinds);
  const topUrl = `${settings.webclassOrigin.replace(/\/+$/, '')}${settings.webclassTopPath || '/webclass/'}`;

  const reportFail = async (reason, scope = 'global', courseLabel = '') => {
    if (dry) return;
    try {
      await postTracker(fetchFn, settings, '/api/webclass/failure', { scope, reason, courseLabel });
    } catch { /* 失敗報告自体の通信エラーは握って上位へ返す */ }
  };

  const saveRunSummary = async (summary) => {
    if (storage && typeof storage.set === 'function') {
      await storage.set({ [STORAGE_KEYS.lastRun]: { ...summary, at: now(), trigger, dry } });
    }
  };

  // 1. トップ画面取得＋ログイン確認
  let topRes;
  try {
    requests += 1;
    topRes = await safeGet(fetchFn, topUrl, { sleep, retryDelaysMs: limits.retryDelaysMs });
  } catch (e) {
    await reportFail('fetch_error');
    const out = { ok: false, reason: 'fetch_error', error: e.message || 'WebClass へ接続できませんでした' };
    await saveRunSummary(out);
    return out;
  }

  const topHtml = topRes.ok ? await topRes.text() : '';
  const topDoc = topHtml ? await parseHtml(topHtml, topRes.url || topUrl) : null;
  if (await adapter.detectLoginRequired({ doc: topDoc, responseUrl: topRes.url || topUrl, expectedOrigin: settings.webclassOrigin, status: topRes.status })) {
    await reportFail('auth_expired');
    const out = { ok: false, reason: 'auth_expired', error: 'WebClass のログインが切れています' };
    await saveRunSummary(out);
    return out;
  }
  if (!topRes.ok || !topDoc) {
    await reportFail('fetch_error');
    const out = { ok: false, reason: 'fetch_error', error: `WebClass トップ取得エラー（HTTP ${topRes.status}）` };
    await saveRunSummary(out);
    return out;
  }

  const courses = await adapter.parseCourseList(topDoc, {
    origin: settings.webclassOrigin,
    termLabel: settings.termLabel,
    excludedCourseIds: settings.excludedCourseIds,
  });

  const saved = storage && typeof storage.get === 'function'
    ? await storage.get([STORAGE_KEYS.cache, STORAGE_KEYS.lastCounts])
    : {};
  const itemCache = { ...(saved[STORAGE_KEYS.cache] || {}) };
  const prevCounts = saved[STORAGE_KEYS.lastCounts] || null;

  // 件数急減チェック（科目数が0、または同学期で前回比50%以上急減）
  const sameTerm = prevCounts && prevCounts.term === settings.term;
  if (!courses.length || (sameTerm && prevCounts.courses >= 2 && courses.length <= prevCounts.courses * 0.5)) {
    await reportFail('count_drop');
    const out = { ok: false, reason: 'count_drop', error: `コース数の急減を検知しました（今回 ${courses.length} 件）` };
    await saveRunSummary(out);
    return out;
  }

  // 2. 各コースを完全直列で巡回
  const courseResults = [];
  const extractedItems = [];
  let abortedAuth = false;
  let budgetExceeded = false;

  for (let i = 0; i < courses.length; i++) {
    if (!budgetOk()) { budgetExceeded = true; break; }
    if (i > 0) await sleep(jitter(limits.courseDelayMinMs, limits.courseDelayMaxMs, rand));
    const c = courses[i];
    let cRes;
    try {
      requests += 1;
      cRes = await safeGet(fetchFn, c.courseUrl, { sleep, retryDelaysMs: limits.retryDelaysMs });
    } catch {
      courseResults.push({ courseId: c.courseId, courseName: c.courseName, status: 'failed', reason: 'fetch_error' });
      continue;
    }

    const cHtml = cRes.ok ? await cRes.text() : '';
    const cDoc = cHtml ? await parseHtml(cHtml, cRes.url || c.courseUrl) : null;
    if (await adapter.detectLoginRequired({ doc: cDoc, responseUrl: cRes.url || c.courseUrl, expectedOrigin: settings.webclassOrigin, status: cRes.status })) {
      abortedAuth = true;
      break;
    }
    if (!cRes.ok || !cDoc) {
      courseResults.push({ courseId: c.courseId, courseName: c.courseName, status: 'failed', reason: 'fetch_error' });
      continue;
    }

    const parsed = await adapter.parseCoursePage(cDoc, {
      origin: settings.webclassOrigin,
      courseId: c.courseId,
      courseName: c.courseName,
      courseRaw: c.courseRaw,
    });

    // 3. 安全ホワイトリストに一致し、かつ未取得または差分がある項目だけ詳細ページを取得
    let detailErrors = 0;
    for (const item of parsed.items) {
      const fp = itemFingerprint(item);
      const cached = itemCache[item.wcKey];
      const wantsDetail = detailKindSet.has(item.kind) && !!item.detailUrl;
      const cacheHit = !forceDetail && cached && cached.fp === fp;

      if (wantsDetail && cacheHit) {
        if (!item.bodyText && cached.bodyText) item.bodyText = cached.bodyText;
        item.attachments = mergeAttachments(item.attachments, cached.attachments || []);
      } else if (wantsDetail && budgetOk()) {
        await sleep(jitter(limits.detailDelayMinMs, limits.detailDelayMaxMs, rand));
        try {
          requests += 1;
          const dRes = await safeGet(fetchFn, item.detailUrl, { sleep, retryDelaysMs: limits.retryDelaysMs });
          const dHtml = dRes.ok ? await dRes.text() : '';
          const dDoc = dHtml ? await parseHtml(dHtml, dRes.url || item.detailUrl) : null;
          if (await adapter.detectLoginRequired({ doc: dDoc, responseUrl: dRes.url || item.detailUrl, expectedOrigin: settings.webclassOrigin, status: dRes.status })) {
            abortedAuth = true;
            break;
          }
          if (dRes.ok && dDoc) {
            const detail = await adapter.parseDetailPage(dDoc, { origin: settings.webclassOrigin });
            if (detail.bodyText) item.bodyText = detail.bodyText;
            item.attachments = mergeAttachments(item.attachments, detail.attachments);
          } else {
            detailErrors += 1;
          }
        } catch {
          detailErrors += 1;
        }
      }

      if (abortedAuth) break;
      itemCache[item.wcKey] = { fp, bodyText: item.bodyText || '', attachments: item.attachments || [] };
      extractedItems.push({
        wcKey: item.wcKey,
        courseId: item.courseId,
        courseName: item.courseName,
        courseRaw: item.courseRaw,
        title: item.title,
        kind: item.kind,
        dueAt: item.dueAt,
        publishedDate: item.publishedDate,
        submissionStatus: item.submissionStatus,
        bodyText: item.bodyText || '',
        attachments: item.attachments || [],
        itemUrl: item.itemUrl,
      });
    }

    if (abortedAuth) break;
    const partial = parsed.parseErrors > 0 || detailErrors > 0;
    courseResults.push({
      courseId: c.courseId,
      courseName: c.courseName,
      status: partial ? 'partial' : 'ok',
      ...(partial ? { reason: parsed.parseErrors > 0 ? 'parse_error' : 'partial_course' } : {}),
      itemCount: parsed.items.length,
    });
  }

  if (abortedAuth) {
    await reportFail('auth_expired');
    const out = { ok: false, reason: 'auth_expired', error: '取得途中で WebClass のログインが切れました' };
    await saveRunSummary(out);
    return out;
  }

  // 項目数の極端な急減検知（全科目成功なのに前回比50%未満へ急減した場合）
  const allCoursesOk = !budgetExceeded && courseResults.length === courses.length && courseResults.every((c) => c.status === 'ok');
  if (allCoursesOk && sameTerm && prevCounts.items >= 4 && extractedItems.length < prevCounts.items * 0.5) {
    await reportFail('count_drop');
    const out = { ok: false, reason: 'count_drop', error: `項目数の急減を検知しました（前回 ${prevCounts.items} 件 → 今回 ${extractedItems.length} 件）` };
    await saveRunSummary(out);
    return out;
  }

  // 4. 期日帳 Worker API へ同期バッチを送信
  const payload = {
    schemaVersion: SCHEMA_VERSION,
    term: settings.term,
    source: SOURCE_ID,
    adapter: adapter.id,
    courses: courseResults.map(({ courseId, courseName, status, reason }) => ({
      courseId, courseName, status, ...(reason ? { reason } : {}),
    })),
    items: extractedItems,
  };

  let syncRes;
  try {
    syncRes = await postTracker(fetchFn, settings, '/api/webclass/sync', payload, { dry });
  } catch (e) {
    const out = { ok: false, reason: 'server_error', error: e.message || '期日帳サーバーに接続できませんでした' };
    await saveRunSummary(out);
    return out;
  }

  if (!syncRes.ok) {
    const out = { ok: false, reason: 'server_error', status: syncRes.status, error: syncRes.json?.error || `HTTP ${syncRes.status}`, problems: syncRes.json?.problems };
    await saveRunSummary(out);
    return out;
  }

  if (!dry && storage && typeof storage.set === 'function') {
    const cacheEntries = Object.entries(itemCache).slice(-1000);
    const toSave = { [STORAGE_KEYS.cache]: Object.fromEntries(cacheEntries) };
    if (allCoursesOk) toSave[STORAGE_KEYS.lastCounts] = { term: settings.term, courses: courses.length, items: extractedItems.length, at: now() };
    await storage.set(toSave);
  }

  const out = {
    ok: true,
    dry,
    courses: courseResults,
    itemCount: extractedItems.length,
    requests,
    budgetExceeded,
    server: syncRes.json,
  };
  await saveRunSummary(out);
  return out;
}

export const deadlineSyncModule = {
  id: 'deadline-sync',
  name: '期日帳 WebClass 同期',
  description: '今期の課題・小テスト・アンケート・教材資料を抽出し、期日帳へ同期します。',
  async onAlarm(ctx) {
    return ctx.runIfDailyDue();
  },
  async onPageOpened(ctx) {
    return ctx.runIfPageCooldownOk();
  },
  async onManualRun(ctx) {
    return ctx.runNow(ctx.opts);
  },
};

moduleRegistry.register(deadlineSyncModule);
