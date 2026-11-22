// Discord 取り込みのうち、Claude Code のスケジュール済みタスク（AI 処理）とのやり取り（docs/DISCORD-IMPORT.md のフェーズ3）。
//   GET  /api/discord/pending   新しいメッセージの中間データと受付番号（batch）を渡す
//   POST /api/discord/import    受付番号と AI の出力（JSON）を受け取り、形を検査する（?dry=1 は検査と「何をするか」だけ）
// 認証は取り込み専用の鍵 DISCORD_IMPORT_TOKEN。締切データ全体の読み書き（APP_KEY）はできない。
//
// タスクの AI は他人が書いた文を読むため、文の中の指示に乗っ取られても被害が小さくなるようにする:
//   ・どのメッセージを渡したかは Worker が受付番号ごとに記録し、その範囲のメッセージにもとづく項目しか受け付けない
//   ・続きの位置は Worker が決める（AI から受け取った値では動かさない）
//   ・受け取る JSON は形と長さを厳しく検査する
import { HttpError } from './http.js';
import { collect } from './discord.js';
import { SAMPLE_BATCH, SAMPLE_EXPECT, SAMPLE_MESSAGES, SAMPLE_NOW } from './discord-sample.js';
import { dateStr, jstDow, timeStr } from './time.js';

export const DISCORD_IMPORT_SCHEMA = [
  // 受付番号ごとに、渡したメッセージ（ID と元メッセージID）と、取り込みが成功したら進める続きの位置を持つ
  'CREATE TABLE IF NOT EXISTS discord_batch (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, status TEXT NOT NULL, ids TEXT NOT NULL, cursors TEXT NOT NULL)',
];

export const BATCH_TTL = 6 * 3600; // 受付番号の有効期間（秒）
export const MAX_CONTENT = 3000; // 1件の本文・コメントの上限（文字）。超えた分は切る
export const MAX_TOTAL = 40000; // 1回に渡す中間データの上限（文字の合計）。超えた分は次の回に回す
const MAX_DEADLINES = 50;
const MAX_TEXT = 300;
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const CONF = ['high', 'medium', 'low'];

const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…（以下略）` : s);

/** AI に渡す形。添付は名前だけ、本文は上限で切る（転送用チャンネル上のIDは、締切との対応づけに使うので残す） */
function forAi(m) {
  return {
    message_id: m.message_id,
    kind: m.kind,
    channel: m.channel,
    origin_server: m.origin_server,
    comment: cut(m.comment, MAX_CONTENT),
    content: cut(m.content, MAX_CONTENT),
    attachments: m.attachments.map((a) => a.name),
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

/** GET /api/discord/pending */
export async function getPending(env, nowSec, url) {
  // ?sample=1 は架空のテストデータ（フェーズ3の確認用）。記録はせず、import でも dry=1 でしか受け付けない
  if (url.searchParams.get('sample') === '1') {
    return { ok: true, batch: SAMPLE_BATCH, sample: true, ...runDate(SAMPLE_NOW), count: SAMPLE_MESSAGES.length, more: false, messages: SAMPLE_MESSAGES.map(forAi), warnings: [] };
  }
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
    env.DB.prepare('DELETE FROM discord_batch WHERE created_at < ?').bind(nowSec - 30 * 86400), // 古い記録は30日で消す
    env.DB.prepare("INSERT INTO discord_batch (id, created_at, status, ids, cursors) VALUES (?, ?, 'pending', ?, ?)")
      .bind(batch, nowSec, JSON.stringify(ids), JSON.stringify(cursors)),
  ]);
  return { ok: true, batch, ...runDate(nowSec * 1000), count: picked.length, more, messages: picked, warnings: r.warnings };
}

const isStr = (v) => typeof v === 'string';
// ids は JSON から作った普通のオブジェクト。`in` だと constructor などの継承したキーも通るので、自身のキーだけを見る（Object.hasOwn）
const realDate = (s) => DAY_KEY.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

/**
 * AI の出力の形を検査する。問題をすべて並べて返す（タスクはそれを見て1回だけ作り直す）。
 * ids は受付番号で渡したメッセージ（message_id → 元メッセージID）
 */
export function validateResult(res, ids) {
  const p = [];
  const strArr = (v, name) => {
    if (!Array.isArray(v)) return p.push(`${name} は文字列の配列にしてください`);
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

/** 検査を通った期日つき項目を、締切データの項目の形にする（フェーズ4で追加する形。ここでは確認用に返すだけ） */
export function toItems(res, ids, nowSec) {
  return res.deadlines.map((d) => ({
    title: d.title.trim(),
    due: d.due_time ? `${d.due_date}T${d.due_time}:00+09:00` : `${d.due_date}T23:59:00+09:00`,
    allDay: !d.due_time,
    cat: 'その他',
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

/** 架空データの期待どおりか（フェーズ3の確認用）。ケースごとに合否と理由を返す */
export function checkSample(res) {
  return SAMPLE_EXPECT.map((c) => {
    const got = res.deadlines.filter((d) => d.message_id === c.message_id);
    const why = [];
    const dates = got.map((d) => d.due_date).sort();
    if (JSON.stringify(dates) !== JSON.stringify([...c.dates].sort())) why.push(`期日 ${JSON.stringify(dates)}（期待 ${JSON.stringify(c.dates)}）`);
    if (c.time && !got.some((d) => d.due_time === c.time)) why.push(`時刻 ${c.time} がない`);
    if (c.conf && !got.every((d) => d.confidence === c.conf)) why.push(`confidence が ${c.conf} でない`);
    if (c.note && !got.some((d) => isStr(d.note) && d.note.includes(c.note))) why.push(`note に「${c.note}」がない`);
    if (c.info && !res.summary.info_only.some((s) => s.includes(c.info))) why.push(`info_only に「${c.info}」がない`);
    return { case: c.case, ok: why.length === 0, ...(why.length ? { why } : {}) };
  });
}

/** POST /api/discord/import */
export async function postImport(env, nowSec, url, body) {
  const dry = url.searchParams.get('dry') === '1';
  if (!body || typeof body !== 'object' || !isStr(body.batch)) throw new HttpError(400, 'batch（受付番号）がありません');
  let ids;
  const sample = body.batch === SAMPLE_BATCH;
  if (sample) {
    if (!dry) throw new HttpError(400, '架空のテストデータは ?dry=1 でしか受け付けません');
    ids = Object.fromEntries(SAMPLE_MESSAGES.map((m) => [m.message_id, m.origin_message_id]));
  } else {
    const row = await env.DB.prepare('SELECT status, created_at, ids FROM discord_batch WHERE id = ?').bind(body.batch).first();
    if (!row) throw new HttpError(404, '受付番号が見つかりません');
    if (row.status !== 'pending') throw new HttpError(409, row.status === 'done' ? 'この受付番号は取り込み済みです' : 'この受付番号は新しい受付番号に置き換えられました。pending から取り直してください');
    if (nowSec - row.created_at > BATCH_TTL) throw new HttpError(409, '受付番号の有効期限が切れました。pending から取り直してください');
    ids = JSON.parse(row.ids);
  }
  const problems = validateResult(body.result, ids);
  if (problems.length) return { ok: false, valid: false, problems: problems.slice(0, 30) };
  if (!dry) throw new HttpError(501, '取り込み（投稿と締切の追加）はフェーズ4で使えるようになります。今は ?dry=1 で試してください');
  const items = toItems(body.result, ids, nowSec);
  return { ok: true, valid: true, dry: true, wouldAdd: items, ...(sample ? { sample: checkSample(body.result) } : {}) };
}
