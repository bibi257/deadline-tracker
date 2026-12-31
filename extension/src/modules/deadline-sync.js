// 期日帳 WebClass 自動同期モジュール（純粋ロジック・依存注入対応）。
// 読み取り専用 GET のみ・直列実行・ランダム間隔待機・詳細ホワイトリスト・差分スキップ・件数急減検知を実装する。
import { DEFAULT_SETTINGS, RATE_LIMIT, SCHEMA_VERSION, SOURCE_ID, STORAGE_KEYS } from '../constants.js';
import { adapterRegistry } from '../adapters/registry.js';
import { extractClientRedirectUrl } from '../adapters/default-webclass.js';
import { moduleRegistry } from './registry.js';

// 429 / 503 は過負荷・レート制限の合図なので再試行せず即停止する
const RETRY_STATUS = new Set([408, 500, 502, 504]);
const MAX_BATCH_ITEMS = 900;
const MAX_BATCH_BYTES = 900_000;
const MAX_CLIENT_REDIRECT_HOPS = 3;

function getAcsParam(url) {
  try {
    return new URL(url).searchParams.get('acs_') || '';
  } catch {
    return '';
  }
}

function withAcsParam(url, acs) {
  if (!acs) return url;
  try {
    const u = new URL(url);
    if (!u.searchParams.has('acs_')) return url;
    u.searchParams.set('acs_', acs);
    return u.href;
  } catch {
    return url;
  }
}

const CACHE_SAVE_EVERY = 10; // 詳細を何件取るごとに控えを保存するか

// ログインしただけでは取り込みは始まらないので、ログイン切れの表示には次の操作を必ず添える
const LOGIN_HINT = 'ログインしてから「今すぐ同期」を押してください';

function jitter(minMs, maxMs, rand = Math.random) {
  return Math.floor(minMs + rand() * Math.max(0, maxMs - minMs));
}

// 詳細ページ取得前のコース一覧項目だけで指紋を作る（詳細本文でキャッシュ判定が崩れないようにするため）
function itemFingerprint(item) {
  return JSON.stringify([item.title, item.dueAt || '', !!item.dueParseError, item.submissionStatus, item.kind, item.detailUrl || '', item.bodyText || '', (item.attachments || []).length]);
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

function abortableFetch(fetchFn, url, init, timeoutMs) {
  if (typeof AbortController !== 'function' || !timeoutMs) return fetchFn(url, init);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('通信がタイムアウトしました')), timeoutMs);
  return fetchFn(url, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

/**
 * 読み取り専用 GET（redirect: 'follow' で同一サイト内遷移を追跡しつつ、別オリジン SSO への遷移で CORS 例外が出た場合だけ manual で1回判定する）。
 * 実リクエスト試行ごとに onAttempt() を呼び、3xx / opaqueredirect / 401 / 403 / 429 / 503 は再試行せずそのまま返す。
 */
async function safeGet(fetchFn, url, _expectedOrigin, { sleep, retryDelaysMs, timeoutMs, canSpend, onAttempt }) {
  let lastError = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (attempt > 0) {
      if (canSpend && !canSpend()) break;
      await sleep(retryDelaysMs[attempt - 1]);
    }
    try {
      if (onAttempt) onAttempt();
      const res = await abortableFetch(fetchFn, url, { method: 'GET', credentials: 'include', redirect: 'follow' }, timeoutMs);
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) return res;
      if (res.status === 401 || res.status === 403 || res.status === 429 || res.status === 503) return res;
      if (!RETRY_STATUS.has(res.status)) return res;
      lastError = new Error(`HTTP ${res.status}`);
      lastError.status = res.status;
    } catch (e) {
      lastError = e;
      if (e?.name !== 'AbortError' && (!canSpend || canSpend())) {
        try {
          if (onAttempt) onAttempt();
          const probe = await abortableFetch(fetchFn, url, { method: 'GET', credentials: 'include', redirect: 'manual' }, timeoutMs);
          if (probe.type === 'opaqueredirect' || (probe.status >= 300 && probe.status < 400)) return probe;
        } catch { /* プローブも失敗した場合は通信エラーとして通常のリトライ経路へ渡す */ }
      }
    }
  }
  throw lastError || new Error('通信に失敗しました');
}

/**
 * 読み取り専用 GET 後に短いクライアント側 JS / meta refresh リダイレクト HTML を最大 3 ホップまで追跡する。
 * 外部オリジンや認証用ログイン画面への遷移を検出した場合は auth_expired 相当の擬似 opaqueredirect を返す。
 */
async function fetchWithClientRedirects(fetchFn, initialUrl, expectedOrigin, getOpts, extractFn, canSpend) {
  let curUrl = initialUrl;
  const visited = new Set([curUrl]);
  for (let hop = 0; hop <= MAX_CLIENT_REDIRECT_HOPS; hop++) {
    const res = await safeGet(fetchFn, curUrl, expectedOrigin, getOpts);
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400) || res.status === 429 || res.status === 503 || !res.ok) {
      return { res, html: '' };
    }
    const html = await res.text();
    const landedUrl = res.url || curUrl;
    const redir = extractFn ? extractFn(html, landedUrl, expectedOrigin) : null;
    if (!redir || !redir.url) return { res, html };
    if (redir.authRedirect) {
      return { res: { ok: false, status: 302, type: 'opaqueredirect', url: redir.url }, html: '' };
    }
    if (visited.has(redir.url) || hop >= MAX_CLIENT_REDIRECT_HOPS || (canSpend && !canSpend())) {
      return { res, html };
    }
    visited.add(landedUrl);
    visited.add(redir.url);
    curUrl = redir.url;
  }
  return { res: { ok: false, status: 0, url: curUrl }, html: '' };
}

async function postTracker(fetchFn, settings, path, body, { dry = false, timeoutMs = RATE_LIMIT.requestTimeoutMs } = {}) {
  const origin = settings.trackerOrigin.replace(/\/+$/, '');
  const qs = dry ? '?dry=1' : '';
  const res = await abortableFetch(fetchFn, `${origin}${path}${qs}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.syncToken}`,
    },
    body: JSON.stringify(body),
  }, timeoutMs);
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}

function splitPayloads(basePayload) {
  const totalBytes = JSON.stringify(basePayload).length;
  if (basePayload.items.length <= MAX_BATCH_ITEMS && totalBytes <= MAX_BATCH_BYTES) return [basePayload];
  const chunks = [];
  let cur = [];
  let curLen = 2048;
  for (const it of basePayload.items) {
    const size = JSON.stringify(it).length + 2;
    if (cur.length >= MAX_BATCH_ITEMS || (cur.length > 0 && curLen + size > MAX_BATCH_BYTES)) {
      chunks.push(cur);
      cur = [];
      curLen = 2048;
    }
    cur.push(it);
    curLen += size;
  }
  if (cur.length) chunks.push(cur);
  // 分割時は欠損判定を無効化し、先頭チャンクの項目を誤って消滅扱いしない
  return chunks.map((items, i) => ({
    ...basePayload,
    courses: i === chunks.length - 1 ? basePayload.courses : [],
    skipMissingCheck: true,
    items,
  }));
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
    parsePage,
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
  let detailFetches = 0;
  const maxDetailFetches = limits.maxDetailFetchesPerRun ?? RATE_LIMIT.maxDetailFetchesPerRun;
  const timeoutMs = limits.requestTimeoutMs ?? RATE_LIMIT.requestTimeoutMs;
  const budgetOk = () => requests < limits.maxRequestsPerRun && (now() - startedAt) < limits.maxRunMs;
  const detailKindSet = new Set(Array.isArray(settings.detailKinds) ? settings.detailKinds : DEFAULT_SETTINGS.detailKinds);
  const topUrl = `${settings.webclassOrigin.replace(/\/+$/, '')}${settings.webclassTopPath || '/webclass/'}`;

  // Offscreen 単一パス（parsePage）があれば 1 回の DOMParser 解析でログイン判定＋抽出を完結する
  const inspectAndParse = async (html, resMeta, method, args) => {
    if (parsePage) {
      return parsePage({
        adapterId: adapter.id,
        html,
        method,
        loginArgs: { responseUrl: resMeta.url, expectedOrigin: settings.webclassOrigin, status: resMeta.status, redirectType: resMeta.type },
        parseArgs: args,
      });
    }
    const doc = html ? await parseHtml(html, resMeta.url) : null;
    const loginRequired = await adapter.detectLoginRequired({
      doc, responseUrl: resMeta.url, expectedOrigin: settings.webclassOrigin, status: resMeta.status, redirectType: resMeta.type,
    });
    if (loginRequired || !resMeta.ok || !doc) return { loginRequired, data: null };
    return { loginRequired: false, data: await adapter[method](doc, args) };
  };

  const reportFail = async (reason, scope = 'global', courseLabel = '') => {
    if (dry) return;
    try {
      await postTracker(fetchFn, settings, '/api/webclass/failure', { scope, reason, courseLabel }, { timeoutMs });
    } catch { /* 失敗報告自体の通信エラーは握って上位へ返す */ }
  };

  const saveRunSummary = async (summary) => {
    if (storage && typeof storage.set === 'function') {
      const key = dry ? STORAGE_KEYS.lastDryRun : STORAGE_KEYS.lastRun;
      await storage.set({ [key]: { ...summary, at: now(), trigger, dry } });
    }
  };

  const getOpts = {
    sleep,
    retryDelaysMs: limits.retryDelaysMs,
    timeoutMs,
    canSpend: budgetOk,
    onAttempt: () => { requests += 1; },
  };

  const extractRedirect = typeof adapter.extractClientRedirectUrl === 'function'
    ? adapter.extractClientRedirectUrl.bind(adapter)
    : extractClientRedirectUrl;

  // 1. トップ画面取得＋ログイン確認
  let topRes;
  let topHtml = '';
  try {
    ({ res: topRes, html: topHtml } = await fetchWithClientRedirects(
      fetchFn, topUrl, settings.webclassOrigin, getOpts, extractRedirect, budgetOk,
    ));
  } catch (e) {
    await reportFail('fetch_error');
    const out = { ok: false, reason: 'fetch_error', error: e.message || 'WebClass へ接続できませんでした' };
    await saveRunSummary(out);
    return out;
  }

  if (topRes.status === 429 || topRes.status === 503) {
    await reportFail('fetch_error');
    const out = { ok: false, reason: 'rate_limited', error: `WebClass が混み合っているため中断しました（HTTP ${topRes.status}）` };
    await saveRunSummary(out);
    return out;
  }

  const topParsed = await inspectAndParse(
    topHtml,
    { ok: topRes.ok, status: topRes.status, type: topRes.type, url: topRes.url || topUrl },
    'parseCourseList',
    { origin: settings.webclassOrigin, baseUrl: topRes.url || topUrl, termLabel: settings.termLabel, excludedCourseIds: settings.excludedCourseIds },
  );
  if (topParsed.loginRequired) {
    await reportFail('auth_expired');
    const out = { ok: false, reason: 'auth_expired', error: `WebClass のログインが切れています。${LOGIN_HINT}` };
    await saveRunSummary(out);
    return out;
  }
  if (!topRes.ok || !topParsed.data) {
    await reportFail('fetch_error');
    const out = { ok: false, reason: 'fetch_error', error: `WebClass トップ取得エラー（HTTP ${topRes.status}）` };
    await saveRunSummary(out);
    return out;
  }

  const courses = topParsed.data;
  const saved = storage && typeof storage.get === 'function'
    ? await storage.get([STORAGE_KEYS.cache, STORAGE_KEYS.lastCounts])
    : {};
  const itemCache = { ...(saved[STORAGE_KEYS.cache] || {}) };
  const prevCounts = saved[STORAGE_KEYS.lastCounts] || null;

  // 件数急減チェック（科目数が0、または同じ対象設定で前回比50%以上急減）
  const excludedKey = Array.isArray(settings.excludedCourseIds)
    ? [...new Set(settings.excludedCourseIds.map((x) => String(x || '').trim()).filter(Boolean))].sort()
    : [];
  const currentScope = JSON.stringify([
    settings.term || '',
    settings.termLabel || '',
    settings.webclassOrigin || '',
    settings.webclassTopPath || '/webclass/',
    adapter.id || '',
    excludedKey,
  ]);
  const sameTerm = prevCounts && prevCounts.term === settings.term;
  // 旧版の lastCounts（scopeKey なし）は従来どおり比較を維持し、scopeKey がある場合は対象設定の一致も確認する
  const sameScope = sameTerm && (!prevCounts.scopeKey || prevCounts.scopeKey === currentScope);
  if (!courses.length || (sameScope && prevCounts.courses >= 2 && courses.length <= prevCounts.courses * 0.5)) {
    await reportFail('count_drop');
    const out = { ok: false, reason: 'count_drop', error: `コース数の急減を検知しました（今回 ${courses.length} 件）` };
    await saveRunSummary(out);
    return out;
  }

  // 2. 各コースを完全直列で巡回
  const courseResults = [];
  const rawCourseItems = [];
  let abortedAuth = false;
  let abortedRateLimit = null;
  let budgetExceeded = false;
  const acsValues = courses.map((c) => getAcsParam(c.courseFetchUrl || c.courseUrl)).filter(Boolean);
  const initialSharedAcs = acsValues.length >= 2 && new Set(acsValues).size === 1 ? acsValues[0] : '';
  let latestAcs = initialSharedAcs;

  for (let i = 0; i < courses.length; i++) {
    if (!budgetOk()) { budgetExceeded = true; break; }
    if (i > 0) await sleep(jitter(limits.courseDelayMinMs, limits.courseDelayMaxMs, rand));
    const c = courses[i];
    let courseTarget = c.courseFetchUrl || c.courseUrl;
    if (initialSharedAcs && latestAcs && getAcsParam(courseTarget) === initialSharedAcs && latestAcs !== initialSharedAcs) {
      courseTarget = withAcsParam(courseTarget, latestAcs);
    }
    let cRes;
    let cHtml = '';
    try {
      ({ res: cRes, html: cHtml } = await fetchWithClientRedirects(
        fetchFn, courseTarget, settings.webclassOrigin, getOpts, extractRedirect, budgetOk,
      ));
    } catch {
      courseResults.push({ courseId: c.courseId, courseName: c.courseName, status: 'failed', reason: 'fetch_error' });
      continue;
    }

    if (cRes.status === 429 || cRes.status === 503) {
      abortedRateLimit = cRes.status;
      break;
    }

    const cLandedUrl = cRes.url || courseTarget;
    const cParsed = await inspectAndParse(
      cHtml,
      { ok: cRes.ok, status: cRes.status, type: cRes.type, url: cLandedUrl },
      'parseCoursePage',
      { origin: settings.webclassOrigin, baseUrl: cLandedUrl, courseId: c.courseId, courseName: c.courseName, courseRaw: c.courseRaw },
    );
    if (cParsed.loginRequired) {
      abortedAuth = true;
      break;
    }
    if (!cRes.ok || !cParsed.data) {
      courseResults.push({ courseId: c.courseId, courseName: c.courseName, status: 'failed', reason: 'fetch_error' });
      continue;
    }
    if (/\/course\.php\//i.test(c.courseUrl || '') && !/\/course\.php\//i.test(cLandedUrl)) {
      courseResults.push({ courseId: c.courseId, courseName: c.courseName, status: 'failed', reason: 'fetch_error' });
      continue;
    }
    if (initialSharedAcs) {
      const nextAcs = getAcsParam(cRes.url);
      if (nextAcs && nextAcs !== latestAcs) latestAcs = nextAcs;
    }

    rawCourseItems.push({ course: c, parsed: cParsed.data, items: cParsed.data.items });
  }

  if (abortedAuth) {
    await reportFail('auth_expired');
    const out = { ok: false, reason: 'auth_expired', error: `取得途中で WebClass のログインが切れました。${LOGIN_HINT}` };
    await saveRunSummary(out);
    return out;
  }
  if (abortedRateLimit) {
    await reportFail('fetch_error');
    const out = { ok: false, reason: 'rate_limited', error: `WebClass が混み合っているため中断しました（HTTP ${abortedRateLimit}）` };
    await saveRunSummary(out);
    return out;
  }

  // 3. 安全ホワイトリストに一致し、かつ未キャッシュ/差分ありの項目だけ詳細取得（未提出を先に取得）
  const detailTargets = [];
  for (const entry of rawCourseItems) {
    for (const item of entry.items) {
      const fp = itemFingerprint(item);
      const cached = itemCache[item.wcKey];
      const wantsDetail = detailKindSet.has(item.kind) && !!(item.detailFetchUrl || item.detailUrl);
      const cacheHit = !forceDetail && cached && cached.fp === fp;
      item._fp = fp;
      item._wantsDetail = wantsDetail;
      item._cacheHit = cacheHit;
      item._detailResolved = !wantsDetail || cacheHit;
      if (wantsDetail && cacheHit) {
        if (cached.bodyText) item.bodyText = cached.bodyText;
        item.attachments = mergeAttachments(item.attachments, cached.attachments || []);
      } else if (wantsDetail) {
        detailTargets.push({ entry, item });
      }
    }
  }
  // 緊急度の高い未提出項目から詳細を取得する
  detailTargets.sort((a, b) => (a.item.submissionStatus === 'submitted' ? 1 : 0) - (b.item.submissionStatus === 'submitted' ? 1 : 0));

  // 取れた詳細の控えを保存する。途中で止められても、次の回は続きから取れる
  const cacheDetail = (item) => {
    itemCache[item.wcKey] = { fp: item._fp, bodyText: item.bodyText || '', attachments: item.attachments || [] };
  };
  const saveCache = async (extra = {}) => {
    if (dry || !storage || typeof storage.set !== 'function') return;
    await storage.set({ [STORAGE_KEYS.cache]: Object.fromEntries(Object.entries(itemCache).slice(-1000)), ...extra });
  };
  let unsavedDetails = 0;

  for (const target of detailTargets) {
    if (!budgetOk() || detailFetches >= maxDetailFetches) {
      budgetExceeded = true;
      break;
    }
    const { item } = target;
    await sleep(jitter(limits.detailDelayMinMs, limits.detailDelayMaxMs, rand));
    detailFetches += 1;
    try {
      const detailTarget = item.detailFetchUrl || item.detailUrl;
      const { res: dRes, html: dHtml } = await fetchWithClientRedirects(
        fetchFn, detailTarget, settings.webclassOrigin, getOpts, extractRedirect, budgetOk,
      );
      if (dRes.status === 429 || dRes.status === 503) {
        abortedRateLimit = dRes.status;
        break;
      }
      const dLandedUrl = dRes.url || detailTarget;
      const dParsed = await inspectAndParse(
        dHtml,
        { ok: dRes.ok, status: dRes.status, type: dRes.type, url: dLandedUrl },
        'parseDetailPage',
        { origin: settings.webclassOrigin, baseUrl: dLandedUrl },
      );
      if (dParsed.loginRequired) {
        abortedAuth = true;
        break;
      }
      if (dRes.ok && dParsed.data) {
        if (dParsed.data.bodyText) item.bodyText = dParsed.data.bodyText;
        item.attachments = mergeAttachments(item.attachments, dParsed.data.attachments);
        item._detailResolved = true;
        cacheDetail(item);
        unsavedDetails += 1;
      } else {
        target.entry.detailErrors = (target.entry.detailErrors || 0) + 1;
      }
    } catch {
      target.entry.detailErrors = (target.entry.detailErrors || 0) + 1;
    }
    if (unsavedDetails >= CACHE_SAVE_EVERY) {
      unsavedDetails = 0;
      await saveCache().catch(() => {}); // 途中の保存は、次の回を速くするためだけのもの。失敗しても、取れた詳細はこの回で送れる
    }
  }

  if (abortedAuth) {
    await reportFail('auth_expired');
    const out = { ok: false, reason: 'auth_expired', error: `取得途中で WebClass のログインが切れました。${LOGIN_HINT}` };
    await saveRunSummary(out);
    return out;
  }
  if (abortedRateLimit) {
    await reportFail('fetch_error');
    const out = { ok: false, reason: 'rate_limited', error: `WebClass が混み合っているため中断しました（HTTP ${abortedRateLimit}）` };
    await saveRunSummary(out);
    return out;
  }

  const extractedItems = [];
  for (const entry of rawCourseItems) {
    const { course: c, parsed } = entry;
    const detailErrors = entry.detailErrors || 0;
    for (const item of entry.items) {
      // 詳細が要るのに取れなかった項目（失敗・時間切れ）は、前の控えの本文・添付で送る。空のまま送ると、保存済みのメモから消えてしまう
      let detailMissing = false;
      if (item._detailResolved) {
        cacheDetail(item);
      } else if (itemCache[item.wcKey]) {
        const prev = itemCache[item.wcKey];
        if (prev.bodyText) item.bodyText = prev.bodyText;
        item.attachments = mergeAttachments(item.attachments, prev.attachments || []);
      } else {
        detailMissing = true; // 控えも無い。Worker が、保存済みのメモの本文・添付を残す
      }
      extractedItems.push({
        wcKey: item.wcKey,
        courseId: item.courseId,
        courseName: item.courseName,
        courseRaw: item.courseRaw,
        title: item.title,
        kind: item.kind,
        dueAt: item.dueAt,
        dueParseError: !!item.dueParseError,
        ...(item.dueRaw ? { dueRaw: item.dueRaw } : {}),
        publishedDate: item.publishedDate,
        submissionStatus: item.submissionStatus,
        bodyText: item.bodyText || '',
        attachments: item.attachments || [],
        itemUrl: item.itemUrl,
        ...(detailMissing ? { detailMissing: true } : {}),
      });
    }
    const partial = parsed.parseErrors > 0 || detailErrors > 0;
    courseResults.push({
      courseId: c.courseId,
      courseName: c.courseName,
      status: partial ? 'partial' : 'ok',
      ...(partial ? { reason: parsed.parseErrors > 0 ? 'parse_error' : 'partial_course' } : {}),
      itemCount: parsed.items.length,
    });
  }

  // 項目数の極端な急減検知（全科目成功なのに同じ対象設定で前回比50%未満へ急減した場合）
  const allCoursesOk = !budgetExceeded && courseResults.length === courses.length && courseResults.every((c) => c.status === 'ok');
  if (allCoursesOk && sameScope && prevCounts.items >= 4 && extractedItems.length < prevCounts.items * 0.5) {
    await reportFail('count_drop');
    const out = { ok: false, reason: 'count_drop', error: `項目数の急減を検知しました（前回 ${prevCounts.items} 件 → 今回 ${extractedItems.length} 件）` };
    await saveRunSummary(out);
    return out;
  }

  // 4. 期日帳 Worker API へ同期バッチを送信
  const unvisitedCourses = courses.length - courseResults.length;
  const payload = {
    schemaVersion: SCHEMA_VERSION,
    term: settings.term,
    source: SOURCE_ID,
    adapter: adapter.id,
    courses: courseResults.map(({ courseId, courseName, status, reason }) => ({
      courseId, courseName, status, ...(reason ? { reason } : {}),
    })),
    items: extractedItems,
    // 時間切れなどで回れなかった科目がある（送る courses には入っていない）。Worker は、その科目の失敗を解消扱いにしない
    ...(unvisitedCourses > 0 ? { partialRun: true } : {}),
  };

  const batches = splitPayloads(payload);
  let lastSyncJson = null;
  const mergedSummary = { added: 0, updated: 0, appended: 0, autoCompleted: 0, reopened: 0, missing: 0, unchanged: 0 };
  let anyDocsChanged = false;
  let anyNearLimit = false;
  for (const batch of batches) {
    let syncRes;
    try {
      syncRes = await postTracker(fetchFn, settings, '/api/webclass/sync', batch, { dry, timeoutMs });
    } catch (e) {
      await reportFail('server_error');
      const out = { ok: false, reason: 'server_error', error: e.message || '期日帳サーバーに接続できませんでした' };
      await saveRunSummary(out);
      return out;
    }
    if (!syncRes.ok) {
      if (syncRes.status !== 401 && syncRes.status !== 403 && syncRes.status !== 503) await reportFail('server_error');
      const out = {
        ok: false, reason: 'server_error', status: syncRes.status,
        error: syncRes.json?.error || `HTTP ${syncRes.status}`, problems: syncRes.json?.problems,
      };
      await saveRunSummary(out);
      return out;
    }
    lastSyncJson = syncRes.json;
    if (lastSyncJson?.docsChanged) anyDocsChanged = true;
    if (lastSyncJson?.nearLimit) anyNearLimit = true;
    const s = lastSyncJson?.summary || {};
    for (const k of Object.keys(mergedSummary)) {
      if (typeof s[k] === 'number') mergedSummary[k] += s[k];
    }
  }
  const mergedServer = lastSyncJson
    ? { ...lastSyncJson, docsChanged: anyDocsChanged, nearLimit: anyNearLimit, summary: { ...(lastSyncJson.summary || {}), ...mergedSummary } }
    : null;

  await saveCache(allCoursesOk
    ? { [STORAGE_KEYS.lastCounts]: { term: settings.term, scopeKey: currentScope, courses: courses.length, items: extractedItems.length, at: now() } }
    : {});

  const out = {
    ok: true,
    dry,
    courses: courseResults,
    itemCount: extractedItems.length,
    requests,
    budgetExceeded,
    unvisitedCourses,
    server: mergedServer,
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
  async onManualRun(ctx) {
    return ctx.runNow(ctx.opts);
  },
};

moduleRegistry.register(deadlineSyncModule);
