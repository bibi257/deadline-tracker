// 締切データの保管 API（Cloudflare Worker + D1）。利用者は自分1人。
//   GET  /api/health            動作確認（認証なし）
//   GET  /api/data              締切データと版（rev）の取得
//   PUT  /api/data              締切データの保存。If-Match: <rev> が今の版と違えば 409（?force=1 で上書き、?backup=1 で上書き前を必ずバックアップ）
//   GET  /api/snapshots         世代バックアップの一覧
//   GET  /api/snapshots/:id     世代バックアップ1件の中身
//   GET  /api/feed              未完了の締切の一覧（feed）。?days=14（確認用）
//   GET  /api/ics               .ics（メモあり。?memo=0 でメモなし。?dayHour=9 は当日リマインドの時刻）
//   GET  /ics/<FEED_TOKEN>.ics  購読用の .ics（メモなし）。認証は URL の中の長いトークン（シークレット FEED_TOKEN）
//   GET  /api/feed-url          購読用 URL（FEED_TOKEN から組み立てる。認証つき。未設定なら ok:false）
//   GET  /api/mail              締切のメールの件名と本文を作る（送らない。確認用）。?target=today|tomorrow|auto
//   POST /api/mail              締切のメールを今すぐ自分宛てに送る（手動）
//   GET  /api/digest            Discord に送る文面を作る（送らない。確認用）。?kind=morning（朝の一覧。既定）|evening（夜の再通知）|weekly（週次レビュー）
//   POST /api/digest            今すぐ Discord に送る（手動）。?kind= は同じ
//   POST /api/error-test        エラー用の Webhook（DISCORD_ERROR_WEBHOOK_URL）への試し送り
//   GET  /api/notify-log        定時の通知が届いたか（種類ごとの最新の成功の時刻と、直近7日の失敗）
//   GET  /api/discord/preview   Discord の転送用チャンネルの新しいメッセージを中間データにして返す（試し実行。何も保存・投稿しない）
//                               ?hours=48 で、続きの位置を無視して直近 N 時間分。?raw=1 で API の応答の形（欄の名前だけ）も返す
//   GET  /api/discord/pending   取り込みのジョブ向け。新しいメッセージの中間データと受付番号（DISCORD_IMPORT_TOKEN）。?sample=1 は架空データ
//   POST /api/discord/import    取り込みのジョブ向け。受付番号と AI の出力を受け取り検査する（DISCORD_IMPORT_TOKEN）。?dry=1 は検査だけ
//   POST /api/webclass/sync     WebClass 自動取り込みバッチを受け取り、差分マージ保存する（WEBCLASS_SYNC_TOKEN）。?dry=1 は検査と計算だけ
//   POST /api/webclass/failure  WebClass 自動取り込みの失敗記録（WEBCLASS_SYNC_TOKEN）
//   GET  /api/webclass/status   WebClass 自動取り込みの最新状態と未解消エラー一覧（WEBCLASS_SYNC_TOKEN）
//   GET  /api/discord/image    取り込むメッセージの添付画像（DISCORD_IMPORT_TOKEN）
//   GET  /api/webclass/summary  WebClass 自動取り込みの状況（設定の画面に出す。APP_KEY）
//   GET  /api/usage             AI 使用量の取得（USAGE_TOKEN）
//   PUT  /api/usage             AI 使用量の保存（USAGE_TOKEN）
//
// 定時の処理（scheduled）: 毎朝 6:47 に締切一覧を Discord へ。20:23 に翌日分のメールと、夜の再通知（日曜は週次レビュー）。
// 5:23 に当日分のメールと、世代バックアップの間引き・掃除。

// 認証は Authorization: Bearer <アクセスキー>。キーは Worker のシークレット APP_KEY（24文字以上のランダムな値）。
// キーが長いランダム値なので、パスワードのような重いハッシュは使わず（無料プランの CPU 時間 10ms に収める）、定数時間で比べる。
// 認証の失敗が続いたら、IP ごとに一時的に止める。
import { buildFeed } from './feed.js';
import { errorWebhookState, recordError, sendErrorTest, sendErrors, withErrors } from './error-notify.js';
import { notifyStatus } from './notify.js';
import { MAX_DATA_BYTES, itemValueProblems, startAfterDue } from './itemrules.js';
import { buildIcs, SUBSCRIBE_HEADERS } from './ics.js';
import { gmailConfig } from './mail.js';
import { DIGEST_KINDS, previewDigest, previewMail, runScheduled, sendDigest, sendMail } from './jobs.js';
import { zonedData } from './time.js';
import { getUsage, putUsage } from './usage.js';
import { HttpError, readJson } from './http.js';
import { DISCORD_SCHEMA, collect } from './discord.js';
import { DISCORD_IMPORT_SCHEMA, getImage, getPending, postImport } from './discord-import.js';
import { NOTES_WEEKLY_SCHEMA, getNotesWeekly, postNotesWeekly } from './notes-weekly.js';
import { WEBCLASS_SYNC_SCHEMA, getWebclassStatus, getWebclassSummary, postWebclassFailure, postWebclassSync, reconcileWebclassStateAfterRestore } from './webclass-sync.js';

const MIN_KEY_LENGTH = 24;
const ITEM_STRING_KEYS = ['title', 'due', 'start', 'memo', 'place', 'cat', 'rep', 'pick', 'wc', 'wcDue', 'wcNewDue', 'wcKey', 'src', 'dmid', 'ev', 'sender', 'srv', 'conf', 'aiNote', 'addedAt', 'fromRep', 'fromRepKey', 'classId']; // 項目の中で、あれば文字列でなければならない値
const SNAPSHOT_INTERVAL = 30 * 60; // 世代バックアップを残す間隔（秒）。自動同期の連続保存で増えすぎないようにする
const SNAPSHOT_LIST_LIMIT = 200;
const AUTH_MISS_MAX = 10; // 認証の失敗を許す回数（IP ごと）
const AUTH_MISS_WINDOW = 10 * 60;

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, json TEXT NOT NULL, rev INTEGER NOT NULL, updated_at TEXT, saved_at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, rev INTEGER NOT NULL, json TEXT NOT NULL)',
  // 保存のたびの MAX(at) が、バックアップの件数だけ行を読まないように（D1 の無料枠は読んだ行数で数える）
  'CREATE INDEX IF NOT EXISTS snapshots_at ON snapshots(at)',
  'CREATE TABLE IF NOT EXISTS limits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, until INTEGER NOT NULL)',
  // 定時の通知が届いたかの記録（worker/src/notify.js）。kind は morning・evening・weekly・mail-morning・mail-evening、day は JST の日付
  'CREATE TABLE IF NOT EXISTS notify_log (kind TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, ok INTEGER NOT NULL, PRIMARY KEY (kind, day))',
  ...DISCORD_SCHEMA,
  ...DISCORD_IMPORT_SCHEMA,
  ...NOTES_WEEKLY_SCHEMA,
  ...WEBCLASS_SYNC_SCHEMA,
];

const DOC_ID = 'main';

// どの応答にも付ける。Content-Type と違う種類として解釈させない（ブラウザの推測を止める）
const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff' };

const now = (env) => (env.NOW ? env.NOW() : Math.floor(Date.now() / 1000));

function json(data, status = 200) {
  return jsonText(JSON.stringify(data), status);
}

/** すでに JSON の文字列になっているものを、そのまま JSON の応答にする（解析し直さない） */
function jsonText(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
  });
}

function text(body, contentType, status = 200, extra = {}) {
  return new Response(body, { status, headers: { 'Content-Type': contentType, 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra } });
}

// ---- 認証 ----

const enc = new TextEncoder();
const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256Hex(text) {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text))));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const clientIp = (request) => request.headers.get('CF-Connecting-IP') || 'local';

async function isLimited(env, key, max) {
  const row = await env.DB.prepare('SELECT n, until FROM limits WHERE k = ?').bind(key).first();
  return !!row && row.until > now(env) && row.n >= max;
}

async function countHit(env, key, windowSec) {
  const t = now(env);
  const row = await env.DB.prepare('SELECT n, until FROM limits WHERE k = ?').bind(key).first();
  if (!row || row.until <= t) {
    await env.DB.prepare('INSERT OR REPLACE INTO limits (k, n, until) VALUES (?, 1, ?)').bind(key, t + windowSec).run();
  } else {
    await env.DB.prepare('UPDATE limits SET n = n + 1 WHERE k = ?').bind(key).run();
  }
}

/** 前後の空白を除いたシークレットを返す。未設定・短すぎるときは空文字 */
function secret(env, name) {
  const v = typeof env[name] === 'string' ? env[name].trim() : '';
  return v.length >= MIN_KEY_LENGTH ? v : '';
}

/** 送られた値がシークレットと同じか。長さの違いから中身が推測されないよう、ハッシュにそろえてから比べる */
async function sameSecret(given, expected) {
  return safeEqual(await sha256Hex(given), await sha256Hex(expected));
}

// 鍵ごとに失敗の数を分けて数える（別の鍵の失敗で、アプリが止まらないように）
const AUTH_PREFIX = {
  APP_KEY: 'auth:', USAGE_TOKEN: 'auth:usage:', DISCORD_IMPORT_TOKEN: 'auth:discord:',
  NOTES_DIGEST_TOKEN: 'auth:notes:', WEBCLASS_SYNC_TOKEN: 'auth:webclass:',
};

async function authorize(env, request, secretName = 'APP_KEY') {
  // ダッシュボードに貼ったキーの前後に空白や改行が混ざっても通るようにする
  const appKey = secret(env, secretName);
  if (!appKey) {
    throw new HttpError(503, `アクセスキー（${secretName}）が未設定か短すぎます（${MIN_KEY_LENGTH}文字以上）`);
  }
  if (secretName !== 'APP_KEY' && appKey === secret(env, 'APP_KEY')) throw new HttpError(503, `${secretName} は APP_KEY と別の値にしてください`);
  const ipKey = `${AUTH_PREFIX[secretName] || 'auth:'}${await sha256Hex(clientIp(request))}`;
  const row = await env.DB.prepare('SELECT n, until FROM limits WHERE k = ?').bind(ipKey).first();
  if (row && row.until > now(env) && row.n >= AUTH_MISS_MAX) {
    throw new HttpError(429, '認証の失敗が続いたため、しばらく使えません。10分ほど待ってください');
  }
  const m = /^Bearer (\S+)$/.exec(request.headers.get('Authorization') || '');
  if (!m || !(await sameSecret(m[1], appKey))) {
    await countHit(env, ipKey, AUTH_MISS_WINDOW);
    throw new HttpError(401, 'アクセスキーが違います');
  }
  // 正しいキーで入れたら、この回線の失敗の記録を消す（同じ回線の古いキーの端末が数えた分で、正しい端末が止まらないように）。記録があるときだけ書く
  if (row) await env.DB.prepare('DELETE FROM limits WHERE k = ?').bind(ipKey).run();
}

// ---- データの検証 ----

const ARRAY_KEYS = ['items', 'templates', 'trash', 'categories', 'completions', 'wcExcluded', 'dcDropped'];
const OBJECT_KEYS = ['catReminders', 'catColors', 'catIcons', 'timetable', 'wcConfig'];
// カテゴリーのアイコン（アプリが端末内で 64px に縮小した PNG・WebP の data URL）。上限と形は app-calc.js の isIconData と同じ
const ICON_MAX_CHARS = 11000;
const ICON_RE = /^data:image\/(?:png|webp);base64,[A-Za-z0-9+/]+=*$/;
const ICON_MAX_COUNT = 100;
// WebClass の取り込みで選ばなかった項目（キーのハッシュだけ）。形と上限は webclass-import.js の wcCleanExcluded と同じ
const WC_EXCLUDED_MAX = 5000;
const WC_HASH = /^[0-9a-f]{16}$/;
// Discord の取り込みで、削除した項目の元メッセージID（取り込みは、ここにある締切を足さない）。形と上限は app-calc.js の dcCleanDropped と同じ
const DC_DROPPED_MAX = 1000;
const DMID = /^\d{1,25}$/;
// 古い版のアプリが送らない入れ物。送られてこなかったときは、保存してある分を引き継ぐ（putData）
const KEEP_WHEN_OMITTED = ['catIcons', 'wcExcluded', 'dcDropped', 'timetable', 'wcConfig'];
// 時間割（授業とコマ）。形と上限は js/timetable-calc.js の clean と同じ
const TT_PERIODS_MAX = 10;
const TT_CLASSES_MAX = 80;
const TT_TEXT_MAX = 40;
const TT_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const TT_ID = /^[A-Za-z0-9_-]{1,40}$/;
const TT_HEX = /^#[0-9A-Fa-f]{6}$/;
const TT_TERMS_MAX = 12; // しまってある学期（terms）の数

/** 時間割の形を確かめる（アプリの clean が作る形だけを許す）。今の学期の id・名前と、しまってある学期（terms）も見る */
function checkTimetable(tt) {
  const bad = new HttpError(400, '時間割の形が正しくありません');
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const text = (v) => v === undefined || (typeof v === 'string' && v.length <= TT_TEXT_MAX);
  checkTerm(tt);
  if (tt.id !== undefined && (typeof tt.id !== 'string' || !TT_ID.test(tt.id))) throw bad;
  if (!text(tt.name)) throw bad;
  if (tt.terms === undefined) return;
  if (!Array.isArray(tt.terms) || tt.terms.length > TT_TERMS_MAX) throw bad;
  const ids = new Set(tt.id ? [tt.id] : []);
  for (const t of tt.terms) {
    if (!isObj(t) || typeof t.id !== 'string' || !TT_ID.test(t.id) || ids.has(t.id)) throw bad;
    if (typeof t.name !== 'string' || !t.name || !text(t.name) || t.terms !== undefined) throw bad;
    ids.add(t.id);
    checkTerm(t);
  }
}

/** 学期1つ分（曜日・時限・授業）の形を確かめる */
function checkTerm(tt) {
  const bad = new HttpError(400, '時間割の形が正しくありません');
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const text = (v) => v === undefined || (typeof v === 'string' && v.length <= TT_TEXT_MAX);
  if (tt.days !== 5 && tt.days !== 6) throw bad;
  if (!Array.isArray(tt.periods) || !tt.periods.length || tt.periods.length > TT_PERIODS_MAX) throw bad;
  if (tt.periods.some((p) => !isObj(p) || typeof p.s !== 'string' || typeof p.e !== 'string' || !TT_TIME.test(p.s) || !TT_TIME.test(p.e) || p.s >= p.e)) throw bad;
  if (!Array.isArray(tt.classes) || tt.classes.length > TT_CLASSES_MAX) throw bad;
  const ids = new Set();
  for (const c of tt.classes) {
    if (!isObj(c) || typeof c.id !== 'string' || !TT_ID.test(c.id) || ids.has(c.id)) throw bad;
    ids.add(c.id);
    if (typeof c.title !== 'string' || !c.title || c.title.length > TT_TEXT_MAX || !text(c.room) || !text(c.teacher)) throw bad;
    if (c.color !== undefined && (typeof c.color !== 'string' || !TT_HEX.test(c.color))) throw bad;
    if (!Array.isArray(c.slots) || !c.slots.length || c.slots.length > 6 * TT_PERIODS_MAX) throw bad;
    if (c.slots.some((x) => !isObj(x) || !Number.isInteger(x.d) || !Number.isInteger(x.p) || x.d < 0 || x.d > 5 || x.p < 0 || x.p >= TT_PERIODS_MAX)) throw bad;
  }
}

const WC_CONFIG_KINDS = new Set(['課題', '小テスト', 'アンケート', '教材資料', 'その他']);
const WC_CONFIG_KEYS = new Set(['kinds', 'cats', 'noDue', 'importSubmitted', 'autoComplete', 'skipSelfStudy', 'skipOptional']);
const WC_CTRL_RE = /[\u0000-\u001f\u007f]/;

/** WebClass 自動取り込み設定（wcConfig）の形を確かめる */
function checkWcConfig(cfg) {
  const bad = new HttpError(400, 'WebClass取り込み設定の形が正しくありません');
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(cfg)) throw bad;
  for (const k of Object.keys(cfg)) {
    if (!WC_CONFIG_KEYS.has(k)) throw bad;
  }
  if (cfg.kinds !== undefined) {
    if (!isObj(cfg.kinds)) throw bad;
    for (const [k, v] of Object.entries(cfg.kinds)) {
      if (!WC_CONFIG_KINDS.has(k) || typeof v !== 'boolean') throw bad;
    }
  }
  if (cfg.cats !== undefined) {
    if (!isObj(cfg.cats)) throw bad;
    for (const [k, v] of Object.entries(cfg.cats)) {
      if (!WC_CONFIG_KINDS.has(k) || typeof v !== 'string' || v.length > 20 || WC_CTRL_RE.test(v)) throw bad;
    }
  }
  if (cfg.noDue !== undefined && cfg.noDue !== 'done' && cfg.noDue !== 'skip') throw bad;
  for (const bk of ['importSubmitted', 'autoComplete', 'skipSelfStudy', 'skipOptional']) {
    if (cfg[bk] !== undefined && typeof cfg[bk] !== 'boolean') throw bad;
  }
}

/** 保存するデータの形を確かめる。値の細かい検査はアプリ側（読み込み時）に任せ、ここでは壊れた形だけを弾く */
export function checkData(data) {
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(data)) throw new HttpError(400, '締切データの形式が正しくありません');
  if (!Array.isArray(data.items)) throw new HttpError(400, 'items（締切の配列）がありません');
  for (const k of ARRAY_KEYS) {
    if (data[k] !== undefined && !Array.isArray(data[k])) throw new HttpError(400, `${k} は配列にしてください`);
  }
  for (const k of OBJECT_KEYS) {
    if (data[k] !== undefined && !isObj(data[k])) throw new HttpError(400, `${k} はオブジェクトにしてください`);
  }
  if (data.catIcons !== undefined) {
    const icons = Object.values(data.catIcons);
    if (icons.length > ICON_MAX_COUNT) throw new HttpError(400, 'カテゴリーのアイコンが多すぎます');
    for (const v of icons) {
      if (typeof v !== 'string' || v.length > ICON_MAX_CHARS || !ICON_RE.test(v)) throw new HttpError(400, 'カテゴリーのアイコンの形が正しくありません');
    }
  }
  if (data.wcExcluded !== undefined) {
    if (data.wcExcluded.length > WC_EXCLUDED_MAX) throw new HttpError(400, '取り込みの除外リストが多すぎます');
    for (const x of data.wcExcluded) {
      if (!isObj(x) || typeof x.k !== 'string' || !WC_HASH.test(x.k) || typeof x.due !== 'string' || x.due.length > 20 || typeof x.at !== 'string' || x.at.length > 10) {
        throw new HttpError(400, '取り込みの除外リストの形が正しくありません');
      }
    }
  }
  if (data.dcDropped !== undefined) {
    if (data.dcDropped.length > DC_DROPPED_MAX) throw new HttpError(400, '削除した取り込みの記録が多すぎます');
    if (data.dcDropped.some((x) => typeof x !== 'string' || !DMID.test(x))) throw new HttpError(400, '削除した取り込みの記録の形が正しくありません');
  }
  if (data.timetable !== undefined) checkTimetable(data.timetable);
  if (data.wcConfig !== undefined) checkWcConfig(data.wcConfig);
  if (data.updatedAt !== undefined && typeof data.updatedAt !== 'string') throw new HttpError(400, 'updatedAt は文字列にしてください');
  const ids = new Set();
  // 1件の項目が原因のときは、文の末尾を「（id の先頭20字）」にする。画面（js/app-sync.js の withItemTitle）が、ここから項目を探して題名を添える
  for (const it of data.items) {
    if (!isObj(it) || typeof it.id !== 'string' || !it.id) throw new HttpError(400, 'id のない締切があります');
    if (ids.has(it.id)) throw new HttpError(400, `id が重複している締切があります（${it.id.slice(0, 20)}）`);
    ids.add(it.id);
    // 壊れた型（数値・配列など）は、定時ジョブ（Discord・メール・.ics）が読めず落ちる原因になるため保存させない
    for (const k of ITEM_STRING_KEYS) {
      if (it[k] !== undefined && it[k] !== null && typeof it[k] !== 'string') {
        throw new HttpError(400, `締切の ${k} は文字列にしてください（${it.id.slice(0, 20)}）`);
      }
    }
    checkItemValues(it);
    // 値の意味（題名が空でない・日付が実在する・回数や日の範囲・開始が締切より後でない）。アプリが取り込むときに隔離する条件とそろえる
    const problems = itemValueProblems(it);
    if (startAfterDue(it)) problems.push('start が due より後');
    if (problems.length) throw new HttpError(400, `締切の値が正しくありません：${problems[0]}（${it.id.slice(0, 20)}）`);
  }
}

const REP_KINDS = ['none', 'weekly', 'biweekly', 'monthly', 'yearly'];
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const unset = (v) => v === undefined || v === null;

/** 項目の型と形を確かめる（アプリが書く形だけを許す）。繰り返し・回数・基準日・取りやめた回・今日の一手・完了など。値の範囲は itemrules.js で見る */
function checkItemValues(it) {
  const bad = (k) => new HttpError(400, `締切の ${k} の形が正しくありません（${it.id.slice(0, 20)}）`);
  if (!unset(it.rep) && !REP_KINDS.includes(it.rep)) throw bad('rep');
  for (const k of ['repCount', 'repDay', 'seq']) if (!unset(it[k]) && !Number.isInteger(it[k])) throw bad(k);
  if (!unset(it.skip) && (!Array.isArray(it.skip) || it.skip.some((s) => typeof s !== 'string' || !DAY_KEY.test(s)))) throw bad('skip');
  if (!unset(it.pick) && (typeof it.pick !== 'string' || !DAY_KEY.test(it.pick))) throw bad('pick');
  for (const k of ['done', 'allDay', 'autoComplete', 'calHide', 'unverified']) if (!unset(it[k]) && typeof it[k] !== 'boolean') throw bad(k);
}

/** 文字列の UTF-8 でのバイト数。3倍しても上限以下なら、数えずに済ませる（CPU 時間の節約） */
function utf8Bytes(text, limit) {
  return text.length * 3 <= limit ? text.length * 3 : new TextEncoder().encode(text).length;
}

// ---- ハンドラ ----

async function getData(env) {
  const row = await env.DB.prepare('SELECT json, rev, updated_at, saved_at FROM docs WHERE id = ?').bind(DOC_ID).first();
  if (!row) return json({ ok: true, rev: 0, data: null, updatedAt: null, savedAt: null });
  // 保存してある JSON の文字列（putData が JSON.stringify したもの）を、解析も再変換もせず応答の中に埋め込む。
  // 上限に近い大きさでも、Worker の CPU 時間（無料プランは 10ms）を JSON の往復で使わないため
  return jsonText(`{"ok":true,"rev":${row.rev},"data":${row.json},"updatedAt":${JSON.stringify(row.updated_at)},"savedAt":${JSON.stringify(row.saved_at)}}`);
}

async function putData(env, request, url) {
  const force = url.searchParams.get('force') === '1';
  const backup = url.searchParams.get('backup') === '1'; // 上書き前の内容を、間隔に関わらず必ず世代バックアップに残す
  const ifMatch = request.headers.get('If-Match');
  if (!force && ifMatch === null) throw new HttpError(428, 'If-Match（読み込んだときの rev）を付けてください');
  const base = Number(ifMatch);
  if (!force && !Number.isInteger(base)) throw new HttpError(400, 'If-Match は整数にしてください');

  const data = await readJson(request, MAX_DATA_BYTES + 1000);
  checkData(data);
  let text = JSON.stringify(data);
  if (utf8Bytes(text, MAX_DATA_BYTES) > MAX_DATA_BYTES) throw new HttpError(413, '締切データが大きすぎます');

  const t = now(env);
  const cur = await env.DB.prepare('SELECT json, rev FROM docs WHERE id = ?').bind(DOC_ID).first();
  if (!force && (cur ? cur.rev : 0) !== base) {
    throw new HttpError(409, '他の端末の更新があります。読み込んでからやり直してください', { rev: cur ? cur.rev : 0 });
  }

  // 古い版のアプリは、新しく足した入れ物（カテゴリーのアイコン・取り込みの除外リスト・削除した取り込みの記録）を送らない。そのまま置き換えると
  // 全端末の分が消えるので、送られてこなかったときだけ、保存してある分を引き継ぐ（新しい版は空でも {}・[] を送るので、消す操作はそのまま効く）。
  // 保存してある JSON の解析は、その入れ物があるときだけ行う（CPU 時間の節約）
  const omitted = cur ? KEEP_WHEN_OMITTED.filter((k) => data[k] === undefined && cur.json.includes(`"${k}":`)) : [];
  if (omitted.length) {
    const saved = JSON.parse(cur.json);
    let changed = false;
    for (const k of omitted) {
      const v = saved[k];
      if (v && typeof v === 'object' && Object.keys(v).length) {
        data[k] = v;
        changed = true;
      }
    }
    if (changed) {
      text = JSON.stringify(data);
      if (utf8Bytes(text, MAX_DATA_BYTES) > MAX_DATA_BYTES) throw new HttpError(413, '締切データが大きすぎます');
    }
  }

  if (!cur) {
    const r = await env.DB.prepare('INSERT OR IGNORE INTO docs (id, json, rev, updated_at, saved_at) VALUES (?, ?, 1, ?, ?)')
      .bind(DOC_ID, text, data.updatedAt ?? null, t).run();
    if (r.meta.changes !== 1) throw new HttpError(409, '他の端末の更新があります。読み込んでからやり直してください', { rev: 1 });
    return json({ ok: true, rev: 1, savedAt: t }, 201);
  }

  // 上書きされる前の内容を、一定の間隔で世代バックアップに残す（?force=1 のときは必ず残す）
  const last = await env.DB.prepare('SELECT MAX(at) AS at FROM snapshots').first('at');
  const stmts = [];
  if (force || backup || last === null || t - last >= SNAPSHOT_INTERVAL) {
    stmts.push(env.DB.prepare('INSERT INTO snapshots (at, rev, json) VALUES (?, ?, ?)').bind(t, cur.rev, cur.json));
  }
  // 版番号は DB 側で +1 する。条件に rev を入れて、同時に送られた別の保存と衝突したら 409 にする
  const cond = force ? '' : ' AND rev = ?';
  const upd = env.DB.prepare(`UPDATE docs SET json = ?, rev = rev + 1, updated_at = ?, saved_at = ? WHERE id = ?${cond}`)
    .bind(text, data.updatedAt ?? null, t, DOC_ID, ...(force ? [] : [base]));
  const results = await env.DB.batch([...stmts, upd]);
  if (results[results.length - 1].meta.changes !== 1) {
    // 世代バックアップだけ残って更新が空振りした場合も、バックアップは無害（次の保存で間引かれる）
    const now2 = await env.DB.prepare('SELECT rev FROM docs WHERE id = ?').bind(DOC_ID).first('rev');
    throw new HttpError(409, '他の端末の更新があります。読み込んでからやり直してください', { rev: now2 });
  }
  const rev = await env.DB.prepare('SELECT rev FROM docs WHERE id = ?').bind(DOC_ID).first('rev');
  if (backup || force) await reconcileWebclassStateAfterRestore(env, data);
  return json({ ok: true, rev, savedAt: t });
}

/**
 * 締切データを安全にマージ更新する（Discord 取り込み・WebClass 自動取り込み共通）。
 * mutate(data) が true を返したときだけ保存する（変更が0件なら rev を進めない）。
 * 版が衝突したら読み直して最大4回やり直す。保存前の内容は putData と同じ間隔で世代バックアップに残す。
 */
async function mutateDoc(env, mutate, onBytes, extraStmts) {
  const warnThreshold = Math.floor(MAX_DATA_BYTES * 0.75);
  const measureExact = (str) => (str.length * 3 < warnThreshold ? str.length * 3 : enc.encode(str).length);
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await env.DB.prepare('SELECT json, rev FROM docs WHERE id = ?').bind(DOC_ID).first();
    if (!cur) throw new HttpError(409, '締切データがまだありません。アプリで一度保存してください');
    const data = JSON.parse(cur.json);
    const changed = await mutate(data);
    if (!changed) {
      if (onBytes) onBytes(measureExact(cur.json));
      return false;
    }
    const t = now(env);
    data.updatedAt = new Date(t * 1000).toISOString();
    checkData(data);
    const text = JSON.stringify(data);
    if (utf8Bytes(text, MAX_DATA_BYTES) > MAX_DATA_BYTES) throw new HttpError(413, '締切データが大きすぎます');
    const last = await env.DB.prepare('SELECT MAX(at) AS at FROM snapshots').first('at');
    const stmts = [];
    if (last === null || t - last >= SNAPSHOT_INTERVAL) stmts.push(env.DB.prepare('INSERT INTO snapshots (at, rev, json) VALUES (?, ?, ?)').bind(t, cur.rev, cur.json));
    const extra = extraStmts ? extraStmts({ docId: DOC_ID, rev: cur.rev }) : [];
    const upd = env.DB.prepare('UPDATE docs SET json = ?, rev = rev + 1, updated_at = ?, saved_at = ? WHERE id = ? AND rev = ?')
      .bind(text, data.updatedAt, t, DOC_ID, cur.rev);
    const results = await env.DB.batch([...stmts, ...extra, upd]);
    if (results[results.length - 1].meta.changes === 1) {
      if (onBytes) onBytes(measureExact(text));
      return true;
    }
    // アプリからの保存とぶつかった。読み直してやり直す
  }
  throw new HttpError(409, '締切データの保存が他の端末の更新と何度もぶつかりました。次の回にやり直します');
}

/** 締切データに項目を足す（Discord の取り込み用。既存の項目は書き換えない） */
async function appendItems(env, build) {
  let added = [];
  await mutateDoc(env, (data) => {
    added = build(data);
    if (!added.length) return false;
    data.items = [...(Array.isArray(data.items) ? data.items : []), ...added];
    return true;
  });
  return added;
}

async function listSnapshots(env) {
  const { results } = await env.DB.prepare('SELECT id, at, rev, LENGTH(json) AS size FROM snapshots ORDER BY id DESC LIMIT ?')
    .bind(SNAPSHOT_LIST_LIMIT).all();
  return json({ ok: true, snapshots: results });
}

async function getSnapshot(env, id) {
  const row = await env.DB.prepare('SELECT id, at, rev, json FROM snapshots WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, '見つかりません');
  // GET /api/data と同じく、保存してある JSON の文字列（putData が JSON.stringify したもの）をそのまま埋め込む。
  // 上限に近い大きさの世代バックアップでも、解析と再変換で Worker の CPU 時間（無料プランは 10ms）を使わないため
  return jsonText(`{"ok":true,"id":${row.id},"at":${row.at},"rev":${row.rev},"data":${row.json}}`);
}

/** 保存してある締切データ（時刻の書き換えをしない、そのままの形）。なければ null */
async function loadRaw(env) {
  const row = await env.DB.prepare('SELECT json FROM docs WHERE id = ?').bind(DOC_ID).first();
  return row ? JSON.parse(row.json) : null;
}

async function loadData(env) {
  const row = await env.DB.prepare('SELECT json FROM docs WHERE id = ?').bind(DOC_ID).first();
  return row ? zonedData(JSON.parse(row.json)) : { items: [] };
}

const EMPTY_CALENDAR = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//deadline-tracker//JP\r\nEND:VCALENDAR\r\n';
const ICS_TYPE = 'text/calendar; charset=utf-8';
// 購読用の空のカレンダー（名前と更新間隔は、中身が空でも付ける）
const EMPTY_FEED = EMPTY_CALENDAR.replace('END:VCALENDAR', `${SUBSCRIBE_HEADERS.join('\r\n')}\r\nEND:VCALENDAR`);

async function getFeed(env, url) {
  // 空文字は Number('') = 0 になって通ってしまうので、指定があるときは数字の並びだけ受け付ける（dayHour と同じ書き方）
  const daysText = url.searchParams.get('days');
  const days = daysText === null ? 14 : Number(daysText);
  if (daysText !== null && !(/^\d{1,3}$/.test(daysText) && days <= 400)) throw new HttpError(400, 'days は 0〜400 の整数にしてください');
  const { feed, warnings } = buildFeed(await loadData(env), { now: now(env) * 1000, days });
  return json({ ok: true, feed, warnings });
}

async function getIcs(env, url) {
  // 当日リマインドの時刻（0〜23）。アプリの設定は端末ごとで Worker は知らないので、アプリが渡す。無ければ 9 時
  const hourText = url.searchParams.get('dayHour');
  const dayHour = hourText === null ? 9 : Number(hourText);
  if (hourText !== null && !(/^\d{1,2}$/.test(hourText) && dayHour <= 23)) throw new HttpError(400, 'dayHour は 0〜23 の整数で指定してください');
  const { ics } = buildIcs(await loadData(env), { now: now(env) * 1000, dayHour, noMemo: url.searchParams.get('memo') === '0' });
  return text(ics ?? EMPTY_CALENDAR, ICS_TYPE, 200, { 'Content-Disposition': 'inline; filename="deadlines.ics"' });
}

/** 購読用の .ics。URL の中のトークンで守る（メモは書き出さない）。違うトークンは「無い」として扱い、失敗が続けば IP ごとに止める */
async function serveIcs(env, request, token) {
  const feedToken = secret(env, 'FEED_TOKEN');
  const notFound = () => text('Not found', 'text/plain; charset=utf-8', 404);
  if (!feedToken) return notFound();
  const ipKey = `ics:${await sha256Hex(clientIp(request))}`;
  if (await isLimited(env, ipKey, AUTH_MISS_MAX)) return text('Too many requests', 'text/plain; charset=utf-8', 429);
  if (!(await sameSecret(token, feedToken))) {
    await countHit(env, ipKey, AUTH_MISS_WINDOW);
    return notFound();
  }
  const { ics } = buildIcs(await loadData(env), { now: now(env) * 1000, dayHour: 9, noMemo: true, subscribe: true });
  return text(ics ?? EMPTY_FEED, ICS_TYPE, 200, { 'Content-Disposition': 'inline; filename="deadlines.ics"' });
}

/** 購読用 URL（認証つき）。FEED_TOKEN が未設定なら ok:false。URL にトークンが入るので、ログには出さない */
function getFeedUrl(env, request) {
  const token = secret(env, 'FEED_TOKEN');
  if (!token) return json({ ok: false });
  return json({ ok: true, url: `${new URL(request.url).origin}/ics/${token}.ics` });
}

function mailMode(url) {
  const t = url.searchParams.get('target') ?? 'auto';
  if (!['today', 'tomorrow', 'auto'].includes(t)) throw new HttpError(400, 'target は today / tomorrow / auto のどれかにしてください');
  return t;
}

async function getMail(env, url) {
  const p = await previewMail(env, now(env) * 1000, mailMode(url));
  const cfg = gmailConfig(env);
  return json({
    ok: true, target: p.target, subject: p.subject, body: p.body, warnings: p.warnings,
    // 設定の有無だけを返す（値は返さない）
    config: { google: cfg.ok ? 'ok' : cfg.anySet ? 'incomplete' : 'unset' },
  });
}

async function postMail(env, url) {
  let sent;
  try {
    sent = await sendMail(env, now(env) * 1000, mailMode(url));
  } catch (e) {
    throw new HttpError(502, e.message);
  }
  if (sent === null) throw new HttpError(400, 'Gmail の設定が未設定か、締切データがまだありません');
  return json({ ok: true, subject: sent.subject });
}

function digestKind(url) {
  const kind = url.searchParams.get('kind') ?? 'morning';
  if (!DIGEST_KINDS.includes(kind)) throw new HttpError(400, `kind は ${DIGEST_KINDS.join('・')} のどれかです`);
  return kind;
}

async function getDigest(env, url) {
  const { cfg, warnings, bodies } = await previewDigest(env, now(env) * 1000, digestKind(url));
  return json({
    ok: true,
    chunks: bodies.map((b) => b.content),
    warnings,
    // 設定の有無だけを返す（URL の値は返さない）
    config: { webhook: cfg.webhook ? 'ok' : cfg.webhookSet ? 'invalid' : 'unset', appUrl: !!cfg.appUrl },
  });
}

async function postDigest(env, url) {
  const kind = digestKind(url);
  let sent;
  try {
    sent = await sendDigest(env, now(env) * 1000, kind);
  } catch (e) {
    throw new HttpError(502, e.message);
  }
  if (sent === null) throw new HttpError(400, 'DISCORD_WEBHOOK_URL が未設定か、Discord の URL の形ではありません');
  return json({ ok: true, sent });
}

async function postErrorTest(env) {
  const state = errorWebhookState(env);
  if (state !== 'ok') throw new HttpError(400, `Cloudflare のシークレット DISCORD_ERROR_WEBHOOK_URL が${state === 'unset' ? '未設定です' : ' Discord の Webhook の URL の形ではありません'}`);
  try {
    await sendErrorTest(env);
  } catch (e) {
    throw new HttpError(502, e.message);
  }
  return json({ ok: true });
}

async function getDiscordPreview(env, url) {
  const hoursText = url.searchParams.get('hours');
  let since = null;
  if (hoursText !== null) {
    const hours = Number(hoursText);
    if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 14) throw new HttpError(400, 'hours は 1〜336 の整数にしてください');
    since = now(env) * 1000 - hours * 3600 * 1000;
  }
  let r;
  try {
    r = await collect(env, now(env) * 1000, { since, raw: url.searchParams.get('raw') === '1' });
  } catch (e) {
    throw new HttpError(502, e.message);
  }
  if (!r.ok) throw new HttpError(400, r.reason);
  // 続きの位置（cursors）は、この試し実行では保存しない。次の定時の実行がどこから取るかの確認用に返す
  return json({ ok: true, count: r.messages.length, channels: r.channels, warnings: r.warnings, messages: r.messages, ...(r.shapes ? { shapes: r.shapes } : {}) });
}

async function route(env, request) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;
  if (path === '/api/health' && method === 'GET') return json({ ok: true });

  // Discord 取り込みのジョブ（AI 処理）とのやり取りは、取り込み専用の鍵だけで通す（APP_KEY では通さない）
  if (path === '/api/discord/pending' && method === 'GET') {
    await authorize(env, request, 'DISCORD_IMPORT_TOKEN');
    return json(await getPending(env, now(env), url, () => loadRaw(env)));
  }
  if (path === '/api/discord/import' && method === 'POST') {
    await authorize(env, request, 'DISCORD_IMPORT_TOKEN');
    const r = await postImport(env, now(env), url, await readJson(request, 200_000), { appendItems: (build) => appendItems(env, build), loadDoc: () => loadRaw(env) });
    return json(r, r.valid === false ? 422 : 200); // 形が合わないときは 422（ジョブは problems を見て1回だけ作り直す）
  }
  if (path === '/api/discord/image' && method === 'GET') {
    await authorize(env, request, 'DISCORD_IMPORT_TOKEN');
    const { type, base64 } = await getImage(env, now(env), url);
    return jsonText(`{"ok":true,"type":"${type}","base64":"${base64}"}`); // どちらも引用符を含まない。長いので JSON.stringify に通さない（CPU 時間）
  }
  if (path === '/api/notes/weekly' && ['GET', 'POST'].includes(method)) {
    const token = secret(env, 'NOTES_DIGEST_TOKEN');
    if (token && [secret(env, 'DISCORD_IMPORT_TOKEN'), secret(env, 'USAGE_TOKEN'), secret(env, 'WEBCLASS_SYNC_TOKEN')].includes(token)) throw new HttpError(503, 'NOTES_DIGEST_TOKEN は他の用途の鍵と別の値にしてください');
    await authorize(env, request, 'NOTES_DIGEST_TOKEN');
    if (method === 'GET') return json(await getNotesWeekly(env, url));
    const result = await postNotesWeekly(env, now(env), url, await readJson(request, 8_000));
    return json(result.body, result.status);
  }
  if (
    (path === '/api/webclass/sync' && method === 'POST')
    || (path === '/api/webclass/failure' && method === 'POST')
    || (path === '/api/webclass/status' && method === 'GET')
  ) {
    const token = secret(env, 'WEBCLASS_SYNC_TOKEN');
    if (token && [secret(env, 'DISCORD_IMPORT_TOKEN'), secret(env, 'USAGE_TOKEN'), secret(env, 'NOTES_DIGEST_TOKEN')].includes(token)) {
      throw new HttpError(503, 'WEBCLASS_SYNC_TOKEN は他の用途の鍵と別の値にしてください');
    }
    await authorize(env, request, 'WEBCLASS_SYNC_TOKEN');
    if (path === '/api/webclass/status') return json(await getWebclassStatus(env));
    if (path === '/api/webclass/failure') {
      const result = await postWebclassFailure(env, now(env), await readJson(request, 16_000));
      return json(result.body, result.status);
    }
    const result = await postWebclassSync(env, now(env), url, await readJson(request, 1_200_000), {
      mutateDoc: (mutate, onBytes, extraStmts) => mutateDoc(env, mutate, onBytes, extraStmts),
      loadDoc: () => loadRaw(env),
    });
    return json(result.body, result.status);
  }
  const usageRoute = path === '/api/usage' && ['GET', 'PUT'].includes(method);
  await authorize(env, request, usageRoute ? 'USAGE_TOKEN' : 'APP_KEY');
  if (path === '/api/usage' && method === 'GET') return getUsage(env, json);
  if (path === '/api/usage' && method === 'PUT') return putUsage(env, request, json, now);
  if (path === '/api/mail' && method === 'GET') return getMail(env, url);
  if (path === '/api/mail' && method === 'POST') return postMail(env, url);
  if (path === '/api/digest' && method === 'GET') return getDigest(env, url);
  if (path === '/api/digest' && method === 'POST') return postDigest(env, url);
  if (path === '/api/error-test' && method === 'POST') return postErrorTest(env);
  if (path === '/api/feed' && method === 'GET') return getFeed(env, url);
  if (path === '/api/ics' && method === 'GET') return getIcs(env, url);
  if (path === '/api/feed-url' && method === 'GET') return getFeedUrl(env, request);
  if (path === '/api/data' && method === 'GET') return getData(env);
  if (path === '/api/data' && method === 'PUT') return putData(env, request, url);
  if (path === '/api/snapshots' && method === 'GET') return listSnapshots(env);
  if (path === '/api/discord/preview' && method === 'GET') return getDiscordPreview(env, url);
  if (path === '/api/webclass/summary' && method === 'GET') return json(await getWebclassSummary(env));
  if (path === '/api/notify-log' && method === 'GET') return json({ ok: true, ...(await notifyStatus(env, now(env))) });
  const m = /^\/api\/snapshots\/(\d+)$/.exec(path);
  if (m && method === 'GET') return getSnapshot(env, Number(m[1]));
  throw new HttpError(404, '見つかりません');
}

const ready = new WeakSet();

async function initDb(db) {
  if (ready.has(db)) return;
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  ready.add(db);
}

/** 知らせに載せる、API の名前。決まった形のパスだけを載せ、番号は伏せる（送られてきた文字をそのまま載せない） */
const apiName = (method, path) => (/^(?:GET|PUT|POST|HEAD|PATCH|DELETE)$/.test(method) && /^\/api\/[a-z-]{1,20}(?:\/[a-z-]{1,20}|\/\d+)?$/.test(path)
  ? `API（${method} ${path.replace(/\d+/, ':id')}）` : 'API');

async function handle(request, env) {
  const url = new URL(request.url);
  const ics = /^\/ics\/([^/]+)\.ics$/.exec(url.pathname);
  if (ics && request.method === 'GET') {
    try {
      await initDb(env.DB);
      return await serveIcs(env, request, ics[1]);
    } catch (e) {
      // ログには出さない。Workers Logs は、console の行にもアクセスされた URL（ここでは FEED_TOKEN 入り）を付けうるため。Discord には URL 抜きで知らせる
      recordError(env, '購読カレンダー（/ics）', e, { log: false });
      return text('Server error', 'text/plain; charset=utf-8', 500);
    }
  }
  // GET 以外や末尾に / の付いた /ics/… は、静的ファイルの配信に渡さない（渡した先の例外が、鍵入りの URL と一緒に記録されないように）
  if (url.pathname.startsWith('/ics/')) return text('Not found', 'text/plain; charset=utf-8', 404);
  if (!url.pathname.startsWith('/api/')) {
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
  }
  // CORS は許可しない（アプリは同じオリジンから配信される）。プリフライトは CORS ヘッダーなしで返し、ブラウザに拒否させる
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: SECURITY_HEADERS });
  try {
    await initDb(env.DB);
    return await route(env, request);
  } catch (e) {
    if (e instanceof HttpError) return json({ ok: false, error: e.message, ...(e.extra || {}) }, e.status);
    recordError(env, apiName(request.method, url.pathname), e);
    return json({ ok: false, error: 'サーバーでエラーが発生しました' }, 500);
  }
}

export default {
  /** Cron Triggers。失敗したら例外のまま返す（ダッシュボードの Cron の履歴に失敗として残る） */
  async scheduled(event, rawEnv) {
    const env = withErrors(rawEnv);
    try {
      await initDb(env.DB);
      await runScheduled(event.cron, env, now(env));
    } catch (e) {
      // 途中で控えた例外（メールの失敗など）が、ここまで上がってきたときは、もう一度は足さない
      for (const x of e instanceof AggregateError ? e.errors : [e]) if (!env.errors.some((r) => r.e === x)) recordError(env, '定時の処理', x);
      throw e;
    } finally {
      await sendErrors(env, now(env));
    }
  },

  async fetch(request, rawEnv, ctx) {
    const env = withErrors(rawEnv);
    const res = await handle(request, env);
    if (env.errors.length) {
      const sending = sendErrors(env, now(env));
      if (ctx) ctx.waitUntil(sending); // 応答を待たせずに、裏で送りきる
      else await sending; // テストなど、ctx が無いとき
    }
    return res;
  },
};
