// WebClass 自動取り込みの同期 API と状態・失敗管理（docs/WEBCLASS-IMPORT.md）。
//   POST /api/webclass/sync     拡張機能（または互換クライアント）から抽出したバッチを検証・マージ保存する（?dry=1 は検査と差分計算のみ）
//   POST /api/webclass/failure  ログイン切れ・取得失敗・件数急減などの失敗メタデータのみを記録する
//   GET  /api/webclass/status   最新の同期状態と未解消エラーの一覧を返す
// 認証は専用シークレット WEBCLASS_SYNC_TOKEN。締切データ全体の直接読み書き（APP_KEY）とは分離する。
// 失敗は webclass_sync_fail に記録し、未解消かつ FAIL_MAIL_THRESHOLD（3回）以上続いたものだけを既存の締切メールへ載せる。
import { HttpError } from './http.js';
import { dateStr, jstParts, timeStr } from './time.js';

export const WEBCLASS_SYNC_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS webclass_item_state ('
    + 'wc_key TEXT PRIMARY KEY, item_id TEXT NOT NULL, term TEXT NOT NULL, course_id TEXT NOT NULL, '
    + 'last_title TEXT NOT NULL, last_due TEXT, last_status TEXT NOT NULL, last_auto_hash TEXT NOT NULL, '
    + 'last_item_hash TEXT NOT NULL, user_modified INTEGER NOT NULL DEFAULT 0, auto_done INTEGER NOT NULL DEFAULT 0, '
    + 'reopened_by_user INTEGER NOT NULL DEFAULT 0, missing_notified INTEGER NOT NULL DEFAULT 0, '
    + 'user_deleted INTEGER NOT NULL DEFAULT 0, last_seen_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS wc_state_term_course ON webclass_item_state(term, course_id)',
  'CREATE TABLE IF NOT EXISTS webclass_sync_fail ('
    + 'scope TEXT NOT NULL, reason TEXT NOT NULL, course_label TEXT NOT NULL DEFAULT \'\', '
    + 'first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 1, '
    + 'resolved_at INTEGER, PRIMARY KEY (scope, reason))',
  'CREATE INDEX IF NOT EXISTS wc_fail_unresolved ON webclass_sync_fail(resolved_at)',
  'CREATE TABLE IF NOT EXISTS webclass_sync_meta ('
    + 'id INTEGER PRIMARY KEY CHECK (id = 1), term TEXT, last_try_at INTEGER, last_ok_at INTEGER, '
    + 'last_items_count INTEGER, last_source TEXT, last_adapter TEXT)',
];

export const SCHEMA_VERSION = 1;
export const FAIL_MAIL_THRESHOLD = 3; // 未解消かつ3回以上失敗したものだけを締切メールに載せる
export const WC_AUTO_START = '=== WebClass自動取得（ここから下は自動更新） ===';
export const WC_AUTO_END = '=== WebClass自動取得ここまで ===';

const MAX_TITLE_LEN = 80;
const MAX_COURSE_LEN = 80;
const MAX_BODY_LEN = 800;
const MAX_ATTACHMENTS = 10;
const MAX_URL_LEN = 500;
const MAX_MEMO_LEN = 4000;
const MAX_ITEMS_PER_SYNC = 500;
const MAX_COURSES_PER_SYNC = 100;
const MAX_LABEL_LEN = 40;
const MAX_DATA_BYTES = 1_900_000;
const WARN_DATA_BYTES = Math.floor(MAX_DATA_BYTES * 0.75);
const COMPLETION_LIMIT = 500;
const DAY_S = 86400;

const ALLOWED_KINDS = ['課題', '小テスト', 'アンケート', '教材資料', 'その他'];
const ALLOWED_STATUSES = ['unsubmitted', 'submitted', 'viewed', 'unknown'];
const ALLOWED_COURSE_STATUS = ['ok', 'partial', 'failed'];
export const FAIL_REASONS = {
  auth_expired: 'ログイン切れのため取り込めませんでした',
  fetch_error: '取得に失敗しました',
  parse_error: '画面の解析に失敗しました',
  count_drop: '取得件数が急減したため同期を止めました（構造変更または取得漏れの疑い）',
  partial_course: '一部の教材を読み取れませんでした',
  payload_limit: '期日帳のデータ容量が上限に近づいています',
  server_error: '同期先の保存に失敗しました',
};
const STATUS_LABEL = { unsubmitted: '未提出', submitted: '提出済み', viewed: '閲覧済み', unknown: '不明' };
const KIND_CATEGORY = { 課題: '課題', 小テスト: '課題', アンケート: '提出物', 教材資料: '資料' };
const SECRET_TEXT = /https?:\/\/|\bghp_|\bgithub_pat_|\bsk-|discord\.com\/api\/webhooks|[A-Za-z0-9!#$%&'()*+,\-.\/:;<=>?@[\\\]^_`{|}~]{32,}/i;
const CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_ID_RE = /^[A-Za-z0-9._:@/-]{1,160}$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string';
const enc = new TextEncoder();
const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256Hex(text) {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text))));
}

function isHttpsUrl(s) {
  if (!isStr(s) || !s || s.length > MAX_URL_LEN || CTRL_RE.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

function validIsoDate(s) {
  if (!isStr(s) || s.length > 40) return false;
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[Tt ])/.exec(s);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12) return false;
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d >= 1 && d <= days[mo - 1];
}

/** 現行 CSV 取り込み（js/webclass-import.js）と同じ正規化規則 */
export function wcNorm(s) {
  let t = String(s == null ? '' : s);
  if (t.normalize) t = t.normalize('NFKC');
  return t.replace(/\s+/g, ' ').trim();
}

function legacyWcKey(course, title) {
  return `${wcNorm(course)}\n${wcNorm(title)}`;
}

/** JST の「YYYY/MM/DD HH:MM」表記 */
export function fmtJstDateTime(ms) {
  const p = jstParts(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.y}/${pad(p.mo)}/${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}`;
}

/** JST の「M/D HH:MM」表記（メール用） */
function fmtJstShort(ms) {
  const p = jstParts(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.mo}/${p.d} ${pad(p.h)}:${pad(p.mi)}`;
}

/** 直書き本文の安全整形：制御文字除去、行頭のチェックリスト記法無害化、上限切り詰め */
export function sanitizeBodyText(raw) {
  if (!isStr(raw) || !raw.trim()) return '';
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(CTRL_RE, '')
    .split('\n')
    .map((line) => line.replace(/^(\s*)[-*]\s*\[([ xX])\]\s+/, '$1・[$2] ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= MAX_BODY_LEN) return cleaned;
  return `${cleaned.slice(0, MAX_BODY_LEN)}…（続きはWebClassリンク参照）`;
}

function clipTitle(title) {
  const t = String(title || '').replace(/[\r\n]+/g, ' ').trim();
  return t.length > MAX_TITLE_LEN ? `${t.slice(0, MAX_TITLE_LEN - 1)}…` : t;
}

function categoryFor(item) {
  if (item.kind in KIND_CATEGORY) return KIND_CATEGORY[item.kind];
  return item.dueAt ? '課題' : '資料';
}

function noDueIso(publishedDate, nowSec) {
  const day = isStr(publishedDate) && DATE_RE.test(publishedDate) && validIsoDate(`${publishedDate}T00:00:00Z`)
    ? publishedDate
    : dateStr(nowSec * 1000);
  return new Date(`${day}T23:59:00+09:00`).toISOString();
}

/** 備考欄の自動生成ブロックを組み立てる */
export function formatWebclassAutoBlock(item, syncAtText) {
  const lines = [WC_AUTO_START];
  if (item.title.length > MAX_TITLE_LEN) lines.push(`【完全題名】${item.title.replace(/[\r\n]+/g, ' ').trim()}`);
  lines.push(`【科目】${item.courseName}`);
  lines.push(`【種類】${item.kind}`);
  lines.push(`【提出状況】${STATUS_LABEL[item.submissionStatus] || '不明'}`);
  if (!item.dueAt) lines.push('【締切】設定なし（資料・参照項目として登録）');
  const body = sanitizeBodyText(item.bodyText);
  if (body) lines.push('【本文】', body);
  const atts = Array.isArray(item.attachments) ? item.attachments.slice(0, MAX_ATTACHMENTS) : [];
  if (atts.length) {
    lines.push('【添付URL】');
    for (const a of atts) lines.push(`・${a.name || '添付ファイル'}: ${a.url}`);
    if (item.attachments.length > MAX_ATTACHMENTS) {
      lines.push(`・ほか ${item.attachments.length - MAX_ATTACHMENTS} 件（WebClassを参照）`);
    }
  }
  lines.push('【WebClassリンク】', item.itemUrl);
  lines.push(`【最終同期】${syncAtText}`);
  lines.push(WC_AUTO_END);
  return lines.join('\n');
}

/**
 * 変更済み項目の備考末尾に更新履歴を追記する。
 * ユーザーの手書き領域（WC_AUTO_START より前）は絶対に削らない。
 * 合計が MAX_MEMO_LEN を超える場合は、古い【WebClass更新 ...】ブロックから間引く。
 */
export function appendWebclassUpdate(currentMemo, syncAtText, diffLines) {
  const base = isStr(currentMemo) ? currentMemo.trimEnd() : '';
  const entry = `【WebClass更新 ${syncAtText}】\n${diffLines.map((l) => `・${l}`).join('\n')}`;
  let combined = base ? `${base}\n\n${entry}` : entry;
  if (combined.length <= MAX_MEMO_LEN) return combined;

  // 手書き領域と自動ブロックを保ちつつ、末尾に積まれた古い【WebClass更新 ...】から間引く
  const endIdx = base.indexOf(WC_AUTO_END);
  const splitAt = endIdx >= 0 ? endIdx + WC_AUTO_END.length : 0;
  const head = splitAt > 0 ? base.slice(0, splitAt).trimEnd() : base;
  const tail = splitAt > 0 ? base.slice(splitAt).trim() : '';
  const blocks = tail ? tail.split(/\n{2,}(?=【WebClass更新 )/).filter(Boolean) : [];
  blocks.push(entry);
  while (blocks.length > 1 && `${head}\n\n${blocks.join('\n\n')}`.length > MAX_MEMO_LEN) {
    blocks.shift();
  }
  combined = head ? `${head}\n\n${blocks.join('\n\n')}` : blocks.join('\n\n');
  if (combined.length <= MAX_MEMO_LEN) return combined;
  const room = Math.max(0, MAX_MEMO_LEN - head.length - 4);
  if (room < 20) return head.slice(0, MAX_MEMO_LEN);
  return `${head}\n\n${entry.slice(0, room - 1)}…`;
}

/**
 * 締切メール（worker/src/mail.js）向けに備考欄を要約する。
 * WebClass 自動生成ブロックを含まない通常メモは一切変更しない。
 */
export function summarizeWebclassMemoForMail(memo) {
  if (!isStr(memo) || !memo.includes(WC_AUTO_START)) return memo;
  const startIdx = memo.indexOf(WC_AUTO_START);
  const endIdx = memo.indexOf(WC_AUTO_END, startIdx);
  const userNote = memo.slice(0, startIdx).replace(/\s+/g, ' ').trim();
  const autoBlock = endIdx >= 0 ? memo.slice(startIdx, endIdx + WC_AUTO_END.length) : memo.slice(startIdx);
  const after = endIdx >= 0 ? memo.slice(endIdx + WC_AUTO_END.length).trim() : '';

  const pick = (label) => {
    const m = new RegExp(`【${label}】([^\\n]+)`).exec(autoBlock);
    return m ? m[1].trim() : '';
  };
  const parts = [pick('科目'), pick('種類'), pick('提出状況')].filter(Boolean);
  const summary = parts.length ? `[WebClass] ${parts.join('／')}` : '[WebClass] 自動取得';

  const latestUpdate = after
    ? after.split(/\n{2,}(?=【WebClass更新 )/).filter(Boolean).slice(-1)[0].replace(/\s+/g, ' ').trim()
    : '';

  const out = [];
  if (userNote) out.push(userNote.length > 100 ? `${userNote.slice(0, 99)}…` : userNote);
  out.push(summary);
  if (latestUpdate) out.push(latestUpdate.length > 90 ? `${latestUpdate.slice(0, 89)}…` : latestUpdate);
  return out.join(' ／ ');
}

async function itemHash(it) {
  return sha256Hex(JSON.stringify([it.title ?? '', it.due ?? '', it.cat ?? '', !!it.done, it.memo ?? '']));
}

async function autoContentHash(item) {
  return sha256Hex(JSON.stringify([
    item.title,
    item.dueAt ?? '',
    item.kind,
    item.submissionStatus,
    sanitizeBodyText(item.bodyText),
    (item.attachments || []).slice(0, MAX_ATTACHMENTS).map((a) => [a.name || '', a.url]),
    item.itemUrl,
  ]));
}

/** POST /api/webclass/sync の入力検証。問題一覧（空なら正常）を返す */
export function validateSyncPayload(body) {
  const problems = [];
  if (!isObj(body)) return ['送信内容は JSON オブジェクトにしてください'];
  if (body.schemaVersion !== SCHEMA_VERSION) problems.push(`schemaVersion は ${SCHEMA_VERSION} にしてください`);
  if (!isStr(body.term) || !body.term.trim() || body.term.length > 40 || CTRL_RE.test(body.term)) {
    problems.push('term は40文字までの空でない文字列にしてください');
  }
  for (const k of ['source', 'adapter']) {
    if (body[k] !== undefined && (!isStr(body[k]) || !SAFE_ID_RE.test(body[k]) || body[k].length > 60)) {
      problems.push(`${k} の形式が正しくありません`);
    }
  }
  if (!Array.isArray(body.courses)) problems.push('courses は配列にしてください');
  else if (body.courses.length > MAX_COURSES_PER_SYNC) problems.push(`courses は ${MAX_COURSES_PER_SYNC} 件までにしてください`);
  else {
    const seenCourse = new Set();
    body.courses.forEach((c, i) => {
      const at = `courses[${i}]`;
      if (!isObj(c)) return problems.push(`${at} はオブジェクトにしてください`);
      if (!isStr(c.courseId) || !SAFE_ID_RE.test(c.courseId)) problems.push(`${at}.courseId の形式が正しくありません`);
      else if (seenCourse.has(c.courseId)) problems.push(`${at}.courseId が重複しています`);
      else seenCourse.add(c.courseId);
      if (!isStr(c.courseName) || !c.courseName.trim() || c.courseName.length > MAX_COURSE_LEN || CTRL_RE.test(c.courseName)) {
        problems.push(`${at}.courseName は${MAX_COURSE_LEN}文字までの空でない文字列にしてください`);
      }
      if (!ALLOWED_COURSE_STATUS.includes(c.status)) problems.push(`${at}.status は ok・partial・failed のどれかにしてください`);
      if (c.reason !== undefined && c.reason !== null && !(isStr(c.reason) && Object.hasOwn(FAIL_REASONS, c.reason))) {
        problems.push(`${at}.reason が不正です`);
      }
    });
  }
  if (!Array.isArray(body.items)) problems.push('items は配列にしてください');
  else if (body.items.length > MAX_ITEMS_PER_SYNC) problems.push(`items は ${MAX_ITEMS_PER_SYNC} 件までにしてください`);
  else {
    const seenKeys = new Set();
    body.items.forEach((it, i) => {
      const at = `items[${i}]`;
      if (!isObj(it)) return problems.push(`${at} はオブジェクトにしてください`);
      if (!isStr(it.wcKey) || !SAFE_ID_RE.test(it.wcKey)) problems.push(`${at}.wcKey の形式が正しくありません`);
      else if (seenKeys.has(it.wcKey)) problems.push(`${at}.wcKey が重複しています`);
      else seenKeys.add(it.wcKey);
      if (!isStr(it.courseId) || !SAFE_ID_RE.test(it.courseId)) problems.push(`${at}.courseId の形式が正しくありません`);
      if (!isStr(it.courseName) || !it.courseName.trim() || it.courseName.length > MAX_COURSE_LEN || CTRL_RE.test(it.courseName)) {
        problems.push(`${at}.courseName は${MAX_COURSE_LEN}文字までの空でない文字列にしてください`);
      }
      if (it.courseRaw !== undefined && (!isStr(it.courseRaw) || it.courseRaw.length > 140 || CTRL_RE.test(it.courseRaw))) {
        problems.push(`${at}.courseRaw の形式が正しくありません`);
      }
      if (!isStr(it.title) || !it.title.trim() || it.title.length > 240 || CTRL_RE.test(it.title)) {
        problems.push(`${at}.title は240文字までの空でない文字列にしてください`);
      }
      if (!ALLOWED_KINDS.includes(it.kind)) problems.push(`${at}.kind は ${ALLOWED_KINDS.join('・')} のどれかにしてください`);
      if (it.dueAt !== null && it.dueAt !== undefined && !validIsoDate(it.dueAt)) {
        problems.push(`${at}.dueAt は実在する ISO 日時か null にしてください`);
      }
      if (it.publishedDate !== null && it.publishedDate !== undefined && (!isStr(it.publishedDate) || !DATE_RE.test(it.publishedDate))) {
        problems.push(`${at}.publishedDate は YYYY-MM-DD か null にしてください`);
      }
      if (!ALLOWED_STATUSES.includes(it.submissionStatus)) {
        problems.push(`${at}.submissionStatus は ${ALLOWED_STATUSES.join('・')} のどれかにしてください`);
      }
      if (it.bodyText !== undefined && it.bodyText !== null && (!isStr(it.bodyText) || it.bodyText.length > 4000)) {
        problems.push(`${at}.bodyText は4000文字までの文字列にしてください`);
      }
      if (!isHttpsUrl(it.itemUrl)) problems.push(`${at}.itemUrl は https:// の URL にしてください`);
      if (it.attachments !== undefined) {
        if (!Array.isArray(it.attachments)) problems.push(`${at}.attachments は配列にしてください`);
        else if (it.attachments.length > 30) problems.push(`${at}.attachments は30件までにしてください`);
        else {
          it.attachments.forEach((a, j) => {
            if (!isObj(a) || !isHttpsUrl(a.url)) problems.push(`${at}.attachments[${j}].url は https:// の URL にしてください`);
            if (a && a.name !== undefined && (!isStr(a.name) || a.name.length > 160 || CTRL_RE.test(a.name))) {
              problems.push(`${at}.attachments[${j}].name の形式が正しくありません`);
            }
          });
        }
      }
    });
  }
  return problems;
}

/** POST /api/webclass/failure の入力検証 */
export function validateFailurePayload(body) {
  const problems = [];
  if (!isObj(body)) return ['送信内容は JSON オブジェクトにしてください'];
  const scope = body.scope === undefined ? 'global' : body.scope;
  if (!isStr(scope) || !SAFE_ID_RE.test(scope)) problems.push('scope の形式が正しくありません');
  if (!isStr(body.reason) || !Object.hasOwn(FAIL_REASONS, body.reason)) {
    problems.push(`reason は ${Object.keys(FAIL_REASONS).join('・')} のどれかにしてください`);
  }
  if (body.courseLabel !== undefined && body.courseLabel !== '') {
    if (!isStr(body.courseLabel) || body.courseLabel.length > MAX_LABEL_LEN || CTRL_RE.test(body.courseLabel)) {
      problems.push(`courseLabel は${MAX_LABEL_LEN}文字までの文字列にしてください`);
    } else if (SECRET_TEXT.test(body.courseLabel)) {
      problems.push('courseLabel に URL または秘密らしい文字列は使えません');
    }
  }
  return problems;
}

function cleanLabel(s) {
  if (!isStr(s)) return '';
  const trimmed = s.replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_LABEL_LEN);
  return SECRET_TEXT.test(trimmed) ? '' : trimmed;
}

/** 失敗を1件記録（同一 (scope, reason) が未解消なら件数を増やし、解消済みなら再オープン） */
export async function recordFailure(env, nowSec, { scope = 'global', reason, courseLabel = '' }) {
  const label = cleanLabel(courseLabel);
  const existing = await env.DB.prepare('SELECT count, resolved_at FROM webclass_sync_fail WHERE scope = ? AND reason = ?')
    .bind(scope, reason).first();
  if (!existing) {
    await env.DB.prepare(
      'INSERT INTO webclass_sync_fail (scope, reason, course_label, first_at, last_at, count, resolved_at) VALUES (?, ?, ?, ?, ?, 1, NULL)',
    ).bind(scope, reason, label, nowSec, nowSec).run();
    return { count: 1 };
  }
  if (existing.resolved_at === null) {
    const next = existing.count + 1;
    await env.DB.prepare(
      'UPDATE webclass_sync_fail SET course_label = ?, last_at = ?, count = ? WHERE scope = ? AND reason = ?',
    ).bind(label, nowSec, next, scope, reason).run();
    return { count: next };
  }
  await env.DB.prepare(
    'UPDATE webclass_sync_fail SET course_label = ?, first_at = ?, last_at = ?, count = 1, resolved_at = NULL WHERE scope = ? AND reason = ?',
  ).bind(label, nowSec, nowSec, scope, reason).run();
  return { count: 1 };
}

/** 指定スコープの未解消失敗を解消する */
async function resolveFailures(env, nowSec, scope, { keepReason = null } = {}) {
  if (keepReason) {
    await env.DB.prepare('UPDATE webclass_sync_fail SET resolved_at = ? WHERE scope = ? AND resolved_at IS NULL AND reason != ?')
      .bind(nowSec, scope, keepReason).run();
  } else {
    await env.DB.prepare('UPDATE webclass_sync_fail SET resolved_at = ? WHERE scope = ? AND resolved_at IS NULL')
      .bind(nowSec, scope).run();
  }
}

/** 締切メールに載せる未解消エラー（count >= FAIL_MAIL_THRESHOLD のみ） */
export async function unresolvedMailFailures(env, threshold = FAIL_MAIL_THRESHOLD) {
  try {
    const { results } = await env.DB.prepare(
      'SELECT scope, reason, course_label, first_at, last_at, count FROM webclass_sync_fail '
      + 'WHERE resolved_at IS NULL AND count >= ? ORDER BY last_at DESC LIMIT 10',
    ).bind(threshold).all();
    return results.map((r) => {
      const msg = FAIL_REASONS[r.reason] || r.reason;
      const head = r.scope !== 'global' && r.course_label ? `「${r.course_label}」：${msg}` : msg;
      return `${head}（最終：${fmtJstShort(r.last_at * 1000)}・${r.count}回連続）`;
    });
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return [];
    throw e;
  }
}

/** 90日より古い解消済みの失敗記録を削除する（maintenance.js から毎日呼ぶ） */
export async function pruneWebclassFailures(env, nowSec) {
  try {
    const r = await env.DB.prepare('DELETE FROM webclass_sync_fail WHERE resolved_at IS NOT NULL AND resolved_at < ?')
      .bind(nowSec - 90 * DAY_S).run();
    return r.meta.changes;
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return 0;
    throw e;
  }
}

const newItemId = () => `wc${Date.now().toString(36)}${[...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;

function pushAutoCompletion(data, it, nowIso) {
  if (!Array.isArray(data.completions)) data.completions = [];
  const cid = `wcauto:${it.id}:${it.due}`;
  if (data.completions.some((c) => c && c.id === cid)) return;
  const dueMs = Date.parse(it.due);
  const nowMs = Date.parse(nowIso);
  const lead = Number.isNaN(dueMs) ? 0 : Math.round(((dueMs - nowMs) / 3600000) * 10) / 10;
  data.completions.push({
    id: cid, itemId: it.id, title: it.title, cat: it.cat || '課題',
    due: it.due, doneAt: nowIso, lead, kind: 'auto', exp: 0, src: 'webclass-auto',
  });
  while (data.completions.length > COMPLETION_LIMIT) {
    const dropped = data.completions.shift();
    data.expCarry = (typeof data.expCarry === 'number' ? data.expCarry : 0) + (Number(dropped?.exp) || 0);
  }
}

function buildDiffLines(state, incoming, wasMissing) {
  const diffs = [];
  if (wasMissing) diffs.push('WebClass上で再表示されました');
  if (state.last_title !== incoming.title) diffs.push(`題名変更：${state.last_title} → ${incoming.title}`);
  const prevDue = state.last_due || '';
  const nextDue = incoming.dueAt || '';
  if (prevDue !== nextDue) {
    const fmt = (iso) => (iso ? fmtJstDateTime(Date.parse(iso)) : 'なし');
    diffs.push(`締切変更：${fmt(prevDue)} → ${fmt(nextDue)}`);
  }
  if (state.last_status !== incoming.submissionStatus) {
    diffs.push(`提出状況：${STATUS_LABEL[state.last_status] || '不明'} → ${STATUS_LABEL[incoming.submissionStatus] || '不明'}`);
  }
  if (!diffs.length) diffs.push('本文または添付URLが更新されました');
  return diffs;
}

/** 既存の docs JSON へ WebClass バッチをマージする純粋計画ロジック */
async function planMerge(data, existingStates, payload, nowSec) {
  const nowIso = new Date(nowSec * 1000).toISOString();
  const syncAtText = fmtJstDateTime(nowSec * 1000);
  const items = Array.isArray(data.items) ? data.items : [];
  const categories = Array.isArray(data.categories) ? data.categories : [];
  const stateByKey = new Map(existingStates.map((s) => [s.wc_key, { ...s }]));
  const itemByWcKey = new Map();
  const itemById = new Map();
  const legacyByKey = new Map();

  for (const it of items) {
    if (!isObj(it)) continue;
    itemById.set(it.id, it);
    if (isStr(it.wcKey) && it.wcKey) itemByWcKey.set(it.wcKey, it);
    if (!it.wcKey && isStr(it.wc) && it.wc) legacyByKey.set(it.wc, it);
  }

  const nextStates = [];
  const summary = {
    added: 0, updated: 0, appended: 0, autoCompleted: 0,
    unchanged: 0, missingMarked: 0, skippedDeleted: 0, linkedLegacy: 0,
  };
  let docsChanged = false;

  // 1. 既存の同期済み項目がユーザーによって削除・復元されていないか確認
  for (const st of stateByKey.values()) {
    const present = itemByWcKey.has(st.wc_key) || itemById.has(st.item_id);
    if (!present && st.user_deleted === 0) {
      st.user_deleted = 1;
      st.updated_at = nowSec;
      nextStates.push(st);
    } else if (present && st.user_deleted === 1) {
      st.user_deleted = 0;
      st.updated_at = nowSec;
      nextStates.push(st);
    }
  }

  const incomingKeySet = new Set();

  // 2. 今回の取得項目を1件ずつマージ
  for (const inc of payload.items) {
    incomingKeySet.add(inc.wcKey);
    const autoHash = await autoContentHash(inc);
    let st = stateByKey.get(inc.wcKey);

    if (st && st.user_deleted === 1) {
      summary.skippedDeleted += 1;
      continue;
    }

    let existing = itemByWcKey.get(inc.wcKey) || (st ? itemById.get(st.item_id) : null);

    // 現行 CSV 取り込み項目（item.wc）との初回突合
    if (!existing && !st) {
      const candidates = [];
      if (inc.courseRaw) candidates.push(legacyWcKey(inc.courseRaw, inc.title));
      candidates.push(legacyWcKey(inc.courseName, inc.title));
      for (const k of candidates) {
        if (legacyByKey.has(k)) {
          existing = legacyByKey.get(k);
          legacyByKey.delete(k);
          break;
        }
      }
      if (existing) {
        // 既存 CSV 項目には手直しが入っている可能性があるため、上書きせず追記＋永続保護にする
        existing.wcKey = inc.wcKey;
        const autoBlock = formatWebclassAutoBlock(inc, syncAtText);
        existing.memo = existing.memo ? `${existing.memo.trimEnd()}\n\n${autoBlock}` : autoBlock;
        if (existing.memo.length > MAX_MEMO_LEN) existing.memo = existing.memo.slice(0, MAX_MEMO_LEN);
        if (inc.submissionStatus === 'submitted' && !existing.done) {
          existing.done = true;
          existing.doneAt = nowIso;
          pushAutoCompletion(data, existing, nowIso);
          summary.autoCompleted += 1;
        }
        existing.seq = (existing.seq || 0) + 1;
        docsChanged = true;
        summary.linkedLegacy += 1;
        itemByWcKey.set(inc.wcKey, existing);
        const h = await itemHash(existing);
        const linkedState = {
          wc_key: inc.wcKey, item_id: existing.id, term: payload.term, course_id: inc.courseId,
          last_title: inc.title, last_due: inc.dueAt ?? null, last_status: inc.submissionStatus,
          last_auto_hash: autoHash, last_item_hash: h, user_modified: 1,
          auto_done: existing.done && inc.submissionStatus === 'submitted' ? 1 : 0,
          reopened_by_user: 0, missing_notified: 0, user_deleted: 0, last_seen_at: nowSec, updated_at: nowSec,
        };
        stateByKey.set(inc.wcKey, linkedState);
        nextStates.push(linkedState);
        continue;
      }
    }

    // 新規追加
    if (!existing) {
      const cat = categoryFor(inc);
      if (!categories.includes(cat)) categories.push(cat);
      const hasDue = !!inc.dueAt;
      const done = !hasDue || inc.submissionStatus === 'submitted';
      const due = hasDue ? new Date(inc.dueAt).toISOString() : noDueIso(inc.publishedDate, nowSec);
      const newItem = {
        id: newItemId(),
        title: clipTitle(inc.title),
        due,
        ...(hasDue ? {} : { allDay: true }),
        cat,
        rep: 'none',
        repCount: 0,
        memo: formatWebclassAutoBlock(inc, syncAtText),
        done,
        ...(done ? { doneAt: nowIso } : {}),
        created: nowIso,
        src: payload.source || 'webclass-ext',
        wcKey: inc.wcKey,
      };
      items.push(newItem);
      if (hasDue && done) {
        pushAutoCompletion(data, newItem, nowIso);
        summary.autoCompleted += 1;
      }
      itemByWcKey.set(inc.wcKey, newItem);
      itemById.set(newItem.id, newItem);
      docsChanged = true;
      summary.added += 1;
      const h = await itemHash(newItem);
      const createdState = {
        wc_key: inc.wcKey, item_id: newItem.id, term: payload.term, course_id: inc.courseId,
        last_title: inc.title, last_due: inc.dueAt ?? null, last_status: inc.submissionStatus,
        last_auto_hash: autoHash, last_item_hash: h, user_modified: 0,
        auto_done: done ? 1 : 0, reopened_by_user: 0, missing_notified: 0, user_deleted: 0,
        last_seen_at: nowSec, updated_at: nowSec,
      };
      stateByKey.set(inc.wcKey, createdState);
      nextStates.push(createdState);
      continue;
    }

    // 既存項目の更新判定
    if (!st) {
      st = {
        wc_key: inc.wcKey, item_id: existing.id, term: payload.term, course_id: inc.courseId,
        last_title: existing.title, last_due: existing.due, last_status: existing.done ? 'submitted' : 'unsubmitted',
        last_auto_hash: '', last_item_hash: '', user_modified: 1,
        auto_done: 0, reopened_by_user: 0, missing_notified: 0, user_deleted: 0, last_seen_at: nowSec, updated_at: nowSec,
      };
      stateByKey.set(inc.wcKey, st);
    }

    const curHash = await itemHash(existing);
    let userModified = st.user_modified === 1 || curHash !== st.last_item_hash;
    let reopened = st.reopened_by_user === 1;
    if (st.auto_done === 1 && st.last_status === 'submitted' && existing.done === false) {
      reopened = true;
      userModified = true;
    }

    const wasMissing = st.missing_notified === 1;
    const contentChanged = autoHash !== st.last_auto_hash || wasMissing;

    if (!contentChanged) {
      summary.unchanged += 1;
      st.last_seen_at = nowSec;
      st.user_modified = userModified ? 1 : 0;
      st.reopened_by_user = reopened ? 1 : 0;
      st.updated_at = nowSec;
      nextStates.push(st);
      continue;
    }

    // 提出済みによる自動完了（ただし手動で未完了へ戻した場合は再完了しない。手動完了は絶対に未完了へ戻さない）
    let didAutoComplete = false;
    if (inc.submissionStatus === 'submitted' && !existing.done && !reopened) {
      existing.done = true;
      existing.doneAt = nowIso;
      pushAutoCompletion(data, existing, nowIso);
      didAutoComplete = true;
      summary.autoCompleted += 1;
    }

    if (!userModified) {
      existing.title = clipTitle(inc.title);
      if (inc.dueAt) {
        existing.due = new Date(inc.dueAt).toISOString();
        delete existing.allDay;
      }
      existing.memo = formatWebclassAutoBlock(inc, syncAtText);
      existing.seq = (existing.seq || 0) + 1;
      summary.updated += 1;
    } else {
      const diffs = buildDiffLines(st, inc, wasMissing);
      existing.memo = appendWebclassUpdate(existing.memo, syncAtText, diffs);
      existing.seq = (existing.seq || 0) + 1;
      summary.appended += 1;
    }

    docsChanged = true;
    const nextHash = await itemHash(existing);
    st.term = payload.term;
    st.course_id = inc.courseId;
    st.last_title = inc.title;
    st.last_due = inc.dueAt ?? null;
    st.last_status = inc.submissionStatus;
    st.last_auto_hash = autoHash;
    st.last_item_hash = nextHash;
    st.user_modified = userModified ? 1 : 0;
    st.auto_done = didAutoComplete || st.auto_done === 1 ? 1 : 0;
    st.reopened_by_user = reopened ? 1 : 0;
    st.missing_notified = 0;
    st.last_seen_at = nowSec;
    st.updated_at = nowSec;
    nextStates.push(st);
  }

  // 3. 正常取得できた今期コースから消えた項目（削除せず1回だけ備考追記。過去期・失敗コースは触らない）
  const succeededCourses = new Set(payload.courses.filter((c) => c.status === 'ok').map((c) => c.courseId));
  for (const st of stateByKey.values()) {
    if (st.term !== payload.term) continue;
    if (!succeededCourses.has(st.course_id)) continue;
    if (st.user_deleted === 1 || st.missing_notified === 1) continue;
    if (incomingKeySet.has(st.wc_key)) continue;
    const existing = itemByWcKey.get(st.wc_key) || itemById.get(st.item_id);
    if (!existing) continue;
    const curHash = await itemHash(existing);
    const userModified = st.user_modified === 1 || curHash !== st.last_item_hash;
    existing.memo = appendWebclassUpdate(existing.memo, syncAtText, [
      'WebClass上から確認できなくなりました（非公開または削除の可能性）',
    ]);
    existing.seq = (existing.seq || 0) + 1;
    docsChanged = true;
    summary.missingMarked += 1;
    st.user_modified = userModified ? 1 : 0;
    st.missing_notified = 1;
    st.last_item_hash = await itemHash(existing);
    st.updated_at = nowSec;
    nextStates.push(st);
  }

  data.items = items;
  data.categories = categories;
  return { docsChanged, summary, nextStates };
}

/** POST /api/webclass/sync */
export async function postWebclassSync(env, nowSec, url, body, deps) {
  const dry = url.searchParams.get('dry') === '1';
  const problems = validateSyncPayload(body);
  if (problems.length) return { status: 422, body: { ok: false, valid: false, problems: problems.slice(0, 30) } };

  const { results: existingStates } = await env.DB.prepare('SELECT * FROM webclass_item_state').all();

  if (dry) {
    const raw = await deps.loadDoc();
    if (!raw) throw new HttpError(409, '締切データがまだありません。アプリで一度保存してください');
    const copy = structuredClone(raw);
    const planned = await planMerge(copy, existingStates, body, nowSec);
    return { status: 200, body: { ok: true, valid: true, dry: true, docsChanged: planned.docsChanged, summary: planned.summary } };
  }

  let finalPlan = null;
  let savedBytes = 0;
  await deps.mutateDoc(async (data) => {
    finalPlan = await planMerge(data, existingStates, body, nowSec);
    return finalPlan.docsChanged;
  }, (bytes) => { savedBytes = bytes; });

  // 状態テーブルの更新（重複キーは最後の状態だけ書く）
  const dedup = new Map();
  for (const st of finalPlan.nextStates) dedup.set(st.wc_key, st);
  const stmts = [...dedup.values()].map((st) => env.DB.prepare(
    'INSERT OR REPLACE INTO webclass_item_state ('
      + 'wc_key, item_id, term, course_id, last_title, last_due, last_status, last_auto_hash, last_item_hash, '
      + 'user_modified, auto_done, reopened_by_user, missing_notified, user_deleted, last_seen_at, updated_at'
      + ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(
    st.wc_key, st.item_id, st.term, st.course_id, st.last_title, st.last_due, st.last_status,
    st.last_auto_hash, st.last_item_hash, st.user_modified, st.auto_done, st.reopened_by_user,
    st.missing_notified, st.user_deleted, st.last_seen_at, st.updated_at,
  ));
  for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));

  // 容量警戒（75%超過で警告、下回れば解消）
  const nearLimit = savedBytes >= WARN_DATA_BYTES;
  if (nearLimit) await recordFailure(env, nowSec, { scope: 'global', reason: 'payload_limit' });
  await resolveFailures(env, nowSec, 'global', { keepReason: nearLimit ? 'payload_limit' : null });

  // 科目ごとの成否に応じて失敗記録を解消または加算
  let failedCourses = 0;
  for (const c of body.courses) {
    if (c.status === 'ok') {
      await resolveFailures(env, nowSec, c.courseId);
    } else {
      failedCourses += 1;
      await recordFailure(env, nowSec, {
        scope: c.courseId,
        reason: c.reason || (c.status === 'partial' ? 'partial_course' : 'fetch_error'),
        courseLabel: c.courseName,
      });
    }
  }

  // 全体メタデータ更新
  const allOk = failedCourses === 0;
  const prevMeta = await env.DB.prepare('SELECT last_ok_at FROM webclass_sync_meta WHERE id = 1').first();
  await env.DB.prepare(
    'INSERT OR REPLACE INTO webclass_sync_meta (id, term, last_try_at, last_ok_at, last_items_count, last_source, last_adapter) '
      + 'VALUES (1, ?, ?, ?, ?, ?, ?)',
  ).bind(
    body.term, nowSec, allOk ? nowSec : (prevMeta?.last_ok_at ?? null),
    body.items.length, body.source || 'webclass-ext', body.adapter || 'default-webclass',
  ).run();

  return {
    status: 200,
    body: {
      ok: true, valid: true, docsChanged: finalPlan.docsChanged,
      summary: finalPlan.summary, failedCourses, nearLimit,
    },
  };
}

/** POST /api/webclass/failure */
export async function postWebclassFailure(env, nowSec, body) {
  const problems = validateFailurePayload(body);
  if (problems.length) return { status: 422, body: { ok: false, valid: false, problems } };
  const scope = body.scope === undefined ? 'global' : body.scope;
  const res = await recordFailure(env, nowSec, { scope, reason: body.reason, courseLabel: body.courseLabel || '' });
  const prevMeta = await env.DB.prepare('SELECT term, last_ok_at, last_items_count, last_source, last_adapter FROM webclass_sync_meta WHERE id = 1').first();
  await env.DB.prepare(
    'INSERT OR REPLACE INTO webclass_sync_meta (id, term, last_try_at, last_ok_at, last_items_count, last_source, last_adapter) '
      + 'VALUES (1, ?, ?, ?, ?, ?, ?)',
  ).bind(
    prevMeta?.term ?? null, nowSec, prevMeta?.last_ok_at ?? null,
    prevMeta?.last_items_count ?? null, prevMeta?.last_source ?? null, prevMeta?.last_adapter ?? null,
  ).run();
  return { status: 200, body: { ok: true, scope, reason: body.reason, count: res.count, mailThreshold: FAIL_MAIL_THRESHOLD } };
}

/** GET /api/webclass/status */
export async function getWebclassStatus(env) {
  const meta = await env.DB.prepare('SELECT term, last_try_at, last_ok_at, last_items_count, last_source, last_adapter FROM webclass_sync_meta WHERE id = 1').first();
  const { results: failures } = await env.DB.prepare(
    'SELECT scope, reason, course_label, first_at, last_at, count FROM webclass_sync_fail WHERE resolved_at IS NULL ORDER BY last_at DESC LIMIT 20',
  ).all();
  return {
    ok: true,
    meta: meta || null,
    mailThreshold: FAIL_MAIL_THRESHOLD,
    failures: failures.map((f) => ({
      scope: f.scope,
      reason: f.reason,
      courseLabel: f.course_label,
      firstAt: f.first_at,
      lastAt: f.last_at,
      count: f.count,
      willNotifyMail: f.count >= FAIL_MAIL_THRESHOLD,
    })),
  };
}
