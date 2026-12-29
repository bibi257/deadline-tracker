// 定時の処理（Cron Triggers）と、手動で試すための入口。
import { buildDigest, discordBodies, postDiscord, webhookUrl } from './digest.js';
import { recordError } from './error-notify.js';
import { buildEvening, buildWeekly } from './review.js';
import { dateStr, jstDow, timeStr, zonedData } from './time.js';
import { buildFeed } from './feed.js';
import { gmailConfig, sendGmail, subjectFor, targetDate, buildMailBody } from './mail.js';
import { runMaintenance } from './maintenance.js';
import { failureNote, recentFailures, withNotifyLog } from './notify.js';
import { lastImportAt } from './discord-import.js';
import { notesWeeklySent, previousIsoWeek } from './notes-weekly.js';
import { unresolvedMailFailures, webclassStaleNote } from './webclass-sync.js';

export const CRON_DIGEST = '47 21 * * *'; // 毎朝 6:47（JST）。Cron は UTC で書く
// 無料プランの Cron Triggers はアカウント全体で5本まで。時刻を3本にまとめ、1本で複数の仕事をする
export const CRON_MAIL_EVENING = '23 11 * * *'; // 毎日 20:23（JST）→ 翌日分のメール ＋ 月〜土は夜の再通知、日曜は週次レビュー
export const CRON_MAIL_MORNING = '23 20 * * *'; // 毎日 5:23（JST）→ 当日分のメール ＋ 世代バックアップの間引き・掃除

/** 設定（シークレットと変数）を読む。前後の空白は除く */
export function readConfig(env) {
  const get = (k) => (typeof env[k] === 'string' ? env[k].trim() : '');
  const hook = get('DISCORD_WEBHOOK_URL');
  let appUrl = get('APP_URL');
  if (appUrl && !appUrl.endsWith('/')) appUrl += '/';
  return {
    webhook: webhookUrl(hook),
    webhookSet: !!hook,
    appUrl,
    doneLinks: get('DONE_LINKS') !== '0',
  };
}

async function loadData(env) {
  const row = await env.DB.prepare('SELECT json FROM docs WHERE id = ?').bind('main').first();
  return row ? zonedData(JSON.parse(row.json)) : null;
}

export const DIGEST_KINDS = ['morning', 'evening', 'weekly'];
const KIND_LABEL = { morning: '締切一覧', evening: '夜の再通知', weekly: '週次レビュー' };

/** Discord に送る文面を作る（送らない）。kind は morning（朝の一覧）・evening（夜の再通知）・weekly（週次レビュー）。確認用の API と、送信の両方が使う */
export async function previewDigest(env, nowMs, kind = 'morning', loaded) {
  const cfg = readConfig(env);
  const data = await (loaded === undefined ? loadData(env) : loaded); // loaded（読み込み済みのデータ。Promise でもよい）があれば、D1 を読み直さない
  if (!data) {
    // 朝だけ、保存されていないことを知らせる（夜の再通知・週次レビューは、何も送らない）
    const bodies = kind === 'morning' ? [{ content: '⚠️ 締切データがまだ保存されていません。アプリで同期してください。' }] : [];
    return { cfg, warnings: [], bodies };
  }
  const opts = { now: nowMs, appUrl: cfg.appUrl, doneLinks: cfg.doneLinks };
  if (kind === 'evening') {
    const content = buildEvening(data, opts);
    return { cfg, warnings: [], bodies: content === null ? [] : discordBodies(content) }; // 対象が0件なら送らない
  }
  if (kind === 'weekly') {
    return { cfg, warnings: [], bodies: buildWeekly(data, opts).flatMap((c) => discordBodies(c)) };
  }
  const { content, warnings } = buildDigest(data, opts);
  return { cfg, warnings, bodies: discordBodies(content) };
}

const sendOpts = (env) => ({ fetchFn: env.FETCH ?? fetch, ...(env.SLEEP ? { sleep: env.SLEEP } : {}) });

/**
 * Discord に送る。送った通数を返す（夜の再通知で対象が0件なら 0）。Webhook が未設定なら何もしない（null）。
 * note（届かなかった通知の1行など）があれば、送る本文の最後に1通足す（送る本文が無い日は足さない）
 */
export async function sendDigest(env, nowMs, kind = 'morning', loaded, note = null) {
  const cfg = readConfig(env);
  if (!cfg.webhook) {
    console.log(cfg.webhookSet ? 'DISCORD_WEBHOOK_URL が Discord の URL の形ではないため送りません' : 'DISCORD_WEBHOOK_URL が未設定のため送りません');
    return null;
  }
  let bodies;
  try {
    ({ bodies } = await previewDigest(env, nowMs, kind, loaded));
  } catch (e) {
    // 何も届かないと「今日は締切が無い」と見分けがつかないため、失敗したことを知らせる（作る側の失敗のときだけ）。
    // エラー用の Webhook があれば、そちらだけに知らせる（同じ失敗を2か所に出さない）
    if (!recordError(env, `${KIND_LABEL[kind]}を作れませんでした`, e)) await postDiscord(cfg.webhook, [{ content: `⚠️ ${KIND_LABEL[kind]}を作れませんでした（Worker）。ログを確認してください。` }], sendOpts(env)).catch(() => {});
    throw e;
  }
  if (note && bodies.length) bodies = [...bodies, { content: note, allowed_mentions: { parse: [] } }];
  return postDiscord(cfg.webhook, bodies, sendOpts(env));
}

// Discord 転送の取り込み（docs/DISCORD-IMPORT.md）は、毎晩の定期実行のジョブが行う（どこで・何時に動かすかは DISCORD-IMPORT.md の「定期実行と運用」）。
// ジョブが動かなかった・途中で失敗し続けていること（使用量の上限・設定の変更・ジョブの停止など）は、ジョブ自身では知らせられないので、朝の一覧で知らせる
// 最後に成功した取り込み（の受付の時刻）からこれ以上たったら知らせる。毎晩1回なので、ふつうは1回抜けたら翌朝に気づく。
// ただし起点は受付の時刻なので、開始が朝の一覧の 30 時間前（0:47）より遅れた回のあとは、知らせが1日遅れることがある
export const IMPORT_STALE_SEC = 30 * 3600;

/** 取り込みが止まっていれば、朝の一覧に添える1行（文字列）。止まっていない・取り込みを使っていない・確かめられなかったときは null */
export async function importStaleNote(env, nowSec) {
  let at;
  try {
    at = await lastImportAt(env);
  } catch (e) {
    recordError(env, 'Discord の取り込みの記録を読めませんでした', e); // 朝の一覧は止めない
    return null;
  }
  if (!at || nowSec - at <= IMPORT_STALE_SEC) return null;
  const ms = at * 1000;
  const [, m, d] = dateStr(ms).split('-').map(Number);
  return `⚠️ Discord の取り込みが30時間以上成功していません（最後の成功：${m}/${d} ${timeStr(ms)} の回）。定期実行のジョブの実行履歴を確認してください`;
}

/** WebClass の取り込みが止まっていれば、朝の一覧と締切メールに添える1行。確かめられなかったときは null（通知そのものは止めない） */
async function safeWebclassStaleNote(env, nowSec) {
  try {
    return await webclassStaleNote(env, nowSec);
  } catch (e) {
    recordError(env, 'WebClass の取り込みの記録を読めませんでした', e);
    return null;
  }
}

/** 火曜の朝、前週の claude-notes まとめが未着なら朝の一覧に添える */
export async function notesStaleNote(env, nowSec) {
  if (typeof env.NOTES_DIGEST_TOKEN !== 'string' || !env.NOTES_DIGEST_TOKEN.trim() || jstDow(nowSec * 1000) !== 2) return null;
  const week = previousIsoWeek(nowSec);
  try {
    if (await notesWeeklySent(env, week)) return null;
    return `⚠️ claude-notes の週次まとめが届いていません（${week}）`;
  } catch (e) {
    recordError(env, 'claude-notes の週次まとめの記録を読めませんでした', e);
    return null;
  }
}

/** Cron の通知を、届いたかの記録（notify_log）をつけて送る。Discord には、直近7日で届かなかった通知を末尾に添える */
function notified(env, kind, nowSec, send) {
  return withNotifyLog(env, kind, nowSec, async () => send(failureNote(await recentFailures(env, nowSec, kind))));
}


// ---- 締切のメール（Claude のルーティンが Gmail から読む） ----

/** メールの件名と本文を作る（送らない）。データが無ければ body は null */
export async function previewMail(env, nowMs, mode = 'auto', loaded) {
  const target = targetDate(nowMs, mode);
  const data = await (loaded === undefined ? loadData(env) : loaded);
  const subject = subjectFor(target);
  if (!data) return { target, subject, body: null, warnings: [] };
  const { feed, warnings } = buildFeed(data, { now: nowMs });
  let webclassFailures = [];
  try {
    webclassFailures = await unresolvedMailFailures(env);
  } catch (e) {
    recordError(env, 'WebClass 取り込みの失敗記録を読めませんでした', e); // メール本体は止めない
  }
  const webclassStale = await safeWebclassStaleNote(env, Math.floor(nowMs / 1000));
  return { target, subject, body: buildMailBody(feed, target, { nowMs, webclassFailures, webclassStale }), warnings };
}

/** メールを1通送る。Google の認証情報が未設定、またはデータが無いときは何もしない（null） */
export async function sendMail(env, nowMs, mode = 'auto', loaded) {
  const cfg = gmailConfig(env);
  if (!cfg.ok) {
    console.log('Gmail の設定（GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN / MAIL_TO）が未設定のため、メールは送りません');
    return null;
  }
  const { subject, body } = await previewMail(env, nowMs, mode, loaded);
  if (body === null) {
    console.log('締切データがまだ保存されていないため、メールは送りません');
    return null;
  }
  const id = await sendGmail(cfg, { subject, body, nowMs, messageId: crypto.randomUUID() }, sendOpts(env));
  return { id, subject };
}

/** Cron のメール。失敗したら、Discord が使えるときは知らせてから例外にする（届かない日に気づけるように）。エラー用の Webhook があれば、そちらだけに知らせる */
async function runMail(env, nowMs, loaded) {
  try {
    return await sendMail(env, nowMs, 'auto', loaded);
  } catch (e) {
    const hook = readConfig(env).webhook;
    if (!recordError(env, '締切のメールを送れませんでした', e) && hook) await postDiscord(hook, [{ content: `⚠️ 締切のメールを送れませんでした（Worker）： ${e.message}` }], sendOpts(env)).catch(() => {});
    throw e;
  }
}

/**
 * 仕事を順に実行する。どれかが失敗しても残りは実行し、最後にまとめて例外にする
 * （Cloudflare のダッシュボードの Cron の履歴に失敗として残るように）。
 */
async function runAll(jobs) {
  const out = {};
  const errors = [];
  for (const [name, job] of Object.entries(jobs)) {
    try {
      out[name] = await job();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, errors.map((e) => e.message).join(' / '));
  return out;
}

/** Cron から呼ばれる。cron は発火した式 */
export async function runScheduled(cron, env, nowSec) {
  const nowMs = nowSec * 1000;
  if (cron === CRON_DIGEST) {
    // 朝の一覧の末尾には、届かなかった通知の1行に加えて、Discord・WebClass の取り込みが止まっていることの1行も添える
    const importNote = await importStaleNote(env, nowSec);
    const notesNote = await notesStaleNote(env, nowSec);
    const wcNote = await safeWebclassStaleNote(env, nowSec);
    const withImportNote = (failedNote) => [failedNote, importNote, wcNote, notesNote].filter(Boolean).join('\n') || null;
    return { digest: await notified(env, 'morning', nowSec, (failedNote) => sendDigest(env, nowMs, 'morning', undefined, withImportNote(failedNote))) };
  }
  if (cron === CRON_MAIL_EVENING) {
    // 日曜(JST)は週次レビュー、それ以外は夜の再通知
    // 締切データは1回だけ読み、メールと夜の通知で共有する（D1 の読み込みと JSON の解析を、1回の実行で2回しないため）。
    // 読み込みの失敗は、それぞれの仕事の中で受ける（メールの失敗も、夜の通知の失敗も、今までどおり Discord に知らせる）
    const data = loadData(env);
    data.catch(() => {}); // どちらの仕事も受け取るが、受け取る前に失敗しても未処理の失敗にしない
    const kind = jstDow(nowMs) === 0 ? 'weekly' : 'evening';
    return runAll({
      mail: () => notified(env, 'mail-evening', nowSec, () => runMail(env, nowMs, data)),
      review: () => notified(env, kind, nowSec, (note) => sendDigest(env, nowMs, kind, data, note)),
    });
  }
  if (cron === CRON_MAIL_MORNING) {
    return runAll({ mail: () => notified(env, 'mail-morning', nowSec, () => runMail(env, nowMs)), maintenance: () => runMaintenance(env, nowSec) });
  }
  console.log(`知らない Cron の式です: ${cron}`);
  return {};
}
