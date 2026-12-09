import { HttpError } from './http.js';
import { postDiscord } from './digest.js';
import { splitLines, withRecordRetry } from './discord-import.js';
import { dateStr, jstParts } from './time.js';

// notes_weekly.ok は送信の状態（NOTE_* の定数）。at は、印を取った時刻（送信中）・送信できた時刻（送信済み）
export const NOTES_WEEKLY_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS notes_weekly (week TEXT PRIMARY KEY, at INTEGER NOT NULL, ok INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS notes_weekly_fail (week TEXT NOT NULL, stage TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (week, stage, day))',
];

const WEEK = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SUMMARY_KEYS = ['kind', 'week', 'start', 'end', 'log_count', 'projects', 'highlights', 'decided_count', 'open_count', 'backfilled', 'late_logs'];
const FAILURE_KEYS = ['kind', 'week', 'stage'];
const STAGES = { generate: '生成', auth: '認証', limit: '利用上限', push: '保存', validate: '検査' };
const SECRET_TEXT = /https?:\/\/|\bghp_|\bgithub_pat_|\bsk-|discord\.com\/api\/webhooks|[A-Za-z0-9!#$%&'()*+,\-.\/:;<=>?@[\\\]^_`{|}~]{32,}/i;
const NOTE_OPEN = 0; // notes_weekly.ok: 未送信
const NOTE_SENT = 1; // 送信済み
const NOTE_SENDING = 2; // 送信中（送る前に印を取る）
const SENDING_STALE_SEC = 600; // 送信中の印が、この秒数より古ければ送信は止まったとみなして取り直す
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ownKeys = (v) => Object.keys(v).filter((k) => !SUMMARY_KEYS.includes(k));

function weekDates(week) {
  if (!WEEK.test(week)) return null;
  const year = Number(week.slice(0, 4));
  const number = Number(week.slice(6));
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() || 7) - 1) + (number - 1) * 7);
  const thursday = new Date(monday);
  thursday.setUTCDate(monday.getUTCDate() + 3);
  if (thursday.getUTCFullYear() !== year) return null;
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  return [monday.toISOString().slice(0, 10), sunday.toISOString().slice(0, 10)];
}

function validDate(s) {
  return typeof s === 'string' && DATE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
}

export function validateNotesWeekly(body) {
  const problems = [];
  if (!isObj(body)) return ['送信内容は JSON オブジェクトにしてください'];
  if (!['summary', 'failure'].includes(body.kind)) return ['kind は summary または failure にしてください'];
  const allowed = body.kind === 'summary' ? SUMMARY_KEYS : FAILURE_KEYS;
  for (const key of Object.keys(body)) if (!allowed.includes(key)) problems.push(`${key} は使えません`);
  if (typeof body.week !== 'string' || !WEEK.test(body.week) || !weekDates(body.week)) problems.push('week は実在する ISO 週（YYYY-Www）にしてください');
  if (body.kind === 'failure') {
    if (typeof body.stage !== 'string' || !Object.hasOwn(STAGES, body.stage)) problems.push('stage は generate・auth・limit・push・validate のどれかにしてください');
    return problems;
  }
  const dates = typeof body.week === 'string' ? weekDates(body.week) : null;
  for (const [key, expected] of [['start', dates && dates[0]], ['end', dates && dates[1]]]) {
    if (!validDate(body[key])) problems.push(`${key} は実在する日付にしてください`);
    else if (expected && body[key] !== expected) problems.push(`${key} は ${body.week} の${key === 'start' ? '月曜日' : '日曜日'}（${expected}）にしてください`);
  }
  for (const key of ['log_count', 'decided_count', 'open_count']) if (!Number.isInteger(body[key]) || body[key] < 0 || body[key] > 999) problems.push(`${key} は0〜999の整数にしてください`);
  for (const [key, max, itemMax] of [['projects', 10, 40], ['highlights', 3, 80]]) {
    const values = body[key];
    if (!Array.isArray(values)) { problems.push(`${key} は文字列の配列にしてください`); continue; }
    if (values.length > max) problems.push(`${key} は${max}件までにしてください`);
    values.forEach((value, i) => {
      if (typeof value !== 'string' || !value.trim()) problems.push(`${key}[${i}] は空でない文字列にしてください`);
      else {
        if (value.length > itemMax) problems.push(`${key}[${i}] は${itemMax}文字までにしてください`);
        if (/[\u0000-\u001f\u007f]/.test(value)) problems.push(`${key}[${i}] に制御文字は使えません`);
        if (SECRET_TEXT.test(value)) problems.push(`${key}[${i}] に URL または秘密らしい文字列は使えません`);
      }
    });
  }
  const backfilled = body.backfilled === undefined ? [] : body.backfilled;
  if (!Array.isArray(backfilled)) problems.push('backfilled は週番号の配列にしてください');
  else {
    if (backfilled.length > 8) problems.push('backfilled は8件までにしてください');
    const seen = new Set();
    backfilled.forEach((w, i) => {
      if (typeof w !== 'string' || !WEEK.test(w) || !weekDates(w)) problems.push(`backfilled[${i}] は実在する ISO 週にしてください`);
      else if (seen.has(w)) problems.push(`backfilled[${i}] の週が重複しています`);
      else seen.add(w);
    });
  }
  const lateLogs = body.late_logs === undefined ? [] : body.late_logs;
  if (!Array.isArray(lateLogs)) problems.push('late_logs は配列にしてください');
  else {
    if (lateLogs.length > 8) problems.push('late_logs は8件までにしてください');
    const seen = new Set();
    lateLogs.forEach((x, i) => {
      if (!isObj(x) || Object.keys(x).some((k) => !['week', 'count'].includes(k))) { problems.push(`late_logs[${i}] は week と count のオブジェクトにしてください`); return; }
      if (typeof x.week !== 'string' || !WEEK.test(x.week) || !weekDates(x.week)) problems.push(`late_logs[${i}].week は実在する ISO 週にしてください`);
      else if (seen.has(x.week)) problems.push(`late_logs[${i}].week の週が重複しています`);
      else seen.add(x.week);
      if (!Number.isInteger(x.count) || x.count < 0 || x.count > 999) problems.push(`late_logs[${i}].count は0〜999の整数にしてください`);
    });
  }
  return problems;
}

function buildText(body, detail) {
  if (body.kind === 'failure') return `⚠️ claude-notes の週次まとめ（${body.week}）を作れませんでした：${STAGES[body.stage]}`;
  const dates = body.week && weekDates(body.week);
  const [, sm, sd] = (body.start || dates?.[0] || '0000-00-00').split('-').map(Number);
  const [, em, ed] = (body.end || dates?.[1] || '0000-00-00').split('-').map(Number);
  const lines = [`## 🗒️ claude-notes 週次まとめ（${body.week}・${sm}/${sd}〜${em}/${ed}）`, `ログ ${body.log_count}件｜${body.projects.join('・')}`];
  if (detail !== 'counts' && body.highlights.length) lines.push('**要点**', ...body.highlights.map((x) => `- ${x}`));
  lines.push(`決まったこと ${body.decided_count}件・未解決 ${body.open_count}件`, `まとめ：https://github.com/bibi257/claude-notes/blob/main/summary/weekly/${body.week}.md`);
  if (body.backfilled?.length) lines.push(`遡って作成：${body.backfilled.map((w) => w.slice(6)).map((w) => `W${w}`).join('・')}`);
  if (body.late_logs?.length) lines.push(`追記あり：${body.late_logs.map((x) => `${x.week.slice(6)}（${x.count}件）`).join('・').replace(/(\d{2})（/g, 'W$1（')}`);
  return lines.join('\n');
}

export async function getNotesWeekly(env, url) {
  const week = url.searchParams.get('week');
  if (!week || !WEEK.test(week) || !weekDates(week)) throw new HttpError(400, 'week は実在する ISO 週（YYYY-Www）にしてください');
  const row = await env.DB.prepare('SELECT at, ok FROM notes_weekly WHERE week = ?').bind(week).first();
  return { ok: true, week, sent: !!(row && row.ok === NOTE_SENT), at: row ? row.at : null };
}

export async function postNotesWeekly(env, nowSec, url, body) {
  const problems = validateNotesWeekly(body);
  if (problems.length) return { status: 422, body: { ok: false, problems } };
  const text = buildText(body, env.NOTES_DIGEST_DETAIL);
  const wouldPost = splitLines(text).map((content) => ({ content, allowed_mentions: { parse: [] } }));
  if (url.searchParams.get('dry') === '1') return { status: 200, body: { ok: true, dry: true, wouldPost: wouldPost.map((x) => x.content) } };
  const rawHook = typeof env.DISCORD_WEBHOOK_URL === 'string' ? env.DISCORD_WEBHOOK_URL.trim() : '';
  if (!/^https:\/\/(?:[a-z]+\.)?discord(?:app)?\.com\/api\/webhooks\/\S+$/.test(rawHook)) throw new HttpError(400, 'DISCORD_WEBHOOK_URL が未設定か URL の形が正しくありません');
  const day = dateStr(nowSec * 1000);
  if (body.kind === 'summary') {
    await env.DB.prepare('INSERT OR IGNORE INTO notes_weekly (week, at, ok) VALUES (?, ?, ?)').bind(body.week, nowSec, NOTE_OPEN).run();
    // 送信中の印を取ってから送る。同時に来た2つ目は取れないので送らない（二重投稿を防ぐ）。
    // 印が古いまま残った（送信の途中で止まった）ときだけ、10分たってから取り直せる
    const claim = await env.DB.prepare('UPDATE notes_weekly SET ok = ?, at = ? WHERE week = ? AND (ok = ? OR (ok = ? AND at < ?))')
      .bind(NOTE_SENDING, nowSec, body.week, NOTE_OPEN, NOTE_SENDING, nowSec - SENDING_STALE_SEC).run();
    if (!claim.meta.changes) {
      const row = await env.DB.prepare('SELECT ok FROM notes_weekly WHERE week = ?').bind(body.week).first();
      // 別の要求が送信中なら、送れていないと返す（送信済みなら 200 で skipped）
      if (row && row.ok === NOTE_SENDING) return { status: 409, body: { ok: false, error: '同じ週のまとめを送信中です。少し待ってから送り直してください' } };
      return { status: 200, body: { ok: true, skipped: true } };
    }
  } else {
    const result = await env.DB.prepare('INSERT OR IGNORE INTO notes_weekly_fail (week, stage, day, at) VALUES (?, ?, ?, ?)').bind(body.week, body.stage, day, nowSec).run();
    if (!result.meta.changes) return { status: 200, body: { ok: true, skipped: true } };
  }
  try {
    await postDiscord(rawHook, wouldPost, { fetchFn: env.FETCH ?? fetch, ...(env.SLEEP ? { sleep: env.SLEEP } : {}) });
  } catch (e) {
    // 送れなかったら記録を戻す（次の回にもう一度送れるように）
    if (body.kind === 'summary') await env.DB.prepare('UPDATE notes_weekly SET ok = ? WHERE week = ?').bind(NOTE_OPEN, body.week).run();
    else await env.DB.prepare('DELETE FROM notes_weekly_fail WHERE week = ? AND stage = ? AND day = ?').bind(body.week, body.stage, day).run();
    throw new HttpError(502, e.message);
  }
  // 投稿は済んでいる。ここの記録が失敗しても成功として返す（500 を返すと呼び出し側がすぐ送り直して二重投稿になるため。失敗はログに残す）。
  // ただし記録が失敗すると印は「送信中」のまま残るので、古くなった（SENDING_STALE_SEC）後に送り直されると二重投稿の余地は残る
  if (body.kind === 'summary') {
    // 一時的な失敗は短い間隔で再試行する（上限まで失敗したら印は「送信中」のまま残る。その限界は notes-weekly.test.js に固定してある）
    const sleep = env.SLEEP ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    await withRecordRetry(() => env.DB.prepare('UPDATE notes_weekly SET ok = ?, at = ? WHERE week = ?').bind(NOTE_SENT, nowSec, body.week).run(), sleep)
      .catch((e) => { console.error('週次まとめの送信済みの記録に失敗しました', e.message); });
  }
  return { status: 200, body: { ok: true } };
}

export async function notesWeeklySent(env, week) {
  const row = await env.DB.prepare('SELECT ok FROM notes_weekly WHERE week = ?').bind(week).first();
  return !!(row && row.ok === NOTE_SENT);
}

export function previousIsoWeek(nowSec) {
  const p = jstParts(nowSec * 1000);
  const d = new Date(Date.UTC(p.y, p.mo - 1, p.d));
  d.setUTCDate(d.getUTCDate() - 7);
  const thursday = new Date(d);
  thursday.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const y = thursday.getUTCFullYear();
  const jan4 = new Date(Date.UTC(y, 0, 4));
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() || 7) - 1));
  const week = 1 + Math.round((thursday - monday) / (7 * 86400000)); // 木曜で数える（ISO 週は木曜の年・週で決まる）
  return `${y}-W${String(week).padStart(2, '0')}`;
}
