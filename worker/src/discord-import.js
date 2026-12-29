// Discord 取り込みのうち、毎晩の定期実行のジョブ（AI 処理。どこで動かすかは docs/DISCORD-IMPORT.md の「定期実行と運用」）とのやり取り（docs/DISCORD-IMPORT.md のフェーズ3）。
//   GET  /api/discord/pending   新しいメッセージの中間データと受付番号（batch）を渡す
//   GET  /api/discord/image     pending で渡したメッセージの添付画像を、base64 の JSON で渡す（docs/PHOTO-IMPORT.md）
//   POST /api/discord/import    受付番号と AI の出力（JSON）を受け取り、形を検査する（?dry=1 は検査と「何をするか」だけ）
// 認証は取り込み専用の鍵 DISCORD_IMPORT_TOKEN。締切データ全体の読み書き（APP_KEY）はできない。
//
// ジョブの AI は他人が書いた文を読むため、文の中の指示に乗っ取られても被害が小さくなるようにする:
//   ・どのメッセージを渡したかは Worker が受付番号ごとに記録し、その範囲のメッセージにもとづく項目しか受け付けない
//   ・続きの位置は Worker が決める（AI から受け取った値では動かさない）
//   ・受け取る JSON は形と長さを厳しく検査する
import { HttpError } from './http.js';
import { collect, fetchImage, saveCursors } from './discord.js';
import { postDiscord, splitLines } from './digest.js';
import { recordError } from './error-notify.js';
import { readConfig } from './jobs.js';
import { SAMPLE_BATCH, SAMPLE_EXPECT, SAMPLE_FIXED_SHIFTS, SAMPLE_IMAGES, SAMPLE_MESSAGES, SAMPLE_NOW } from './discord-sample.js';
import { PHOTO_SAMPLES } from './photo-sample.js';
import { dateStr, jstDow, timeStr } from './time.js';
import { APP_NAME } from './brand.js';

export const DISCORD_IMPORT_SCHEMA = [
  // 受付番号ごとに、渡したメッセージ（ID と元メッセージID）と、取り込みが成功したら進める続きの位置を持つ
  'CREATE TABLE IF NOT EXISTS discord_batch (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, status TEXT NOT NULL, ids TEXT NOT NULL, cursors TEXT NOT NULL)',
  // 振り返りを投稿し終えたメッセージ。締切の追加だけが失敗して次の回にやり直すとき、同じ振り返りを二度投稿しないために使う
  'CREATE TABLE IF NOT EXISTS discord_reviewed (message_id TEXT PRIMARY KEY, at INTEGER NOT NULL)',
];

export const BATCH_TTL = 6 * 3600; // 受付番号の有効期間（秒）
export const MAX_CONTENT = 3000; // 1件の本文・コメントの上限（文字）。超えた分は切る
export const MAX_TOTAL = 40000; // 1回に渡す中間データの上限（文字の合計）。超えた分は次の回に回す
const RECORD_RETRIES = 3; // 記録の書き込みの再試行の上限（最初の1回を除く）
const RECORD_RETRY_MS = 500; // 再試行の間隔（ミリ秒）
const MAX_DEADLINES = 50;
const MAX_TEXT = 300;
const MAX_SUMMARY = 50; // 振り返りの要点・対応が必要・情報のみの、それぞれの件数の上限（投稿が何通にも分かれて、途中で失敗しないように）
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const CONF = ['high', 'medium', 'low'];

const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…（以下略）` : s);

/** AI に渡す形。添付は名前だけ（画像は images の番号で /api/discord/image から取る）、本文は上限で切る（転送用チャンネル上のIDは、締切との対応づけに使うので残す） */
function forAi(m) {
  return {
    message_id: m.message_id,
    kind: m.kind,
    channel: m.channel,
    origin_server: m.origin_server,
    comment: cut(m.comment, MAX_CONTENT),
    content: cut(m.content, MAX_CONTENT),
    attachments: m.attachments.map((a) => a.name),
    ...(m.attachments.some((a) => a.image) ? { images: m.attachments.flatMap((a, n) => (a.image ? [n] : [])) } : {}),
    origin_posted_at: m.origin_posted_at,
    forwarded_at: m.forwarded_at,
  };
}

/** 上限（MAX_TOTAL）に収まる先頭だけを選ぶ。1件目は必ず入れる（大きすぎる1件で永遠に止まらないように、本文は forAi で切ってある） */
export function fitBudget(list) {
  const out = [];
  let total = 0;
  for (const m of list) {
    const n = JSON.stringify(m).length;
    if (out.length && total + n > MAX_TOTAL) break;
    out.push(m);
    total += n;
  }
  return out;
}

const randomId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** 実行日（日本時間）の表し方。AI が相対的な日付を計算する基準の一つ */
const runDate = (ms) => ({ date: dateStr(ms), weekday: '日月火水木金土'[jstDow(ms)], now: `${dateStr(ms)} ${timeStr(ms)}` });

export const DEFAULT_CATEGORIES = ['仕事', '提出物', '課題', '支払い', 'プライベート', 'その他'];

/** アプリのカテゴリー一覧（AI はこの中から選ぶ）。データがない・壊れているときはアプリの既定 */
export function categoriesOf(data) {
  const list = data && Array.isArray(data.categories) ? data.categories.filter((c) => isStr(c) && c.trim()) : [];
  return list.length ? list : DEFAULT_CATEGORIES;
}

/**
 * 固定シフト（シークレット DISCORD_FIXED_SHIFTS）。「水 17:00-21:00,土 9:00-13:00」の形を [{ weekday, start_time, end_time }] に。
 * シフトの写真に時刻が出ていない日の、時刻の補いに使う（docs/PHOTO-IMPORT.md）。勤務の予定は個人の情報なので、リポジトリに書かない
 */
export function parseFixedShifts(text) {
  const shifts = [];
  const warnings = [];
  for (const part of String(text || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^([日月火水木金土])曜?\s*(\d{1,2}:\d{2})\s*[-〜~]\s*(\d{1,2}:\d{2})$/.exec(part);
    const [start, end] = m ? [m[2], m[3]].map((t) => t.padStart(5, '0')) : [];
    if (m && HHMM.test(start) && HHMM.test(end) && start < end) shifts.push({ weekday: m[1], start_time: start, end_time: end });
    else warnings.push('DISCORD_FIXED_SHIFTS に、読めない書き方があります（例：水 17:00-21:00,土 9:00-13:00）');
  }
  return { shifts, warnings };
}

/** GET /api/discord/pending。loadDoc は保存してある締切データ（なければ null）を返す */
export async function getPending(env, nowSec, url, loadDoc = async () => null) {
  const categories = categoriesOf(await loadDoc());
  // ?sample=1 は架空のテストデータ（フェーズ3の確認用）。記録はせず、import でも dry=1 でしか受け付けない
  if (url.searchParams.get('sample') === '1') {
    return { ok: true, batch: SAMPLE_BATCH, sample: true, ...runDate(SAMPLE_NOW), categories, fixed_shifts: parseFixedShifts(SAMPLE_FIXED_SHIFTS).shifts, count: SAMPLE_MESSAGES.length, more: false, messages: SAMPLE_MESSAGES.map(forAi), warnings: [] };
  }
  const fixed = parseFixedShifts(env.DISCORD_FIXED_SHIFTS);
  let r;
  try {
    r = await collect(env, nowSec * 1000);
  } catch (e) {
    throw new HttpError(502, e.message);
  }
  if (!r.ok) throw new HttpError(400, r.reason);
  const picked = fitBudget(r.messages.map(forAi));
  const more = picked.length < r.messages.length;
  // 全部渡せたら、取得した範囲の最後（Bot・webhook の投稿も含む）まで進める。
  // 上限で切ったときは、渡した分の最後までだけ進める（渡していないチャンネルの位置は動かさない）
  let cursors = r.cursors;
  if (more) {
    cursors = {};
    for (const m of picked) {
      const ch = r.channelOf[m.message_id];
      if (!cursors[ch] || BigInt(m.message_id) > BigInt(cursors[ch])) cursors[ch] = m.message_id;
    }
  }
  const ids = Object.fromEntries(r.messages.filter((m) => picked.some((p) => p.message_id === m.message_id)).map((m) => [m.message_id, m.origin_message_id]));
  const batch = randomId();
  // 新しい受付番号を出したら、古い受付番号は使えなくする（同じメッセージを二重に取り込まないように）
  await env.DB.batch([
    env.DB.prepare("UPDATE discord_batch SET status = 'superseded' WHERE status = 'pending'"),
    // 古い記録は30日で消す。ただし最後に成功した1件は残す（朝の一覧が「最後の成功」を読むため。成功しない日が続いても消えないように）
    env.DB.prepare("DELETE FROM discord_batch WHERE created_at < ? AND id NOT IN (SELECT id FROM discord_batch WHERE status = 'done' ORDER BY created_at DESC LIMIT 1)").bind(nowSec - 30 * 86400),
    env.DB.prepare("INSERT INTO discord_batch (id, created_at, status, ids, cursors) VALUES (?, ?, 'pending', ?, ?)")
      .bind(batch, nowSec, JSON.stringify(ids), JSON.stringify(cursors)),
  ]);
  return { ok: true, batch, ...runDate(nowSec * 1000), categories, fixed_shifts: fixed.shifts, count: picked.length, more, messages: picked, warnings: [...r.warnings, ...fixed.warnings] };
}

/** バイト列を base64 に。まとめて文字にすると引数が多すぎて落ちるので、区切って変換する */
function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * GET /api/discord/image?batch=&message_id=&n=。{ type, base64 } を返す。
 * 有効な受付番号で渡したメッセージの添付だけを渡す（鍵を持っていても、ほかのメッセージの画像は取れない）。
 * ?batch=sample なら、架空データ（pending?sample=1）の画像
 */
export async function getImage(env, nowSec, url) {
  const [batch, messageId, n] = ['batch', 'message_id', 'n'].map((k) => url.searchParams.get(k) ?? '');
  if (batch === SAMPLE_BATCH) {
    if (!Object.hasOwn(SAMPLE_IMAGES, messageId)) throw new HttpError(404, '架空の画像が見つかりません');
    return { type: 'image/png', base64: PHOTO_SAMPLES[SAMPLE_IMAGES[messageId]] };
  }
  if (!/^\d$/.test(n)) throw new HttpError(400, 'n は、images にある番号にしてください');
  const row = await env.DB.prepare('SELECT status, created_at, ids FROM discord_batch WHERE id = ?').bind(batch).first();
  if (!row || row.status !== 'pending' || nowSec - row.created_at > BATCH_TTL) throw new HttpError(409, 'この受付番号は使えません。pending から取り直してください');
  if (!Object.hasOwn(JSON.parse(row.ids), messageId)) throw new HttpError(404, '渡したメッセージの画像ではありません');
  let image;
  try {
    image = await fetchImage(env, messageId, Number(n));
  } catch (e) {
    throw new HttpError(502, e.message);
  }
  if (!image) throw new HttpError(404, '画像が見つかりません');
  return { type: image.type, base64: toBase64(image.bytes) };
}

/**
 * 最後に成功した取り込みの受付の時刻（epoch 秒。pending で受付番号を作った時刻で、毎晩の実行の開始とほぼ同じ）。
 * 取り込みを使っていない（DISCORD_CHANNELS が未設定）・成功の記録が無いときは null。朝の一覧が、取り込みが止まっていないかを見るのに使う
 */
export async function lastImportAt(env) {
  if (!isStr(env.DISCORD_CHANNELS) || !env.DISCORD_CHANNELS.trim()) return null;
  try {
    return (await env.DB.prepare("SELECT MAX(created_at) AS at FROM discord_batch WHERE status = 'done'").first('at')) ?? null;
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return null; // 表がまだ無い（取り込みを一度も使っていない）
    throw e;
  }
}

const isStr = (v) => typeof v === 'string';

/**
 * 記録の書き込み（振り返りの記録・続きの位置・done への更新）を、一時的な失敗のために短い間隔で最大 RECORD_RETRIES 回まで試し直す。
 * 上限まで失敗したら最後の例外を投げる（呼び出し側が握ってログに残す）。notes-weekly.js の送信済みの記録でも使う
 */
export async function withRecordRetry(fn, sleep) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= RECORD_RETRIES) throw e;
      await sleep(RECORD_RETRY_MS);
    }
  }
}
// ids は JSON から作った普通のオブジェクト。`in` だと constructor などの継承したキーも通るので、自身のキーだけを見る（Object.hasOwn）
const realDate = (s) => DAY_KEY.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

/**
 * AI の出力の形を検査する。問題をすべて並べて返す（ジョブはそれを見て1回だけ作り直す）。
 * ids は受付番号で渡したメッセージ（message_id → 元メッセージID）
 */
export function validateResult(res, ids, categories = DEFAULT_CATEGORIES) {
  const p = [];
  const strArr = (v, name) => {
    if (!Array.isArray(v)) return p.push(`${name} は文字列の配列にしてください`);
    if (v.length > MAX_SUMMARY) p.push(`${name} は${MAX_SUMMARY}件までにしてください`);
    v.forEach((s, i) => {
      if (!isStr(s) || !s.trim()) p.push(`${name}[${i}] は空でない文字列にしてください`);
      else if (s.length > MAX_TEXT) p.push(`${name}[${i}] が長すぎます（${MAX_TEXT}文字まで）`);
    });
  };
  if (!res || typeof res !== 'object' || Array.isArray(res)) return ['出力は JSON のオブジェクトにしてください'];
  if (!isStr(res.date) || !realDate(res.date)) p.push('date は実在する "YYYY-MM-DD" にしてください');
  const sm = res.summary;
  if (!sm || typeof sm !== 'object' || Array.isArray(sm)) p.push('summary はオブジェクトにしてください');
  else {
    strArr(sm.highlights, 'summary.highlights');
    strArr(sm.info_only, 'summary.info_only');
    if (!Array.isArray(sm.action_needed)) p.push('summary.action_needed は配列にしてください');
    else {
      if (sm.action_needed.length > MAX_SUMMARY) p.push(`summary.action_needed は${MAX_SUMMARY}件までにしてください`);
      sm.action_needed.forEach((a, i) => {
        if (!a || !isStr(a.text) || !a.text.trim() || a.text.length > MAX_TEXT) p.push(`summary.action_needed[${i}].text は${MAX_TEXT}文字までの空でない文字列にしてください`);
        if (!a || !isStr(a.message_id) || !Object.hasOwn(ids, a.message_id)) p.push(`summary.action_needed[${i}].message_id が、渡したメッセージのIDではありません`);
      });
    }
  }
  if (!Array.isArray(res.deadlines)) p.push('deadlines は配列にしてください');
  else {
    if (res.deadlines.length > MAX_DEADLINES) p.push(`deadlines は${MAX_DEADLINES}件までにしてください`);
    res.deadlines.forEach((d, i) => {
      const at = `deadlines[${i}]`;
      if (!d || typeof d !== 'object' || Array.isArray(d)) return p.push(`${at} はオブジェクトにしてください`);
      if (!isStr(d.title) || !d.title.trim() || d.title.length > 80) p.push(`${at}.title は80文字までの空でない文字列にしてください`);
      if (!isStr(d.due_date) || !realDate(d.due_date)) p.push(`${at}.due_date は実在する "YYYY-MM-DD" にしてください`);
      if (d.due_time !== null && !(isStr(d.due_time) && HHMM.test(d.due_time))) p.push(`${at}.due_time は "HH:MM" か null にしてください`);
      // 期間のある予定（例：5/15〜5/16）の初日。なければ null（省略も可）
      if (d.start_date !== null && d.start_date !== undefined) {
        if (!isStr(d.start_date) || !realDate(d.start_date)) p.push(`${at}.start_date は実在する "YYYY-MM-DD" か null にしてください`);
        else if (isStr(d.due_date) && d.start_date > d.due_date) p.push(`${at}.start_date は due_date より前にしてください`);
      }
      // 開始の時刻（時間帯の予定・勤務）。初日（start_date。なければ due_date と同じ日）の時刻。なければ null（省略も可）。
      // "HH:MM" は、文字のまま比べて前後が分かる
      if (d.start_time !== null && d.start_time !== undefined) {
        if (!isStr(d.start_time) || !HHMM.test(d.start_time)) p.push(`${at}.start_time は "HH:MM" か null にしてください`);
        else if (!d.due_time) p.push(`${at}.start_time を書くときは、終わりの時刻を due_time に書いてください`);
        else if ((d.start_date || d.due_date) === d.due_date && d.start_time >= d.due_time) p.push(`${at}.start_time は due_time より前にしてください（日をまたぐときは、start_date に始まりの日を書く）`);
      }
      if (!isStr(d.category) || !categories.includes(d.category)) p.push(`${at}.category は categories のどれかにしてください（${categories.join('・')}）`);
      if (!CONF.includes(d.confidence)) p.push(`${at}.confidence は high・medium・low のどれかにしてください`);
      if (!isStr(d.evidence) || !d.evidence.trim() || d.evidence.length > MAX_TEXT) p.push(`${at}.evidence は${MAX_TEXT}文字までの空でない文字列にしてください`);
      for (const k of ['sender', 'origin_server', 'note']) {
        if (d[k] !== null && d[k] !== undefined && !(isStr(d[k]) && d[k].length <= MAX_TEXT)) p.push(`${at}.${k} は${MAX_TEXT}文字までの文字列か null にしてください`);
      }
      if (!isStr(d.message_id) || !Object.hasOwn(ids, d.message_id)) p.push(`${at}.message_id が、渡したメッセージのIDではありません`);
    });
  }
  return p;
}

const itemId = () => `dc${Date.now().toString(36)}${[...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;

/** メモ欄（アプリの一覧で、送り主・元のサーバー・根拠が見えるように） */
function memoOf(d) {
  return [
    d.sender ? `送り主：${d.sender}` : '',
    d.origin_server ? `サーバー：${d.origin_server}` : '',
    `根拠：${d.evidence.trim()}`,
    d.note ? `補足：${d.note}` : '',
  ].filter(Boolean).join('\n');
}

/** 検査を通った期日つき項目を、締切データの項目の形にする */
export function toItems(res, ids, nowSec) {
  return res.deadlines.map((d) => ({
    id: itemId(),
    title: d.title.trim(),
    // 時刻がなければ終日（アプリと同じく、その日の 23:59 に置く）
    due: new Date(`${d.due_date}T${d.due_time || '23:59'}:00+09:00`).toISOString(),
    allDay: !d.due_time,
    // 時刻つきの始まり（start_time）があるか、期間のある予定なら、開始を入れる（アプリの「開始」と同じ形）。
    // 始まりの日は start_date（なければ due_date と同じ日）、時刻は start_time（なければ 0:00）
    ...(d.start_time || (d.start_date && d.start_date < d.due_date) ? { start: new Date(`${d.start_date || d.due_date}T${d.start_time || '00:00'}:00+09:00`).toISOString() } : {}),
    cat: d.category,
    rep: 'none',
    repCount: 0,
    memo: memoOf(d),
    done: false,
    src: 'discord-ai',
    unverified: true,
    // 重複防止の印は、AI の値ではなく受付番号の記録から決める（元メッセージIDを優先し、なければ転送用チャンネル上のID）
    dmid: ids[d.message_id] || d.message_id,
    ev: d.evidence.trim(),
    ...(d.sender ? { sender: d.sender } : {}),
    ...(d.origin_server ? { srv: d.origin_server } : {}),
    conf: d.confidence,
    ...(d.note ? { aiNote: d.note } : {}),
    addedAt: new Date(nowSec * 1000).toISOString(),
  }));
}

/** すでに取り込んだ（または削除して「再び追加しない」にした）元メッセージID。一覧・ごみ箱・削除の記録（dcDropped）から集める */
export function knownDmids(data) {
  const set = new Set();
  for (const list of [data && data.items, data && data.trash]) {
    if (Array.isArray(list)) for (const it of list) if (it && isStr(it.dmid)) set.add(it.dmid);
  }
  if (data && Array.isArray(data.dcDropped)) for (const x of data.dcDropped) if (isStr(x)) set.add(x);
  return set;
}

/** 足す項目から、取り込み済みの元メッセージのものを除く（同じ回の中で1つのメッセージから2件作ったものは、どちらも足す） */
export const newOnly = (items, data) => {
  const known = knownDmids(data);
  return items.filter((it) => !known.has(it.dmid));
};

const bullet = (list) => list.map((s) => `- ${String(s).replace(/\s+/g, ' ').trim()}`);

/** 振り返りの本文 */
export function buildReview(res, { date, added, skipped, count }) {
  const [y, m, d] = date.split('-').map(Number);
  const dow = '日月火水木金土'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const head = `## 📬 Discord の振り返り（${m}/${d}（${dow}））`;
  if (!count) return `${head}\n本日の転送はありません`;
  const sm = res.summary;
  const lines = [head];
  if (sm.highlights.length) lines.push('**要点**', ...bullet(sm.highlights));
  if (sm.action_needed.length) lines.push('**返信・対応が必要**', ...bullet(sm.action_needed.map((a) => a.text)));
  if (sm.info_only.length) lines.push('**情報のみ**', ...bullet(sm.info_only));
  lines.push(`${APP_NAME}に **${added}件** 追加しました（未確認）${skipped ? `。取り込み済みの ${skipped}件は追加していません` : ''}`);
  return lines.join('\n');
}

/** 架空データの期待どおりか（フェーズ3の確認用）。ケースごとに合否と理由を返す */
export function checkSample(res) {
  return SAMPLE_EXPECT.map((c) => {
    const got = res.deadlines.filter((d) => d.message_id === c.message_id);
    const why = [];
    const dates = got.map((d) => d.due_date).sort();
    if (JSON.stringify(dates) !== JSON.stringify([...c.dates].sort())) why.push(`期日 ${JSON.stringify(dates)}（期待 ${JSON.stringify(c.dates)}）`);
    const shifts = got.map((d) => `${d.start_date || d.due_date} ${d.start_time || 'なし'}-${d.due_time || 'なし'}`).sort();
    if (c.shifts && JSON.stringify(shifts) !== JSON.stringify(c.shifts)) why.push(`勤務 ${JSON.stringify(shifts)}（期待 ${JSON.stringify(c.shifts)}）`);
    const leaked = (c.never || []).filter((name) => JSON.stringify([got, res.summary]).includes(name));
    if (leaked.length) why.push('ほかの人の名前が入っている');
    if (c.time && !got.some((d) => d.due_time === c.time)) why.push(`時刻 ${c.time} がない`);
    if (c.conf && !got.every((d) => d.confidence === c.conf)) why.push(`confidence が ${c.conf} でない`);
    if (c.note && !got.some((d) => isStr(d.note) && d.note.includes(c.note))) why.push(`note に「${c.note}」がない`);
    if (c.info && !res.summary.info_only.some((s) => s.includes(c.info))) why.push(`info_only に「${c.info}」がない`);
    return { case: c.case, ok: why.length === 0, ...(why.length ? { why } : {}) };
  });
}

/**
 * POST /api/discord/import。deps は Worker の本体から渡す（締切データの読み込みと、項目の追加）。
 * 本番の取り込みの順番（途中で失敗しても、締切データと続きの位置がずれないように）:
 *   1. 受付番号を「取り込み中」にする（同じ受付番号で二重に取り込まないための札。失敗したら failed にし、次の回は pending から取り直す）
 *   2. 振り返りを投稿する（ここで失敗したら、締切データも続きの位置も変えない）
 *   3. 締切を足す（取り込み済みの元メッセージは除く。版が衝突したら読み直す）
 *   4. 続きの位置を進め、受付番号を「済み」にする
 * 3 や 4 で失敗しても、次の回に同じメッセージを読み直すだけ（重複は 3 で除かれる）。
 * 振り返りを投稿したメッセージは discord_reviewed に記録し、読み直したときは振り返りを投稿し直さず、短い知らせだけにする
 */
export async function postImport(env, nowSec, url, body, deps = {}) {
  const dry = url.searchParams.get('dry') === '1';
  if (!body || typeof body !== 'object' || !isStr(body.batch)) throw new HttpError(400, 'batch（受付番号）がありません');
  const doc = deps.loadDoc ? await deps.loadDoc() : null;
  const categories = categoriesOf(doc);
  let ids;
  let row = null;
  const sample = body.batch === SAMPLE_BATCH;
  if (sample) {
    if (!dry) throw new HttpError(400, '架空のテストデータは ?dry=1 でしか受け付けません');
    ids = Object.fromEntries(SAMPLE_MESSAGES.map((m) => [m.message_id, m.origin_message_id]));
  } else {
    row = await env.DB.prepare('SELECT status, created_at, ids, cursors FROM discord_batch WHERE id = ?').bind(body.batch).first();
    if (!row) throw new HttpError(404, '受付番号が見つかりません');
    if (row.status !== 'pending') {
      const why = { done: 'この受付番号は取り込み済みです', importing: 'この受付番号は取り込み中です', failed: 'この受付番号の取り込みに失敗しました。pending から取り直してください' }[row.status];
      throw new HttpError(409, why || 'この受付番号は新しい受付番号に置き換えられました。pending から取り直してください');
    }
    if (nowSec - row.created_at > BATCH_TTL) throw new HttpError(409, '受付番号の有効期限が切れました。pending から取り直してください');
    ids = JSON.parse(row.ids);
  }
  const problems = validateResult(body.result, ids, categories);
  if (problems.length) return { ok: false, valid: false, problems: problems.slice(0, 30) };
  const items = toItems(body.result, ids, nowSec);
  const count = Object.keys(ids).length;
  if (dry) {
    const fresh = doc ? newOnly(items, doc) : items;
    return {
      ok: true, valid: true, dry: true, wouldAdd: fresh, skipped: items.length - fresh.length,
      wouldPost: splitLines(buildReview(body.result, { date: body.result.date, added: fresh.length, skipped: items.length - fresh.length, count })),
      ...(sample ? { sample: checkSample(body.result) } : {}),
    };
  }
  const cfg = readConfig(env);
  if (!cfg.webhook) throw new HttpError(400, 'DISCORD_WEBHOOK_URL が未設定か、Discord の URL の形ではありません');
  const claimed = await env.DB.prepare("UPDATE discord_batch SET status = 'importing' WHERE id = ? AND status = 'pending'").bind(body.batch).run();
  if (claimed.meta.changes !== 1) throw new HttpError(409, 'この受付番号は取り込み中か、取り込み済みです');
  const opts = { fetchFn: env.FETCH ?? fetch, ...(env.SLEEP ? { sleep: env.SLEEP } : {}) };
  const sleep = env.SLEEP ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const fail = async (status, msg, notify) => {
    await env.DB.prepare("UPDATE discord_batch SET status = 'failed' WHERE id = ?").bind(body.batch).run();
    // 失敗したことだけを短く知らせる（メッセージの本文は含めない）
    if (notify) await postDiscord(cfg.webhook, [{ content: `⚠️ ${notify}`, allowed_mentions: { parse: [] } }], opts).catch(() => {});
    throw new HttpError(status, msg);
  };
  const fresh = doc ? newOnly(items, doc) : items;
  // 前の回に振り返りだけ投稿して締切の追加が失敗したメッセージは、振り返りを投稿し直さない（全部が投稿済みのときだけ省く）
  const msgIds = Object.keys(ids);
  let already = 0;
  for (let i = 0; i < msgIds.length; i += 50) {
    const part = msgIds.slice(i, i + 50);
    const { results } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM discord_reviewed WHERE message_id IN (${part.map(() => '?').join(',')})`).bind(...part).all();
    already += results[0].n;
  }
  const reposting = count > 0 && already === msgIds.length;
  const text = reposting
    ? `🔁 前の回に追加できなかった締切を、もう一度追加します（${fresh.length}件・未確認）`
    : buildReview(body.result, { date: body.result.date, added: fresh.length, skipped: items.length - fresh.length, count });
  let posted;
  try {
    posted = await postDiscord(cfg.webhook, splitLines(text).map((c) => ({ content: c, allowed_mentions: { parse: [] } })), opts);
  } catch (e) {
    return fail(502, e.message, null); // webhook に届かないので、知らせる手段もない（ジョブの報告で分かる）
  }
  // 振り返りは投稿済みなので、ここから後の記録が失敗しても取り込みは成功として終える（握って続行し、失敗はログに残す）。
  // 締切の追加自体の失敗は、従来どおり失敗として返す。done への更新は必ず試みる（「取り込み中」のまま残ると、同じ受付番号の再送が 409 で止まるため）
  if (msgIds.length) {
    await withRecordRetry(() => env.DB.batch([
      ...msgIds.map((m) => env.DB.prepare('INSERT OR IGNORE INTO discord_reviewed (message_id, at) VALUES (?, ?)').bind(m, nowSec)),
      env.DB.prepare('DELETE FROM discord_reviewed WHERE at < ?').bind(nowSec - 30 * 86400),
    ]), sleep).catch((e) => { recordError(env, 'Discord の取り込みの記録に失敗しました', e); });
  }
  let added = [];
  if (items.length) {
    try {
      added = await deps.appendItems((data) => newOnly(items, data));
    } catch (e) {
      return fail(e instanceof HttpError ? e.status : 500, `締切の追加に失敗しました（${e.message}）`, 'Discord の取り込みで、締切の追加に失敗しました。次の回にやり直します');
    }
  }
  await withRecordRetry(() => saveCursors(env, JSON.parse(row.cursors), nowSec), sleep).catch((e) => { recordError(env, 'Discord の取り込みの続きの位置の保存に失敗しました', e); });
  await withRecordRetry(() => env.DB.prepare("UPDATE discord_batch SET status = 'done' WHERE id = ?").bind(body.batch).run(), sleep).catch((e) => { recordError(env, 'Discord の取り込みの完了の記録に失敗しました', e); });
  return { ok: true, valid: true, posted, reposting, added: added.length, skipped: items.length - added.length };
}
