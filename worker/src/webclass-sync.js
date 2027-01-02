// WebClass 自動取り込みの同期 API と状態・失敗管理（docs/WEBCLASS-IMPORT.md）。
//   POST /api/webclass/sync     拡張機能（または互換クライアント）から抽出したバッチを検証・マージ保存する（?dry=1 は検査と差分計算のみ）
//   POST /api/webclass/failure  ログイン切れ・取得失敗・件数急減などの失敗メタデータのみを記録する
//   GET  /api/webclass/status   最新の同期状態と未解消エラーの一覧を返す
//   GET  /api/webclass/summary  取り込みの状況を、期日帳の設定画面に出す形で返す（これだけは APP_KEY）
// 認証は専用シークレット WEBCLASS_SYNC_TOKEN。締切データ全体の直接読み書き（APP_KEY）とは分離する。
// 失敗は webclass_sync_fail に記録し、未解消かつ FAIL_MAIL_THRESHOLD（3回）以上続いたものだけを既存の締切メールへ載せる。
import { HttpError } from './http.js';
import { withRecordRetry } from './discord-import.js';
import { COMPLETION_LIMIT, MAX_DATA_BYTES, SECRET_TEXT } from './itemrules.js';
import { dateStr, jstParts } from './time.js';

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
const MAX_AUTO_BLOCK_LEN = 2400; // 4000字上限のうち、手書きメモと更新履歴の余白を残す
const MAX_ATTACHMENTS = 10;
const MAX_URL_LEN = 500;
const MAX_MEMO_LEN = 4000;
const MAX_ITEMS_PER_SYNC = 1000;
const MAX_COURSES_PER_SYNC = 100;
const MAX_LABEL_LEN = 40;
const WARN_DATA_BYTES = Math.floor(MAX_DATA_BYTES * 0.75);
const DAY_S = 86400;
// 取り込めていない日がこれより続いたら、朝の一覧と締切メールで知らせる。拡張は PC を開いた日に1回動くので、土日に PC を開かないだけでは出ない長さにする
export const SYNC_STALE_SEC = 3 * DAY_S;
// これより長く続いたら、使うのをやめたか長期休暇とみなして知らせない（設定の画面では、いつでも確かめられる）
export const SYNC_STALE_MAX_SEC = 14 * DAY_S;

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
const CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const CTRL_STRIP_RE = new RegExp(CTRL_RE.source, 'g'); // 取り除く用。有無を調べる test() には使わない（g 付きは前回の位置を覚えて、結果が変わるため）
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_ID_RE = /^[A-Za-z0-9._:@/-]{1,160}$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string';

/** 同期実行できる軽量64bitハッシュ（16桁16進）。無料枠の CPU 10ms 制約下で非同期 WebCrypto 連打を避ける */
function fnv64Hex(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  const hex = (v) => (`0000000${(v >>> 0).toString(16)}`).slice(-8);
  return hex(h1) + hex(h2);
}

function isHttpsUrl(s) {
  if (!isStr(s) || !s || s.length > MAX_URL_LEN || CTRL_RE.test(s)) return false;
  try {
    return new URL(s).protocol === 'https:';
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

function legacyDueText(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  const p = jstParts(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.y}-${pad(p.mo)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}`;
}

function isLegacyExcluded(excludedByHash, inc) {
  if (!excludedByHash.size) return false;
  const dueText = legacyDueText(inc.dueAt);
  const keys = [];
  if (inc.courseRaw) keys.push(legacyWcKey(inc.courseRaw, inc.title));
  keys.push(legacyWcKey(inc.courseName, inc.title));
  for (const key of keys) {
    const entry = excludedByHash.get(fnv64Hex(key));
    if (entry && entry.due === dueText) return true;
  }
  return false;
}

/** JST の「YYYY/MM/DD HH:MM」表記 */
export function fmtJstDateTime(ms) {
  const p = jstParts(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.y}/${pad(p.mo)}/${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}`;
}

function fmtJstShort(ms) {
  const p = jstParts(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.mo}/${p.d} ${pad(p.h)}:${pad(p.mi)}`;
}

/** 直書き本文の安全整形：制御文字除去、チェックリスト・境界マーカーの無害化、上限切り詰め */
export function sanitizeBodyText(raw, limit = MAX_BODY_LEN) {
  if (!isStr(raw) || !raw.trim()) return '';
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(CTRL_STRIP_RE, '')
    .split('\n')
    .map((line) => line
      .replace(/^(\s*)[-*]\s*\[([ xX])\]\s+/, '$1・[$2] ')
      .replace(/=== WebClass自動取得/g, '＝ WebClass自動取得')
      .replace(/【WebClass更新 /g, '[WebClass更新 ')
      .trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= limit) return cleaned;
  const suffix = '…（続きはWebClassリンク参照）';
  const cut = Math.max(0, limit - suffix.length);
  return `${cleaned.slice(0, cut)}${suffix}`;
}

function clipTitle(title) {
  const t = String(title || '').replace(/[\r\n]+/g, ' ').trim();
  return t.length > MAX_TITLE_LEN ? `${t.slice(0, MAX_TITLE_LEN - 1)}…` : t;
}

function normalizeWcConfig(raw) {
  const src = isObj(raw) ? raw : {};
  const kinds = {};
  for (const k of ALLOWED_KINDS) kinds[k] = src.kinds?.[k] !== false;
  const cats = {};
  for (const k of ALLOWED_KINDS) {
    const v = src.cats?.[k];
    cats[k] = isStr(v) && !CTRL_RE.test(v) ? v.trim().slice(0, 20) : (KIND_CATEGORY[k] || '');
  }
  return {
    kinds,
    cats,
    noDue: src.noDue === 'skip' ? 'skip' : 'done',
    importSubmitted: src.importSubmitted !== false,
    autoComplete: src.autoComplete !== false,
    skipSelfStudy: src.skipSelfStudy === true,
    skipOptional: src.skipOptional === true,
  };
}

function shouldFilterWebclassItem(item, cfg) {
  if (cfg.kinds[item.kind] === false) return true;
  if (cfg.skipSelfStudy && /自習用/.test(item.title || '')) return true;
  if (cfg.skipOptional && (/任意/.test(item.title || '') || /任意/.test(item.courseRaw || item.courseName || ''))) return true;
  if (cfg.noDue === 'skip' && !item.dueAt && !item.dueParseError) return true;
  return false;
}

function categoryFor(item, cfg) {
  const custom = cfg?.cats?.[item.kind];
  if (isStr(custom) && custom) return custom;
  if (item.kind in KIND_CATEGORY) return KIND_CATEGORY[item.kind];
  return item.dueAt || item.dueParseError ? '課題' : '資料';
}

function noDueIso(publishedDate, nowSec) {
  const day = isStr(publishedDate) && DATE_RE.test(publishedDate) && validIsoDate(`${publishedDate}T00:00:00Z`)
    ? publishedDate
    : dateStr(nowSec * 1000);
  return new Date(`${day}T23:59:00+09:00`).toISOString();
}

/** 備考欄の自動生成ブロックを組み立てる（形を変えるときは、読み戻す savedDetail も合わせる。リンクと終了マーカーは必ず保持し、MAX_AUTO_BLOCK_LEN 以内に収める） */
export function formatWebclassAutoBlock(item, syncAtText, maxLen = MAX_AUTO_BLOCK_LEN) {
  const head = [WC_AUTO_START];
  if (item.title.length > MAX_TITLE_LEN) head.push(`【完全題名】${item.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 240)}`);
  head.push(`【科目】${item.courseName}`);
  head.push(`【種類】${item.kind}`);
  head.push(`【提出状況】${STATUS_LABEL[item.submissionStatus] || '不明'}`);
  if (!item.dueAt && item.dueParseError) {
    const raw = isStr(item.dueRaw) ? item.dueRaw.replace(/[\r\n]+/g, ' ').trim().slice(0, 80) : '';
    head.push(`【締切】解析不可（原文: ${raw || '不明'}）`);
  } else if (!item.dueAt) {
    head.push('【締切】設定なし（資料・参照項目として登録）');
  }

  const tail = ['【WebClassリンク】', item.itemUrl, `【最終同期】${syncAtText}`, WC_AUTO_END];
  const headText = head.join('\n');
  const tailText = tail.join('\n');
  const budget = Math.max(0, maxLen - headText.length - tailText.length - 4);

  const atts = Array.isArray(item.attachments) ? item.attachments.slice(0, MAX_ATTACHMENTS) : [];
  const attLines = [];
  let attChars = 0;
  const attBudget = Math.floor(budget * 0.55);
  let omittedAtts = Math.max(0, (Array.isArray(item.attachments) ? item.attachments.length : 0) - atts.length) + (item.omittedAttachments || 0);
  for (const a of atts) {
    const line = `・${String(a.name || '添付ファイル').slice(0, 80)}: ${a.url}`;
    if (attLines.length > 0 && attChars + line.length + 1 > attBudget) {
      omittedAtts += 1;
      continue;
    }
    attLines.push(line);
    attChars += line.length + 1;
  }
  if (omittedAtts > 0 && attLines.length > 0) attLines.push(`・ほか ${omittedAtts} 件（WebClassを参照）`);

  const attSection = attLines.length ? ['【添付URL】', ...attLines].join('\n') : '';
  const bodyBudget = Math.min(MAX_BODY_LEN, Math.max(0, budget - attSection.length - (attSection ? 12 : 8)));
  const body = bodyBudget >= 30 ? sanitizeBodyText(item.bodyText, bodyBudget) : '';
  const bodySection = body ? ['【本文】', body].join('\n') : '';

  return [headText, bodySection, attSection, tailText].filter(Boolean).join('\n');
}

/** 備考欄の自動生成ブロック（formatWebclassAutoBlock の形）から、保存済みの本文と添付を読み戻す。無ければ空 */
function savedDetail(memo) {
  const empty = { bodyText: '', attachments: [], omittedAttachments: 0 };
  if (!isStr(memo)) return empty;
  const start = memo.indexOf(WC_AUTO_START);
  const end = memo.indexOf(WC_AUTO_END, start);
  if (start < 0 || end < 0) return empty;
  const block = memo.slice(start, end);
  // リンクはブロックの末尾にあるので、本文に同じ見出しの文字があっても間違えないよう、後ろから探す
  const linkAt = block.lastIndexOf('\n【WebClassリンク】\n');
  if (linkAt < 0) return empty;
  // 添付の節とみなすのは、見出しのあとが最後まで添付の行だけのとき。添付の無い項目の本文に【添付URL】の行があっても、本文として残す
  const att = /\n【添付URL】(?:\n・[^\n]*: https:\/\/\S+)+(?:\n・ほか \d+ 件（WebClassを参照）)?$/.exec(block.slice(0, linkAt));
  const attText = att ? att[0] : '';
  const bodyAt = block.indexOf('\n【本文】\n');
  const bodyEnd = att ? att.index : linkAt;
  return {
    bodyText: bodyAt >= 0 && bodyAt < bodyEnd ? block.slice(bodyAt + '\n【本文】\n'.length, bodyEnd) : '',
    attachments: attText.split('\n').flatMap((line) => {
      const m = /^・(.*): (https:\/\/\S+)$/.exec(line);
      return m ? [{ name: m[1], url: m[2] }] : [];
    }),
    omittedAttachments: Number(/\n・ほか (\d+) 件/.exec(attText)?.[1] ?? 0), // 長さの都合で載せなかった添付の数
  };
}

/**
 * 備考末尾の領域を「【WebClass更新 ...】見出し＋続く・行」の更新ブロックと、
 * それ以外の手書きメモに分解する。
 * 注意: 更新ブロックの直下に空行なしで「・」から始まる行を手書きした場合は
 * 更新ブロックの一部とみなされる（空行で区切られた部分・または「・」以外の行を手書きとして扱う）。
 */
function splitWebclassTail(text) {
  const trimmed = isStr(text) ? text.trim() : '';
  if (!trimmed) return [];
  const segs = [];
  for (const para of trimmed.split(/\n{2,}/)) {
    const lines = para.split('\n');
    let userBuf = [];
    const flushUser = () => {
      const t = userBuf.join('\n').trim();
      if (t) segs.push({ type: 'user', text: t });
      userBuf = [];
    };
    for (let i = 0; i < lines.length; ) {
      if (lines[i].startsWith('【WebClass更新 ')) {
        flushUser();
        const upd = [lines[i]];
        i += 1;
        while (i < lines.length && lines[i].startsWith('・')) {
          upd.push(lines[i]);
          i += 1;
        }
        segs.push({ type: 'update', text: upd.join('\n') });
      } else {
        userBuf.push(lines[i]);
        i += 1;
      }
    }
    flushUser();
  }
  return segs;
}

/**
 * 変更済み項目の備考末尾に更新履歴を追記する。
 * ユーザーの手書き領域（自動ブロックの前・後ろ・更新ブロックの間）と自動ブロック本体は維持し、
 * 上限超過時は古い【WebClass更新 ...】ブロックのみを先頭から間引く。
 */
export function appendWebclassUpdate(currentMemo, syncAtText, diffLines) {
  const base = isStr(currentMemo) ? currentMemo.trimEnd() : '';
  const entry = `【WebClass更新 ${syncAtText}】\n${diffLines.map((l) => `・${l}`).join('\n')}`;
  let combined = base ? `${base}\n\n${entry}` : entry;
  if (combined.length <= MAX_MEMO_LEN) return combined;

  const endIdx = base.indexOf(WC_AUTO_END);
  const splitAt = endIdx >= 0 ? endIdx + WC_AUTO_END.length : 0;
  const head = splitAt > 0 ? base.slice(0, splitAt).trimEnd() : '';
  const tail = splitAt > 0 ? base.slice(splitAt).trim() : base;
  const segs = splitWebclassTail(tail);
  const joinAll = (list) => {
    const parts = [];
    if (head) parts.push(head);
    for (const s of list) parts.push(s.text);
    return parts.join('\n\n');
  };

  segs.push({ type: 'update', text: entry });
  while (joinAll(segs).length > MAX_MEMO_LEN) {
    const oldIdx = segs.findIndex((s, i) => i < segs.length - 1 && s.type === 'update');
    if (oldIdx < 0) break;
    segs.splice(oldIdx, 1);
  }
  combined = joinAll(segs);
  if (combined.length <= MAX_MEMO_LEN) return combined;

  // 古い更新をすべて間引いても収まらない場合は、head と手書き領域をすべて残し、今回の追記を短縮または省く
  segs.pop();
  const preserved = joinAll(segs);
  const sepLen = preserved ? 2 : 0;
  const room = MAX_MEMO_LEN - preserved.length - sepLen;
  if (room >= 24) return preserved ? `${preserved}\n\n${entry.slice(0, room - 1)}…` : `${entry.slice(0, room - 1)}…`;
  return preserved;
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

  const updateBlocks = after ? splitWebclassTail(after).filter((s) => s.type === 'update') : [];
  const latestUpdate = updateBlocks.length
    ? updateBlocks[updateBlocks.length - 1].text.replace(/\s+/g, ' ').trim()
    : '';

  const out = [];
  if (userNote) out.push(userNote.length > 100 ? `${userNote.slice(0, 99)}…` : userNote);
  out.push(summary);
  if (latestUpdate) out.push(latestUpdate.length > 90 ? `${latestUpdate.slice(0, 89)}…` : latestUpdate);
  return out.join(' ／ ');
}

function itemHash(it) {
  return fnv64Hex(JSON.stringify([
    it.title ?? '', it.due ?? '', it.start ?? '', it.place ?? '',
    it.cat ?? '', it.rep ?? 'none', it.repCount ?? 0, it.classId ?? '',
    !!it.allDay, !!it.done, it.memo ?? '',
  ]));
}

function autoContentHash(item) {
  return fnv64Hex(JSON.stringify([
    item.title,
    item.dueAt ?? '',
    !!item.dueParseError,
    item.dueRaw ?? '',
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
  if (body.skipMissingCheck !== undefined && typeof body.skipMissingCheck !== 'boolean') {
    problems.push('skipMissingCheck は真偽値にしてください');
  }
  if (body.partialRun !== undefined && typeof body.partialRun !== 'boolean') {
    problems.push('partialRun は真偽値にしてください');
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
      if (it.dueParseError !== undefined && typeof it.dueParseError !== 'boolean') {
        problems.push(`${at}.dueParseError は真偽値にしてください`);
      }
      if (it.detailMissing !== undefined && typeof it.detailMissing !== 'boolean') {
        problems.push(`${at}.detailMissing は真偽値にしてください`);
      }
      if (it.dueRaw !== undefined && (!isStr(it.dueRaw) || it.dueRaw.length > 120 || CTRL_RE.test(it.dueRaw))) {
        problems.push(`${at}.dueRaw の形式が正しくありません`);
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

/** 失敗を1件記録する文（同一 (scope, reason) が未解消なら件数を増やし、解消済みなら1件目から数え直す）。問い合わせは1回で済む */
function failureStatement(env, nowSec, { scope = 'global', reason, courseLabel = '' }) {
  return env.DB.prepare(
    'INSERT INTO webclass_sync_fail (scope, reason, course_label, first_at, last_at, count, resolved_at) VALUES (?1, ?2, ?3, ?4, ?4, 1, NULL) '
      + 'ON CONFLICT (scope, reason) DO UPDATE SET course_label = excluded.course_label, last_at = excluded.last_at, '
      + 'first_at = CASE WHEN resolved_at IS NULL THEN first_at ELSE excluded.first_at END, '
      + 'count = CASE WHEN resolved_at IS NULL THEN count + 1 ELSE 1 END, resolved_at = NULL RETURNING count',
  ).bind(scope, reason, cleanLabel(courseLabel), nowSec);
}

/** 失敗を1件記録し、続いている回数を返す */
export async function recordFailure(env, nowSec, failure) {
  const row = await failureStatement(env, nowSec, failure).first();
  return { count: row.count };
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

/** 90日より古い解消済み失敗記録と、365日より古い削除済み項目状態を掃除する（maintenance.js から毎日呼ぶ） */
export async function pruneWebclassFailures(env, nowSec) {
  try {
    const r = await env.DB.prepare('DELETE FROM webclass_sync_fail WHERE resolved_at IS NOT NULL AND resolved_at < ?')
      .bind(nowSec - 90 * DAY_S).run();
    await env.DB.prepare('DELETE FROM webclass_item_state WHERE user_deleted = 1 AND updated_at < ?')
      .bind(nowSec - 365 * DAY_S).run();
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

/**
 * 自動で「完了」にした項目を、未完了に戻すべきか。
 *   戻す：未提出（再提出を含む）に変わり、締切がある
 *   戻す：締切なしで完了にしていた項目に、締切が付いた（提出済みは除く。新しく登録するときと同じ基準）
 *   戻す：内容は同じでも、前の版が完了のまま隠した項目（未提出で、締切がこれから）
 *   戻さない：締切なしのまま／利用者が編集した／利用者が自分で完了にした
 * 読めない締切（dueParseError）は「締切あり」に数える。開始が新しい締切より後の項目は、呼び出し側が先に除く。
 */
function shouldReopenAutoDone(data, existing, st, inc, userModified, contentChanged, nowSec) {
  if (st.auto_done !== 1 || existing.done !== true || userModified) return false;
  if (!inc.dueAt && !inc.dueParseError) return false;
  const unsubmitted = inc.submissionStatus === 'unsubmitted';
  if (!contentChanged) {
    // 2026-12 より前の版が隠した項目の拾い直し。戻した項目は auto_done が 0 になるので、全科目の同期が1回済めば、この分岐は消してよい
    if (!unsubmitted || !inc.dueAt || Date.parse(inc.dueAt) <= nowSec * 1000) return false;
  } else if (!unsubmitted) {
    const wasNoDue = !st.last_due && st.last_status !== 'submitted';
    if (!wasNoDue || inc.submissionStatus === 'submitted') return false;
  }
  // 未完了に戻したあと自分で完了にし直した項目は、itemHash では元と区別できない。自動以外の完了の記録で見分ける（最大500件の走査なので最後に見る）
  return !(Array.isArray(data.completions) && data.completions.some((c) => c && c.itemId === existing.id && c.kind !== 'auto'));
}

/** 自動完了を取り消す。自動完了の記録も消す（残すと、同じ締切で提出し直したときの完了が記録されない） */
function reopenAutoDone(data, existing) {
  existing.done = false;
  delete existing.doneAt;
  if (Array.isArray(data.completions)) {
    data.completions = data.completions.filter((c) => !(c && c.itemId === existing.id && c.src === 'webclass-auto'));
  }
}

function sameIsoDue(a, b) {
  const pa = a || '';
  const pb = b || '';
  if (pa === pb) return true;
  if (!pa || !pb) return false;
  const ta = Date.parse(pa);
  const tb = Date.parse(pb);
  return !Number.isNaN(ta) && !Number.isNaN(tb) && ta === tb;
}

function buildDiffLines(state, incoming, wasMissing) {
  const diffs = [];
  if (wasMissing) diffs.push('WebClass上で再表示されました');
  if (state.last_title !== incoming.title) diffs.push(`題名変更：${state.last_title} → ${incoming.title}`);
  const prevDue = state.last_due || '';
  const nextDue = incoming.dueAt || '';
  if (!sameIsoDue(prevDue, nextDue)) {
    const fmt = (iso) => (iso ? fmtJstDateTime(Date.parse(iso)) : 'なし');
    diffs.push(`締切変更：${fmt(prevDue)} → ${fmt(nextDue)}`);
  }
  if (state.last_status !== incoming.submissionStatus) {
    diffs.push(`提出状況：${STATUS_LABEL[state.last_status] || '不明'} → ${STATUS_LABEL[incoming.submissionStatus] || '不明'}`);
  }
  if (!diffs.length) diffs.push('本文または添付URLが更新されました');
  return diffs;
}

/** 1. 既存の同期済み項目がユーザーによって削除・復元されていないか確認する */
function syncDeletedFlags(stateByKey, itemByWcKey, itemById, nowSec, nextStates) {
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
}

/** 2a. 現行 CSV 取り込み項目（item.wc）との初回突合 */
function linkLegacyCsvItem(data, legacyByKey, itemByWcKey, stateByKey, inc, autoHash, syncAtText, nowIso, nowSec, term, cfg, summary) {
  const candidates = [];
  if (inc.courseRaw) candidates.push(legacyWcKey(inc.courseRaw, inc.title));
  candidates.push(legacyWcKey(inc.courseName, inc.title));
  let existing = null;
  for (const k of candidates) {
    if (legacyByKey.has(k)) {
      existing = legacyByKey.get(k);
      legacyByKey.delete(k);
      break;
    }
  }
  if (!existing) return null;

  // 既存 CSV 項目には手直しが入っている可能性があるため、上書きせず備考追記＋永続保護にする
  existing.wcKey = inc.wcKey;
  const baseMemo = isStr(existing.memo) ? existing.memo.trimEnd() : '';
  const room = MAX_MEMO_LEN - baseMemo.length - (baseMemo ? 2 : 0);
  if (room >= 120) {
    const autoBlock = formatWebclassAutoBlock(inc, syncAtText, Math.min(MAX_AUTO_BLOCK_LEN, room));
    existing.memo = baseMemo ? `${baseMemo}\n\n${autoBlock}` : autoBlock;
  } else {
    const shortBlock = [WC_AUTO_START, `【WebClassリンク】\n${inc.itemUrl}`, WC_AUTO_END].join('\n');
    existing.memo = baseMemo ? `${baseMemo}\n\n${shortBlock}` : shortBlock;
  }
  if (cfg.autoComplete && inc.submissionStatus === 'submitted' && !existing.done) {
    existing.done = true;
    existing.doneAt = nowIso;
    pushAutoCompletion(data, existing, nowIso);
    summary.autoCompleted += 1;
  }
  updateNewDue(existing, inc);
  existing.seq = (existing.seq || 0) + 1;
  summary.linkedLegacy += 1;
  itemByWcKey.set(inc.wcKey, existing);
  const linkedState = {
    wc_key: inc.wcKey, item_id: existing.id, term, course_id: inc.courseId,
    last_title: inc.title, last_due: inc.dueAt ?? null, last_status: inc.submissionStatus,
    last_auto_hash: autoHash, last_item_hash: itemHash(existing), user_modified: 1,
    auto_done: existing.done && inc.submissionStatus === 'submitted' ? 1 : 0,
    reopened_by_user: 0, missing_notified: 0, user_deleted: 0, last_seen_at: nowSec, updated_at: nowSec,
  };
  stateByKey.set(inc.wcKey, linkedState);
  return linkedState;
}

/** 2b. 新規 WebClass 項目の作成（締切なしは仮日付＋初回から完了扱い、日時解析失敗は未完了のまま登録） */
function createNewWebclassItem(data, items, categories, itemByWcKey, itemById, stateByKey, inc, autoHash, syncAtText, nowIso, nowSec, payload, cfg, summary) {
  const cat = categoryFor(inc, cfg);
  if (!categories.includes(cat)) categories.push(cat);
  const hasDue = !!inc.dueAt;
  const noDue = !hasDue && !inc.dueParseError;
  const done = noDue || inc.submissionStatus === 'submitted';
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
    wc: legacyWcKey(inc.courseRaw || inc.courseName, inc.title),
  };
  items.push(newItem);
  if (hasDue && done) {
    pushAutoCompletion(data, newItem, nowIso);
    summary.autoCompleted += 1;
  }
  itemByWcKey.set(inc.wcKey, newItem);
  itemById.set(newItem.id, newItem);
  summary.added += 1;
  const createdState = {
    wc_key: inc.wcKey, item_id: newItem.id, term: payload.term, course_id: inc.courseId,
    last_title: inc.title, last_due: inc.dueAt ?? null, last_status: inc.submissionStatus,
    last_auto_hash: autoHash, last_item_hash: itemHash(newItem), user_modified: 0,
    auto_done: done ? 1 : 0, reopened_by_user: 0, missing_notified: 0, user_deleted: 0,
    last_seen_at: nowSec, updated_at: nowSec,
  };
  stateByKey.set(inc.wcKey, createdState);
  return createdState;
}

/**
 * 上書きしない項目で WebClass の締切が変わったとき、新しい締切（ISO の日時）を wcNewDue に残す（画面のカードで「この締切にする」「このまま」を選ぶため。朝の一覧にも使う）。
 * CSV の取り込みの wcDue（前回の CSV に書いてあった締切の文字）とは別のもの。
 * 締切がなくなった・期日帳の締切と同じになった・完了している・繰り返しにしてあるときは、選ぶことがないので消す
 */
function updateNewDue(existing, inc) {
  const open = !existing.done && (existing.rep || 'none') === 'none';
  if (open && inc.dueAt && Date.parse(inc.dueAt) !== Date.parse(existing.due)) existing.wcNewDue = new Date(inc.dueAt).toISOString();
  else delete existing.wcNewDue;
}

/** 2c. 既存項目の更新判定（放置なら上書き、期日帳側に変更があれば永続保護し差分のみ追記） */
function updateExistingWebclassItem(data, existing, st, stateByKey, inc, autoHash, syncAtText, nowIso, nowSec, term, cfg, summary) {
  let stateChanged = false;
  if (!st) {
    // 世代バックアップからの復元等で docs に wcKey だけ残り状態テーブルに行が無い場合は、安全側（編集済み扱い）で状態を再構築する
    st = {
      wc_key: inc.wcKey, item_id: existing.id, term, course_id: inc.courseId,
      last_title: existing.title, last_due: existing.due, last_status: existing.done ? 'submitted' : 'unsubmitted',
      last_auto_hash: '', last_item_hash: '', user_modified: 1,
      auto_done: 0, reopened_by_user: 0, missing_notified: 0, user_deleted: 0, last_seen_at: nowSec, updated_at: nowSec,
    };
    stateByKey.set(inc.wcKey, st);
    stateChanged = true;
  }

  const curHash = itemHash(existing);
  let userModified = st.user_modified === 1 || curHash !== st.last_item_hash;
  let reopened = st.reopened_by_user === 1;
  if (st.auto_done === 1 && st.last_status === 'submitted' && existing.done === false) {
    reopened = true;
    userModified = true;
  }
  if ((userModified ? 1 : 0) !== st.user_modified || (reopened ? 1 : 0) !== st.reopened_by_user) stateChanged = true;

  const wasMissing = st.missing_notified === 1;
  // 本文が未取得の回は、一覧で分かること（題名・締切・提出状況）が変わったときだけ反映する。
  // 読み戻した本文・添付は、メモの中で切り詰められていると保存時のハッシュと合わず、変わっていないのに「更新」と見えてしまうため
  const unreadDue = !inc.dueAt && !!inc.dueParseError;
  const onlyDetailUnknown = !!inc.detailMissing
    && st.last_title === inc.title && (st.last_due || '') === (inc.dueAt || '') && st.last_status === inc.submissionStatus
    && (userModified || String(existing.memo).includes('【締切】解析不可') === unreadDue); // 締切が読めなくなった・読めない締切でなくなったことは、メモの行で見分ける
  const contentChanged = (autoHash !== st.last_auto_hash && !onlyDetailUnknown) || wasMissing;
  const dueConflictsStart = !!(existing.start && inc.dueAt && Date.parse(existing.start) > Date.parse(inc.dueAt));
  const reopenAuto = !dueConflictsStart && shouldReopenAutoDone(data, existing, st, inc, userModified, contentChanged, nowSec);

  const expectedWc = legacyWcKey(inc.courseRaw || inc.courseName, inc.title);
  let wcBackfilled = false;
  if ((!isStr(existing.wc) || !existing.wc) && expectedWc.trim()) {
    existing.wc = expectedWc;
    wcBackfilled = true;
  }

  if (!contentChanged && !reopenAuto) {
    summary.unchanged += 1;
    if (!stateChanged) return { docsChanged: wcBackfilled, nextState: null };
    st.user_modified = userModified ? 1 : 0;
    st.reopened_by_user = reopened ? 1 : 0;
    st.updated_at = nowSec;
    return { docsChanged: wcBackfilled, nextState: st };
  }

  // 提出済みによる自動完了（ただし手動で未完了へ戻した場合は再完了しない。手動完了は絶対に未完了へ戻さない）
  let didAutoComplete = false;
  if (cfg.autoComplete && inc.submissionStatus === 'submitted' && !existing.done && !reopened) {
    existing.done = true;
    existing.doneAt = nowIso;
    pushAutoCompletion(data, existing, nowIso);
    didAutoComplete = true;
    summary.autoCompleted += 1;
  }

  if (reopenAuto) {
    reopenAutoDone(data, existing);
    summary.reopened += 1;
  }

  if (!userModified && !dueConflictsStart) {
    existing.title = clipTitle(inc.title);
    if (expectedWc.trim()) existing.wc = expectedWc;
    if (inc.dueAt) {
      existing.due = new Date(inc.dueAt).toISOString();
      delete existing.allDay;
    } else if (reopenAuto && !st.last_due) {
      existing.due = noDueIso(null, nowSec); // 締切が読めない。公開日や前の仮日付が古いと大幅な期限切れに見えるため、同期当日を仮日付にする
    }
    existing.memo = formatWebclassAutoBlock(inc, syncAtText);
    existing.seq = (existing.seq || 0) + 1;
    summary.updated += 1;
  } else {
    if (dueConflictsStart) userModified = true;
    const diffs = buildDiffLines(st, inc, wasMissing);
    existing.memo = appendWebclassUpdate(existing.memo, syncAtText, diffs);
    if (!sameIsoDue(st.last_due, inc.dueAt)) updateNewDue(existing, inc);
    existing.seq = (existing.seq || 0) + 1;
    summary.appended += 1;
  }

  st.term = term;
  st.course_id = inc.courseId;
  st.last_title = inc.title;
  st.last_due = inc.dueAt ?? null;
  st.last_status = inc.submissionStatus;
  st.last_auto_hash = autoHash;
  st.last_item_hash = itemHash(existing);
  st.user_modified = userModified ? 1 : 0;
  st.auto_done = didAutoComplete || (st.auto_done === 1 && !reopenAuto) ? 1 : 0;
  st.reopened_by_user = reopened ? 1 : 0;
  st.missing_notified = 0;
  st.last_seen_at = nowSec;
  st.updated_at = nowSec;
  return { docsChanged: true, nextState: st };
}

/** 3. 正常取得できた今期コースから消えた項目を注記する（削除はしない・失敗コースや過去期は触らない） */
function markMissingCourseItems(stateByKey, itemByWcKey, itemById, incomingKeySet, payload, syncAtText, nowSec, summary, nextStates) {
  if (payload.skipMissingCheck) return false;
  let changed = false;
  const succeededCourses = new Set(payload.courses.filter((c) => c.status === 'ok').map((c) => c.courseId));
  for (const st of stateByKey.values()) {
    if (st.term !== payload.term) continue;
    if (!succeededCourses.has(st.course_id)) continue;
    if (st.user_deleted === 1 || st.missing_notified === 1) continue;
    if (incomingKeySet.has(st.wc_key)) continue;
    const existing = itemByWcKey.get(st.wc_key) || itemById.get(st.item_id);
    if (!existing) continue;
    const curHash = itemHash(existing);
    const userModified = st.user_modified === 1 || curHash !== st.last_item_hash;
    existing.memo = appendWebclassUpdate(existing.memo, syncAtText, [
      'WebClass上から確認できなくなりました（非公開または削除の可能性）',
    ]);
    existing.seq = (existing.seq || 0) + 1;
    changed = true;
    summary.missingMarked += 1;
    st.user_modified = userModified ? 1 : 0;
    st.missing_notified = 1;
    st.last_item_hash = itemHash(existing);
    st.updated_at = nowSec;
    nextStates.push(st);
  }
  return changed;
}

/** 既存の docs JSON へ WebClass バッチをマージする純粋計画ロジック */
function planMerge(data, existingStates, payload, nowSec) {
  const nowIso = new Date(nowSec * 1000).toISOString();
  const syncAtText = fmtJstDateTime(nowSec * 1000);
  const items = Array.isArray(data.items) ? data.items : [];
  const categories = Array.isArray(data.categories) ? data.categories : [];
  const cfg = normalizeWcConfig(data.wcConfig);
  const excludedByHash = new Map();
  if (Array.isArray(data.wcExcluded)) {
    for (const x of data.wcExcluded) {
      if (isObj(x) && isStr(x.k) && isStr(x.due)) excludedByHash.set(x.k, x);
    }
  }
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
    added: 0, updated: 0, appended: 0, autoCompleted: 0, reopened: 0,
    unchanged: 0, missingMarked: 0, skippedDeleted: 0, skippedExcluded: 0, skippedFiltered: 0, linkedLegacy: 0,
  };
  let docsChanged = false;

  syncDeletedFlags(stateByKey, itemByWcKey, itemById, nowSec, nextStates);

  const incomingKeySet = new Set();
  for (const item of payload.items) {
    let inc = item; // 詳細を取れなかった回は、下で保存済みの本文・添付を足したものに差し替える
    incomingKeySet.add(inc.wcKey);
    const st = stateByKey.get(inc.wcKey);
    if (st && st.user_deleted === 1) {
      summary.skippedDeleted += 1;
      continue;
    }

    const existing = itemByWcKey.get(inc.wcKey) || (st ? itemById.get(st.item_id) : null);
    if (existing && inc.detailMissing) {
      // 詳細ページを取れなかった回。保存済みの本文・添付を引き継ぎ、消さない
      const saved = savedDetail(existing.memo);
      inc = {
        ...inc,
        bodyText: saved.bodyText || inc.bodyText,
        ...(saved.attachments.length ? { attachments: saved.attachments, omittedAttachments: saved.omittedAttachments } : {}),
      };
    }
    const autoHash = autoContentHash(inc);
    if (!existing && !st) {
      const linked = linkLegacyCsvItem(data, legacyByKey, itemByWcKey, stateByKey, inc, autoHash, syncAtText, nowIso, nowSec, payload.term, cfg, summary);
      if (linked) {
        docsChanged = true;
        nextStates.push(linked);
        continue;
      }
      if (isLegacyExcluded(excludedByHash, inc)) {
        summary.skippedExcluded += 1;
        continue;
      }
    }

    if (!existing) {
      if (shouldFilterWebclassItem(inc, cfg) || (!cfg.importSubmitted && inc.submissionStatus === 'submitted')) {
        summary.skippedFiltered += 1;
        continue;
      }
      const created = createNewWebclassItem(data, items, categories, itemByWcKey, itemById, stateByKey, inc, autoHash, syncAtText, nowIso, nowSec, payload, cfg, summary);
      docsChanged = true;
      nextStates.push(created);
      continue;
    }

    const res = updateExistingWebclassItem(data, existing, st, stateByKey, inc, autoHash, syncAtText, nowIso, nowSec, payload.term, cfg, summary);
    if (res.docsChanged) docsChanged = true;
    if (res.nextState) nextStates.push(res.nextState);
  }

  if (markMissingCourseItems(stateByKey, itemByWcKey, itemById, incomingKeySet, payload, syncAtText, nowSec, summary, nextStates)) {
    docsChanged = true;
  }

  data.items = items;
  data.categories = categories;
  return { docsChanged, summary, nextStates };
}

/** 同期結果に基づいて、実際に存在する未解消失敗行だけを一括解消し、新しい失敗のみ記録する */
async function syncFailureRecords(env, nowSec, body, nearLimit) {
  const { results: unresolved } = await env.DB.prepare(
    'SELECT scope, reason FROM webclass_sync_fail WHERE resolved_at IS NULL',
  ).all();

  const resolvePairs = [];
  const activeCourseIds = new Set(body.courses.map((c) => c.courseId));
  const missingDetailCourses = new Set(body.items.filter((it) => it.detailMissing).map((it) => it.courseId));
  const courseReason = new Map();
  let failedCourses = 0;

  for (const c of body.courses) {
    if (c.status === 'ok') {
      courseReason.set(c.courseId, null);
    } else {
      failedCourses += 1;
      courseReason.set(c.courseId, c.reason || (c.status === 'partial' ? 'partial_course' : 'fetch_error'));
    }
  }

  for (const row of unresolved) {
    if (row.scope === 'global') {
      if (!nearLimit || row.reason !== 'payload_limit') resolvePairs.push([row.scope, row.reason]);
      continue;
    }
    if (!activeCourseIds.has(row.scope)) {
      if (!body.skipMissingCheck && !body.partialRun) resolvePairs.push([row.scope, row.reason]); // 回れなかっただけの科目は、解消にしない
      continue;
    }
    const curReason = courseReason.get(row.scope);
    if (curReason === null && row.reason === 'partial_course' && missingDetailCourses.has(row.scope)) continue; // 時間切れ等で詳細が未取得のままなら、一部失敗を解消扱いにしない
    if (curReason === null || curReason !== row.reason) resolvePairs.push([row.scope, row.reason]);
  }

  if (resolvePairs.length) {
    const stmts = resolvePairs.map(([scope, reason]) => env.DB.prepare(
      'UPDATE webclass_sync_fail SET resolved_at = ? WHERE scope = ? AND reason = ? AND resolved_at IS NULL',
    ).bind(nowSec, scope, reason));
    for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
  }

  const failures = body.courses.filter((c) => c.status !== 'ok')
    .map((c) => failureStatement(env, nowSec, { scope: c.courseId, reason: courseReason.get(c.courseId), courseLabel: c.courseName }));
  if (nearLimit) failures.push(failureStatement(env, nowSec, { scope: 'global', reason: 'payload_limit' }));
  for (let i = 0; i < failures.length; i += 40) await env.DB.batch(failures.slice(i, i + 40)); // 1件ずつだと、無料プランの問い合わせ回数の上限（1回の実行で50）を超えうる
  return failedCourses;
}

function buildStateStatements(env, nextStates, guard = null) {
  const dedup = new Map();
  for (const st of nextStates) dedup.set(st.wc_key, st);
  const cols = 'wc_key, item_id, term, course_id, last_title, last_due, last_status, last_auto_hash, last_item_hash, '
    + 'user_modified, auto_done, reopened_by_user, missing_notified, user_deleted, last_seen_at, updated_at';
  const sql = guard
    ? `INSERT OR REPLACE INTO webclass_item_state (${cols}) `
      + 'SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? '
      + 'WHERE EXISTS (SELECT 1 FROM docs WHERE id = ? AND rev = ?)'
    : `INSERT OR REPLACE INTO webclass_item_state (${cols}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  return [...dedup.values()].map((st) => {
    const params = [
      st.wc_key, st.item_id, st.term, st.course_id, st.last_title, st.last_due, st.last_status,
      st.last_auto_hash, st.last_item_hash, st.user_modified, st.auto_done, st.reopened_by_user,
      st.missing_notified, st.user_deleted, st.last_seen_at, st.updated_at,
    ];
    if (guard) params.push(guard.docId, guard.rev);
    return env.DB.prepare(sql).bind(...params);
  });
}

/** POST /api/webclass/sync */
export async function postWebclassSync(env, nowSec, url, body, deps) {
  const dry = url.searchParams.get('dry') === '1';
  const problems = validateSyncPayload(body);
  if (problems.length) return { status: 422, body: { ok: false, valid: false, problems: problems.slice(0, 30) } };

  const loadStates = async () => (await env.DB.prepare('SELECT * FROM webclass_item_state').all()).results;

  if (dry) {
    const raw = await deps.loadDoc();
    if (!raw) throw new HttpError(409, '締切データがまだありません。アプリで一度保存してください');
    const existingStates = await loadStates();
    const planned = planMerge(raw, existingStates, body, nowSec);
    return { status: 200, body: { ok: true, valid: true, dry: true, docsChanged: planned.docsChanged, summary: planned.summary } };
  }

  let finalPlan = null;
  let savedBytes = 0;
  // docs 更新時は webclass_item_state を同じ D1 batch トランザクションへ含め、失敗時に状態がズレないよう原子的に更新する（#270）
  const docUpdated = await deps.mutateDoc(async (data) => {
    const existingStates = await loadStates();
    finalPlan = planMerge(data, existingStates, body, nowSec);
    return finalPlan.docsChanged;
  }, (exactBytes) => { savedBytes = exactBytes; }, (guard) => (
    finalPlan?.nextStates?.length ? buildStateStatements(env, finalPlan.nextStates, guard) : []
  ));

  if (finalPlan.nextStates.length && !docUpdated) {
    const stmts = buildStateStatements(env, finalPlan.nextStates);
    const sleep = env.SLEEP ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    await withRecordRetry(async () => {
      for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
    }, sleep);
  }

  const nearLimit = savedBytes >= WARN_DATA_BYTES;
  const failedCourses = await syncFailureRecords(env, nowSec, body, nearLimit);

  // 成功とするのは、全科目を回り（partialRun でない）、失敗した科目が無く、詳細が未取得の項目も無いとき。
  // 分割送信では科目の結果（courses）が最後の1通にだけ入るので、courses が空の途中の通では判断しない
  const allOk = failedCourses === 0 && !body.partialRun && body.courses.length > 0 && !body.items.some((it) => it.detailMissing);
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

/**
 * 取り込み全体が止まっている失敗（ログイン切れなど）のうち、最も早く始まったもの。無ければ undefined。failures は getWebclassStatus の結果。
 * 容量の警告は、取り込めたうえで出るので含めない。同期が1回届くと全部解消になるので（syncFailureRecords）、最も早い始まりが「止まり始めた時刻」になる
 */
const blockingFailure = (failures) => failures.filter((f) => f.scope === 'global' && f.reason !== 'payload_limit').sort((a, b) => a.firstAt - b.firstAt)[0];

/**
 * 取り込みが止まっていれば、朝の一覧と締切メールに添える1行（文字列）。止まっていない・使っていない・長く止まったままのときは null。
 * last_ok_at では決めない。詳細がそろうまでの数日は進まず、締切を読めていても止まって見えるため
 */
export async function webclassStaleNote(env, nowSec) {
  const { meta, failures } = await getWebclassStatus(env);
  const blocked = blockingFailure(failures);
  const since = blocked?.firstAt ?? meta?.last_try_at;
  if (!since || nowSec - since <= SYNC_STALE_SEC || nowSec - since > SYNC_STALE_MAX_SEC) return null;
  const at = fmtJstShort(since * 1000);
  const why = blocked ? `${at} から：${FAIL_REASONS[blocked.reason] || blocked.reason}` : `最後の取り込み：${at}`;
  return `⚠️ WebClass の取り込みが${SYNC_STALE_SEC / DAY_S}日以上できていません（${why}）。PC で拡張機能を確かめてください`;
}

/**
 * GET /api/webclass/summary。state は、none（まだ取り込んでいない）・ok（すべて読めた）・partial（一部だけ読めた）・failed（取り込めていない）。
 * items は、いまの学期の取り込みの対象になっている件数（期日帳で消した項目は数えない）
 */
export async function getWebclassSummary(env) {
  const { meta, failures } = await getWebclassStatus(env);
  if (!meta) return { ok: true, state: 'none', failures: [] };
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM webclass_item_state WHERE term = ? AND user_deleted = 0').bind(meta.term ?? '').first();
  let state = 'partial';
  if (blockingFailure(failures)) state = 'failed';
  else if (meta.last_ok_at === meta.last_try_at) state = 'ok'; // すべて読めた回だけ last_ok_at が進むので、最後に試した回と同じ時刻なら、その回で全部読めた
  return {
    ok: true,
    state,
    lastTryAt: meta.last_try_at,
    lastOkAt: meta.last_ok_at,
    items: count.n,
    failures: failures.map((f) => ({
      text: `${f.scope !== 'global' && f.courseLabel ? `「${f.courseLabel}」：` : ''}${FAIL_REASONS[f.reason] || f.reason}`, since: f.firstAt, count: f.count,
    })),
  };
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

/**
 * 世代バックアップ復元や強制上書き（PUT /api/data?backup=1 / ?force=1）のあと、
 * webclass_item_state のうち未削除（user_deleted = 0）の行を復元後のデータと突き合わせる。
 * - 復元後の items にも trash にも無い行は、復元で消えた項目とみなして状態を消す（次の同期で再登録される）
 * - 復元後の items にあるが内容ハッシュが変わった行（古い締切に戻った等）も状態を消す（次の同期で差分追記＋wcNewDue 通知）
 * - user_deleted = 1 の行（利用者が削除した項目）は触らず、復活させない
 */
export async function reconcileWebclassStateAfterRestore(env, data) {
  let rows;
  try {
    ({ results: rows } = await env.DB.prepare('SELECT wc_key, item_id, last_item_hash FROM webclass_item_state WHERE user_deleted = 0').all());
  } catch {
    return 0;
  }
  if (!rows || !rows.length) return 0;
  const byWcKey = new Map();
  const byId = new Map();
  for (const it of (Array.isArray(data?.items) ? data.items : [])) {
    if (!isObj(it)) continue;
    if (it.id !== undefined) byId.set(it.id, it);
    if (isStr(it.wcKey) && it.wcKey) byWcKey.set(it.wcKey, it);
  }
  const trashWcKeys = new Set();
  const trashIds = new Set();
  for (const t of (Array.isArray(data?.trash) ? data.trash : [])) {
    const it = isObj(t?.item) ? t.item : (isObj(t) ? t : null);
    if (!it) continue;
    if (it.id !== undefined) trashIds.add(it.id);
    if (isStr(it.wcKey) && it.wcKey) trashWcKeys.add(it.wcKey);
  }
  const toDelete = [];
  for (const st of rows) {
    const existing = byWcKey.get(st.wc_key) || byId.get(st.item_id);
    if (!existing) {
      if (trashWcKeys.has(st.wc_key) || trashIds.has(st.item_id)) continue;
      toDelete.push(st.wc_key);
    } else if (itemHash(existing) !== st.last_item_hash) {
      toDelete.push(st.wc_key);
    }
  }
  if (!toDelete.length) return 0;
  await env.DB.batch(toDelete.map((k) => env.DB.prepare('DELETE FROM webclass_item_state WHERE wc_key = ?').bind(k)));
  return toDelete.length;
}

