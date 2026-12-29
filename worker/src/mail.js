// 締切の一覧を、自分宛てのメールで送る（Claude のルーティンが Gmail から読む）。
// 本文の作り方は deadline-data の send_feed_mail.py と同じ。送信は SMTP ではなく Gmail API（OAuth）で行う。
//
// 件名は「【期日帳】M/D（曜）の予定と締切」で固定し、ルーティンはこの件名で検索する（名前は brand.js の APP_NAME）。
// 対象日は実行時刻(JST)で決める: 15時以降なら翌日分、それより前なら当日分。
// 前日の夜（20:23）と当日の早朝（5:23）の2回送る。
// 朝7:57のルーティンは、最新の1通（ふだんは早朝の分）の「■ 今日が締切（N件）」「■ 期限切れ（N件）」の件数を見て通知する。早朝の分の見出しは変えないこと。
import { addDaysStr, cmpStr, dateStr, diffDays, jstParts, timeStr } from './time.js';
import { APP_NAME } from './brand.js';
import { isTimeout } from './http.js';
import { summarizeWebclassMemoForMail } from './webclass-sync.js';

export const SUBJECT_PREFIX = `【${APP_NAME}】`;
const DOW = ['日', '月', '火', '水', '木', '金', '土'];
const TOP_N = 5;
// おすすめの順番で使うカテゴリの重み（無いカテゴリは0）
const CAT_WEIGHT = { 考査: 15, 課題: 10, サブスクなど: -20 };

const parseDate = (s) => { const [y, m, d] = s.split('-').map(Number); return { y, m, d }; };
const jp = (date) => {
  const { y, m, d } = parseDate(date);
  return `${m}/${d}（${DOW[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}）`;
};

/** 対象日（"YYYY-MM-DD"）。mode は today / tomorrow / auto（15時以降は翌日） */
export function targetDate(nowMs, mode = 'auto') {
  const today = dateStr(nowMs);
  if (mode === 'tomorrow' || (mode === 'auto' && jstParts(nowMs).h >= 15)) return addDaysStr(today, 1);
  return today;
}

export const subjectFor = (target) => `${SUBJECT_PREFIX}${jp(target)}の予定と締切`;

// 題名に改行があると、1件の行が崩れるため空白にする（場所・メモと同じ扱い）
const oneLine = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ');

/** 送る時点でまだ間に合う、今夜の締切か（前日の夜に送る翌日分のメールだけで使う）。時刻の無い終日の締切は、その日の終わり（23:59）まで間に合うので入れる */
const isTonight = (e, nowMs) => e.due_date === dateStr(nowMs) && (!e.due_time || e.due_time > timeStr(nowMs));

/** 「あと3時間」。時刻の無い終日の締切は、残りの時間を書かないので空文字 */
function hoursLeft(e, nowMs) {
  if (!e.due_time) return '';
  const h = Math.floor((Date.parse(`${e.due_date}T${e.due_time}:00+09:00`) - nowMs) / 3600000);
  return h >= 1 ? `あと${h}時間` : 'あと1時間未満';
}

/** 締切1件の行。末尾に（N日超過）（あとN日）を付ける。remaining を渡すと、代わりにそれを付ける（空文字なら何も付けない） */
function line(e, today, remaining) {
  let when = jp(e.due_date) + (e.due_time ? ` ${e.due_time}` : ' 終日');
  if (e.start_date === e.due_date && e.start_time && e.due_time) {
    when = `${jp(e.due_date)} ${e.start_time}〜${e.due_time}`; // 同じ日の時間帯は日付を1つにする
  } else if (e.start_date) {
    when = `${jp(e.start_date)}${e.start_time ? ` ${e.start_time}` : ''} 〜 ${when}`;
  }
  const mark = e.recurring ? '🔁 ' : '';
  let extra = '';
  if (remaining !== undefined) extra = remaining && `（${remaining}）`;
  else if (today && e.due_date < today) extra = `（${diffDays(today, e.due_date)}日超過）`;
  else if (today && e.due_date > today) extra = `（あと${diffDays(e.due_date, today)}日）`;
  let s = `- ${mark}${oneLine(e.title)} ［${oneLine(e.category)}］ ${when}${extra}`;
  if (e.repeat) s += ` ／${oneLine(e.repeat)}`;
  if (typeof e.place === 'string' && e.place) s += `\n    場所： ${oneLine(e.place)}`;
  if (typeof e.memo === 'string' && e.memo) s += `\n    メモ： ${oneLine(summarizeWebclassMemoForMail(e.memo))}`;
  return s;
}

/**
 * おすすめの順番の点数と理由（null は順番に出さない）。基本の点：今夜が締切 200 ＞ 期限切れ 105〜150 ＞ 当日 80〜90 ＞ 3日以内 30〜50 ＞ 7日以内 13〜16。
 * これに、カテゴリの重みと定期予定の減点を足す。nowMs は、前日の夜に送る翌日分のときだけ渡す
 */
function score(e, target, nowMs) {
  const d = diffDays(e.due_date, target);
  let s;
  let why;
  if (nowMs !== undefined && isTonight(e, nowMs)) {
    s = 200; // まだ間に合うのは今夜だけなので、期限切れより先に出す
    why = ['今夜が締切', hoursLeft(e, nowMs)].filter(Boolean).join('・');
  } else if (d < 0) {
    s = 100 + Math.min(-d * 5, 50);
    why = `${-d}日超過`;
  } else if (d === 0) {
    s = 80;
    why = nowMs === undefined ? '今日が締切' : `${jp(target)}が締切`;
    if (e.due_time) {
      const h = parseInt(e.due_time.slice(0, 2), 10);
      s += Math.max(0, 10 - Math.max(0, h - 8)); // 午前の締切ほど先に
      why += `（${e.due_time}）`;
    }
  } else if (d <= 3) {
    s = 60 - d * 10;
    why = `あと${d}日`;
  } else if (d <= 7) {
    s = 20 - d;
    why = `あと${d}日`;
  } else {
    return null;
  }
  if (e.recurring) s -= 10;
  const w = CAT_WEIGHT[e.category ?? ''] ?? 0;
  if (w) {
    s += w;
    if (w > 0) why += `・${oneLine(e.category)}を優先`;
  }
  return { s, why };
}

function prioritySection(items, target, nowMs) {
  const rows = [];
  for (const e of items) {
    const r = score(e, target, nowMs);
    if (r) rows.push({ s: r.s, why: r.why, e });
  }
  rows.sort((a, b) => (b.s - a.s) || cmpStr(a.e.due_date, b.e.due_date) || cmpStr(a.e.title, b.e.title));
  const out = [`■ おすすめの順番（上位${TOP_N}件）`];
  if (!rows.length) out.push('- 急ぎのものはありません');
  // 締切日を付けるのは、あと◯日の行だけ（期限切れ・今日が締切は理由に日付の意味が出ているので付けない）
  rows.slice(0, TOP_N).forEach((r, i) => {
    const d = diffDays(r.e.due_date, target);
    const dayText = d > 0 ? `${jp(r.e.due_date)}・` : '';
    out.push(`${i + 1}. ${oneLine(r.e.title)} ［${oneLine(r.e.category)}］ … ${dayText}${r.why}`);
  });
  out.push('');
  return out;
}

/**
 * メール本文。feed は buildFeed の結果、target は "YYYY-MM-DD"。feed.items は buildFeed の順（締切日順）で並んでいること（節の並びがそれに頼っている）。
 * opts.nowMs は送る時刻。対象日より前の日のときだけ使い（翌日分）、当日分では渡しても本文は変わらない。翌日分では、まだ間に合う今夜の締切を期限切れと分けて先頭に出し、「今日」を日付で書く。
 * opts.webclassFailures（未解消かつ3回以上の WebClass 取り込み失敗の配列）・opts.webclassStale（取り込みが止まっていることの1行）は、あるときだけ末尾に足す（無ければ従来と1文字も変わらない）。
 */
export function buildMailBody(feed, target, opts = {}) {
  const items = feed.items ?? [];
  const nowMs = Number.isFinite(opts.nowMs) && dateStr(opts.nowMs) < target ? opts.nowMs : undefined; // 翌日分のときだけ値を持つ
  const tonight = nowMs === undefined ? [] : items.filter((e) => isTonight(e, nowMs));
  const over = items.filter((e) => e.due_date < target && !tonight.includes(e));
  const today = items.filter((e) => e.due_date === target);
  const during = items.filter((e) => e.start_date && e.start_date <= target && target < e.due_date);
  const week = addDaysStr(target, 7);
  const soon = items.filter((e) => target < e.due_date && e.due_date <= week && !during.includes(e));
  // 8日より先の締切（期間中の予定は「期間中」の節に出ているので除く）。feed の範囲（range_end）より先は、feed に入っていても出さない
  const rangeEnd = feed.range_end;
  const later = items.filter((e) => e.due_date > week && (!rangeEnd || e.due_date <= rangeEnd) && !during.includes(e));

  const out = [`${jp(target)}の予定と締切（${APP_NAME}より自動送信）`];
  if (nowMs !== undefined) out.push(`※ 前日の夜に送っています。「あと◯日」「◯日超過」は ${jp(target)} から数えた日数です。`);
  out.push('');
  // 件数には、自動完了の予定（締切を過ぎると自動で完了になる）を数えない。あれば「＋自動完了N件」と分けて書く
  const countText = (rows) => {
    const auto = rows.filter((e) => e.auto_complete === true).length;
    return auto ? `${rows.length - auto}件＋自動完了${auto}件` : `${rows.length}件`;
  };
  if (tonight.length) {
    out.push(`■ 今夜が締切（${countText(tonight)}）`);
    out.push(...tonight.map((e) => line(e, target, hoursLeft(e, nowMs))));
    out.push('');
  }
  // 今日の一手（印の付いた締切。印が無ければ何も足さない＝今までの本文と変わらない）
  const picks = items.filter((e) => e.pick === target);
  if (picks.length) {
    out.push(`■ 今日の一手（${picks.length}件）`);
    out.push(...picks.map((e) => line(e, target, tonight.includes(e) ? hoursLeft(e, nowMs) : undefined)));
    out.push('');
  }
  out.push(...prioritySection(items, target, nowMs));
  const section = (title, rows) => {
    out.push(`■ ${title}（${countText(rows)}）`);
    if (rows.length) out.push(...rows.map((e) => line(e, target)));
    else out.push('- なし');
    out.push('');
  };
  section(nowMs === undefined ? '今日が締切' : `${jp(target)}が締切`, today);
  section('期限切れ', over);
  section('期間中', during);
  section('今後7日間の締切', soon);
  // 8日以降は、件数と締切日の範囲（早い方〜遅い方。同じ日だけなら1つ）を見出しに書く。
  // feed の範囲（range_end）までしか載せていないので、その日付も「※…まで」で書く。無ければ節ごと出さない
  if (later.length) {
    const dues = later.map((e) => e.due_date);
    const first = dues.reduce((a, b) => (b < a ? b : a));
    const last = dues.reduce((a, b) => (b > a ? b : a));
    const range = first === last ? jp(first) : `${jp(first)}〜${jp(last)}`;
    const limit = rangeEnd ? `　※${jp(rangeEnd)}まで` : '';
    out.push(`■ 8日以降（${countText(later)}）${range}${limit}`);
    out.push(...later.map((e) => line(e, target)));
    out.push('');
  }
  const wcFails = Array.isArray(opts.webclassFailures) ? opts.webclassFailures.filter((x) => typeof x === 'string' && x.trim()) : [];
  if (wcFails.length) {
    out.push(`■ WebClass取り込みの未解消エラー（${wcFails.length}件）`);
    for (const f of wcFails) out.push(`- ${oneLine(f)}`);
    out.push('※ 原因が解消して正常に同期されると、この表示は自動で消えます（容量警告の場合は不要な完了項目の整理等が必要です）。');
    out.push('');
  }
  if (opts.webclassStale) out.push(opts.webclassStale, '');
  out.push('-- ');
  out.push(`この日付： ${target} ／ データ更新： ${feed.source_updated_at || '不明'}`);
  out.push('このメールは deadline-tracker の Cloudflare Worker が自動で送っています。返信不要です。');
  return out.join('\n');
}

// ---- メッセージの組み立て（RFC 5322 / MIME） ----

const encoder = new TextEncoder();

function toBase64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** URL 向けの base64（Gmail API の raw） */
export const toBase64Url = (bytes) => toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** 日本語を含むヘッダーの値（RFC 2047）。1語が75文字を超えないよう、45バイトごとに文字の切れ目で分ける */
export function encodeHeader(text) {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words = [];
  let cur = [];
  let bytes = 0;
  for (const ch of text) {
    const b = encoder.encode(ch);
    if (bytes + b.length > 45) {
      words.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(...b);
    bytes += b.length;
  }
  if (cur.length) words.push(cur);
  return words.map((w) => `=?UTF-8?B?${toBase64(Uint8Array.from(w))}?=`).join('\r\n ');
}

/** 宛先・差出人のアドレス。改行や制御文字が混ざっていたら使わない（ヘッダーへの混入を防ぐ） */
export function cleanAddress(v) {
  const a = typeof v === 'string' ? v.trim() : '';
  return /^[^@\s<>",;:\\]+@[^@\s<>",;:\\]+\.[^@\s<>",;:\\]+$/.test(a) ? a : '';
}

/** 送信するメッセージ全体（RFC 5322）。本文は UTF-8 の base64 */
export function buildRawMessage({ from, to, subject, body, date, messageId }) {
  const b64 = toBase64(encoder.encode(body.replace(/\r?\n/g, '\r\n')));
  const lines = b64.match(/.{1,76}/g) ?? [];
  const headers = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date(date).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${messageId}@deadline-tracker>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  return `${headers.join('\r\n')}\r\n\r\n${lines.join('\r\n')}\r\n`;
}

// ---- Gmail API ----

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);
// 送信（POST）は、処理されなかったとわかる 429 だけやり直す。5xx・通信エラー・時間切れは届いた可能性があり、やり直すと同じメールを2通送るため
const SEND_RETRY_STATUS = new Set([429]);
// Google の応答を待つ上限。送信はやり直さないので、届いたのに失敗と扱うことが減るように Discord（15秒）より長く待つ。
// 認証を3回・送信を3回やり直しても、Cron の実行時間の上限（15分）に収まる
export const GOOGLE_TIMEOUT_MS = 30_000;

/** 設定（シークレット）を読む。そろっていなければ ok が false */
export function gmailConfig(env) {
  const get = (k) => (typeof env[k] === 'string' ? env[k].trim() : '');
  const to = cleanAddress(get('MAIL_TO'));
  const from = cleanAddress(get('MAIL_FROM')) || to;
  const cfg = {
    clientId: get('GOOGLE_CLIENT_ID'), clientSecret: get('GOOGLE_CLIENT_SECRET'), refreshToken: get('GOOGLE_REFRESH_TOKEN'), to, from,
  };
  return { ...cfg, ok: !!(cfg.clientId && cfg.clientSecret && cfg.refreshToken && to), anySet: !!(cfg.clientId || cfg.clientSecret || cfg.refreshToken || get('MAIL_TO')) };
}

/** 一時的な失敗をやり直す。statuses に入る状態と、通信エラー（onError）だけをやり直す */
async function withRetry(fn, { sleep, retries, statuses = RETRY_STATUS, onError = true }) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(2000);
    try {
      const res = await fn();
      if (!statuses.has(res.status)) return res;
      last = new Error(`HTTP ${res.status}`);
      last.status = res.status; // 呼び出し元が、状態で判定できるように
    } catch (e) {
      if (!onError) throw e;
      last = e;
    }
  }
  throw last;
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return {};
  }
}

/** リフレッシュトークンから、メール送信用のアクセストークンを受け取る。エラー文に認証情報を含めない */
export async function getAccessToken(cfg, { fetchFn, sleep, retries }) {
  const res = await withRetry(async () => {
    const r = await fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: cfg.refreshToken,
      }).toString(),
      signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    });
    // 本文もここで読む。受信の途中の時間切れを、接続の失敗と同じくやり直すため（受け取り直しても害はない）
    const j = await r.json().catch((e) => {
      if (r.ok && isTimeout(e)) throw e;
      return {};
    });
    return { ok: r.ok, status: r.status, j };
  }, { sleep, retries }).catch((e) => {
    // HTTP 応答があった失敗（withRetry が status を入れて投げる）は、切り分けできるようステータスを含める。接続自体の失敗は従来の文
    if (e && e.status) throw new Error(`Google の認証サーバーがエラーを返しました（HTTP ${e.status}）`);
    throw new Error(`Google の認証サーバーに接続できませんでした${isTimeout(e) ? '（時間切れ）' : ''}`);
  });
  const { j } = res;
  if (!res.ok || !j.access_token) {
    const code = typeof j.error === 'string' ? j.error.slice(0, 40) : `HTTP ${res.status}`;
    const hint = code === 'invalid_grant'
      ? '。リフレッシュトークンが無効です（取り消し・期限切れ。OAuth 同意画面が「テスト」のままだと7日で切れます）'
      : code === 'invalid_client' ? '。クライアント ID かシークレットが違います' : '';
    throw new Error(`Google の認証に失敗しました（${code}）${hint}`);
  }
  return j.access_token;
}

/** メールを1通送る。送れたら Gmail のメッセージ ID を返す */
export async function sendGmail(cfg, { subject, body, nowMs, messageId }, { fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), retries = 2 } = {}) {
  const token = await getAccessToken(cfg, { fetchFn, sleep, retries });
  const raw = toBase64Url(encoder.encode(buildRawMessage({ from: cfg.from, to: cfg.to, subject, body, date: nowMs, messageId })));
  let res;
  try {
    res = await withRetry(() => fetchFn(SEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw }),
      signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    }), { sleep, retries, statuses: SEND_RETRY_STATUS, onError: false });
  } catch (e) {
    // 429 が続いたときは、つながらなかったのではなく上限に達している（withRetry は最後の HTTP 状態を status に入れて投げる）
    if (e && e.status === 429) throw new Error('Gmail の送信が上限に達しました（HTTP 429）。しばらくしてから、もう一度お試しください');
    if (isTimeout(e)) throw new Error('Gmail から応答がありませんでした（時間切れ。届いている可能性があります）');
    throw new Error('Gmail に接続できませんでした');
  }
  const j = await readJson(res); // 成功の応答が来ていれば、本文を読めなくても（時間切れを含む）送信済みとして扱う
  if (!res.ok) {
    const msg = typeof j?.error?.message === 'string' ? j.error.message.slice(0, 150) : '';
    throw new Error(`Gmail への送信に失敗しました（HTTP ${res.status}${msg ? `: ${msg}` : ''}）`);
  }
  return j.id ?? null;
}
