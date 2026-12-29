// Discord に送る締切一覧の文面を作る。旧環境の send_digest.sh（bash + jq。削除済み）から移した規則・文面で、
// test/expected/digest-*.txt（その出力を固定した正解）と1文字まで同じになるようにしている。
//
//   - 期限切れ・今日が締切・N日以内・定期予定（次回）・それ以降の予定を、近い順に並べる
//   - 期限切れ・今日が締切の行に「✅完了」リンク（アプリURL?done=ID）を付ける
//   - 2000文字を超えるときは「## 」の見出し単位で分けて、何通かに送る
//   - どのユーザーにもメンションしない（allowed_mentions の users は常に空。@everyone・@here も通知しない）
//
// 日時は秒単位の整数で計算する（旧スクリプトの ep・add_rep・next_occ と同じ）。次回の計算は旧スクリプトの next_occ に合わせてある
// （feed の expand とは、取りやめた回・回数の数え方が少し違う）。
// 旧スクリプトと違う点：締切日時は、末尾が Z の形に加えて +09:00 のようなオフセット付きの形も読む。アプリと Discord 取り込みは Z の形で書くが、
// 手で入れた値などオフセット付きの値も、feed・.ics と同じく通知から外さないため。
import { occurrences } from './recurrence.js';
import { dateStr, diffDays, isObj, jpDay, jstDow, jstParts } from './time.js';
import { APP_NAME } from './brand.js';
import { DISCORD_TIMEOUT_MS, isTimeout } from './http.js';

const DOW = ['日', '月', '火', '水', '木', '金', '土'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/; // オフセットは -23:59〜+23:59
const REP_LABEL = { weekly: '毎週', biweekly: '隔週', monthly: '毎月', yearly: '毎年' };
const LIMIT = 1850; // Discord の本文上限(2000)に、余裕を持たせた値
const LATER_MAX = 10;
// 見出し1つを分けて送る通数の上限。1通に入るのは、完了リンクの付く期限切れで16件前後が目安。
// 長くなりうる見出しは5つ（今日の一手・期限切れ・今日・7日以内・定期予定）なので、全部が長くても30通ほどで、
// 無料プランの外部への通信回数の上限（1回の実行で50）に、429 のやり直しを含めて収まる
const SECTION_MAX = 5;

/** jq の「a // b」（null・false のときだけ代わりの値） */
export const alt = (v, d) => (v === null || v === undefined || v === false ? d : v);
/** 見出しの件数。自動完了の予定（締切を過ぎると自動で完了になる）は件数に数えず、あれば「＋自動完了N件」と分けて書く */
export const count = (total, auto) => (auto ? `${total - auto}件＋自動完了${auto}件` : `${total}件`);
/** 1行1件で扱うため、改行と区切り文字を空白にする */
export const clean = (v) => String(v).replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, ' ');
const pad2 = (n) => String(n).padStart(2, '0');

/** 締切日時として読めるか（秒まである ISO8601 で、末尾が Z か +09:00 のようなオフセット。理由はファイル冒頭） */
export const parsable = (s) => typeof s === 'string' && ISO.test(s) && !Number.isNaN(Date.parse(s));
/** ISO8601 を epoch 秒に（ミリ秒は捨てる） */
export const ep = (s) => Math.floor(Date.parse(s) / 1000);

/** 基準時刻 t 以降で最初の回。取りやめた回(skip)は飛ばす。無ければ null（旧スクリプトの next_occ と同じ数え方） */
export function nextOcc(it, t) {
  const occ = occurrences(ep(it.due), alt(it.rep, 'none'), {
    anchor: alt(it.repDay, null), repCount: alt(it.repCount, 0),
    skip: Array.isArray(it.skip) ? it.skip : [], fromSec: t,
  });
  for (const o of occ) if (o >= t) return o;
  return null;
}

/** 英数字と -_.~ 以外をパーセント表記にする（旧スクリプトの jq の @uri と同じ） */
export const uriEncode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * 締切一覧の本文を作る。now はミリ秒。
 * 読めない締切は除き、その旨を warnings に入れて返す。
 */
export function buildDigest(data, { now, windowDays = 7, appUrl = '', doneLinks = true }) {
  const nowS = Math.floor(now / 1000);
  const winS = nowS + windowDays * 86400;
  const daysFromToday = (sec) => diffDays(dateStr(sec * 1000), dateStr(nowS * 1000));
  const warnings = [];

  const fmtWhen = (ms, allDay) => {
    const p = jstParts(ms);
    const md = jpDay(ms);
    return allDay ? md : `${md} ${pad2(p.h)}:${pad2(p.mi)}`;
  };
  // 開始〜締切の表示。同じ日の時間帯は日付を1つにして「M/D（曜） 14:00〜15:00」と書く。日が違うときは「開始 〜 締切」
  const whenText = (r) => {
    const jdate = fmtWhen(Date.parse(r.due), r.allDay);
    if (!r.start) return jdate;
    const sms = Date.parse(r.start);
    const sdate = fmtWhen(sms, r.allDay);
    if (sdate === jdate) return jdate; // 終日で開始日と締切日が同じなら1つだけ
    const dms = Date.parse(r.due);
    if (!r.allDay && jpDay(sms) === jpDay(dms)) {
      const hm = (ms) => { const p = jstParts(ms); return `${pad2(p.h)}:${pad2(p.mi)}`; };
      return `${jpDay(sms)} ${hm(sms)}〜${hm(dms)}`;
    }
    return `${sdate} 〜 ${jdate}`;
  };
  const doneLink = (id) => (doneLinks && appUrl && id ? `　[✅完了](<${appUrl}?done=${uriEncode(id)}>)` : '');
  // 隠れた件数の締切日の範囲（早い方〜遅い方）。同じ日だけなら1つだけ書く（それ以降・長く残っている の両方の「ほか」で使う）
  const dueRange = (epochs) => {
    const first = Math.min(...epochs) * 1000;
    const last = Math.max(...epochs) * 1000;
    return dateStr(first) === dateStr(last) ? jpDay(first) : `${jpDay(first)}〜${jpDay(last)}`;
  };
  const remain = (refS, dueS, hasStart) => {
    const diff = daysFromToday(refS);
    if (dueS < nowS) {
      const od = -daysFromToday(dueS);
      return od === 0 ? '期限切れ' : `${od}日超過`;
    }
    if (diff < 0) return '進行中';
    if (diff === 0) return hasStart && daysFromToday(dueS) !== 0 ? '今日から開始' : '今日';
    // 1日後だけは「明日」（今から数えるので、朝の一覧では明日で正しい）。開始も締切も明日なら、開始は書かない
    if (diff === 1) return hasStart && daysFromToday(dueS) !== 1 ? '明日から開始' : '明日';
    return hasStart ? `${diff}日後に開始` : `${diff}日後`;
  };

  const todayKey = dateStr(nowS * 1000);

  // 未完了で、締切の日時が読める項目。開始日時だけが壊れているものは、開始なしとして扱う
  const items = [];
  const broken = [];
  for (const it0 of Array.isArray(data.items) ? data.items : []) {
    if (!isObj(it0) || alt(it0.done, false)) continue;
    if (!parsable(it0.due)) {
      broken.push(clean(alt(alt(it0.title, it0.id), '?')));
      continue;
    }
    const it = { ...it0 };
    // start が文字列でない・読めないものは、開始なしとして扱う（壊れた値で ep() が落ちないように）
    if (it.start != null && !parsable(it.start)) delete it.start;
    items.push(it);
  }
  if (broken.length) warnings.push(`締切日時が読めない項目を除外しました： ${broken.join('、')}`);

  const rows = items.map((it) => ({
    it, rep: alt(it.rep, 'none'), epoch: ep(it.due), startS: it.start ? ep(it.start) : null,
  }));
  const base = (r) => ({
    epoch: r.epoch,
    title: clean(alt(r.it.title, '')),
    cat: clean(alt(r.it.cat, 'その他')),
    due: r.it.due,
    start: typeof r.it.start === 'string' ? r.it.start : '',
    allDay: alt(r.it.allDay, false) === true,
    id: clean(alt(r.it.id, '')),
    auto: alt(r.it.autoComplete, false) === true, // 自動完了の予定は、見出しの件数に数えない（一覧には出す）
    place: typeof r.it.place === 'string' ? clean(r.it.place) : '', // 場所は「今日が締切」の行だけに出す（下の todayLines）
    picked: r.it.pick === todayKey, // 今日の一手の印（JST の今日と一致するときだけ。過ぎた日付の印は無視する）
  });

  // 未完了かつ「期限切れ」または「N日以内」。繰り返しは「定期予定」で扱うが、自動完了でなく締切が過ぎていれば「期限切れ」にも入れる
  const main = rows
    .filter((r) => r.rep === 'none' || (!alt(r.it.autoComplete, false) && r.epoch < nowS))
    .map((r) => ({ ...base(r), rep: r.rep, refep: r.rep === 'none' ? (r.startS ?? r.epoch) : r.epoch }))
    .filter((r) => r.refep <= winS)
    .sort((a, b) => a.refep - b.refep);

  // 定期予定。次回（今から先で最初の回）が近い順。期間の指定に関わらず全件出す
  const repRows = rows
    .filter((r) => r.rep !== 'none')
    .map((r) => ({ ...base(r), rep: r.rep, epoch: nextOcc(r.it, nowS) }))
    .filter((r) => r.epoch !== null) // 回数を使い切った繰り返しは出さない
    .sort((a, b) => a.epoch - b.epoch);

  // それ以降の予定。繰り返しでない未完了のうち、対象の日数より先のもの（期間つきは開始日が先のもの）。近い順
  const laterRows = rows
    .filter((r) => r.rep === 'none')
    .map((r) => ({ ...base(r), refep: r.startS ?? r.epoch }))
    .filter((r) => r.refep > winS)
    .sort((a, b) => a.refep - b.refep);

  // 定期予定
  let repLines = '';
  for (const r of repRows) {
    const rdiff = daysFromToday(r.epoch);
    const when = rdiff === 0 ? '今日' : rdiff === 1 ? '明日' : `${rdiff}日後`;
    repLines += `- **${r.title}**　\`${r.cat}\`　${REP_LABEL[r.rep] ?? r.rep}\n`
      + `  次は ${fmtWhen(r.epoch * 1000, r.allDay)}　── ${when}\n`;
  }
  const repSection = repLines ? `\n## 🔁 定期予定\n${repLines}` : '';

  // 対象の日数より先の予定。多い日は近い順に LATER_MAX 件まで
  let laterLines = '';
  laterRows.slice(0, LATER_MAX).forEach((r) => {
    laterLines += `- **${r.title}**　\`${r.cat}\`\n  ${whenText(r)}　── ${remain(r.refep, r.epoch, r.start)}\n`;
  });
  let laterSection = '';
  if (laterLines) {
    laterSection = `\n## 🗓️ それ以降の予定（${count(laterRows.length, laterRows.filter((r) => r.auto).length)}）\n${laterLines}`;
    if (laterRows.length > LATER_MAX) {
      // 隠れた件数の締切日の範囲（早い方〜遅い方）。同じ日だけなら1つだけ書く
      const hidden = laterRows.slice(LATER_MAX);
      laterSection += `-# ほか ${hidden.length}件 · ${dueRange(hidden.map((r) => r.epoch))}\n`;
    }
  }

  // 今日の一手（印は締切1件に1つ。印の無い日は節ごと出さない＝今までの文面と変わらない）
  const pickRows = rows.filter((r) => r.it.pick === todayKey).map((r) => ({ ...base(r), rep: r.rep, refep: r.rep === 'none' ? (r.startS ?? r.epoch) : r.epoch })).sort((a, b) => a.epoch - b.epoch);
  let pickSection = '';
  if (pickRows.length) {
    pickSection = `\n## ◎ 今日の一手（${pickRows.length}件）\n`;
    for (const r of pickRows) {
      pickSection += `- ${r.rep !== 'none' ? '🔁 ' : ''}**${r.title}**　\`${r.cat}\`${doneLink(r.id)}\n  ${whenText(r)}　── ${remain(r.refep, r.epoch, r.start)}\n`;
    }
  }

  // WebClass で締切が早まったのに、期日帳では自分の編集を守って前の締切のままの予定（wcNewDue は webclass-sync.js の updateNewDue が付ける）。
  // 出し忘れにつながるので、対象の日数に関わらず先頭で知らせる。遅くなったものはカードだけに、期日帳の締切も過ぎたものは「期限切れ」だけに出す
  const movedUp = rows.filter((r) => r.rep === 'none' && r.epoch >= nowS && parsable(r.it.wcNewDue) && ep(r.it.wcNewDue) < r.epoch).sort((a, b) => ep(a.it.wcNewDue) - ep(b.it.wcNewDue));
  let movedUpSection = '';
  if (movedUp.length) {
    movedUpSection = `\n## ⚠️ WebClass の締切が早まりました（${movedUp.length}件）\n`;
    for (const r of movedUp) movedUpSection += `- **${clean(alt(r.it.title, ''))}**\n  ${fmtWhen(Date.parse(r.it.wcNewDue), false)}（期日帳は ${fmtWhen(r.epoch * 1000, r.it.allDay === true)} のまま）\n`;
    movedUpSection += '-# アプリのカードで「この締切にする」か「このまま」を選ぶと消えます\n';
  }

  const todayJst = `${jstParts(nowS * 1000).mo}月${jstParts(nowS * 1000).d}日（${DOW[jstDow(nowS * 1000)]}）`;
  // リンクは <> で囲む（囲まないと Discord がリンク先のプレビューカードを表示する）
  const linkSection = appUrl
    ? `\n## 🔗 リンク\n- [アプリを開く](<${appUrl}>)\n- [カレンダーに入れる](<${appUrl}?export=all>)\n`
    : '';

  if (!main.length) {
    return {
      content: `# 📋 ${APP_NAME}\n### ${todayJst}の連絡\n${movedUpSection}${pickSection}\n## ⏳ ${windowDays}日以内の締切\n-# 予定はありません\n${repSection}${laterSection}${linkSection}`,
      warnings,
    };
  }

  let overLines = '';
  let staleLines = '';
  const staleHidden = []; // 長く残っている項目のうち、表示を3件で打ち切った後の締切（epoch 秒）
  let todayLines = '';
  let soonLines = '';
  let overdue = 0;
  let stale = 0;
  let todayCount = 0;
  let soon = 0;
  let overdueAuto = 0;
  let todayAuto = 0;
  let soonAuto = 0;
  for (const r of main) {
    const jdate = whenText(r);
    const rem = remain(r.refep, r.epoch, r.start);
    const mark = (r.picked ? '◎ ' : '') + (r.rep !== 'none' ? '🔁 ' : '');
    // 期限切れ・今日が締切の行だけ、完了リンクを付ける（文字数の上限があるため）
    const link = daysFromToday(r.epoch) <= 0 ? doneLink(r.id) : '';
    const entry = `- ${mark}**${r.title}**　\`${r.cat}\`${link}\n  ${jdate}　── ${rem}\n`;
    if (r.epoch < nowS) {
      overLines += entry;
      overdue++;
      if (r.auto) overdueAuto++;
      // 7日以上放置されているものは別途警告する（自動完了の予定は、放置ではないので警告しない）
      const elapsed = -daysFromToday(r.epoch);
      if (elapsed >= 7 && !r.auto) {
        stale++;
        if (stale <= 3) staleLines += `- ${mark}**${r.title}**　\`${r.cat}\`\n  ${fmtWhen(Date.parse(r.due), r.allDay)} 締切 ── ${elapsed}日経過\n`;
        else staleHidden.push(r.epoch);
      }
    } else if (daysFromToday(r.epoch) === 0) {
      // 「今日が締切」は締切日で判断する（期間つきで今日始まり・後日締切のものは入れない）
      todayLines += entry + (r.place ? `  📍 ${r.place}\n` : '');
      todayCount++;
      if (r.auto) todayAuto++;
    } else {
      soonLines += entry;
      soon++;
      if (r.auto) soonAuto++;
    }
  }

  let content = `# 📋 ${APP_NAME}\n### ${todayJst}の連絡\n${movedUpSection}${pickSection}`;
  if (stale > 0) {
    content += `\n## ⚠️ 長く残っています（${stale}件）\n${staleLines}`;
    if (stale > 3) content += `-# ほか ${stale - 3}件 · ${dueRange(staleHidden)}\n`;
    content += '-# 完了か削除をおすすめします\n';
  }
  if (overdue > 0) content += `\n## 🔴 期限切れ（${count(overdue, overdueAuto)}）\n${overLines}`;
  if (todayCount > 0) content += `\n## ⚡ 今日が締切（${count(todayCount, todayAuto)}）\n${todayLines}`;
  content += `\n## ⏳ ${windowDays}日以内の締切`;
  content += soon > 0 ? `（${count(soon, soonAuto)}）\n${soonLines}` : '\n-# 予定はありません\n';
  content += `${repSection}${laterSection}${linkSection}`;
  return { content, warnings };
}

const charLen = (s) => Array.from(s).length; // 文字数はコードポイントで数える（jq と同じ）

/** 行の区切りで、Discord の上限（2000文字）に収まるように分ける。1行が長すぎるときは途中で切る */
export function splitLines(text, limit = 1900) { // 見出しを後から足さない文（振り返り・週次まとめ）用。朝の一覧などは、余裕を多めに取った LIMIT を使う
  const out = [];
  let cur = '';
  for (let line of text.split('\n')) {
    while (Array.from(line).length > limit) {
      if (cur) { out.push(cur); cur = ''; }
      out.push(Array.from(line).slice(0, limit).join(''));
      line = Array.from(line).slice(limit).join('');
    }
    const next = cur ? `${cur}\n${line}` : line;
    if (Array.from(next).length > limit) { out.push(cur); cur = line; } else cur = next;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * 上限を超える見出し1つ分（"## 見出し" と、その行）を、項目（"- " で始まる行と、その続きの行）の区切りで複数に分ける。
 * 2通目からは見出しに「（続き）」を付ける。SECTION_MAX 通で足りなければ、残りの件数を最後に書く
 */
function splitSection(piece, limit) {
  const lines = piece.split('\n');
  const head = lines[0].startsWith('## ') ? lines.shift() : '';
  const headOf = (i) => (head && i > 0 ? `${head}（続き）` : head);
  const room = Math.max(1, limit - charLen(headOf(1)) - 1); // 1通のうち、見出しの行を除いて使える文字数

  const entries = [];
  for (const line of lines) {
    if (/^-#? /.test(line) || !entries.length) entries.push(line);
    else entries[entries.length - 1] += `\n${line}`;
  }

  const groups = []; // 1通に入れる項目のまとまり
  let used = Infinity; // いまのまとまりの文字数（改行を含む）。最初の項目で必ず新しいまとまりを作る
  for (const part of entries.flatMap((e) => (charLen(e) > room ? splitLines(e, room) : [e]))) {
    const size = charLen(part) + 1;
    if (used + size > room + 1) {
      groups.push([]);
      used = 0;
    }
    groups[groups.length - 1].push(part);
    used += size;
  }

  const kept = groups.slice(0, SECTION_MAX);
  const dropped = groups.slice(SECTION_MAX).flat();
  const buildChunk = (g, i) => (head ? [headOf(i), ...g] : g).join('\n');
  if (dropped.length) {
    const last = kept[SECTION_MAX - 1];
    const footerOf = (list) => {
      const rest = list.filter((p) => p.startsWith('- ')).length;
      return `-# ${rest ? `ほか ${rest}件` : '続き'}は、長くなるため省略しました。アプリでご確認ください`;
    };
    while (last.length > 0 && charLen(buildChunk(last, SECTION_MAX - 1)) + 1 + charLen(footerOf(dropped)) > limit) {
      dropped.unshift(last.pop());
    }
    const out = kept.map(buildChunk);
    out[SECTION_MAX - 1] = `${out[SECTION_MAX - 1]}\n${footerOf(dropped)}`;
    return out;
  }
  return kept.map(buildChunk);
}

/**
 * Discord の本文上限(2000文字)を超えないよう、見出し("## ")の区切りで分ける。
 * 見出し1つだけで上限を超えるときは、その見出しの中を項目の区切りで分ける（後ろの締切を切り捨てない）。
 */
export function splitForDiscord(text, limit = LIMIT) {
  const parts = text.split('\n## ');
  const pieces = [parts[0], ...parts.slice(1).map((p) => `## ${p}`)].flatMap((p) => (charLen(p.trim()) > limit ? splitSection(p, limit) : [p]));
  const chunks = [];
  for (const s of pieces) {
    if (chunks.length > 0 && charLen(chunks[chunks.length - 1]) + 1 + charLen(s) <= limit) chunks[chunks.length - 1] += `\n${s}`;
    else chunks.push(s);
  }
  return chunks.map((c) => c.replace(/^\n+/, '').replace(/\n+$/, ''));
}

/**
 * Discord の Webhook に送る本文。どのユーザーにもメンションしない（users は常に空）。
 * allowed_mentions は必ず付ける（付けないと、タイトルの @everyone・@here が本当に全員へ通知される）
 */
export function discordBodies(content) {
  return splitForDiscord(content).map((c) => ({
    content: c,
    allowed_mentions: { parse: [], users: [] },
  }));
}

const WEBHOOK = /^https:\/\/(?:[a-z]+\.)?discord(?:app)?\.com\/api\/webhooks\/\S+$/;
/** シークレットの値を、Discord の Webhook の URL として使える形にする（前後の空白を除く）。URL の形でなければ空文字 */
export const webhookUrl = (v) => (typeof v === 'string' && WEBHOOK.test(v.trim()) ? v.trim() : '');

// 送信（Webhook）でやり直すのは、処理されなかったとわかる 429 だけ。やり直しの間は 2 秒あける
const RETRY_STATUS = 429;
const RETRY_WAIT_MS = 2000;

/**
 * Webhook に順番に送る。やり直すのは、処理されなかったとわかる 429（回数制限）だけ。
 * 5xx・408・通信エラー・時間切れは、Discord が受け付けたあとに起きたかもしれないので、やり直さない（同じ通知が二重に届くのを防ぐ。
 * 送信（mail.js の sendGmail）と同じ方針）。その場合はエラーにし、呼び出し元が送信の失敗として記録する。
 * エラー文に Webhook の URL を含めない。時間切れのときは、例外の timeout が true（届いている可能性がある）。
 */
export async function postDiscord(url, bodies, { fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), retries = 3 } = {}) {
  for (const body of bodies) {
    let failure = null;
    let timeout = false;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await sleep(RETRY_WAIT_MS);
      let res;
      try {
        res = await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS) });
      } catch (e) {
        timeout = isTimeout(e);
        failure = timeout ? '時間切れ。届いている可能性があります' : '通信エラー';
        break;
      }
      if (res.ok) {
        failure = null;
        break;
      }
      failure = `HTTP ${res.status}`;
      if (res.status !== RETRY_STATUS) break;
    }
    if (failure !== null) throw Object.assign(new Error(`Discord への送信に失敗しました（${failure}）`), { timeout });
  }
  return bodies.length;
}
