// サーバーのエラーを、通知用とは別の Webhook（シークレット DISCORD_ERROR_WEBHOOK_URL）で Discord に知らせる。未設定なら何も送らない。
//
// 使い方：入口（index.js の fetch・scheduled）が withErrors で「エラーの控え」を env に付け、処理の途中の recordError がそこへ足し、
// 最後に入口が sendErrors でまとめて送る。途中では送らないので、応答や処理を遅らせない。
//
// 送るのは、起きた場所の名前とエラーの種類だけ。URL（/ics/ には鍵が入る）・締切の内容は送らない（詳しい内容は Workers Logs で見る）。
import { postDiscord, splitLines, webhookUrl } from './digest.js';
import { dateStr, timeStr } from './time.js';

const SAME_SEC = 6 * 3600; // 同じエラーは、6時間に1回だけ知らせる
const TOTAL_SEC = 3600;
const TOTAL_MAX = 10; // 別々のエラーが続いても、1時間に10通まで
const DB_WAIT_MS = 3000; // 回数の記録（D1）を待つ上限。D1 が落ちていても知らせられるように、待ちすぎない

const errorWebhook = (env) => webhookUrl(env.DISCORD_ERROR_WEBHOOK_URL);

/** エラー用の Webhook が使えるか（ok・invalid・unset。値は返さない） */
export const errorWebhookState = (env) => (errorWebhook(env) ? 'ok' : env.DISCORD_ERROR_WEBHOOK_URL ? 'invalid' : 'unset');

/** 1回の実行のあいだだけ使う、エラーの控えを付けた env */
export const withErrors = (env) => Object.create(env, { errors: { value: [] } });

/**
 * エラーを控える（ログにも出す）。label は、起きた場所の名前（利用者が読む言葉。入力された値を入れない）。
 * log: false は、ログに出さないとき（ログの行に URL の鍵が付きうる /ics/ だけ）。
 * 戻り値は、エラー用の Webhook で知らせる予定か（false なら、呼び出し元が今までどおり知らせる）
 */
export function recordError(env, label, e, { log = true } = {}) {
  if (log) console.error(label, e);
  if (!env.errors) return false; // 入口を通らずに呼ばれた（送る人がいない）
  env.errors.push({ label, e, log });
  return !!errorWebhook(env);
}

/**
 * エラーの説明。文をそのまま使うのは、この Worker が組み立てた文（Discord・Google・Gmail で始まる）と D1 の文だけ。
 * ほかの例外の文には、締切の内容が入ることがある（JSON の解析のエラーは、元のデータの一部を含む）ので、種類とコードの場所だけにする
 */
export function describeError(e) {
  const message = String((e && e.message) ?? '');
  if (/^(?:D1_|Discord |Google |Gmail )/.test(message)) return message.split('\n')[0].slice(0, 200);
  const at = /^\s+at (?:async )?(?:([\w.$<>]+) (?:\[as [\w.$]+\] )?\()?(?:[^\s()]*\/)?([\w.-]+:\d+:\d+)\)?$/m.exec(String((e && e.stack) ?? ''));
  const name = e && typeof e.name === 'string' && /^\w+$/.test(e.name) ? e.name : 'Error';
  return at ? `${name}（${at[1] ? `${at[1]} ` : ''}${at[2]}）` : name;
}

// 回数の控え。D1 が使えないときの代わりと、上限を超えたあとに D1 へ書き続けないため。Worker が起動し直すと消える（D1 のほうは残る）
const memory = new WeakMap(); // env.DB → Map(キー → { n, until })

const within = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })]).finally(() => clearTimeout(timer));
};

/** key の現在の回数を確認する（D1 には書かない）。期限切れなら 0 */
async function peek(env, key, t) {
  if (!memory.has(env.DB)) memory.set(env.DB, new Map());
  const map = memory.get(env.DB);
  for (const [k, v] of map) if (v.until <= t) map.delete(k);
  const cached = map.get(key);
  if (cached) return cached.n;
  try {
    const row = await within(env.DB.prepare('SELECT n, until FROM limits WHERE k = ?1').bind(key).first(), DB_WAIT_MS);
    if (row && row.until > t) {
      map.set(key, { n: row.n, until: row.until });
      return row.n;
    }
  } catch { /* D1 が使えないときはメモリ上の回数だけで判断 */ }
  return 0;
}

/** key の、windowSec 秒の間の回数を1つ進めて返す。max を超えていたら、D1 には書かない */
async function hit(env, key, t, windowSec, max) {
  if (!memory.has(env.DB)) memory.set(env.DB, new Map());
  const map = memory.get(env.DB);
  for (const [k, v] of map) if (v.until <= t) map.delete(k);
  let cur = map.get(key) ?? { n: 0, until: t + windowSec };
  if (cur.n >= max) return cur.n + 1;
  cur = { n: cur.n + 1, until: cur.until };
  map.set(key, cur); // D1 を待つ前に進める（同時に来た要求が、同じ回数にならないように）
  try {
    const row = await within(env.DB.prepare(
      'INSERT INTO limits (k, n, until) VALUES (?1, 1, ?2) ON CONFLICT(k) DO UPDATE SET n = CASE WHEN until <= ?3 THEN 1 ELSE n + 1 END, until = CASE WHEN until <= ?3 THEN ?2 ELSE until END RETURNING n, until',
    ).bind(key, t + windowSec, t).first(), DB_WAIT_MS);
    cur = { n: row.n, until: row.until };
    map.set(key, cur);
  } catch { /* D1 が使えない。この Worker の中の回数だけで抑える */ }
  return cur.n;
}

const sendOpts = (env) => ({ fetchFn: env.FETCH ?? fetch, ...(env.SLEEP ? { sleep: env.SLEEP } : {}) });
const bodiesOf = (text) => splitLines(text).map((content) => ({ content, allowed_mentions: { parse: [] } }));

/** 控えたエラーをまとめて送る。例外は投げない（元の応答や処理を壊さないため）。送れなかったことは、もう一度は知らせない */
export async function sendErrors(env, nowSec) {
  const hook = errorWebhook(env);
  if (!hook || !env.errors.length) return;
  try {
    // 1時間上限に既に達しているときは、個別エラーを「通知済み扱い」にせず終わる（#266）
    if (await peek(env, 'err:*', nowSec) >= TOTAL_MAX) return;
    const seen = new Set();
    const candidates = [];
    for (const { label, e } of env.errors) {
      const line = `- **${label}**：${describeError(e)}`;
      if (seen.has(line)) continue;
      seen.add(line);
      if (await peek(env, `err:${line}`, nowSec) < 1) candidates.push(line);
    }
    if (!candidates.length) return;
    const total = await hit(env, 'err:*', nowSec, TOTAL_SEC, TOTAL_MAX);
    if (total > TOTAL_MAX) return;
    const lines = [];
    for (const line of candidates) {
      if (await hit(env, `err:${line}`, nowSec, SAME_SEC, 1) === 1) lines.push(line);
    }
    if (!lines.length) return;
    if (total === TOTAL_MAX) lines.push('-# エラーが多いため、しばらく（最大1時間）お知らせを止めます');
    const bodies = bodiesOf([`🚨 サーバーでエラーが起きました（${dateStr(nowSec * 1000)} ${timeStr(nowSec * 1000)}）`, ...lines].join('\n'));
    try {
      await postDiscord(hook, bodies, sendOpts(env));
    } catch (e) {
      // エラー用に送れなければ、通常の Webhook に送る。時間切れは届いていることがあるので、二重に送らない
      const main = webhookUrl(env.DISCORD_WEBHOOK_URL);
      if (e.timeout || !main) throw e;
      await postDiscord(main, bodies, sendOpts(env));
    }
  } catch (e) {
    if (env.errors.every((x) => x.log)) console.error('エラーを Discord に知らせられませんでした', describeError(e));
  }
}

/** 試し送り（回数は数えない）。送れなければ例外 */
export function sendErrorTest(env) {
  const hook = errorWebhook(env);
  if (!hook) throw new Error('エラー通知用の Webhook URL が未設定または不正です');
  return postDiscord(hook, bodiesOf('🧪 エラー通知の試し送りです。サーバーでエラーが起きると、ここに届きます。'), sendOpts(env));
}
