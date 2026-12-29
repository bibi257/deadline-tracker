// Discord の転送用チャンネルから、前回の続きのメッセージを取り出す（docs/DISCORD-IMPORT.md のフェーズ2）。
// 常駐する Bot は使わず、Bot トークンで REST API の履歴を読むだけ。投稿は既存の webhook が行う（ここでは何も書き込まない）。
//
// 設定（すべて Worker のシークレット。チャンネルID・サーバー名はリポジトリに書かない）
//   DISCORD_BOT_TOKEN   Bot のトークン
//   DISCORD_CHANNELS    転送用チャンネル。「ID:表示名」をカンマで区切る（例: 123:締切,456:連絡）。表示名は省略できる
//   DISCORD_SERVERS     元のサーバーの対応表。「ID:表示名」をカンマで区切る。載っていないサーバーは ID のまま
//
// ログにはメッセージの本文を出さない（件数とエラーの種類だけ）。
import { DISCORD_TIMEOUT_MS } from './digest.js';
import { isTimeout } from './http.js';
import { dateStr, timeStr } from './time.js';

const API = 'https://discord.com/api/v10';
const DISCORD_EPOCH = 1420070400000n;
export const FIRST_RUN_HOURS = 24; // 初回（続きの位置がまだない）は過去24時間分
const PAGE_LIMIT = 100; // 1回の取得の最大件数（API の上限）
export const MAX_PAGES = 5; // 1チャンネルあたりの取得回数の上限（無料プランの外部呼び出し数に収める）
const RETRIES = 3;
const FORWARD = 1; // message_reference.type の「転送」
const SNOWFLAKE = /^\d{1,20}$/;

export const DISCORD_SCHEMA = [
  // チャンネルごとに、どのメッセージまで処理したか（last_id はそのチャンネルで最後に処理したメッセージID）
  'CREATE TABLE IF NOT EXISTS discord_cursor (channel TEXT PRIMARY KEY, last_id TEXT NOT NULL, at INTEGER NOT NULL)',
];

const get = (env, k) => (typeof env[k] === 'string' ? env[k].trim() : '');

/** 「ID:表示名,ID:表示名」を [{id, name}] に。ID の形でないものは捨てる */
export function parsePairs(text) {
  const out = [];
  for (const part of String(text || '').split(',')) {
    const s = part.trim();
    if (!s) continue;
    const i = s.indexOf(':');
    const id = (i < 0 ? s : s.slice(0, i)).trim();
    const name = (i < 0 ? '' : s.slice(i + 1)).trim();
    if (SNOWFLAKE.test(id)) out.push({ id, name: name || id });
  }
  return out;
}

/** 設定を読む。ok はトークンとチャンネルがそろっているか（値そのものは外に返さない） */
export function discordConfig(env) {
  const token = get(env, 'DISCORD_BOT_TOKEN');
  const channels = parsePairs(get(env, 'DISCORD_CHANNELS'));
  const servers = Object.fromEntries(parsePairs(get(env, 'DISCORD_SERVERS')).map((s) => [s.id, s.name]));
  return { token, channels, servers, ok: !!token && channels.length > 0 };
}

/** ミリ秒の時刻を、その時刻のメッセージIDの下限（snowflake）に */
export function snowflakeAt(ms) {
  const v = BigInt(Math.max(0, Math.floor(ms))) - DISCORD_EPOCH;
  return (v > 0n ? v << 22n : 0n).toString();
}

/** メッセージIDの大小（文字列のままだと桁数で狂うので BigInt で比べる） */
export const cmpId = (a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);

const jst = (iso) => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : `${dateStr(ms)} ${timeStr(ms)}`;
};

/** 回数制限（429）と一時的な失敗（5xx・通信エラー・時間切れ。本文の受信中も含む）は、間を空けて数回やり直す */
async function call(url, { token, fetchFn, sleep }) {
  let last;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    let res;
    try {
      res = await fetchFn(url, { headers: { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (deadline-tracker, 1)' }, signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS) });
      if (res.ok) return await res.json();
    } catch (e) {
      last = new Error(`Discord への接続に失敗しました（${isTimeout(e) ? '時間切れ' : e && e.name ? e.name : 'error'}）`);
      if (attempt < RETRIES) await sleep(2000 * (attempt + 1));
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      let wait = 2000 * (attempt + 1);
      if (res.status === 429) {
        const body = await res.json().catch(() => ({}));
        if (typeof body.retry_after === 'number') wait = Math.min(Math.ceil(body.retry_after * 1000), 30000);
      }
      last = new Error(`Discord の API が HTTP ${res.status} を返しました`);
      if (attempt < RETRIES) await sleep(wait);
      continue;
    }
    // 401・403・404 はやり直しても変わらない。原因が分かる言葉にする
    const why = { 401: 'Bot のトークンが違います', 403: 'Bot にこのチャンネルを読む権限がありません', 404: 'チャンネルが見つかりません' }[res.status];
    throw Object.assign(new Error(why ? `${why}（HTTP ${res.status}）` : `Discord の API が HTTP ${res.status} を返しました`), { status: res.status });
  }
  throw last;
}

/**
 * 1チャンネル分の、after より後のメッセージを古い順に返す。
 * 上限（MAX_PAGES 回）に達したら truncated: true（残りは次の実行で、続きの位置から取る）
 */
export async function fetchChannel(channelId, after, opts) {
  const all = [];
  let cursor = after;
  let truncated = false;
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) {
      truncated = true;
      break;
    }
    const list = await call(`${API}/channels/${channelId}/messages?after=${cursor}&limit=${PAGE_LIMIT}`, opts);
    if (!Array.isArray(list) || list.length === 0) break;
    // after を付けたときの並び順に頼らず、自分で古い順にそろえる
    list.sort((a, b) => cmpId(a.id, b.id));
    all.push(...list);
    cursor = list[list.length - 1].id;
    if (list.length < PAGE_LIMIT) break;
  }
  return { messages: all, truncated };
}

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
/** AI に渡せる画像の添付か（大きさの分からないもの・動画・PDF などは除く） */
const isImage = (a) => !!a && IMAGE_TYPES.includes(a.content_type) && a.width > 0 && a.height > 0;

const IMAGE_SIDES = [2000, 1400]; // 縮めるときの長い辺（px）。表の小さい字が読めるように、大きい方から試す
// 渡せる画像の上限（base64 にする前のバイト数）。base64 への変換は 0.7MB で約5ms・1.5MB で約12ms かかる（Node で計測）。無料プランの CPU 時間（10ms）に収める
export const IMAGE_MAX_BYTES = 700_000;

/** 応答の本文を読む。max バイトを超えたら、そこで読むのをやめて null */
async function readUpTo(res, max) {
  if (Number(res.headers.get('Content-Length')) > max) return null;
  const parts = [];
  let total = 0;
  for await (const part of res.body) { // 途中で抜けると、残りの受信は打ち切られる
    total += part.length;
    if (total > max) return null;
    parts.push(part);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

/**
 * メッセージに付いた n 番目（0 から）の添付画像を読む。{ type, bytes }。画像は保存しない。
 * 添付の URL は期限つきなので、メッセージを取り直して新しい URL を使う
 */
export async function fetchImage(env, messageId, n) {
  const cfg = discordConfig(env);
  if (!cfg.ok) throw new Error('Discord の設定がありません');
  const fetchFn = env.FETCH ?? fetch;
  const opts = { token: cfg.token, fetchFn, sleep: env.SLEEP ?? ((ms) => new Promise((r) => setTimeout(r, ms))) };
  let msg = null;
  for (const ch of cfg.channels) { // どのチャンネルのメッセージかは記録していないので、順に探す（ふつうは1〜2個）
    try {
      msg = await call(`${API}/channels/${ch.id}/messages/${messageId}`, opts);
      break;
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  const from = msg && isForwardMsg(msg) ? msg.message_snapshots[0].message : msg;
  const a = from && Array.isArray(from.attachments) ? from.attachments[n] : null;
  if (!isImage(a)) return null;
  const urls = [];
  const side = Math.max(a.width, a.height);
  if (side > IMAGE_SIDES[0] || a.size > IMAGE_MAX_BYTES) {
    // proxy_url は、大きさと形式を指定すると縮めて返す（公式の説明には無い）。使えなかったときのために、元の画像も候補に残す
    for (const max of IMAGE_SIDES) {
      const scale = Math.min(1, max / side);
      const u = new URL(a.proxy_url || a.url);
      u.searchParams.set('width', Math.max(1, Math.round(a.width * scale)));
      u.searchParams.set('height', Math.max(1, Math.round(a.height * scale)));
      u.searchParams.set('format', 'jpeg');
      urls.push(u);
    }
  }
  if (!(a.size > IMAGE_MAX_BYTES)) urls.push(new URL(a.url));
  for (const u of urls) {
    if (u.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(u.hostname)) continue;
    const res = await fetchFn(u.href, { redirect: 'manual', signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS) }).catch(() => null); // Bot のトークンは付けない
    const type = res && res.ok ? (res.headers.get('Content-Type') || '').split(';')[0] : '';
    if (!IMAGE_TYPES.includes(type)) continue;
    const bytes = await readUpTo(res, IMAGE_MAX_BYTES).catch(() => null); // 受信の途中で切れた・時間切れなら、次の候補を試す
    if (bytes) return { type, bytes };
  }
  throw new Error('画像を読めないか、大きすぎます');
}

/** 転送か、直接書いたメモかを見分けて、AI に渡す前の形（中間データ）にする。Bot・webhook の投稿は null */
export function toIntermediate(msg, channelName, servers) {
  if (!msg || typeof msg !== 'object' || (msg.author && msg.author.bot) || msg.webhook_id) return null;
  const ref = msg.message_reference || null;
  const snap = Array.isArray(msg.message_snapshots) && msg.message_snapshots[0] ? msg.message_snapshots[0].message || {} : null;
  const isForward = !!(ref && ref.type === FORWARD && snap);
  const files = (list) => (Array.isArray(list) ? list.map((a) => ({ name: String(a.filename || ''), url: String(a.url || ''), ...(isImage(a) ? { image: true } : {}) })) : []);
  const embedText = (list) => (Array.isArray(list) ? list.map((e) => [e.title, e.description].filter(Boolean).join('\n')).filter(Boolean).join('\n') : '');
  if (isForward) {
    const serverId = ref.guild_id ? String(ref.guild_id) : '';
    return {
      kind: 'forward',
      message_id: String(msg.id),
      origin_message_id: ref.message_id ? String(ref.message_id) : '',
      channel: channelName,
      origin_server: serverId ? servers[serverId] || serverId : '',
      // 転送時に添えたコメント。転送メッセージ自身の本文に入っていればそれを使い、別のメッセージで届いたら pairComments で付ける
      comment: String(msg.content || ''),
      content: String(snap.content || '') || embedText(snap.embeds),
      attachments: files(snap.attachments),
      origin_posted_at: snap.timestamp ? jst(snap.timestamp) : null,
      forwarded_at: jst(msg.timestamp),
      ...meta(msg),
    };
  }
  const content = String(msg.content || '');
  const attachments = files(msg.attachments);
  if (!content && attachments.length === 0) return null; // 本文も添付もない（スタンプだけ・システムの通知など）
  return {
    kind: 'memo',
    message_id: String(msg.id),
    origin_message_id: '',
    channel: channelName,
    origin_server: '',
    comment: '',
    content,
    attachments,
    origin_posted_at: null,
    forwarded_at: jst(msg.timestamp),
    ...meta(msg),
  };
}

// 組み合わせの判定だけに使う内部の値（中間データからは pairComments で消す）
const meta = (msg) => ({ _author: msg.author && msg.author.id ? String(msg.author.id) : '', _ms: Date.parse(msg.timestamp) });

export const PAIR_MS = 15 * 1000;

/**
 * 転送時に添えたコメントが、転送とは別のメッセージとして届く場合に備え、
 * 本文の空いた転送のすぐ後（同じ人・PAIR_MS 以内）のメモを、その転送のコメントにする。
 * どちらの形で届くかは実際の応答で確かめる（docs/DISCORD-IMPORT.md）。古い順に並んだ配列を受け取る
 */
export function pairComments(list) {
  const out = [];
  for (const it of list) {
    const prev = out[out.length - 1];
    if (it.kind === 'memo' && prev && prev.kind === 'forward' && !prev.comment && it.attachments.length === 0
      && it._author && it._author === prev._author && Math.abs(it._ms - prev._ms) <= PAIR_MS) {
      prev.comment = it.content;
      continue;
    }
    out.push(it);
  }
  return out.map(({ _author, _ms, ...rest }) => rest);
}

const isForwardMsg = (m) => !!(m.message_reference && m.message_reference.type === FORWARD && Array.isArray(m.message_snapshots) && m.message_snapshots.length);

/** 本文・添付・埋め込み・転送の中身のどれかがあるか */
function hasText(m) {
  const snap = Array.isArray(m.message_snapshots) && m.message_snapshots[0] ? m.message_snapshots[0].message || {} : {};
  const any = (o) => !!(o && (o.content || (Array.isArray(o.attachments) && o.attachments.length) || (Array.isArray(o.embeds) && o.embeds.length)));
  return any(m) || any(snap);
}

/** API が返した形のうち、値を除いた「どの欄があるか」だけ（転送の形を実際の応答で確かめるため。本文は返さない） */
export function shapeOf(msg) {
  const keys = (o) => (o && typeof o === 'object' ? Object.keys(o).sort() : null);
  const snap = Array.isArray(msg.message_snapshots) && msg.message_snapshots[0] ? msg.message_snapshots[0] : null;
  return {
    id: String(msg.id),
    keys: keys(msg),
    reference: msg.message_reference ? { ...msg.message_reference } : null, // ID と type だけで本文は入らない
    snapshot: snap ? { keys: keys(snap), message: keys(snap.message) } : null,
    contentLength: typeof msg.content === 'string' ? msg.content.length : null,
  };
}

/** チャンネルごとの続きの位置。なければ null */
export async function readCursors(env) {
  const { results } = await env.DB.prepare('SELECT channel, last_id FROM discord_cursor').all();
  return Object.fromEntries((results || []).map((r) => [r.channel, r.last_id]));
}

/** 続きの位置を保存する（出力がすべて成功したあとにだけ呼ぶ。フェーズ4で使う） */
export async function saveCursors(env, cursors, nowSec) {
  const stmts = Object.entries(cursors).map(([ch, id]) =>
    env.DB.prepare('INSERT INTO discord_cursor (channel, last_id, at) VALUES (?, ?, ?) ON CONFLICT(channel) DO UPDATE SET last_id = excluded.last_id, at = excluded.at')
      .bind(ch, id, nowSec));
  if (stmts.length) await env.DB.batch(stmts);
}

/**
 * 全チャンネルから前回の続きを取り出して、中間データにする。続きの位置は保存しない（呼んだ側が成功後に saveCursors する）。
 * since（ミリ秒）を渡すと、保存した位置を無視してその時刻から取る（手動の試し実行で、期間を指定するため）
 */
export async function collect(env, nowMs, { since = null, raw = false } = {}) {
  const cfg = discordConfig(env);
  if (!cfg.ok) return { ok: false, reason: cfg.token ? 'DISCORD_CHANNELS が未設定です' : 'DISCORD_BOT_TOKEN が未設定です' };
  const opts = { token: cfg.token, fetchFn: env.FETCH ?? fetch, sleep: env.SLEEP ?? ((ms) => new Promise((r) => setTimeout(r, ms))) };
  const saved = since === null ? await readCursors(env) : {};
  const firstAfter = snowflakeAt((since ?? nowMs - FIRST_RUN_HOURS * 3600 * 1000));
  const messages = [];
  const shapes = [];
  const cursors = {};
  const channels = [];
  const channelOf = {}; // 中間データのメッセージID → チャンネルID（中間データには入れない。続きの位置を決めるときだけ使う）
  let human = 0;
  let withText = 0;
  let emptyForward = 0;
  for (const ch of cfg.channels) {
    const after = saved[ch.id] || firstAfter;
    let got, truncated;
    try {
      ({ messages: got, truncated } = await fetchChannel(ch.id, after, opts));
    } catch (e) {
      throw new Error(`「${ch.name}」: ${e.message}`); // どのチャンネルで止まったか分かるように（ID ではなく表示名）
    }
    if (got.length) cursors[ch.id] = got[got.length - 1].id;
    const items = [];
    for (const m of got) {
      if (!(m.author && m.author.bot) && !m.webhook_id) {
        human++;
        if (hasText(m)) withText++;
        if (isForwardMsg(m) && !hasText(m)) emptyForward++;
      }
      if (raw) shapes.push(shapeOf(m));
      const it = toIntermediate(m, ch.name, cfg.servers);
      if (it) items.push(it);
    }
    const paired = pairComments(items);
    for (const it of paired) channelOf[it.message_id] = ch.id;
    messages.push(...paired);
    channels.push({ name: ch.name, fetched: got.length, used: paired.length, truncated, from: saved[ch.id] ? 'cursor' : since === null ? 'first-run' : 'since' });
  }
  // 中間データはチャンネルをまたいで、転送した順（ID 順）にそろえる
  messages.sort((a, b) => cmpId(a.message_id, b.message_id));
  const warnings = [];
  // Message Content Intent がオフだと、本文・添付・転送の中身が空で返る（エラーにはならない）。人の投稿が1件もなければ判断しない
  if (human > 0 && withText === 0) {
    warnings.push('取得したメッセージの本文がすべて空です。開発者ポータルの Bot の設定で Message Content Intent がオンか確かめてください');
  } else if (emptyForward > 0) {
    // Intent がオフでも、Bot に @ メンションしたメッセージだけは本文が見える。転送はもともと中身があるので、空なら伏せられている
    warnings.push(`中身が空の転送が${emptyForward}件あります。Message Content Intent がオンか確かめてください`);
  }
  return { ok: true, messages, cursors, channels, channelOf, warnings, ...(raw ? { shapes } : {}) };
}
