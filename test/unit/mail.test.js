// 締切のメール。本文は deadline-data の send_feed_mail.py が作った出力と同じになるかを確かめる（最後の1行の送信元の文言だけ変えてある）。
// 送信は Gmail API。ここでは偽の fetch で受け、実際には送らない。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildMailBody, buildRawMessage, cleanAddress, encodeHeader, getAccessToken, gmailConfig, sendGmail, subjectFor, targetDate, toBase64Url,
} from '../../worker/src/mail.js';
import { parseNow } from '../../worker/src/time.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const feed = JSON.parse(read('expected/feed.json'));
const CFG = { clientId: 'cid-123', clientSecret: 'CLIENT-SECRET-xyz', refreshToken: 'REFRESH-TOKEN-abc', to: 'me@example.com', from: 'me@example.com' };

test('メール本文が Python 版と同じ（見出しの件数・おすすめの日付・8日以降の節は、今の仕様に合わせてある）', () => {
  const target = '2026-01-30';
  assert.equal(`件名: ${subjectFor(target)}\n${buildMailBody(feed, target)}\n`, read('expected/feed-mail.txt'));
});

test('対象日: auto は15時（JST）以降なら翌日分。today / tomorrow は指定どおり。月末・年末もまたぐ', () => {
  assert.equal(targetDate(parseNow('2026-01-29 14:59'), 'auto'), '2026-01-29');
  assert.equal(targetDate(parseNow('2026-01-29 15:00'), 'auto'), '2026-01-30');
  assert.equal(targetDate(parseNow('2026-01-30 05:23'), 'auto'), '2026-01-30');
  assert.equal(targetDate(parseNow('2026-01-29 20:23'), 'today'), '2026-01-29');
  assert.equal(targetDate(parseNow('2026-01-29 06:00'), 'tomorrow'), '2026-01-30');
  assert.equal(targetDate(parseNow('2026-12-31 20:23'), 'auto'), '2027-01-01');
  assert.equal(targetDate(parseNow('2028-02-28 20:23'), 'auto'), '2028-02-29');
  assert.equal(subjectFor('2026-01-30'), '【期日帳】1/30（金）の予定と締切');
});

test('締切が1件も無い日のメール', () => {
  const body = buildMailBody({ items: [], source_updated_at: null }, '2026-01-30');
  assert.match(body, /■ おすすめの順番（上位5件）\n- 急ぎのものはありません\n/);
  assert.match(body, /■ 今日が締切（0件）\n- なし\n/);
  assert.match(body, /データ更新： 不明/);
});

// ---- メッセージの組み立て ----

const decodeWords = (h) => [...h.matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g)].map((m) => Buffer.from(m[1], 'base64').toString('utf8')).join('');

test('日本語のヘッダー: ASCII はそのまま。日本語は RFC 2047 で、1語75文字以内。長くても元に戻る', () => {
  assert.equal(encodeHeader('Hello 123'), 'Hello 123');
  for (const t of ['【期日帳】1/30（金）の予定と締切', '長い件名'.repeat(30), '📚 絵文字つき 🎉'.repeat(5)]) {
    const h = encodeHeader(t);
    assert.equal(decodeWords(h), t);
    for (const w of h.split('\r\n ')) assert.ok(w.length <= 75, `${w.length}文字`);
    assert.doesNotMatch(h, /[^\x20-\x7e\r\n]/);
  }
});

test('アドレス: 改行・複数指定・引用符など、ヘッダーに混ぜられるものは使わない', () => {
  assert.equal(cleanAddress(' me@example.com \n'), 'me@example.com');
  for (const bad of ['a@b.com\r\nBcc: x@y.com', 'a@b.com, c@d.com', 'a b@c.example', '"x"@y.example', 'noatmark', '', undefined, null, 5, 'a@b']) {
    assert.equal(cleanAddress(bad), '', String(bad));
  }
});

test('メッセージ全体: ヘッダー・UTF-8 の base64 本文（76文字ごとに改行・CRLF）', () => {
  const body = '1行目\n日本語の本文 📚\n3行目';
  const raw = buildRawMessage({ from: 'me@example.com', to: 'me@example.com', subject: '【テスト】件名', body, date: Date.UTC(2026, 0, 30, 6, 47, 0), messageId: 'abc-123' });
  const [head, ...rest] = raw.split('\r\n\r\n');
  const lines = head.split('\r\n');
  assert.deepEqual(lines.filter((l) => !l.startsWith(' ')).map((l) => l.split(':')[0]),
    ['From', 'To', 'Subject', 'Date', 'Message-ID', 'MIME-Version', 'Content-Type', 'Content-Transfer-Encoding']);
  assert.ok(lines.includes('Date: Fri, 30 Jan 2026 06:47:00 +0000'));
  assert.ok(lines.includes('Message-ID: <abc-123@deadline-tracker>'));
  assert.ok(lines.includes('Content-Type: text/plain; charset=UTF-8'));
  assert.equal(decodeWords(head.match(/Subject: ([\s\S]*?)\r\nDate/)[1]), '【テスト】件名');
  const b64 = rest.join('\r\n\r\n');
  assert.ok(b64.split('\r\n').every((l) => l.length <= 76));
  assert.equal(Buffer.from(b64.replace(/\s/g, ''), 'base64').toString('utf8'), body.replace(/\n/g, '\r\n'));
  assert.doesNotMatch(raw, /[^\x00-\x7f]/); // 全体が ASCII
});

test('toBase64Url: + / = を使わない', () => {
  const s = toBase64Url(Uint8Array.from([251, 255, 254, 253, 252]));
  assert.doesNotMatch(s, /[+/=]/);
  assert.equal(Buffer.from(s, 'base64url').toString('hex'), 'fbfffefdfc');
});

// ---- Gmail API ----

test('設定: 前後の空白を除く。そろっていなければ ok でない。MAIL_FROM が無ければ MAIL_TO と同じ', () => {
  const env = { GOOGLE_CLIENT_ID: ' cid\n', GOOGLE_CLIENT_SECRET: 'sec', GOOGLE_REFRESH_TOKEN: 'rt ', MAIL_TO: ' me@example.com ' };
  const c = gmailConfig(env);
  assert.deepEqual([c.ok, c.clientId, c.to, c.from], [true, 'cid', 'me@example.com', 'me@example.com']);
  assert.equal(gmailConfig({ ...env, MAIL_FROM: 'alias@example.com' }).from, 'alias@example.com');
  assert.deepEqual([gmailConfig({}).ok, gmailConfig({}).anySet], [false, false]);
  assert.deepEqual([gmailConfig({ ...env, GOOGLE_REFRESH_TOKEN: '' }).ok, gmailConfig({ ...env, GOOGLE_REFRESH_TOKEN: '' }).anySet], [false, true]);
  assert.equal(gmailConfig({ ...env, MAIL_TO: 'bad\r\nBcc: x@y.example' }).ok, false);
});

/** 偽の Google。token と send の呼び出しを記録し、status を並べておくとその順に返す */
function fakeGoogle({ token = [{ access_token: 'ya29.FAKE' }], send = [{ id: 'gm-1' }] } = {}) {
  const calls = [];
  const queues = { token: [...token], send: [...send] };
  const fetchFn = async (url, init) => {
    const kind = url.includes('oauth2') ? 'token' : 'send';
    calls.push({ kind, url, init });
    const next = queues[kind].shift();
    if (next instanceof Error) throw next;
    const status = next?.status ?? 200;
    const { status: _s, ...body } = next ?? {};
    return new Response(JSON.stringify(body), { status });
  };
  return { calls, fetchFn };
}
const quick = { sleep: async () => {} };

test('送信: アクセストークンを取り、Gmail API に raw で送る。認証情報はメッセージに入らない', async () => {
  const g = fakeGoogle();
  const out = await sendGmail(CFG, { subject: '【期日帳】1/30（金）の予定と締切', body: '本文', nowMs: Date.UTC(2026, 0, 30), messageId: 'm1' }, { fetchFn: g.fetchFn, ...quick });
  assert.equal(out, 'gm-1');
  const [tok, send] = g.calls;
  const form = new URLSearchParams(tok.init.body);
  assert.deepEqual([form.get('grant_type'), form.get('client_id'), form.get('client_secret'), form.get('refresh_token')], ['refresh_token', 'cid-123', 'CLIENT-SECRET-xyz', 'REFRESH-TOKEN-abc']);
  assert.equal(tok.init.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(send.url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
  assert.equal(send.init.headers.Authorization, 'Bearer ya29.FAKE');
  const raw = Buffer.from(JSON.parse(send.init.body).raw, 'base64url').toString('utf8');
  assert.match(raw, /^From: me@example\.com\r\nTo: me@example\.com\r\n/);
  assert.doesNotMatch(raw, /CLIENT-SECRET|REFRESH-TOKEN|ya29/);
});

test('認証エラー: invalid_grant は原因の手がかりを添える。エラー文に認証情報を含めない', async () => {
  const g = fakeGoogle({ token: [{ status: 400, error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }] });
  const e = await sendGmail(CFG, { subject: 's', body: 'b', nowMs: 0, messageId: 'm' }, { fetchFn: g.fetchFn, ...quick }).catch((x) => x);
  assert.match(e.message, /invalid_grant/);
  assert.match(e.message, /リフレッシュトークンが無効/);
  assert.doesNotMatch(e.message, /REFRESH-TOKEN|CLIENT-SECRET|cid-123/);
  assert.equal(g.calls.length, 1, '認証エラーはやり直さない');
  const c = fakeGoogle({ token: [{ status: 401, error: 'invalid_client' }] });
  assert.match((await getAccessToken(CFG, { fetchFn: c.fetchFn, ...quick, retries: 2 }).catch((x) => x)).message, /クライアント ID かシークレット/);
});

test('認証サーバーの HTTP エラーは、やり直しても続いたステータスを文に含める。接続自体の失敗は従来の文', async () => {
  const sleep = async () => {};
  const h = fakeGoogle({ token: [{ status: 503 }, { status: 503 }, { status: 503 }] });
  const e = await getAccessToken(CFG, { fetchFn: h.fetchFn, sleep, retries: 2 }).catch((x) => x);
  assert.match(e.message, /HTTP 503/);
  assert.doesNotMatch(e.message, /REFRESH-TOKEN|CLIENT-SECRET|cid-123/);
  const n = fakeGoogle({ token: [new Error('net'), new Error('net')] });
  const e2 = await getAccessToken(CFG, { fetchFn: n.fetchFn, sleep, retries: 1 }).catch((x) => x);
  assert.equal(e2.message, 'Google の認証サーバーに接続できませんでした');
});

test('一時的な失敗（429・5xx・通信エラー）はやり直す。その他の 4xx はやり直さない', async () => {
  const slept = [];
  const sleep = async (ms) => { slept.push(ms); };
  const g = fakeGoogle({ token: [{ status: 503 }, new Error('net'), { access_token: 'ya29.FAKE' }], send: [{ status: 429 }, { id: 'gm-2' }] });
  assert.equal(await sendGmail(CFG, { subject: 's', body: 'b', nowMs: 0, messageId: 'm' }, { fetchFn: g.fetchFn, sleep }), 'gm-2');
  assert.deepEqual(slept, [2000, 2000, 2000]);
  const bad = fakeGoogle({ send: [{ status: 403, error: { message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED' } }] });
  const e = await sendGmail(CFG, { subject: 's', body: 'b', nowMs: 0, messageId: 'm' }, { fetchFn: bad.fetchFn, ...quick }).catch((x) => x);
  assert.match(e.message, /HTTP 403: Request had insufficient authentication scopes/);
  assert.equal(bad.calls.filter((c) => c.kind === 'send').length, 1);
});

test('ずっと失敗するときは、つながらなかったことだけを伝える（エラー文にトークンを含めない）', async () => {
  const g = fakeGoogle({ token: [new Error(`boom ${CFG.clientSecret}`), new Error('x'), new Error('y')] });
  const e = await sendGmail(CFG, { subject: 's', body: 'b', nowMs: 0, messageId: 'm' }, { fetchFn: g.fetchFn, ...quick }).catch((x) => x);
  assert.match(e.message, /接続できませんでした/);
  assert.doesNotMatch(e.message, /CLIENT-SECRET/);
});

test('メール: 自動完了の予定は、見出しの件数に数えない。一覧には出し、「＋自動完了N件」と分けて書く', () => {
  const e = (title, due, extra = {}) => ({ title, due_date: due, due_time: null, category: '課題', recurring: false, ...extra });
  const body = buildMailBody({ items: [
    e('今日の課題', '2026-02-02'),
    e('英語演習', '2026-02-02', { auto_complete: true }),
    e('大学休み', '2026-02-05', { auto_complete: true }),
    e('提出物', '2026-02-04'),
  ] }, '2026-02-02');
  assert.match(body, /■ 今日が締切（1件＋自動完了1件）/);
  assert.match(body, /■ 今後7日間の締切（1件＋自動完了1件）/);
  assert.match(body, /■ 期限切れ（0件）/);
  assert.match(body, /英語演習/);
  assert.match(body, /大学休み/);
});

test('メール本文：今日の一手の印があれば先頭に節が出る。印が無ければ今までの本文と変わらない', () => {
  const target = '2026-01-30';
  const mk = (pick) => ({ items: [
    { title: '入稿データ', due_date: '2026-02-03', due_time: '17:00', category: '部活A', recurring: false, ...(pick ? { pick } : {}) },
    { title: 'シフト提出', due_date: '2026-01-30', due_time: '17:00', category: 'バイト', recurring: false },
  ], source_updated_at: null });
  const plain = buildMailBody(mk(null), target);
  assert.doesNotMatch(plain, /今日の一手/);
  assert.equal(buildMailBody(mk('2026-01-29'), target), plain, '昨日の印は無視する');
  const body = buildMailBody(mk(target), target);
  assert.match(body, /\n\n■ 今日の一手（1件）\n- 入稿データ ［部活A］ 2\/3（火） 17:00（あと4日）\n\n■ おすすめの順番/);
});

test('送信（POST）は、処理されなかったとわかる 429 だけやり直す。5xx や通信エラーは届いた可能性があるので、やり直さない（二重送信を防ぐ）', async () => {
  const sends = (g) => g.calls.filter((c) => c.kind === 'send').length;
  const g5 = fakeGoogle({ send: [{ status: 503 }, { id: 'gm-3' }] });
  const e5 = await sendGmail(CFG, { subject: 's', body: 'b', nowMs: 0, messageId: 'm' }, { fetchFn: g5.fetchFn, ...quick }).catch((x) => x);
  assert.match(e5.message, /HTTP 503/);
  assert.equal(sends(g5), 1, '503 の後に成功していても、送信は1回だけ');
  const gn = fakeGoogle({ send: [new Error('reset'), { id: 'gm-4' }] });
  const en = await sendGmail(CFG, { subject: 's', body: 'b', nowMs: 0, messageId: 'm' }, { fetchFn: gn.fetchFn, ...quick }).catch((x) => x);
  assert.match(en.message, /Gmail に接続できませんでした/);
  assert.equal(sends(gn), 1, '通信エラーでも、送信は1回だけ');
});

// ---- 8日以降の節（B3）・おすすめの順番の日付（B4） ----
const mail = (items, target = '2026-01-30') => buildMailBody({ items, source_updated_at: null }, target);
const m = (title, due, extra = {}) => ({ title, due_date: due, due_time: null, category: '考査', recurring: false, ...extra });

test('8日以降の締切は「8日以降」の節に出る。見出しに件数と締切日の範囲（早い〜遅い）を書き、行の書き方は他の節と同じ', () => {
  const body = mail([m('小テスト', '2026-02-10'), m('期末考査', '2026-02-20')]);
  assert.match(body, /■ 8日以降（2件）2\/10（火）〜2\/20（金）\n- 小テスト ［考査］ 2\/10（火） 終日（あと11日）\n- 期末考査 ［考査］ 2\/20（金） 終日（あと21日）\n\n-- \n/);
});

test('8日以降の節は、締切日が同じ日だけなら日付は1つだけ書く（2つ並べない）', () => {
  assert.match(mail([m('小テスト', '2026-02-10')]), /■ 8日以降（1件）2\/10（火）\n/);
  assert.doesNotMatch(mail([m('小テスト', '2026-02-10')]), /2\/10（火）〜2\/10/);
});

test('メール: 同じ日の時間帯は日付を1つにして「2/10（火） 14:00〜15:00」と書く。日が違う期間は今までどおり「開始 〜 締切」', () => {
  const body = mail([
    m('ゼミ', '2026-02-10', { due_time: '15:00', start_date: '2026-02-10', start_time: '14:00' }),
    m('出張', '2026-02-12', { due_time: '18:00', start_date: '2026-02-09', start_time: '09:00' }),
  ]);
  assert.match(body, /- ゼミ ［考査］ 2\/10（火） 14:00〜15:00（あと11日）\n/);
  assert.match(body, /- 出張 ［考査］ 2\/9（月） 09:00 〜 2\/12（木） 18:00（あと13日）\n/);
});

test('8日以降の見出しは feed の範囲（range_end）まで。その先の締切は feed に入っていても出さず、見出しに「※…まで」を書く', () => {
  const body = buildMailBody({ items: [m('小テスト', '2026-02-10'), m('期末考査', '2026-02-20')], range_end: '2026-02-13', source_updated_at: null }, '2026-01-30');
  assert.match(body, /■ 8日以降（1件）2\/10（火）　※2\/13（金）まで\n- 小テスト ［考査］ 2\/10（火） 終日（あと11日）\n/);
  assert.doesNotMatch(body, /期末考査/);
});

test('8日以降の見出しの「※…まで」は、締切日が範囲の終わりと同じ日でも付く', () => {
  const body = buildMailBody({ items: [m('小テスト', '2026-02-13')], range_end: '2026-02-13', source_updated_at: null }, '2026-01-30');
  assert.match(body, /■ 8日以降（1件）2\/13（金）　※2\/13（金）まで\n/);
});

test('8日以降の節は、8日以降の締切が無いときは出さない（7日以内だけなら「今後7日間」まで）', () => {
  const body = mail([m('課題', '2026-02-06')]);
  assert.doesNotMatch(body, /8日以降/);
  assert.match(body, /■ 今後7日間の締切（1件）/);
});

test('期間中で締切が8日より先のものは「期間中」に入り、8日以降の節には重ねない', () => {
  const body = mail([m('長い実習', '2026-02-15', { start_date: '2026-01-28' })]);
  assert.match(body, /■ 期間中（1件）/);
  assert.doesNotMatch(body, /8日以降/);
});

test('自動完了の予定も8日以降の件数から外し、「＋自動完了N件」と分けて書く', () => {
  const body = mail([m('小テスト', '2026-02-10'), m('自動の予定', '2026-02-12', { auto_complete: true })]);
  assert.match(body, /■ 8日以降（1件＋自動完了1件）2\/10（火）〜2\/12（木）\n/);
});

test('メールに「明日」は出さない（夕方に送るので、明日だと日がずれる）', () => {
  const body = mail([m('レポート', '2026-01-31', { category: '課題' }), m('期末', '2026-03-02')]);
  assert.doesNotMatch(body, /明日/);
});

test('おすすめの順番: 締切日（M/D（曜）・）を、あと◯日の前に入れる。あと◯日の書き方は変えない', () => {
  const body = mail([m('レポート', '2026-01-31', { category: '課題' })]);
  assert.match(body, /■ おすすめの順番（上位5件）\n1\. レポート ［課題］ … 1\/31（土）・あと1日(?:・[^\n]+)?\n/);
});

test('おすすめの順番: 期限切れ・今日が締切の行には締切日を付けない（あと◯日の行だけ付ける）', () => {
  const body = mail([m('今日の課題', '2026-01-30', { category: '課題' }), m('昨日の課題', '2026-01-28', { category: '課題' })]);
  assert.match(body, /1\. 昨日の課題 ［課題］ … 2日超過(?:・[^\n]+)?\n2\. 今日の課題 ［課題］ … 今日が締切(?:・[^\n]+)?\n/);
  assert.doesNotMatch(body, /1\/28（水）・2日超過|1\/30（金）・今日が締切/);
});

test('送信の429が再試行の上限まで続いたら、つながらなかったとは言わず、上限に達したと伝える', async () => {
  const g = fakeGoogle({ send: [{ status: 429 }, { status: 429 }, { status: 429 }] });
  const e = await sendGmail(CFG, { subject: 's', body: 'b', nowMs: 0, messageId: 'm' }, { fetchFn: g.fetchFn, ...quick }).catch((x) => x);
  assert.match(e.message, /HTTP 429/);
  assert.match(e.message, /上限/);
  assert.doesNotMatch(e.message, /接続できませんでした/);
});

test('メール: 題名に改行があっても、1件は1行に収まる（一覧の行が崩れない）', () => {
  const body = buildMailBody({ items: [
    { title: '提出\n物', due_date: '2026-02-02', due_time: null, category: '課題', recurring: false },
  ], source_updated_at: null }, '2026-02-02');
  const rows = body.split('\n').filter((l) => l.includes('提出'));
  assert.ok(rows.some((l) => /^- 提出 物 ［課題］/.test(l)), rows.join(' | '));
});

test('メール: 分類・繰り返し・場所・メモに改行があっても、1件は1行に収まる（場所・メモは次の行の字下げ）', () => {
  const body = buildMailBody({ items: [
    { title: '提出', due_date: '2026-02-02', due_time: null, category: '課\n題', recurring: false, repeat: '毎\n週', place: '図書\n館', memo: 'a\r\nb' },
  ], source_updated_at: null }, '2026-02-02');
  const lines = body.split('\n');
  assert.ok(lines.some((l) => /^- 提出 ［課 題］ .* ／毎 週$/.test(l)), lines.join(' | '));
  assert.ok(lines.includes('    場所： 図書 館'), lines.join(' | '));
  assert.ok(lines.includes('    メモ： a b'), lines.join(' | '));
});

// ---- 前日の夜（20:23）に送る翌日分（#220） ----

const EVENING = parseNow('2026-01-29 20:23');
const tonightFeed = () => ({
  ...feed,
  items: [
    m('昼に過ぎた課題', '2026-01-29', { category: '課題', due_time: '12:00' }),
    m('今夜の課題', '2026-01-29', { category: '課題', due_time: '23:59' }),
    m('今夜の自動完了', '2026-01-29', { category: 'その他', auto_complete: true, due_time: '21:00' }),
    m('終日の提出', '2026-01-29', { category: 'その他' }),
    m('翌日の提出', '2026-01-30', { due_time: '09:00' }),
  ],
});
const sectionOf = (body, head) => (body.split(`■ ${head}`)[1] ?? '').split('\n\n')[0];

test('翌日分のメール: まだ間に合う今夜の締切は、期限切れと分けて先頭に出す（#220）', () => {
  const body = buildMailBody(tonightFeed(), '2026-01-30', { nowMs: EVENING });
  const tonight = sectionOf(body, '今夜が締切');
  assert.match(tonight, /^（2件＋自動完了1件）\n/);
  assert.match(tonight, /- 今夜の課題 ［課題］ 1\/29（木） 23:59（あと3時間）/);
  assert.match(tonight, /- 今夜の自動完了 .*（あと1時間未満）/);
  assert.match(tonight, /- 終日の提出 .* 終日$/m);
  assert.match(sectionOf(body, '期限切れ'), /^（1件）\n- 昼に過ぎた課題 .*（1日超過）$/, '過ぎたものだけを期限切れにする');
  assert.ok(body.indexOf('■ 今夜が締切') < body.indexOf('■ おすすめの順番'));
  assert.match(body, /1\. 今夜の課題 ［課題］ … 今夜が締切・あと3時間/);
  assert.doesNotMatch(body, /今日が締切|明日/, '「今日」がどちらの日か分からないので、日付で書く');
  assert.match(body, /■ 1\/30（金）が締切（1件）\n- 翌日の提出/);
});

test('当日分のメール（早朝）は、送る時刻を渡しても1文字も変わらない（ルーティンが見出しの件数を読む。#220）', () => {
  const f = tonightFeed();
  for (const now of ['2026-01-29 05:23', '2026-01-29 13:00']) {
    assert.equal(buildMailBody(f, '2026-01-29', { nowMs: parseNow(now) }), buildMailBody(f, '2026-01-29'));
  }
  const body = buildMailBody(f, '2026-01-29', { nowMs: parseNow('2026-01-29 05:23') });
  assert.match(body, /■ 今日が締切（3件＋自動完了1件）/);
  assert.match(body, /■ 期限切れ（0件）/);
});

test('翌日分のメール: 今夜の締切が無ければ、その節は出さない（#220）', () => {
  assert.doesNotMatch(buildMailBody({ ...feed, items: [m('翌日の提出', '2026-01-30')] }, '2026-01-30', { nowMs: EVENING }), /今夜/);
});

test('翌日分のメール: 今夜の締切を「今日の一手」に選んでも「1日超過」にせず残り時間を出し、不正な nowMs は無視する（#220）', () => {
  const f = {
    ...feed,
    items: [m('今夜の課題', '2026-01-29', { category: '課題', due_time: '23:59', pick: '2026-01-30' })],
  };
  const body = buildMailBody(f, '2026-01-30', { nowMs: EVENING });
  assert.match(sectionOf(body, '今日の一手'), /- 今夜の課題 ［課題］ 1\/29（木） 23:59（あと3時間）/);
  assert.doesNotMatch(sectionOf(body, '今日の一手'), /1日超過/);
  assert.equal(buildMailBody(f, '2026-01-30', { nowMs: null }), buildMailBody(f, '2026-01-30'));
});
