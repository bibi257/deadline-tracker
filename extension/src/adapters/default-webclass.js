// 標準的な WebClass 画面構造を想定した既定サイトアダプター（純粋関数・読み取り専用）。
// 大学ごとの HTML 差異がある場合は、同じインターフェースで別アダプターを adapterRegistry.register(...) で登録できる。
// ※ 実大学固有の URL・名称・学籍番号・実 HTML は一切含めない。
import { adapterRegistry } from './registry.js';

const COURSE_ID_SUFFIX_RE = /\s*[(（][0-9A-Za-z]{12,}[)）]\s*$/;
const COURSE_URL_RE = /\/course\.php\/([A-Za-z0-9_-]{2,100})(?:\/|$|\?)/;
const CONTENTS_ID_QUERY_RE = /[?&](?:set_contents_id|contents_id|contents|id)=([A-Za-z0-9_-]{1,100})/;
const STRIP_QUERY_KEYS = new Set(['phpsessid', 'sid', 'token', 'acs_', 'session_id', 'jsessionid', 'nonce']);
const ATTACHMENT_EXT_RE = /\.(?:pdf|docx?|pptx?|xlsx?|csv|txt|md|zip|png|jpe?g|gif|webp)(?:$|\?)/i;
// 「2026/12/20 23:59」「2026-12-20T23:59」「2026年12月20日(日) 23時59分」など（全角は、読む前に半角へそろえる）
const DATETIME_RE = /(?<y>\d{4})\s*[/.年-]\s*(?<mo>\d{1,2})\s*[/.月-]\s*(?<d>\d{1,2})(?:\s*日)?(?:\s*\([^()]{1,4}\))?(?:(?<=[日)])\s*|\s+|T)(?<h>\d{1,2})(?::(?<mi>\d{2})(?::\d{2})?|\s*時(?:\s*(?<miJa>\d{1,2})\s*分)?)/g;
const NO_DUE_WORDS = '(?:設定)?(?:なし|無し)|無期限|無制限|未設定|常時(?:公開|開放|利用可能?)?|none|n/a';
// 締切が無いとみなす文字：空欄・区切り線・「なし」など（「期限：なし」のように見出しが付いていてもよい）
const NO_DUE_RE = new RegExp(`^(?:(?:利用可能|提出|実施|回答|公開|開放)?(?:期間|期限)|締切(?:日時?)?)?[\\s:]*(?:[-ー―–—~〜\\s]*|${NO_DUE_WORDS})$`, 'i');
// 開始日時のあとが「-」「から」だけで、終了側が空か「なし」（締切なしの開放期間）
const OPEN_END_RE = new RegExp(`^\\s*(?:[-ー―–—~〜]|から|以降)+\\s*(?:${NO_DUE_WORDS})?$`, 'i');
// 開始日時のあとに区切り記号と未認識の語（「- 未定」「〜後日」「- TBD」「- ?」など）が残っている場合
const UNREAD_END_RE = /^\s*(?:[-ー―–—~〜]|から|以降)\s*\S/;
// 読み取れた日時のほかに残った、日付・時刻らしい文字（年の無い「12/20 23:59」、時刻の無い終了日など）
const DATE_LEFTOVER_RE = /\d{1,2}\s*[/:]\s*\d{1,2}|\d{4}-\d|\d\s*月|\d\s*時(?!間)/;
const CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const SAFE_ID_RE = /^[A-Za-z0-9._:@/-]{1,160}$/;
const MAX_BODY_LEN = 800;
const MAX_URL_LEN = 500;
const MAX_ATTACHMENTS = 10;

const stripCtrl = (s) => String(s == null ? '' : s).replace(CTRL_RE, '');
const clean = (s) => stripCtrl(s).replace(/\s+/g, ' ').trim();

function fnv16(s) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  const hex = (v) => (`0000000${(v >>> 0).toString(16)}`).slice(-8);
  return hex(h1) + hex(h2);
}

function safeId(raw, fallbackInput) {
  const s = clean(raw);
  if (s && SAFE_ID_RE.test(s) && s.length <= 100) return s;
  return `id_${fnv16(s || String(fallbackInput || ''))}`;
}

/** URL を絶対 URL 化し、https: 以外・制御文字・長さ超過・セッション系クエリを除去する */
export function sanitizeUrl(rawUrl, baseUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(stripCtrl(rawUrl).trim(), baseUrl);
    if (u.protocol !== 'https:') return '';
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (STRIP_QUERY_KEYS.has(lower) || lower.startsWith('acs_') || lower.includes('sess')) {
        u.searchParams.delete(key);
      }
    }
    if (u.href.length <= MAX_URL_LEN) return u.href;
    const base = `${u.origin}${u.pathname}`;
    return base.length <= MAX_URL_LEN ? base : '';
  } catch {
    return '';
  }
}

/** 設定された WebClass オリジンと同一オリジンの https: URL のみ許可する（認証付き GET の宛先限定） */
export function sanitizeSameOriginUrl(rawUrl, baseUrl, expectedOrigin) {
  const url = sanitizeUrl(rawUrl, baseUrl);
  if (!url || !expectedOrigin) return '';
  try {
    return new URL(url).origin === new URL(expectedOrigin).origin ? url : '';
  } catch {
    return '';
  }
}

/** 取得用の一時 URL（同一オリジンの https: 限定・フラグメントと制御文字のみ除去し acs_ 等のクエリは保持） */
export function sanitizeFetchUrl(rawUrl, baseUrl, expectedOrigin) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || !expectedOrigin) return '';
  try {
    const u = new URL(stripCtrl(rawUrl).trim(), baseUrl);
    if (u.protocol !== 'https:') return '';
    if (u.origin !== new URL(expectedOrigin).origin) return '';
    u.hash = '';
    return u.href.length <= 1000 ? u.href : '';
  } catch {
    return '';
  }
}

/** 教材種別ラベルを期日帳の 5 区分へ正規化する（未知表記も落とさず「その他」にする） */
export function normalizeKind(raw) {
  const s = clean(raw);
  if (!s) return 'その他';
  if (/小テスト|確認テスト|テスト|クイズ|ドリル|quiz|test/i.test(s)) return '小テスト';
  if (/アンケート|調査|survey|questionnaire/i.test(s)) return 'アンケート';
  if (/レポート|課題|提出|宿題|演習課題|report|assignment/i.test(s)) return '課題';
  if (/資料|教材|スライド|配布|レジュメ|コンテンツ|講義|document|material|text/i.test(s)) return '教材資料';
  return 'その他';
}

/** 提出状況ラベルを正規化する（否定接頭辞を先に判定し、英語は単語境界で比較する） */
export function normalizeSubmissionStatus(raw) {
  const s = clean(raw);
  if (!s) return 'unknown';
  if (/未提出|未回答|未実施|未受験|未完了|\bunsubmitted\b|\bunanswered\b|\bnot[\s_-]*(?:submitted|answered)\b/i.test(s)) {
    return 'unsubmitted';
  }
  if (/提出済|回答済|実施済|受験済|完了|\b(?:submitted|answered)\b/i.test(s)) {
    return 'submitted';
  }
  if (/閲覧済|確認済|参照済|\bviewed\b/i.test(s)) {
    return 'viewed';
  }
  return 'unknown';
}

/** data-end-date の値のうち、「0000-00-00」や番号だけの「-1」など、終了日時が無いことを表す印 */
const isNoEndMark = (s) => !/[1-9]/.test(s) || /^-?\d+$/.test(s);

/** JST の年月日と時分を厳密に ISO 文字列へ変換（「24:00」は、日付が翌日に見えないよう、その日の 23:59 にする） */
export function parseJstDateTime(y, mo, d, hh, mi) {
  const yy = Number(y), mm = Number(mo), dd = Number(d);
  let h = Number(hh), m = Number(mi);
  if (h === 24 && m === 0) { h = 23; m = 59; }
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31 || h < 0 || h > 23 || m < 0 || m > 59) return null;
  const t = new Date(Date.UTC(yy, mm - 1, dd, h - 9, m));
  const j = new Date(t.getTime() + 9 * 3600000);
  if (j.getUTCFullYear() !== yy || j.getUTCMonth() !== mm - 1 || j.getUTCDate() !== dd || j.getUTCHours() !== h || j.getUTCMinutes() !== m) {
    return null;
  }
  return t.toISOString();
}

/**
 * 期間文字列（例「2026/12/01 09:00 - 2026/12/20 23:59」）または単一日時から締切と公開日を抽出。
 * 「締切なし」は完了として登録され一覧に出ないため、「なし」「-」・空欄などと分かるときだけにする。
 * 読めない文字が残るときは parseError にして、未完了のまま登録させる。
 */
export function parsePeriodText(text) {
  const s = clean(typeof text === 'string' ? text.normalize('NFKC') : text);
  if (NO_DUE_RE.test(s)) return { dueAt: null, publishedDate: null, parseError: false };
  const matches = [...s.matchAll(DATETIME_RE)];
  // AM・PM や午前・午後は12時間表記との取り違えで締切がずれるため、解析失敗にする
  if (!matches.length || /(?:^|[^a-z])[ap]\.?m\b|午前|午後/i.test(s)) return { dueAt: null, publishedDate: null, parseError: true };
  const parsed = matches.map(({ groups: g }) => ({
    iso: parseJstDateTime(g.y, g.mo, g.d, g.h, g.mi ?? g.miJa ?? 0),
    date: `${g.y}-${g.mo.padStart(2, '0')}-${g.d.padStart(2, '0')}`,
  }));
  if (parsed.some((p) => !p.iso)) return { dueAt: null, publishedDate: null, parseError: true };
  if (parsed.length >= 3) {
    // 採点日など3つ以上の日時が並ぶと、どれが締切か決められない
    return { dueAt: null, publishedDate: null, parseError: true };
  }
  if (parsed.length === 2) {
    const last = parsed[1];
    // 前後が逆なら「開始 - 終了」ではない（締切のあとに更新日が並ぶなど）。どれが締切か決められない
    if (last.iso < parsed[0].iso) return { dueAt: null, publishedDate: null, parseError: true };
    return { dueAt: last.iso, publishedDate: parsed[0].date, parseError: false };
  }
  // 「2026/12/01 09:00 -」のように開始日時のみで終了側が空の開放期間は締切なしとして扱う
  const [match] = matches;
  const head = s.slice(0, match.index);
  const tail = s.slice(match.index + match[0].length);
  if (OPEN_END_RE.test(tail)) {
    return { dueAt: null, publishedDate: parsed[0].date, parseError: false };
  }
  // 片側しか読めない期間（「- 未定」「〜後日」「- TBD」「- 12/20」など）では、読めた開始日時を締切にしない
  if (UNREAD_END_RE.test(tail) || DATE_LEFTOVER_RE.test(head) || DATE_LEFTOVER_RE.test(tail)) {
    return { dueAt: null, publishedDate: null, parseError: true };
  }
  return { dueAt: parsed[0].iso, publishedDate: null, parseError: false };
}

/** 直書き本文の整形（制御文字除去・チェックリスト無害化・文字数上限） */
export function formatBodyText(raw) {
  if (typeof raw !== 'string') return '';
  const text = stripCtrl(raw)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^(\s*)[-*]\s*\[([ xX])\]\s+/, '$1・[$2] ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length <= MAX_BODY_LEN) return text;
  const suffix = '…（続きはWebClassリンク参照）';
  return `${text.slice(0, MAX_BODY_LEN - suffix.length)}${suffix}`;
}

export function buildWcKey(origin, courseId, contentsId, fallbackSeed) {
  let host = 'webclass';
  try {
    const h = new URL(origin).host.toLowerCase();
    if (SAFE_ID_RE.test(h)) host = h;
  } catch { /* fallback */ }
  const cid = safeId(courseId, 'course');
  if (contentsId) {
    const candidate = `v2:${host}:${cid}:${contentsId}`;
    if (candidate.length <= 160 && SAFE_ID_RE.test(candidate)) return candidate;
    return `v2h:${host}:${cid}:${fnv16(String(contentsId))}`;
  }
  return `v2u:${host}:${cid}:${fnv16(String(fallbackSeed || ''))}`;
}

function extractAttachmentsFrom(container, baseUrl) {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  const seen = new Set();
  const out = [];
  for (const a of container.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') || '';
    const url = sanitizeUrl(href, baseUrl);
    if (!url || seen.has(url)) continue;
    const isFileDown = /\/(?:file_down|download)\.php(?:\?|$|\/)/i.test(url);
    const isExt = ATTACHMENT_EXT_RE.test(url);
    if (!isFileDown && !isExt) continue;
    seen.add(url);
    let name = clean(a.getAttribute('download') || a.textContent);
    if (!name) {
      try {
        const u = new URL(url);
        name = clean(u.searchParams.get('file_name') || decodeURIComponent(u.pathname.split('/').pop() || '添付ファイル'));
      } catch {
        name = '添付ファイル';
      }
    }
    out.push({ name: name.slice(0, 160), url });
    if (out.length >= MAX_ATTACHMENTS) break;
  }
  return out;
}

function stripCourseId(raw) {
  return clean(raw).replace(COURSE_ID_SUFFIX_RE, '').trim();
}

function courseIdFromUrl(url) {
  const m = COURSE_URL_RE.exec(String(url || ''));
  return m ? m[1] : '';
}

function contentsIdFromUrl(url) {
  const m = CONTENTS_ID_QUERY_RE.exec(String(url || ''));
  return m ? m[1] : '';
}

function isAuthLoginPath(pathname) {
  const path = String(pathname || '');
  if (/\/course\.php\//i.test(path)) return false;
  return /(?:^|\/)login(?:\.php|\/|$)/i.test(path);
}

/** 短いリダイレクト専用 HTML（JS の location 遷移や meta refresh）から次 URL を安全に抽出する */
export function extractClientRedirectUrl(html, baseUrl, expectedOrigin) {
  if (typeof html !== 'string' || !html || html.length > 4096 || !expectedOrigin) return null;
  if (/cl-contentsList_listGroupItem|data-contents-id|courses_list_left|type\s*=\s*["']?password/i.test(html)) {
    return null;
  }
  let rawTarget = '';
  const metaRe = /<meta\b([^>]*)>/gi;
  let mm;
  while ((mm = metaRe.exec(html))) {
    const attrs = mm[1] || '';
    if (!/\bhttp-equiv\s*=\s*["']?refresh["']?/i.test(attrs)) continue;
    const cm = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const content = cm ? (cm[1] ?? cm[2] ?? cm[3] ?? '') : '';
    const um = /(?:^|[;\s,])url\s*=\s*['"]?([^'"\s;>]+)/i.exec(content);
    if (um) { rawTarget = um[1]; break; }
  }
  if (!rawTarget) {
    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let sm;
    while ((sm = scriptRe.exec(html))) {
      if (/\bsrc\s*=/i.test(sm[1] || '')) continue;
      const code = sm[2] || '';
      const assignM = /(?:window\.|self\.|top\.|document\.)?location(?:\.href)?\s*=\s*(['"`])([^'"`\r\n]+)\1/i.exec(code);
      if (assignM) { rawTarget = assignM[2]; break; }
      const callM = /(?:window\.|self\.|top\.|document\.)?location\.(?:replace|assign)\(\s*(['"`])([^'"`\r\n]+)\1\s*\)/i.exec(code);
      if (callM) { rawTarget = callM[2]; break; }
    }
  }
  if (!rawTarget) return null;
  const decoded = stripCtrl(rawTarget).trim().replace(/\\\//g, '/').replace(/&amp;/gi, '&');
  if (!decoded) return null;
  try {
    const resolved = new URL(decoded, baseUrl);
    if (resolved.protocol !== 'https:') return null;
    const expected = new URL(expectedOrigin);
    if (resolved.origin !== expected.origin || isAuthLoginPath(resolved.pathname)) {
      return { url: resolved.href, authRedirect: true };
    }
    const safe = sanitizeFetchUrl(resolved.href, baseUrl, expectedOrigin);
    return safe ? { url: safe, authRedirect: false } : null;
  } catch {
    return null;
  }
}

/** ログイン切れ・SSO リダイレクト判定 */
export function detectLoginRequired({ doc, responseUrl, expectedOrigin, status, redirectType } = {}) {
  if (redirectType === 'opaqueredirect') return true;
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) return true;
  if (responseUrl && expectedOrigin) {
    try {
      const actual = new URL(responseUrl);
      const expected = new URL(expectedOrigin);
      if (actual.origin !== expected.origin) return true;
      if (isAuthLoginPath(actual.pathname)) return true;
    } catch {
      return true;
    }
  }
  if (!doc || typeof doc.querySelector !== 'function') return false;
  if (doc.querySelector('input[type="password"]')) return true;
  const forms = typeof doc.querySelectorAll === 'function' ? [...doc.querySelectorAll('form[action]')] : [];
  for (const form of forms) {
    const action = form.getAttribute?.('action') || '';
    if (!/course\.php/i.test(action) && /(?:^|\/)login(?:\.php|\/|\?|$)/i.test(action)) return true;
  }
  return false;
}

/** トップ画面から今期コース一覧を抽出する */
export function parseCourseList(doc, { origin, baseUrl, termLabel = '', excludedCourseIds = [] } = {}) {
  const excluded = new Set(Array.isArray(excludedCourseIds) ? excludedCourseIds : []);
  const resolveBase = sanitizeSameOriginUrl(baseUrl, origin, origin) || `${origin.replace(/\/+$/, '')}/webclass/`;
  const courses = [];
  const seen = new Set();

  // 学期ブロック（data-term / data-term-label 等）がある場合に termLabel 指定で 0 件一致なら空配列を返す（過去期混入防止）
  let roots = [doc];
  if (termLabel && typeof doc?.querySelectorAll === 'function') {
    const termSections = [...doc.querySelectorAll('[data-term], [data-term-label], section.term-group')];
    if (termSections.length) {
      const matched = termSections.filter((sec) => {
        const label = clean(sec.getAttribute('data-term-label') || sec.getAttribute('data-term') || sec.querySelector('h2,h3,h4')?.textContent);
        return label.includes(termLabel) || /通年/.test(label);
      });
      if (!matched.length) return [];
      roots = matched;
    }
  }

  for (const root of roots) {
    if (!root || typeof root.querySelectorAll !== 'function') continue;
    for (const a of root.querySelectorAll('a[href*="course.php/"], a[data-course-id]')) {
      const href = a.getAttribute('href') || '';
      if (a.getAttribute('data-native') === 'logout' || /\/logout(?:\.php)?(?:\/|$|\?)/i.test(href)) continue;
      const url = sanitizeSameOriginUrl(href, resolveBase, origin);
      const fetchUrl = sanitizeFetchUrl(href, resolveBase, origin);
      const rawCid = clean(a.getAttribute('data-course-id') || courseIdFromUrl(url || href));
      const courseId = rawCid ? safeId(rawCid, url) : '';
      if (!courseId || !url || !fetchUrl || seen.has(courseId) || excluded.has(courseId) || excluded.has(rawCid)) continue;
      const courseRaw = clean(a.getAttribute('data-course-name') || a.textContent).slice(0, 140);
      if (!courseRaw) continue;
      seen.add(courseId);
      const courseName = (stripCourseId(courseRaw) || courseRaw).slice(0, 80);
      courses.push({
        courseId,
        courseRaw,
        courseName,
        courseUrl: url,
        courseFetchUrl: fetchUrl,
      });
    }
  }
  return courses;
}

/** コースページから全種類の教材・課題・小テスト・アンケートを抽出する */
export function parseCoursePage(doc, { origin, baseUrl, courseId, courseName, courseRaw } = {}) {
  const resolveBase = sanitizeSameOriginUrl(baseUrl, origin, origin)
    || `${origin.replace(/\/+$/, '')}/webclass/course.php/${encodeURIComponent(courseId || '')}/`;
  const safeCourseId = safeId(courseId, resolveBase);
  const safeCourseName = clean(courseName || courseId).slice(0, 80) || safeCourseId;
  const safeCourseRaw = clean(courseRaw || safeCourseName).slice(0, 140) || safeCourseName;

  const nodes = typeof doc?.querySelectorAll === 'function'
    ? [...doc.querySelectorAll('[data-contents-id], .cl-contentsList_listGroupItem, tr[data-contents-id]')]
    : [];
  const uniqueNodes = [];
  const nodeSet = new Set();
  for (const n of nodes) {
    if (!nodeSet.has(n)) { nodeSet.add(n); uniqueNodes.push(n); }
  }

  const items = [];
  let parseErrors = 0;

  uniqueNodes.forEach((node, idx) => {
    const titleEl = node.querySelector('.cm-contentsList_contentName, [data-contents-title], h4, h3, .content-title, a[href*="do_contents.php"]');
    const title = clean(node.getAttribute('data-contents-name') || titleEl?.textContent).slice(0, 240);
    if (!title) { parseErrors += 1; return; }

    const mainLink = node.querySelector('a[href*="do_contents.php"], .cm-contentsList_contentName a[href], a[data-role="content-link"]');
    const detailLink = node.querySelector('a[href*="show_info.php"], a.detail[href], a[data-role="detail-link"]');
    const rawItemHref = mainLink?.getAttribute('href') || detailLink?.getAttribute('href') || '';
    const itemUrl = sanitizeUrl(rawItemHref, resolveBase) || sanitizeSameOriginUrl(resolveBase, origin, origin) || origin;
    // 詳細リンクが明示的に存在する場合のみ detailUrl / detailFetchUrl を設定（本体リンク do_contents.php へのフォールバック GET を防ぐ）
    const detailHref = detailLink?.getAttribute('href') || '';
    const detailUrl = detailHref ? sanitizeSameOriginUrl(detailHref, resolveBase, origin) : '';
    const detailFetchUrl = detailHref ? sanitizeFetchUrl(detailHref, resolveBase, origin) : '';

    const contentsId = clean(
      node.getAttribute('data-contents-id')
      || contentsIdFromUrl(itemUrl)
      || contentsIdFromUrl(rawItemHref),
    );
    const kindRaw = clean(
      node.getAttribute('data-contents-kind')
      || node.querySelector('.cl-contentsList_categoryLabel, .cm-contentsList_contentType, .content-kind, [data-kind]')?.textContent,
    );
    const kind = normalizeKind(kindRaw);

    const detailRows = [...node.querySelectorAll('.cm-contentsList_contentDetailListItem, .cl-contentsList_contentDetailListItem')];
    const periodEl = node.querySelector('.cm-contentsList_period, [data-due], [data-period], .content-period');
    let dueRaw = clean(node.getAttribute('data-due') || periodEl?.textContent).slice(0, 120);
    if (!dueRaw) {
      for (const row of detailRows) {
        const label = clean(row.querySelector('.cm-contentsList_contentDetailListItemLabel, .cl-contentsList_contentDetailListItemLabel')?.textContent);
        if (/利用可能期間|締切|期限|提出期間|実施期間|回答期間/.test(label)) {
          const dataText = clean(row.querySelector('.cm-contentsList_contentDetailListItemData, .cl-contentsList_contentDetailListItemData')?.textContent);
          if (dataText) { dueRaw = dataText.slice(0, 120); break; }
        }
      }
    }
    let period = parsePeriodText(dueRaw);
    if (period.dueAt === null) { // 表示の文字が読めなかったときも、属性の終了日時があればそれを使う
      const endAttr = clean(node.getAttribute('data-end-date')).slice(0, 120);
      if (endAttr && endAttr !== '0' && !/^null$/i.test(endAttr)) {
        if (/^\d{10}$/.test(endAttr)) {
          const sec = Number(endAttr);
          if (sec >= 946684800) period = { ...period, dueAt: new Date(sec * 1000).toISOString(), parseError: false };
        } else if (/^\d{13}$/.test(endAttr)) {
          const ms = Number(endAttr);
          if (ms >= 946684800000) period = { ...period, dueAt: new Date(ms).toISOString(), parseError: false };
        } else {
          const endParsed = parsePeriodText(endAttr);
          if (endParsed.dueAt) {
            period = { dueAt: endParsed.dueAt, publishedDate: period.publishedDate || endParsed.publishedDate, parseError: false };
            if (!dueRaw) dueRaw = endAttr;
          } else if (endParsed.parseError && !isNoEndMark(endAttr)) {
            period = { ...period, publishedDate: null, parseError: true };
            if (!dueRaw) dueRaw = endAttr;
          }
        }
      }
    }
    if (period.parseError) parseErrors += 1;

    let statusRaw = clean(
      node.getAttribute('data-status')
      || node.querySelector('.cm-contentsList_status, .submission-status, [data-submission-status]')?.textContent,
    );
    if (!statusRaw) {
      for (const row of detailRows) {
        const label = clean(row.querySelector('.cm-contentsList_contentDetailListItemLabel, .cl-contentsList_contentDetailListItemLabel')?.textContent);
        if (/利用可能期間|締切|期限|提出期間|実施期間|回答期間/.test(label)) continue;
        const txt = clean(row.textContent);
        if (/再提出|未提出|未回答|未実施|未受験|提出済|回答済|実施済|受験済|閲覧済/.test(txt)) {
          statusRaw = txt.slice(0, 80);
          break;
        }
      }
    }
    let submissionStatus = /再提出/.test(statusRaw) ? 'unsubmitted' : normalizeSubmissionStatus(statusRaw);
    if (submissionStatus === 'unknown') {
      const resubmit = /^(?:1|true)$/i.test(clean(node.getAttribute('data-resubmit-available')));
      const execRaw = clean(node.getAttribute('data-exec-count'));
      if (/^\d+$/.test(execRaw)) {
        const execCount = Number(execRaw);
        if (resubmit) submissionStatus = 'unsubmitted';
        else if (execCount === 0) submissionStatus = ['課題', '小テスト', 'アンケート'].includes(kind) ? 'unsubmitted' : 'unknown';
        else if (execCount >= 1) submissionStatus = ['課題', '小テスト', 'アンケート'].includes(kind) ? 'submitted' : 'viewed';
      } else if (resubmit) {
        submissionStatus = 'unsubmitted';
      }
    }
    const inlineBodyEl = node.querySelector('.cm-contentsList_description, .content-description, [data-body]');
    const inlineBody = formatBodyText(inlineBodyEl?.textContent || '');
    const attachments = extractAttachmentsFrom(node, resolveBase);

    const fallbackSeed = rawItemHref ? itemUrl : `${resolveBase}#${title}\n${dueRaw}\n${idx}`;
    items.push({
      wcKey: buildWcKey(origin, safeCourseId, contentsId, fallbackSeed),
      courseId: safeCourseId,
      courseName: safeCourseName,
      courseRaw: safeCourseRaw,
      contentsId,
      title,
      kind,
      dueAt: period.dueAt,
      dueParseError: !!period.parseError,
      dueRaw,
      publishedDate: period.publishedDate,
      submissionStatus,
      statusRaw,
      bodyText: inlineBody,
      attachments,
      itemUrl,
      detailUrl,
      detailFetchUrl,
    });
  });

  return {
    candidateCount: uniqueNodes.length,
    parsedCount: items.length,
    parseErrors,
    items,
  };
}

/** 教材詳細ページ（または案内ページ）から直書き本文と添付 URL のみを読み取る（フォーム操作なし） */
export function parseDetailPage(doc, { origin, baseUrl } = {}) {
  const resolveBase = sanitizeSameOriginUrl(baseUrl, origin, origin) || `${origin.replace(/\/+$/, '')}/webclass/`;
  if (!doc || typeof doc.querySelector !== 'function') return { bodyText: '', attachments: [] };
  const bodyEl = doc.querySelector('[data-detail-body], .content-body, #ContentInfo, .cl-contentDetail_body, main, article');
  const root = bodyEl || doc.querySelector('body') || doc;

  // NodeList は配列でないため [...el.childNodes] で反復し、<script>・<style>・フォーム要素を除外する
  const extractSafeText = (el) => {
    if (!el) return '';
    if (el.nodeType === 3) return el.textContent || '';
    const tag = String(el.tagName || '').toLowerCase();
    if (['script', 'style', 'noscript', 'nav', 'button', 'input', 'select', 'textarea'].includes(tag)) return '';
    if (el.childNodes && el.childNodes.length) {
      const joined = [...el.childNodes].map(extractSafeText).join('');
      return ['p', 'div', 'li', 'tr', 'br', 'h1', 'h2', 'h3', 'h4'].includes(tag) ? `${joined}\n` : joined;
    }
    return el.textContent || '';
  };

  const bodyText = formatBodyText(extractSafeText(root));
  const attachments = extractAttachmentsFrom(root, resolveBase);
  return { bodyText, attachments };
}

export const defaultWebclassAdapter = {
  id: 'default-webclass',
  name: '標準 WebClass アダプター',
  description: '一般的な WebClass のコース一覧・教材一覧・詳細案内ページの読み取りに対応します。',
  sanitizeUrl,
  extractClientRedirectUrl,
  detectLoginRequired,
  parseCourseList,
  parseCoursePage,
  parseDetailPage,
};

adapterRegistry.register(defaultWebclassAdapter);
